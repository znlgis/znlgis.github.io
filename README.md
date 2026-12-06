# znlgis 博客

GIS 开发与技术分享博客，涵盖 GIS、CAD、C#、3D、AI 等领域，共 **108 个教程系列、1615 篇文章**。

在线访问：[https://znlgis.github.io](https://znlgis.github.io)

## 📚 内容概览

| 分类 | 系列数 | 文章数 | 代表教程 |
|------|--------|--------|----------|
| 🌍 GIS 教程 | 28 | 495 | GDAL · GeoServer · PostGIS · QGIS · GeoLibre · OpenLayers · MapLibre · Leaflet · PDAL · STAC-COG-TiTiler · CesiumJS · JTS · City2Graph |
| 📖 GIS 基础 | 4 | 12 | 数据格式 · 地图服务 · 开发环境 · 开发技巧 |
| 🏘️ GIS 业务全景 | 11 | 236 | 房产测绘 · CAD 翻模 · 多测合一 · 水务 · 应急 · 一张图 · GIS 与 CAD · 数据分析 · 数据质检 · 三维 GIS · GIS 与 AI |
| 📝 博客翻译 | 1 | 32 | Lin.ear th.inking |
| 📐 CAD 开发 | 19 | 258 | FreeCAD · OCCT · KiCad · OpenSCAD · CadQuery · Xbim |
| 🧊 3D 开发 | 5 | 62 | SuperSplat · Ara3D-SDK · Photo-Sphere-Viewer · Elements |
| 💻 C# 开发 | 8 | 126 | Admin.NET · Furion · NPOI · ReoGrid · SqlSugar |
| ☕ Java 开发 | 1 | 21 | Spring AI Alibaba · Spring Boot 4 · Spring AI 2 · Agentic 工作流 |
| 🤖 AI 系列 | 11 | 129 | Dify · OpenClaw · DeepSeek Harness · OpenCode · OpenGIS-Skills |
| 🔌 IoT 物联网 | 1 | 25 | KE3036-Keyes-Pico (Raspberry Pi Pico) |
| 📖 源码解读 | 2 | 40 | Clipper2 · Clipper1 |
| 📦 其他教程 | 9 | 140 | acme.sh · BillionMail · BambooBuddy · CHAGS · 数思工坊 · Go 语言 · RobotGo |
| 🎯 项目演示 | 8 | 39 | Vue3+OpenLayers · Vue3 地图大屏 · AI 智慧水务 · 360 全景地图联动 · CHAGS · BambooBuddy · 数思工坊 |

## ✨ 博客特性

- 🌓 **深色/浅色模式** — 一键切换，支持跟随系统偏好
- 🔍 **客户端即时搜索** — 无需服务端，支持模糊匹配与键盘导航
- 📑 **侧边栏目录树** — 分类折叠展开，当前页面自动高亮
- 📖 **文章目录同步** — 滚动时自动高亮当前章节（IntersectionObserver）
- 📋 **代码块复制** — 一键复制，支持 Rouge 语法高亮（GitHub 风格）
- 📱 **响应式布局** — 桌面侧边栏 + 移动端抽屉导航
- ♿ **无障碍** — skip-link、ARIA 标签、键盘导航、prefers-reduced-motion 适配
- 🔗 **SEO 优化** — jekyll-seo-tag · jekyll-sitemap · jekyll-feed

## 🔗 链接

- **QQ群**: `289280914`
- **B站**: [znlgis的空间](https://space.bilibili.com/161342702)
- **博客园**: [znlgis](https://www.cnblogs.com/znlgis)
- **GitHub**: [znlgis](https://github.com/znlgis)
- **Gitee**: [znlgis](https://gitee.com/znlgis)

## 🛠️ 技术栈

- [Jekyll](https://jekyllrb.com/) — 静态网站生成器
- [GitHub Pages](https://pages.github.com/) — 托管服务
- [Rouge](https://github.com/rouge-ruby/rouge) — 代码语法高亮
- [Noto Sans SC](https://fonts.google.com/noto/specimen/Noto+Sans+SC) — 中文字体
- [不蒜子](https://www.busuanzi.cc/) v3.6.9 — 访客统计（今日、本站累计、本页的 PV/UV）

### Jekyll 插件

- `jekyll-feed` — RSS 订阅
- `jekyll-seo-tag` — SEO 元标签
- `jekyll-sitemap` — 站点地图

## ✍️ 新增教程

新增教程请先读 [CONTRIBUTING.md](CONTRIBUTING.md)。要点：**样式集中在 `assets/css`、交互集中在 `assets/js`，内容文件只写结构**；章节页末尾用 `.chapter-nav` 组件，站内链接写成 `https://znlgis.github.io/...` 绝对形式。

批量新建一个系列时用脚手架，而不是逐个手写：

```bash
node scripts/new-tutorial.js --dir gis/tutorial/xxx --title "XXX" --chapters 18 --nav gis
```

提交前本地跑一遍（CI 也会跑，任何一项失败都会让 PR 变红）：

```bash
node scripts/check-style-consistency.js   # 章节导航 / 内联样式 / 相对链接 / front matter / H1
node scripts/check-internal-links.js      # 站内链接是否都指向存在的页面
```

## 🚧 本地开发

### 环境要求

- Ruby 2.7+
- Bundler

### 启动步骤

```bash
# 安装依赖
bundle install

# 本地预览（默认 http://127.0.0.1:4000）
bundle exec jekyll serve

# 仅构建校验（不启动服务器）
bundle exec jekyll build
```

### 站内链接自检

本地无 Ruby 环境时，可用零依赖的 Node 脚本检查站内链接（含路径大小写校验，GitHub Pages 为大小写敏感环境）：

```bash
node scripts/check-internal-links.js
```

### 目录结构

```
├── _config.yml          # 站点配置
├── _data/navigation.yml # 侧边栏导航树
├── _layouts/            # 页面布局模板
├── _includes/           # 可复用组件（侧边栏等）
├── assets/
│   ├── css/main.css     # 主样式（含暗黑模式）
│   ├── js/main.js       # 主脚本（搜索/TOC/主题切换）
│   └── logo.png         # 站点图标
├── gis/                 # GIS 教程与基础
├── cad/                 # CAD 开发教程
├── csharp/              # C# 开发教程
├── java/                # Java 开发教程
├── 3d/                  # 3D 开发教程
├── ai/                  # AI 系列教程
├── iot/                 # IoT 物联网
├── sci/                 # 源码解读
├── others/              # 其他教程
├── demos/               # 项目演示
├── scripts/             # 本地检查脚本（不参与构建）
├── index.html           # 首页
├── about.md             # 关于页
├── 404.md               # 404 页面
└── search.json          # 搜索索引数据
```

## 🔗 关于内部链接

`.md` 文件中的内部链接使用完整的 `https://znlgis.github.io/...` URL，而非相对路径（如 `/gis/tutorial/gdal/`）。原因是当文章被第三方网站转载、引用或在 GitHub/Gitee 等平台浏览时，相对路径无法正确解析，读者会遇到 404。使用完整 URL 可以确保无论在哪个平台引用，链接都能直接跳转到对应页面。

CI 构建流程会把该域名的链接重写为站内路径逐一校验（htmlproofer `--swap-urls`），断链会导致构建失败，因此新增或调整页面路径后需同步更新站内引用。

## 📄 许可证

[MIT License](LICENSE)
