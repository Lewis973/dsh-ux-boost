# 更新记录

- **1.2.10**：修复 Skill 路由在每个 model step 重复自动加载同一 skill 的问题：按 session 可见历史（surface）去重 auto 与 suggest，compaction 后仍可按上次查询重载；不再把同一份 skill 正文重复注入上下文。
- **1.2.9**：全局约束提醒覆盖所有对话（主会话与子代理）：移除 origin=subagent 跳过，子代理首条 agent-message 任务也收到完整 AGENTS.md（含必须使用中文的语言条款），后续用简短提醒；去重与纯 tool 步跳过不变。
- **1.2.8**：Skill 路由「自动加载最多」从 1–2 放宽为可填 1–99 或「不限制」（0=命中多少加载多少）；去掉 matchSkills 的 3 条隐藏上限，自动加载按设置的数量或全部命中；设置页改为数字输入 + 不限制复选框，默认仍 2、旧值 1/2 兼容。
- **1.2.7**：按 dsh-plugin-devkit ui-design 规范重写「体验优化」设置页（去 `@deepseek-ai/dsh-client-ui-primitives` 直接依赖，改用宿主 token 与语义控件；按任务分组；加载/保存/失败/重试状态与 aria-live；focus-visible、reduced-motion、375–1280 断点）；删重复的 features / usage 文案；`skill-router.mjs` 与 `context-slim.mjs` 并回 `index.js`（单一 host 入口），package files / inject 同步清理。
- **1.2.6**：移除与 dsh-session-tidy-recovery 重叠的会话删除整块功能（client.js 的菜单与确认框、index.js 的宿主服务与 /api RPC、相关测试和文案）；新增「大输出瘦身」（tools/post-execute 超阈值原文按内容 sha 存 context-store，前 40 行摘要 + 文件路径，新增只读 ctx_search 用 node:sqlite FTS5 搜全文；设置 contextSlim / contextSlimMaxBytes，默认关闭）；「答案先行 / 精简输出」升级为 answerFirstStyle 四档 off / concise / caveman / ultracave（旧布尔 answerFirst true→concise、false→off 兼容）；更新 README 与 package files。
- **1.2.5**：精简（无行为变化）：skill 路由的 host 代码/工具（常量、建议与自动加载消息、registerSkillRouter、skill_find、测试路由）从 index.js 合并到 skill-router.mjs，settings/json 小工具随之同 ；去重同义词表与停用词；README 把「功能」与「功能与入口」合成一套清单（更新记录指向 CHANGELOG.md）；locale 描述缩短。
- **1.2.4**：补齐 `CHANGELOG.md` 与 `package.json` 的 `scripts.test`（`node --test test.mjs harnessmm-core.test.mjs harnessmm-adapter.test.mjs harnessmm-e2e.test.mjs`）。无行为变化；`dsh-plugin-devkit` 的 `plugin_check` 通过（0 P0 / 0 P1 / 0 P2）。
- **1.2.3**：新增 Skill 路由（P0/P1）：本地 skill 索引 + 每轮确定性匹配 + 「Skill 路由」设置（关闭/仅提醒/自动加载，默认仅提醒，可调 1–2 个）+ `skill_find` 搜索工具 + 测试匹配入口；高置信度自动加载、上下文压缩后重新评估；不改现有功能。
- **1.2.2**：新增可选开关「答案先行 / 精简输出」（设置 → 体验优化，默认关闭）：开启后在每条消息的全局约束提醒末尾追加一段简短中文规则；不改 AGENTS.md，不重复注入已有内容。
- **1.2.1**：修复「打开设置时默认打开」失效：拨动折叠开关/展开折叠组不再清空已选默认项；每次重新打开设置都按当前对话框重新定位，分区未就绪时等待、点完校验 `aria-current` 并有限重试。
