<div align="center">
  <img src="assets/logo.svg" alt="海沙风云 · Far Away Logo" width="112" height="112" />
  <h1>海沙风云 · Far Away — Antigravity Theme &amp; Context Dossier</h1>
  <p>
    灵感源自《海沙风云》（<em>Far Away</em>）的复古装饰艺术、沙漠流金、暗影玫瑰与科尔赛斯之泪美学。<br/>
    包含 <strong>5 套通过 WCAG AA/AAA 校验的深浅主题预设</strong>（100% 原创壁纸与抗拉伸 SVG 边栏）+ <strong>右侧边栏实时上下文档案面板</strong>。
  </p>
</div>

| 深色模式实景（对话区 + 右侧「上下文档案」） | 浅色模式实景（对话区 + 右侧「上下文档案」） |
| :---: | :---: |
| ![Dark Mode + Context Dossier](docs/previews/chat-dark-dossier.webp) | ![Light Mode + Context Dossier](docs/previews/chat-light-dossier.webp) |

---

## 实机效果预览

### 深色主题（Dark Mode）

| 预设 | 视觉亮点 |
| :--- | :--- |
| **海沙风云 · 贝让** | 红木剧场沙龙、暗红丝绒玫瑰与流金风沙；配细腻手绘暗影玫瑰对话背景与双线复古鎏金藤蔓边栏 |
| **海沙风云 · 港湾夜幕** | 贝让港三区真实建筑夜景（旧城区尖锥塔、新城区石砌广场与白烟囱、码头区大帆商船），沉浸式编码首选 |
| **海沙风云 · 科尔赛斯之泪** | 深海靛蓝 × 皇家蓝宝石配色，沉海六棱蓝宝石吊坠、月光水波、银色气泡与远景海底礁石 |

| 海沙风云 · 贝让（首页） | 海沙风云 · 港湾夜幕（首页） |
| :---: | :---: |
| ![Dark Rose Home](docs/previews/home-dark-rose.webp) | ![Bedjan Harbor Night Home](docs/previews/home-dark-harbor.webp) |

| 海沙风云 · 科尔赛斯之泪（首页） | 深蓝主题对话区 + 右侧「上下文档案」 |
| :---: | :---: |
| ![Tear of Colseth Home](docs/previews/home-dark-tear.webp) | ![Dark Tear Chat + Context Dossier](docs/previews/chat-dark-tear-dossier.webp) |

### 浅色主题（Light Mode）

| 预设 | 视觉亮点 |
| :--- | :--- |
| **海沙风云 · 贝让** | 羊皮纸档案 × 皇家蓝宝石与鎏金配色；首页配「海与沙之岸」（晴空飞艇、金沙木栓与沙草、云隙光影、碧海孤帆与海鸥），对话区配纯净柔和的无大叶压花玫瑰棉纸底纹 |
| **海沙风云 · 贝让海图** | 暖砂岩羊皮纸复古海图平铺，盘绕金链上的科尔赛斯之泪折光、丝绒玫瑰与柔化棕墨罗盘 |

| 海沙风云 · 贝让（首页） | 海沙风云 · 贝让海图（首页） |
| :---: | :---: |
| ![Open Sea & Sand Home](docs/previews/home-light-sea-sand.webp) | ![Bedjan Map Home](docs/previews/home-light-map.webp) |

| 浅色纯净阅读区（无大叶压花玫瑰 + 活页装订孔） | 浅色对话区 + 右侧「上下文档案」 |
| :---: | :---: |
| ![Light Clean Chat](docs/previews/chat-light-clean.webp) | ![Light Chat + Context Dossier](docs/previews/chat-light-dossier.webp) |

<details>
<summary><strong>展开查看 5 张原创无文字壁纸原图</strong></summary>

| 海沙风云 · 贝让（深色） | 海沙风云 · 港湾夜幕（深色） |
| :---: | :---: |
| ![Dark Rose Raw](assets/home-dark-rose.webp) | ![Bedjan Harbor Night Raw](assets/home-dark-harbor-rose.webp) |

| 海沙风云 · 科尔赛斯之泪（深色） | 海沙风云 · 贝让（浅色） |
| :---: | :---: |
| ![Tear of Colseth Raw](assets/home-dark-tear.webp) | ![Open Sea & Sand Raw](assets/home-light-rose.webp) |

