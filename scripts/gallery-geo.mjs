/**
 * EXIF GPS 坐标 → 中文地名（省 + 市 + 区/县）。
 *
 * 使用 OpenStreetMap Nominatim（免 Key），结果按 ~110m 网格缓存在 `.cache/gallery-geo.json`。
 * - 严格遵守 Nominatim 限流（两次外网请求至少间隔 1.1s）并附带 User-Agent；
 * - 连续网络失败时在当前运行周期内自动熔断，避免离线环境拖慢构建；
 * - 在 CI / Vercel 环境默认跳过外网请求，仅复用缓存（如有）。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';

const GEO_CACHE_PATH = path.join('.cache', 'gallery-geo.json');
const NOMINATIM_ENDPOINT = 'https://nominatim.openstreetmap.org/reverse';
const USER_AGENT = 'fine-weather-gallery/1.1.0 (https://github.com/lczhuigz/fine_weather_gallery)';
const MIN_INTERVAL_MS = 1100;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_CONSECUTIVE_ERRORS = 2;

const CJK_RE = /[\u4e00-\u9fff]/;

const cacheStateByRoot = new Map();
let requestQueue = Promise.resolve();
let lastRequestAt = 0;
let consecutiveErrors = 0;

/** 坐标是否合法且非 (0, 0) 空岛 */
export function isValidGps(gps) {
  if (!gps || typeof gps !== 'object') return false;
  const { latitude, longitude } = gps;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return false;
  if (latitude === 0 && longitude === 0) return false;
  return true;
}

/** 约 110m 网格作为缓存键，连拍同一景点只请求一次 */
function geoCacheKey(gps) {
  return `${gps.latitude.toFixed(3)},${gps.longitude.toFixed(3)}`;
}

function cleanProvince(raw) {
  const name = String(raw ?? '').trim();
  if (!name || !CJK_RE.test(name)) return name;
  return name
    .replace(/(?:壮族|回族|维吾尔)?自治区$/, '')
    .replace(/特别行政区$/, '')
    .replace(/[省市]$/, '') || name;
}

function cleanCity(raw) {
  const name = String(raw ?? '').trim();
  if (!name || !CJK_RE.test(name)) return name;
  if (name.length > 2 && name.endsWith('市')) return name.slice(0, -1);
  return name;
}

function appendUniquePart(parts, value) {
  const text = String(value ?? '').trim();
  if (!text) return;
  if (parts.some((existing) => existing === text || existing.includes(text))) return;
  parts.push(text);
}

/**
 * 把 Nominatim 的 `address` 对象格式化为「省 + 市 + 区/县」。
 * 示例：
 * - 四川省 + 阿坝藏族羌族自治州 + 茂县 → 四川阿坝藏族羌族自治州茂县
 * - 湖北省 + 宜昌市 + 西陵区 → 湖北宜昌西陵区
 * - 北京市 + 北京市 + 东城区 → 北京东城区
 */
export function formatNominatimAddress(address) {
  if (!address || typeof address !== 'object') return '';

  const isChina = String(address.country_code ?? '').toLowerCase() === 'cn';
  const province = cleanProvince(address.state || address.province);
  const city = cleanCity(address.city || address.prefecture || address.state_district || address.region);
  const district = String(
    address.city_district
    || address.district
    || address.county
    || address.borough
    || address.suburb
    || '',
  ).trim();

  const parts = [];
  if (!isChina) appendUniquePart(parts, address.country);
  appendUniquePart(parts, province);
  appendUniquePart(parts, city);
  appendUniquePart(parts, district);

  if (!parts.length) {
    appendUniquePart(parts, address.town || address.village);
  }
  if (!parts.length) return '';

  return parts.some((part) => CJK_RE.test(part))
    ? parts.join('')
    : parts.join(', ');
}

async function getCache(root) {
  if (cacheStateByRoot.has(root)) return cacheStateByRoot.get(root);
  let data = {};
  try {
    data = JSON.parse(await fsp.readFile(path.join(root, GEO_CACHE_PATH), 'utf8'));
  } catch {
    data = {};
  }
  const state = { data: data && typeof data === 'object' ? data : {}, dirty: false };
  cacheStateByRoot.set(root, state);
  return state;
}

export async function saveGeoCache(root = process.cwd()) {
  const state = cacheStateByRoot.get(root);
  if (!state?.dirty) return false;
  const file = path.join(root, GEO_CACHE_PATH);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify(state.data, null, 2)}\n`, 'utf8');
  state.dirty = false;
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function enqueue(task) {
  const run = requestQueue.then(task, task);
  requestQueue = run.catch(() => {});
  return run;
}

async function fetchNominatim(gps) {
  const url = new URL(NOMINATIM_ENDPOINT);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('lat', String(gps.latitude));
  url.searchParams.set('lon', String(gps.longitude));
  url.searchParams.set('zoom', '14');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('accept-language', 'zh-CN');

  const response = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Nominatim HTTP ${response.status}`);
  }
  const payload = await response.json();
  return formatNominatimAddress(payload?.address);
}

/**
 * 将 GPS 坐标解析为中文地名。失败或离线时返回空字符串，不抛异常。
 * @param {{ latitude: number, longitude: number } | null} gps
 * @param {{ root?: string, allowNetwork?: boolean, log?: Console }} options
 */
export async function reverseGeocode(gps, options = {}) {
  if (!isValidGps(gps)) return '';

  const {
    root = process.cwd(),
    allowNetwork = !process.env.CI && !process.env.VERCEL,
    log = console,
  } = options;

  const key = geoCacheKey(gps);
  const cache = await getCache(root);
  if (key in cache.data) {
    return typeof cache.data[key] === 'string' ? cache.data[key] : '';
  }

  if (!allowNetwork || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
    return '';
  }

  return enqueue(async () => {
    // 排队期间可能已被前一笔相同坐标写入缓存
    if (key in cache.data) {
      return typeof cache.data[key] === 'string' ? cache.data[key] : '';
    }
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) return '';

    const waitMs = Math.max(0, lastRequestAt + MIN_INTERVAL_MS - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    lastRequestAt = Date.now();

    try {
      const location = await fetchNominatim(gps);
      consecutiveErrors = 0;
      cache.data[key] = location;
      cache.dirty = true;
      await saveGeoCache(root);
      return location;
    } catch (error) {
      consecutiveErrors += 1;
      const hint = consecutiveErrors >= MAX_CONSECUTIVE_ERRORS ? '（本轮已暂停联网查询）' : '';
      log.warn?.(`[gallery] EXIF 位置解析失败 (${key})：${error.message}${hint}`);
      return '';
    }
  });
}
