# MineGloss-麦译拾遗（最小可运行样本）

轻量级 Minecraft 译名选择与分发工具的最小实现：静态前端 + Cloudflare Worker。本地无需任何密钥即可运行。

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
├── .github/                    # Actions 自动聚合 + Pages 部署
│   ├── workflows/process-approved-issues.yml
│   ├── workflows/deploy-pages.yml
│   └── scripts/update-translations.mjs
├── data/translations.json      # 社区译名（官方数据直读 minecraft-bilin）
├── public/                     # 前端静态文件
│   ├── index.html
│   ├── app.js
│   ├── style.css
│   └── logo.png                # 站点 Logo
└── worker/                     # Cloudflare Worker
    ├── src/index.js
    ├── schema.sql              # D1 下载计数表
    └── wrangler.toml
```

## 本地运行

1. 安装 wrangler：`npm i -g wrangler`
2. 启动 Worker（下载计数 + 提交）：`cd worker && wrangler dev`
3. 用静态服务器托管仓库根（数据直读本地文件）：`npx serve .`，浏览器打开 `http://localhost:3000/public/index.html`

## 数据源与存储

- 官方数据（翻译键/英文原文/官方译名）：直读 [minecraft-bilin](https://github.com/QingGo/minecraft-bilin) 的 `_export/en_us.json` + `_export/zh_cn.json`（8121 条，本地不重复存储）
- 社区译名：本地 `data/translations.json` 只存「翻译键 → 社区译名数组」
- 下载次数：存 Worker 的 D1 表 `download_count`，前端通过 `GET /stats` 轻量接口获取后自行合并

## 演示模式

本地未配置密钥时，Worker 自动降级：使用内置示例数据、内存计数。

## 本地测试

### 1. 前端 + Worker（下载计数 / 提交）

```powershell
npm i -g wrangler
cd worker
wrangler dev
```

浏览器打开 `public/index.html`，可测试：选择译名（同一原文单选）、每行输入新译名（待提交）、顶部「提交译名」创建 Issue、打包下载并计数。

### 2. Actions 聚合脚本（重复译名清洗）

`.github/scripts/update-translations.mjs` 是纯 Node 脚本，可脱离 GitHub 在本地运行，用于验证「重复译名在生成 PR 前被清洗」。

```powershell
# 情况一：建议译名「钻石」已存在于翻译键 item.minecraft.diamond → 应被跳过（去重），文件无变化
$env:ISSUES_JSON = '[{"number":42,"title":"t","body":"{\"type\":\"translation_suggestion\",\"entry_id\":\"item.minecraft.diamond\",\"suggested_translation\":\"钻石\",\"submitted_by\":\"user-x\"}"}]'
node .github/scripts/update-translations.mjs

# 情况二：建议译名「透辉石」是新译名 → 应被追加到该翻译键，version +1
$env:ISSUES_JSON = '[{"number":43,"title":"t","body":"{\"type\":\"translation_suggestion\",\"entry_id\":\"item.minecraft.diamond\",\"suggested_translation\":\"透辉石\",\"submitted_by\":\"user-y\"}"}]'
node .github/scripts/update-translations.mjs
```

预期：情况一输出 `Skip issue #42: duplicate translation "终界龙"` 且 `data/translations.json` 不变；情况二输出 `Updated translations.json to version 2`，条目 1 的 `community` 新增「影龙」。

> 注意：该脚本会直接改写 `data/translations.json`，测试前建议先备份文件。

## 完整部署

### GitHub Pages

前端页面与社区译名文件均托管在本仓库 `cchbgyhddsh/MineGloss`：

- 页面：`public/`（`index.html`、`app.js`、`style.css`、`logo.png`）
- 社区译名：`data/translations.json`

`.github/workflows/deploy-pages.yml` 会在推送到 `main` 时自动把 `public/` 与 `data/translations.json` 一起发布到 GitHub Pages。

启用方式：仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**，之后推送 `main` 即可。站点地址为 `https://cchbgyhddsh.github.io/MineGloss/`。

### 审核闭环

提交审核闭环：Issue → 人工 approved → Actions 按小时聚合并清洗重复译名 → 生成 PR 合并进 `data/translations.json`。
