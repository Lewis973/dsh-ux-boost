# dsh-ux-boost（体验优化）

一个 DSH 插件包，单文件夹 9 个文件：

- `index.js` — Host：全局约束提醒 + 侧栏置顶持久化接口 + 会话永久删除服务
- `client.js` — Web 客户端：置顶策略 + 会话菜单“删除会话”与确认框 + 设置页折叠与约束编辑
- `package.json`、`cordis.patch.yml`、`locale/zh.json`、`locale/en.json`、`icon.svg`、`README.md`、`test.mjs`

## 功能

1. **全局约束提醒**：每次你发消息时，把 `$DSH_HOME/AGENTS.md`（默认 `~/.dsh/AGENTS.md`）的最新内容提示给模型。约束随时改，下一条消息就生效。
2. **侧栏置顶管理**：首次启用时取消除“插件”与“更多”外的全部置顶；之后手动置顶/取消置顶会被记住，重启保持。
3. **会话永久删除**（合并自 dsh-session-clean-delete）：左侧栏会话“…”菜单出现“删除会话”，确认框显示会话名、日志大小、是否仍打开及正在运行的工作；确认后永久删除，不可撤销。
4. **设置页折叠**：在“设置 → 体验优化”中逐个勾选要折叠的设置项（含“体验优化”自己），列表随已安装插件动态更新并按名字排序，收进“折叠项（N）”可展开分组。


## 第三方插件依赖

本插件本身不捆绑第三方插件；若要在 DSH 里正常使用，需要预先安装以下插件：

- **AnySearch 插件**（`@anysearch/anysearch-dsh`，已验证 0.1.9）：提供联网搜索与网页抓取能力。**如果没有安装 AnySearch 插件，全局约束中涉及联网搜索的条款无法执行，本插件的完整约束提醒也视为不可用**，请先在 插件 → 添加插件 中安装它。

安装方式：在 DSH 的“插件 → 添加插件”中安装 `@anysearch/anysearch-dsh`；确认“插件”页“已安装”里出现 AnySearch 后，再启用本插件。

如未来约束中还依赖其他第三方插件，会一并列在这里。

## 安装与可见性

- 包内声明 `dsh.bundle.patch`、`dsh.client`、`engines.dsh`、`icon` 与 `locale/*.json` 的 `meta`，符合 DSH 插件规范；详情直接取自本 README。
- 安装后在 **插件** 页“已安装插件”分组显示为“体验优化”。
- 插件市场（dshmarket）是独立在线目录，只展示其索引收录的插件；本地自建插件不会自动出现在那里。

## 配置（profile 的 `cordis.patch.yml`）

```yaml
- id: dsh-ux-boost
  name: '@local/dsh-ux-boost'
  config:
    enabled: true
    maxBytes: 65536
```

`constraintsPath` 可指定其他约束文件；不填时读 `$DSH_HOME/AGENTS.md`。

## 说明

- 只读取约束文件，不改写；文件不存在或读取失败时静默跳过。
- 子代理会话不重复注入提醒。
- 置顶管理不改任何会话，不影响“插件”“更多”两个固定入口。
- 会话删除不可撤销，无回收站；运行中的工作会先被停止。

## 测试

`node --test test.mjs`（纯 Node 可跑，宿主依赖用 module hook 打桩）。
