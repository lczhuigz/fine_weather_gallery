# AI 协作约束（agent.md）

本文件用于约束 AI 助手在 `fine_weather_gallery`（个人相册项目「一些晴朗的日子」）中的行为、改动范围与工程规范。

---

## 1. 最高优先级红线

- **禁止擅自推送远端**：未经用户明确同意，**不得执行 `git push`**，也不得执行强推（`--force`）、删除远端分支、改写提交历史等危险操作。
- **禁止擅自提交**：除非用户明确要求，否则不要主动执行 `git commit`。
- **保护原始照片**：未经用户明确要求，不得删除、覆盖、重命名或移动 `photos/` 下的原始图片文件。
- **不要提交构建产物与敏感文件**：禁止将 `/public/generated/`、`/.cache/`、`dist/`、`node_modules/`、`*.local`、`.env*` 加入版本控制。
- **不要编造照片信息**：不得凭空编造照片的拍摄日期、地点或故事文案；缺失元信息时优先核对同组照片，必要时向用户确认。

---

## 2. 项目概览与运行环境

- **项目名称**：一些晴朗的日子（个人照片墙）
- **技术栈**：Vue 3（`<script setup>`）、Vite 4、UnoCSS（`presetUno` + `presetIcons` + `@iconify-json/mdi`）、`sharp`、`exifr`、`blurhash`、`oxlint`、`husky` + `lint-staged`
- **部署与 CI**：GitHub + Vercel（`vercel.json`），CI 配置在 `.github/workflows/ci.yml`（push/PR 时执行 `pnpm lint` 与 `pnpm build`）
- **环境约束**：
  - Node.js 固定为 `22.x`（见 `package.json` 的 `engines.node`）
  - 包管理器固定为 `pnpm`（版本由 `package.json` 的 `packageManager` 声明；不要在 `.github/workflows/ci.yml` 的 `pnpm/action-setup` 中重复指定 `version`）
  - 保留 `pnpm-workspace.yaml` 中对 `esbuild`、`sharp`、`vue-demi` 安装脚本的放行配置，否则 `sharp` 原生二进制无法安装、Vercel 构建会失败

---

## 3. 核心目录与数据约定

| 路径 | 职责与约束 |
| --- | --- |
| `photos/` | 唯一照片输入源，约定 `photos/<年份>/<地点>/<标题>.<ext>`；以 `_` 或 `.` 开头的目录/文件（如 `photos/_drafts/`）会被构建跳过 |
| `photos/gallery.json` | 唯一照片元数据与文案文件（键为相对 `photos/` 的 POSIX 路径 `/`） |
| `scripts/gallery-core.mjs` | 扫描 `photos/`、读取 EXIF（拍摄时间与 GPS）、生成缩略图（宽 800）/ 大图（宽 2560）WebP 与 blurhash、产出 `public/generated/manifest.json`、同步清理 `gallery.json` |
| `scripts/gallery-geo.mjs` | EXIF GPS → 中文地名（省 + 市 + 区/县），使用 OpenStreetMap Nominatim（免 Key）、带 `.cache/gallery-geo.json` 缓存、1.1s 限流及离线/CI 熔断 |
| `scripts/gallery-cli.mjs` | 命令行入口（支持默认增量、`--force`、`--clean`） |
| `scripts/vite-plugin-gallery.mjs` | 提供 `virtual:gallery` 与 dev 模式监听自动重建 |
| `scripts/vite-plugin-admin.mjs` | 仅在 `pnpm dev` 挂载的本地上传接口（`/__gallery/photos`、`/__gallery/geocode`、`/__gallery/finalize`） |
| `src/gallery.config.js` | 站点级配置（标题、简介、作者、仓库地址、分页大小、可选表情回应） |
| `src/components/` | `FineWeatherGalleryView.vue`、`ImageCard.vue`、`ImageDetail.vue` |
| `src/admin/AdminApp.vue` | 本地 `/admin` 照片上传管理页 |

> **注意**：早期「每张图一个 `.md`」「`images.json`」「`public/thumbnail/`」「`update.js`」方案已全部废弃，不要重新引入。

---

## 4. 照片与 `photos/gallery.json` 规范

- **支持的图片格式**：`.jpg`、`.jpeg`、`.png`、`.webp`、`.avif`。
- **允许的字段**（仅此 4 个，其他字段会被 `normalizeConfigEntry` 过滤）：
  - `title`：覆盖文件名（去掉扩展名）
  - `location`：覆盖目录名（多级目录默认用 `，` 拼接）
  - `date`：支持 `YYYY` / `YYYY-MM` / `YYYY-MM-DD`
  - `desc`：详情页描述文案（支持 `\n` 换行；缺失时页面显示 `无描述 :/`）
