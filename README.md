# MineGloss 麦译拾遗

> 挑喜欢的译名，装进自己的 Minecraft。

MineGloss（麦译拾遗）是一个 Minecraft 中文译名的整理与分享工具。它把游戏中的每一条文本、官方译名和玩家提交的社区译名放在一起，方便你浏览、挑选，并一键打包成资源包带进游戏。

**在线使用：<https://cchbgyhddsh.github.io/MineGloss/>**

## 它能做什么

Minecraft 的官方译名未必人人喜欢，而社区里的译名又散落在论坛、群聊和民间资源包中，查找和统一都很麻烦。MineGloss 把这些译名汇集到一处：

- 逐条对照英文原文、官方译名与社区译名，一目了然
- 支持搜索、排序与筛选，快速找到想改的那条
- 选中的译名实时汇总，一键导出为可直接使用的资源包
- 无需注册即可提交自己的译名，参与社区译名的完善

## 使用方法

1. 打开 [MineGloss 站点](https://cchbgyhddsh.github.io/MineGloss/)。
2. 用顶部工具栏搜索或筛选条目。搜索支持翻译键、英文原文、官方译名和社区译名；也可以按「社区译名数量」「总下载量」排序。
3. 在条目右侧点击想要的社区译名即可选中。同一条原文只能选一个译名，再点一次可取消。
4. 右侧「已选改动」会实时列出当前所选内容，点击其中一项可以跳回对应条目。
5. 点击顶部「下载所选译名」，填写资源包文件名（必填）与描述（可选），确认后获得一个 zip 资源包。资源包内为标准的 `pack.mcmeta` 与 `assets/minecraft/lang/zh_cn.json`。
6. 将 zip 放进游戏的 `resourcepacks` 目录，在「选项 → 资源包」中启用即可生效。

每次下载会让所选译名的下载次数加一，这个数字会显示在译名旁，并可作为排序依据，帮你了解哪些译名更受欢迎。

## 提交新译名

没有找到满意的译名？可以自己提交一个：

1. 在条目下方输入新译名，点击「确定」加入列表，此时会标记为「待提交」。
2. 点击顶部「提交译名」，弹窗会列出全部待提交内容。**提交后无法删除，请务必先确认内容无误。**
3. 提交后译名进入「待审核」状态，由维护者审核：
   - **采纳**：汇总进社区译名库，之后所有访客都能看到；
   - **未采纳**：不会出现在社区译名中，可继续提交其他译名。
4. 未审核完成的提交会保存在你自己的浏览器中，页面每 5 分钟自动刷新，已入库的条目会自动去掉标记。

## 参与贡献

- **提交译名**：直接使用上方站点即可，无需注册或登录。
- **反馈问题或建议**：欢迎在 [Issues](https://github.com/cchbgyhddsh/MineGloss/issues) 中提出。
- **维护者审核**：带 `Adopt` 标签的 Issue 会被自动汇总并合并进社区译名库，带 `Refuse` 标签的会被关闭；两者同时存在时按采纳处理。

## 项目构成

前端是纯静态页面（`docs/`），官方语言数据由 GitHub Actions 定期从 Mojang 官方同步到 `data/official/`（数据获取方式参考 [minecraft-bilin](https://github.com/QingGo/minecraft-bilin)），社区译名维护在 `data/translations.json`，提交与下载计数由 Cloudflare Worker（`worker/`）处理。

官方数据每 5 分钟重新拉取一次（前端自动刷新），仓库侧每周一自动同步最新正式版语言文件，也可手动触发 `Sync Official Lang Data` workflow。

```bash
node .github/scripts/update-official-data.mjs            # 拉取最新正式版
node .github/scripts/update-official-data.mjs --version 26.4  # 指定版本
```

本地预览时，用任意静态服务器打开 `docs/` 即可（需要联网加载官方数据）：

```bash
npx serve docs
```

## 致谢

- [Minecraft 标准译名 - Verdigloss](https://mcst.teahouse.team/)：译名参考与灵感来源
- [Minecraft 双语资源包 - minecraft-bilin](https://github.com/QingGo/minecraft-bilin)：官方译名数据获取方式参考
- 所有参与提交与讨论译名的玩家

## 声明

本站与 Microsoft 及 Mojang Studios 无任何从属关系。译名版权归原作者所有。
