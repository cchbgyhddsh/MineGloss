# MineGloss-麦译拾遗（最小可运行样本）

轻量级 Minecraft 译名选择与分发工具的最小实现：静态前端（GitHub Pages）+ Cloudflare Worker。

## 功能

- 逐条浏览译名：左侧英文原文 + 官方译名，右侧点击选择社区译名（同一原文只能选一个，再点取消）
- 一个「下载所选译名」按钮：把所选译名打包成资源包 zip（pack.mcmeta + assets/minecraft/lang/zh_cn.json），每个被选译名的下载次数 +1
- 下载次数记录在 Worker（D1，无 D1 时内存兜底），显示在译名旁并影响排序
- 每行输入框输入新译名点「确定」加入该行列表（标注「待提交」，可删除）
- 顶部「提交译名」按钮：把所有「待提交」译名交给 Worker 创建 Issue，并转为「待审核」
- 标题栏下工具栏：搜索（英文原文/官方译名/社区译名）、排序（默认/社区译名数量/总下载量）、筛选（有待提交/有待审核）
- 本地提交持久化到 cookie；页面切回或每 5 分钟自动刷新，已入库的提交自动移除标签

## 目录结构

```
├── .github/                    # Actions 自动聚合
│   ├── workflows/process-approved-issues.yml
│   └── scripts/update-translations.mjs
├── data/translations.json      # 社区译名（官方数据直读 minecraft-bilin）
├── docs/                       # 前端静态文件（GitHub Pages 发布目录）
│   ├── index.html
│   ├── app.js
│   ├── style.css
│   └── logo.png                # 站点 Logo
└── worker/                     # Cloudflare Worker
    ├── src/index.js
    ├── schema.sql              # D1 下载计数表
    └── wrangler.toml
```

## 数据源与存储

- 官方数据（翻译键/英文原文/官方译名）：直读 [minecraft-bilin](https://github.com/QingGo/minecraft-bilin) 的 `_export/en_us.json` + `_export/zh_cn.json`（8121 条，本地不重复存储）
- 社区译名：本地 `data/translations.json` 只存「翻译键 → 社区译名数组」
- 下载次数：存 Worker 的 D1 表 `download_count`，前端通过 `GET /stats` 轻量接口获取后自行合并

## 演示模式

未配置密钥时，Worker 自动降级：使用内置示例数据、内存计数。

## 完整部署

### GitHub Pages

前端页面与社区译名文件均托管在本仓库 `cchbgyhddsh/MineGloss`：

- 页面：`docs/`（`index.html`、`app.js`、`style.css`、`logo.png`）
- 社区译名：`data/translations.json`

启用方式：仓库 **Settings → Pages → Build and deployment → Source** 选择 **Deploy from a branch**，Branch 选 `main`，目录选 `/docs`。站点地址为 `https://cchbgyhddsh.github.io/MineGloss/`。

### 审核闭环

提交审核闭环：Issue → 人工打标签 → Actions 按小时处理。

- `Adopt`：聚合并清洗重复译名后生成 PR 合并进 `data/translations.json`，合并时自动关闭 Issue
- `Refuse`：直接关闭 Issue，不修改数据
- 两个标签都没有：不做任何处理

同时带 `Adopt` 与 `Refuse` 时按 `Adopt` 处理。