- **路径键名规则**：必须是相对 `photos/` 的正斜杠路径（如 `"2026/四川/川西之旅-6.jpg"`），禁止使用反斜杠 `\` 或绝对路径。
- **格式与排序**：保持 UTF-8 编码、2 空格缩进、末尾换行，按键名 `localeCompare` 排序（与 `writeGalleryConfig` 行为一致，避免产生无意义的 git diff）。
- **元信息优先级**：
  - 年份：`gallery.json.date` → 目录年份 → EXIF 年份 → 文件名日期 → 文件修改时间
  - 完整日期：`gallery.json.date`（含月日）→ 同年 EXIF → 同年文件名日期 → 仅年份
  - 标题：`gallery.json.title` → 文件名
  - 地点：`gallery.json.location` → 目录名 → EXIF GPS 逆地理编码（省 + 市 + 区/县；仅本地联网解析并缓存到 `.cache/gallery-geo.json`，CI/Vercel 跳过外网请求）
  - 描述：`gallery.json.desc`
- **排查提示**：若某张照片在页面显示为「文件名 / 目录名 / 年份 / `无描述 :/`」，优先检查 `photos/gallery.json` 中是否存在对应相对路径键及其字段值（注意大小写、扩展名、编号和斜杠）。
- **自动清理机制**：`buildGallery` 会自动删除 `photos/gallery.json` 中指向不存在文件的条目，也会清理 `public/generated/` 下不再被引用的 `.webp` 文件。

---

## 5. 代码与安全规范

- **最小化改动**：只修改与当前任务直接相关的文件，不要顺手重构无关代码或修改无关照片条目。
- **前端风格**：
  - Vue 组件使用 `<script setup>` 与 UnoCSS 原子类，保留深色模式（`dark:`）兼容。
  - 用户可见文案、注释、错误提示统一使用简体中文。
- **本地管理页安全边界（不得破坏）**：
  - `src/main.js` 必须保留 `import.meta.env.DEV` 门禁，确保生产构建产物 `dist/` 不包含 `/admin`。
  - `scripts/vite-plugin-admin.mjs` 必须保留 `apply: 'serve'` 与本机 `Origin`（`localhost` / `127.0.0.1` / `[::1]`）校验，不得向线上暴露任何写文件接口。
  - 修改 `vite-plugin-admin.mjs` 或 `vite-plugin-gallery.mjs` 时，保持 `scripts/gallery-state.mjs` 的 `adminBusy` / `batchUntil` / `lastAdminWrite` 状态协调，防止批量上传中途触发抢跑重建。
- **EXIF 与图片处理**：
  - 调用 `exifr.parse` / `exifr.gps` 或 `sharp` 时，**必须传入 `Buffer` 而非文件路径**，避免未关闭的 `FileHandle` 在高版本 Node 中触发 `ERR_INVALID_STATE`。
  - 逆地理编码必须遵守限流（≥ 1.1s）、附带 `User-Agent`、在 CI/Vercel 跳过外网请求，且连续失败时熔断。
- **可选表情回应**：
  - `VITE_API_BASE` 留空时必须保持不渲染表情组件、不加载 `@fingerprintjs/fingerprintjs`，且不影响站点主功能。

---

## 6. 常用命令与验证要求

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 增量生成相册数据并启动本地开发服务器（含 `/admin`） |
| `pnpm build` | 增量生成相册数据并打包到 `dist/` |
| `pnpm preview` | 预览 `dist/` 打包结果 |
| `pnpm gallery` | 仅增量扫描 `photos/` 并生成缩略图 / 大图 / `manifest.json` |
| `pnpm gallery:force` | 忽略缓存全量重新处理 |
| `pnpm gallery:clean` | 删除 `public/generated/` 与 `.cache/gallery-images.json` |
| `pnpm lint` | 运行 `oxlint` 检查（`pnpm lint:fix` 自动修复） |

**完成任务前的验证要求**：
1. 修改 `photos/gallery.json` 后：校验 JSON 语法合法，确认新增/修改的键名在 `photos/` 中存在对应文件，且与周边条目格式一致。
2. 修改代码或配置后：尽量运行 `pnpm lint` 和 `pnpm build`（与 CI 一致）。
3. 如因环境限制未能运行某项命令，须在回复中如实说明未验证项，不得声称已通过。
4. 涉及 `.husky/pre-commit`：提交时会触发 `pnpm exec lint-staged`（对 `*.{js,mjs,vue}` 执行 `oxlint --fix`）。

---

## 7. 沟通与交付习惯

- 使用简洁清晰的中文回复，说明改动原因、涉及文件与验证情况。
- 完成本地修改后停留在工作区，明确提醒「未执行 `git push`」，由用户决定是否提交与推送。