| 海沙风云 · 贝让海图（浅色） | 浅色阅读背景原图 |
| :---: | :---: |
| ![Bedjan Map Raw](assets/home-light-map-rose.webp) | ![Light Chat Rose Raw](assets/chat-light-rose.webp) |

</details>

---

## 右侧边栏实时面板：上下文档案（Context Dossier）

基于 Antigravity 原生 Sidecar UI，**纯只读解析本地转录日志**，零外部 npm 依赖，与主题风格浑然一体（温润半透明复古手账卡片 + 四菱形鎏金徽记，自动跟随宿主深浅模式）：

- **实时上下文窗口占用**：精确读取模型回报的当前上下文（`input_tokens + cache_read_tokens`）、窗口占比分段进度条、本轮变化、待发送估算与自动压缩检测。
- **Prompt Cache 缓存命中**：细圆环实时显示本轮缓存命中率、缓存复用量、未缓存新输入量与全会话累计命中率，并动态同步到右侧边栏标签标题（如 `档案 432K · 99%⚡`）。
- **零漂移上下文具体组成内容**：按轮次真值增量精确拆分 7 大类别（系统与工具定义 / 用户指令 / 图片与媒体 / 文件读写 / 终端命令 / 其他工具 / 助手思考与回复），支持：
  - 逐条标注 `已缓存` / `新增` / `待发送` 状态
  - 关键词搜索、分类筛选、按大小或顺序排序
  - 点击展开完整原文、一键复制、文件类条目一键在右侧打开对应本地文件
- **逐轮缓存与增长趋势图**：SVG 双层面积图叠加命中率折线与逐轮调用明细表。
- **关联子代理抽屉**：自动识别当前窗口派生的子代理，折叠收纳在顶栏右侧 `子代理 N ▾` 抽屉中，随时一键巡检并返回当前窗口。

---

## 安装与使用

### 方式一：一键脚本安装（推荐）

克隆或从 [Releases](https://github.com/LinBingya/far-away-antigravity-plugin/releases) 下载解压后，在仓库根目录运行：

- **Windows (PowerShell)**：
  ```powershell
  .\install.ps1
  ```
- **macOS / Linux**：
  ```bash
  chmod +x install.sh && ./install.sh
  ```

### 方式二：直接克隆到 Antigravity 插件目录

- **Windows (PowerShell)**：
  ```powershell
  git clone https://github.com/LinBingya/far-away-antigravity-plugin.git "$env:USERPROFILE\.gemini\config\plugins\far-away"
  ```
- **macOS / Linux**：
  ```bash
  git clone https://github.com/LinBingya/far-away-antigravity-plugin.git ~/.gemini/config/plugins/far-away
  ```

### 启用与切换步骤

1. **刷新或重启 Antigravity**，在左侧边栏 **Plugins / Customizations** 中确认 **海沙风云 · Far Away** 已启用。
2. **应用主题**：打开 **Settings（设置）→ Appearance（外观）**，选定 **Dark（深色）** 或 **Light（浅色）** 后，在 **Preset（主题预设）** 中选择任意 `海沙风云 · ...` 主题（随时可切回 `Default`）。
3. **打开右侧上下文档案**：在任意对话窗口右上角侧边栏点击 **`+`** → 选择 **上下文档案**。

---

## 目录结构

```text
far-away-antigravity-plugin/
├── plugin.json                    # 插件清单
├── README.md                      # 说明与实机效果预览
├── LICENSE                        # MIT 开源协议
├── install.ps1 / install.sh       # 跨平台一键安装脚本
├── docs/previews/                 # README 展示用实机截图（不参与插件安装拷贝）
├── assets/                        # 100% 原创徽标、WebP 壁纸与抗拉伸 SVG 阅读栏框
├── themes/                        # 5 套深浅主题 JSON 预设
└── sidecars/
    └── context_dossier/           # 零依赖 Node.js 只读 Sidecar 后端与前端面板
```

---

## 版权与开源声明

- 本仓库中的所有代码、配色配置、SVG 矢量素材与 `.webp` 壁纸均为 **100% 原创制作**，不包含任何游戏解包文件或官方设定集扫描原画，采用 [MIT License](LICENSE) 开源。
- 本项目为粉丝向美学致敬作品，与《海沙风云》（*Far Away*）官方团队无隶属关系。
