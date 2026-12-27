# dsh-ux-boost（体验优化）

一个 DSH 插件包（Host / Client 各一个入口文件 + `harnessmm/` 子目录，并入 HarnessMM 核心）：

- `index.js` — Host：全局约束提醒 + 侧栏置顶 + 设置路由 + Skill 路由 + 大输出瘦身 + HarnessMM 挂载
- `client.js` — Web 客户端：设置页 + 置顶策略 + 设置页折叠 + 模型渠道合并
- `package.json`、`cordis.patch.yml`、`locale/zh.json`、`locale/en.json`、`icon.svg`、`README.md`、`test.mjs`

## 功能

1. **全局约束提醒**：每条消息自动附上 `$DSH_HOME/AGENTS.md`（默认 `~/.dsh/AGENTS.md`）的最新内容；主会话与子代理对话都适用（子代理首条任务以 `agent-message` 送达时也会注入）；DSH 已内置注入时自动跳过；约束随时改，下一条消息就生效。
2. **侧栏置顶管理**：左侧栏“更多”菜单里固定或取消入口；首次启用时取消除“插件”与“更多”外的全部置顶；之后手动置顶/取消置顶会被记住，重启保持。
3. **设置页折叠**：在“设置 → 体验优化”勾选要折叠的设置项（含“体验优化”自己），列表随已安装插件动态更新并按名字排序，收进侧栏底部“折叠项（N）”可展开。
4. **模型渠道合并**：模型选择菜单里同名/相似名模型合并成一行，第一级只显示模型名称；鼠标悬停展开渠道面板（不显示 DeepSeek 账号），渠道标签用渠道显示名（如 `CodeArts`）而不是数字后缀，点击即可切换模型。
5. **答案先行 / 精简输出**（可选，默认 `off`）：设置 → 体验优化 → 「答案先行 / 精简输出档位」四档：`off` / `concise`（原规则）/ `caveman` / `ultracave`。在每条消息的约束提醒末尾追加对应规则（caveman / ultracave 按 Say less 要点：先答后因、一句一个意思、≤20 词；not/never/no/only 不能省，数字和单位要准，代码/命令/路径/报错逐字原样，不寒暄不预告，安全/不可逆/用户困惑时说完整句；不改用户的 prompt）；不改 `~/.dsh/AGENTS.md`，已写同一段规则时不重复追加。状态在 `$DSH_HOME/storages/dsh-ux-boost/settings.json` 的 `answerFirstStyle` 字段（`/api/dsh-ux-boost/settings` 读写；旧布尔 `answerFirst` true→concise、false→off 兼容）。
6. **Skill 路由**：设置 → 体验优化 → 「Skill 路由」三档：关闭 / 仅提醒（默认）/ 自动加载（可设 1–99 个，或不限制）。从 DSH skill 注册表建轻量索引（名称、用途、whenToUse、触发词、来源、路径，不含正文），按消息确定性匹配（明确 skill 名 > 触发词/描述词重合）；仅提醒 = 强匹配时在消息后追加「Skill 路由 · 建议」，自动加载 = 高置信度时注入 skill 内容、同一份可见上下文只注入一次、被压掉后下一轮重新评估；显式搜索用 `skill_find` 工具。状态在 `settings.json` 的 `skillRouter`（off|suggest|auto）与 `skillRouterMax`（1–99；0=不限制）。
7. **大输出瘦身**（可选，默认关闭）：设置 → 体验优化 → 开关与阈值（`contextSlim` / `contextSlimMaxBytes`，默认 32768）。用 `tools/post-execute` 拦单个工具结果：超过阈值时原文按内容 sha 存到 `$DSH_HOME/storages/dsh-ux-boost/context-store/`，返回给模型的结果换成前 40 行摘要 + 文件路径 + 用 `ctx_search` 搜全文的提示。只读工具 `ctx_search` 用 `node:sqlite` FTS5 搜已存内容；`ctx.systemPrompt.section()` 告诉模型何时调用；注册用 `ctx.effect` 返回 cleanup。只做上述三步，不做 sandbox / Code Mode / 压缩恢复。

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
- 主会话与子代理对话都适用；约束已在上下文中时自动跳过。
- 置顶管理不改任何会话，不影响“插件”“更多”两个固定入口。
- 大输出瘦身关闭时不做任何拦截；context-store 的原文文件按内容 sha256 命名，只保存在本机。

## 测试

`node --test test.mjs`（纯 Node 可跑，宿主依赖用 module hook 打桩）。


## HarnessMM（已并入，适配 DSH 0.3.0-rc.2）

来自 [DSH-Extensions-list/dsh-harnessmm](https://github.com/DSH-Extensions-list/dsh-harnessmm) 0.1.7（Apache-2.0），上游作者是 [YuhuaJiang2002/HarnessMM](https://github.com/YuhuaJiang2002/HarnessMM)。核心逻辑原样保留：

- **受守卫的工具决策复用（GDR/CCS）**：模型在工具调用前写出一份 `<CHISEL_PLAN>` 动作库（候选 A-H，带字面守卫条件和必需收据字段）；root 工具执行后，只要收据满足守卫，适配层就按顺序把后续候选作为原生 tool-call 发出去，跳过中间的模型往返。每次替换都留替换证书，失败/歧义/证据不足时回退到原模型推理。
- **受保护的递归自我改进（RSI）**：`harnessmm_improve` 后台训练/验证/冻结/成对测试，只有质量不退化且实测 token 更少才部署；`harnessmm_status` / `harnessmm_cancel` 查看与取消。
- 工具与提示注册：`harnessmm:graph` 提示段、`harnessmm_status`/`harnessmm_improve`/`harnessmm_cancel` 三个工具、llm/stream、tools/*、agent/* 等 7 个原生 hook。
- 配置（`cordis.patch.yml` 的 `harnessmm` 节点或环境变量）：`enabled`（默认 true）、`autoImprove`、`maximumCandidates`、`maximumFastSteps`、`dataDirectory` 等，默认值来自上游。
- 本仓库若只要原来的体验优化功能，可设 `harnessmm.enabled: false`。

适配点（相对上游 0.2.x 版本）：提示词获取工具 schema 改用 rc.2 的 `systemPrompt.section` text(context) → `context.toolStep.declarations` + `projectToolSchema`（rc.2 已无 `ctx.tools.schemas()`）；其余 hook 签名保持一致。RSI 的 Python 侧也已并入（`harnessmm/python/dsh_harnessmm_rsi`、`harnessmm/vendor/harnessmm` 的最小子集、`harnessmm/corpora/synthetic-python-v1.json`）：`python -m dsh_harnessmm_rsi doctor` 通过，5 个锁定文件哈希与 upstream-lock 一致。真正运行 `harnessmm_improve` 训练还需要独立的 `harnessmm-training` SDK profile 与 DSH SDK 源码，当前 profile 未配置；`harnessmm_status`/`harnessmm_cancel` 始终可用。

许可：`harnessmm/LICENSE`（Apache-2.0），`harnessmm/vendor/` 来自上游原样文件。


## 更新记录

见 [CHANGELOG.md](CHANGELOG.md)。
