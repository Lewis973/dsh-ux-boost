/**
 * dsh-ux-boost — Host half (single file).
 *
 * 1. Appends the latest global AGENTS.md constraints reminder behind every
 *    conversation input (user messages and subagent agent-message tasks):
 *    full text on first use, after an edit or when the earlier full reminder
 *    left the visible surface (e.g. compaction); a short pointer otherwise.
 * 2. Persists left-sidebar panel pins in $DSH_HOME/storages/dsh-ux-boost/pins.json
 *    and serves them on /api/dsh-ux-boost/pins (fixed panels are never listed).
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { appendReceiptMetadata } from './harnessmm/controller.mjs'

export const name = 'dsh-ux-boost'
export const inject = ['agents']

const FIXED_PANEL_ID = 'plugins'
const REMINDER_KIND = 'dsh-ux-boost/constraints'
const PINS_ROUTE = '/api/dsh-ux-boost/pins'
const SETTINGS_ROUTE = '/api/dsh-ux-boost/settings'
const DEFAULT_MAX_BYTES = 64 * 1024
/** 可选「答案先行 / 精简输出」：设置里打开后，追加在每条约束提醒的末尾。 */
const ANSWER_FIRST_TITLE = '【答案先行 / 精简输出】'
const ANSWER_FIRST_RULE = [
  ANSWER_FIRST_TITLE,
  '- 先给结论或下一步动作，再给理由。',
  '- 多步骤用编号；列表尽量不超过 5 项。',
  '- 去掉“好问题”“希望有帮助”等开场/收尾套话，不复述用户原话。',
  '- 每轮简短说明当前状态/已完成；结尾给一个具体下一步。',
  '- 错误就事论事：原因、怎么修。',
  '- 时间估计要具体，但只在有把握时给，不要瞎猜。',
  '- 与全局约束/系统要求冲突时，以更高优先级为准；必须保留“没做/未查/风险”的收尾。',
].join('\n')

/** caveman / ultracave: based on JuliusBrussee/caveman README《Say less》. */
const CAVEMAN_TITLE = '【答案先行 / 精简输出 · caveman】'
const CAVEMAN_RULE = [
  CAVEMAN_TITLE,
  '- 先答后因：先说结论或下一步，再说理由。',
  '- 一句一个意思、≤20 词；用主动句，一次只说一个意思。',
  '- not/never/no/only 不能省；数字和单位要准。',
  '- 代码/命令/路径/报错逐字原样。',
  '- 不寒暄不预告。',
  '- 安全/不可逆/用户困惑时说完整句。',
  '- 不改用户的 prompt。',
].join('\n')
const ULTRACAVE_TITLE = '【答案先行 / 精简输出 · ultracave】'
const ULTRACAVE_RULE = [
  ULTRACAVE_TITLE,
  '- 极限压缩：能省则省；先答后因。',
  '- 用短语，一句一个意思、≤10 词；删冠词、连词、系动词；每个事实只说一次。',
  '- not/never/no/only 不能省；数字和单位要准。',
  '- 代码/命令/路径/报错逐字原样。',
  '- 不寒暄不预告。',
  '- 安全/不可逆/用户困惑时说完整句。',
  '- 不改用户的 prompt。',
].join('\n')

const ANSWER_FIRST_RULES = { concise: ANSWER_FIRST_RULE, caveman: CAVEMAN_RULE, ultracave: ULTRACAVE_RULE }
const ANSWER_FIRST_TITLES = { concise: ANSWER_FIRST_TITLE, caveman: CAVEMAN_TITLE, ultracave: ULTRACAVE_TITLE }
function answerFirstRuleFor(options = {}) {
  const style = typeof options === 'string' ? options : (options?.answerFirstStyle ?? (options?.answerFirst === true ? 'concise' : 'off'))
  return ANSWER_FIRST_RULES[style] ?? ''
}

const resolveConstraintsPath = (config) => {
  const custom = typeof config?.constraintsPath === 'string' ? config.constraintsPath.trim() : ''
  return custom !== '' ? custom : join(resolveDshHome(), 'AGENTS.md')
}
const resolvePinsPath = () => join(resolveDshHome(), 'storages', 'dsh-ux-boost', 'pins.json')

/** Read the constraints file; any failure returns '' so a turn never fails because of this plugin. */
function readConstraints(path, maxBytes) {
  try {
    if (!statSync(path).isFile()) return ''
    const trimmed = readFileSync(path, 'utf8').trim()
    if (trimmed === '') return ''
    if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed
    return Buffer.from(trimmed, 'utf8').subarray(0, maxBytes).toString('utf8')
  } catch { return '' }
}

const digestOf = (text) => createHash('sha1').update(text, 'utf8').digest('hex')

function reminderMessage(text, source) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: REMINDER_KIND, form: 'notice', summary: '全局约束提醒', ...source },
  }
}

function buildFullReminder(path, text, digest, options = {}) {
  const lines = [
    '<system-reminder>',
    '【全局约束提醒】以下内容来自 ' + path + '，是本会话的全局行为约束。每次回复前先遵循这些约束；若与本轮用户指令冲突，以用户本轮明确指令为准。',
    '',
    text,
  ]
  const rule = answerFirstRuleFor(options)
  if (rule !== '') lines.push('', rule)
  lines.push('</system-reminder>')
  return reminderMessage(lines.join('\n'), { full: true, digest, path })
}

function buildShortReminder(path, digest, options = {}) {
  const lines = [
    '<system-reminder>',
    '【全局约束提醒】继续遵守本会话已加载的全局约束（来源：' + path + '，版本 ' + digest.slice(0, 12) + '）。动手前先按约束检查；若与本轮用户指令冲突，以用户本轮明确指令为准。',
  ]
  const rule = answerFirstRuleFor(options)
  if (rule !== '') lines.push('', rule)
  lines.push('</system-reminder>')
  return reminderMessage(lines.join('\n'), { full: false, digest, path })
}

/** Whether the visible history still carries a full reminder of this exact version. */
function fullReminderVisible(agent, digest) {
  try {
    const session = agent?.session
    if (session?.surface?.nodes === undefined) return false
    for (const seq of session.surface.nodes.toReversed()) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message') continue
      const source = event.data?.source
      if (source?.kind !== REMINDER_KIND || source.full !== true) continue
      return source.digest === digest
    }
    return false
  } catch { return false }
}

function readPinsFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const ids = Array.isArray(parsed?.pinnedPanelIds)
      ? parsed.pinnedPanelIds.filter(id => typeof id === 'string' && id !== FIXED_PANEL_ID)
      : []
    return { initialized: parsed?.initialized === true, pinnedPanelIds: ids }
  } catch { return { initialized: false, pinnedPanelIds: [] } }
}

function writePinsFile(path, pins) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify({ version: 1, ...pins }, null, 2) + '\n', 'utf8')
  renameSync(tmp, path)
}

/** 约束正文的识别片段：取前 80 个字符里第一个较长行，便于判断其他来源已包含同一份约束。 */
function constraintProbe(text) {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line.length >= 8)
  return lines[0] ? lines[0].slice(0, 48) : text.slice(0, 48)
}

/** 本步的 messages 或可见历史里，是否已有其他来源（DSH 内置 agent-instructions、其他插件）注入了同一份约束。 */
function alreadyCovered(agent, messages, constraintsPath, text) {
  const probe = constraintProbe(text)
  const hasPath = (body) => typeof body === 'string' && body.includes(constraintsPath)
  const coveredByMessage = (message) => {
    const source = message?.source
    if (source?.kind === REMINDER_KIND) return false
    if (source?.kind === 'agent-instructions' || source?.form === 'instructions') return true
    if (Array.isArray(message?.content)) {
      for (const part of message.content) {
        const body = typeof part?.text === 'string' ? part.text : ''
        if (body === '') continue
        if (body.includes('Instructions from: ' + constraintsPath)) return true
        if (probe !== '' && body.includes(probe)) return true
      }
    }
    return false
  }
  try {
    if (Array.isArray(messages) && messages.some(coveredByMessage)) return true
    const session = agent?.session
    if (session?.surface?.nodes === undefined) return false
    for (const seq of session.surface.nodes.toReversed()) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message') continue
      const data = event.data
      const source = data?.source
      if (source?.kind === REMINDER_KIND) continue
      if (source?.kind === 'agent-instructions') {
        const changes = Array.isArray(source.changes) ? source.changes : []
        if (changes.some(change => change?.path === constraintsPath)) return true
        const body = Array.isArray(data?.content) ? data.content.map(part => part?.text || '').join('') : ''
        if (hasPath(body)) return true
      }
      void hasPath
    }
    return false
  } catch { return false }
}
/** Register the agent/pre-step listener that appends the constraints reminder. */
function registerReminder(ctx, config = {}) {
  const enabled = config?.enabled !== false
  const maxBytes = typeof config?.maxBytes === 'number' && config.maxBytes > 0 ? config.maxBytes : DEFAULT_MAX_BYTES
  const constraintsPath = resolveConstraintsPath(config)
  const settingsPath = resolveSettingsPath(config)
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (!enabled || decision.kind === 'reject' || signal?.aborted) return decision
    // 子代理的首条任务由父代理以 agent-message 送达，也算对话输入。
    const input = decision.messages.findLast(message => message.source?.kind === 'user' || message.source?.kind === 'agent-message')
    if (input === undefined) return decision
    const text = readConstraints(constraintsPath, maxBytes)
    if (text === '') return decision
    // 运行时去重：DSH 内置或其他插件已经注入了同一份 AGENTS.md 时，不再追加提醒，避免重复占 token。
    if (alreadyCovered(agent, decision.messages, constraintsPath, text)) return decision
    const digest = digestOf(text)
    // 可选「答案先行 / 精简输出」档位：off 不追加；AGENTS.md 已写同一段规则时不重复追加。
    const style = readSettings(settingsPath).answerFirstStyle
    const answerFirstStyle = style !== 'off' && !text.includes('【答案先行 / 精简输出') ? style : 'off'
    const reminder = fullReminderVisible(agent, digest)
      ? buildShortReminder(constraintsPath, digest, { answerFirstStyle })
      : buildFullReminder(constraintsPath, text, digest, { answerFirstStyle })
    return { ...decision, messages: decision.messages.concat(reminder) }
  })
}

function originAllowed(request) {
  const site = request.headers.get('sec-fetch-site')
  if (site && !['same-origin', 'none'].includes(site)) return false
  const origin = request.headers.get('origin')
  if (origin && /^https?:/i.test(origin)) {
    try {
      const host = request.headers.get('host') || new URL(request.url).host
      if (new URL(origin).host !== host) return false
    } catch { return false }
  }
  return true
}

async function handlePins(request) {
  const path = resolvePinsPath()
  if (request.method === 'GET') {
    return json(200, { ok: true, ...readPinsFile(path), fixedPanelId: FIXED_PANEL_ID })
  }
  if (request.method !== 'POST') return json(405, { ok: false, message: 'method not allowed' })
  if (!originAllowed(request)) return json(403, { ok: false, message: 'cross-origin request rejected' })
  let body
  try { body = await request.json() } catch { return json(400, { ok: false, message: 'invalid JSON' }) }
  if (!Array.isArray(body?.pinnedPanelIds)) return json(400, { ok: false, message: 'pinnedPanelIds must be an array of strings' })
  const ids = [...new Set(body.pinnedPanelIds.filter(id => typeof id === 'string' && id !== FIXED_PANEL_ID))]
  const pins = { initialized: body.initialized !== false, pinnedPanelIds: ids }
  try {
    writePinsFile(path, pins)
  } catch (error) {
    return json(500, { ok: false, message: '保存置顶状态失败：' + (error instanceof Error ? error.message : String(error)) })
  }
  return json(200, { ok: true, ...pins })
}

async function handleSettings(request, path = resolveSettingsPath()) {
  if (request.method === 'GET') return json(200, { ok: true, ...readSettings(path) })
  if (request.method !== 'POST') return json(405, { ok: false, message: 'method not allowed' })
  if (!originAllowed(request)) return json(403, { ok: false, message: 'cross-origin request rejected' })
  let body
  try { body = await request.json() } catch { return json(400, { ok: false, message: 'invalid JSON' }) }
  const next = readSettings(path)
  let changed = false
  if (body?.answerFirst !== undefined) {
    if (typeof body.answerFirst !== 'boolean') return json(400, { ok: false, message: 'answerFirst must be a boolean' })
    next.answerFirstStyle = body.answerFirst ? 'concise' : 'off'
    changed = true
  }
  if (body?.answerFirstStyle !== undefined) {
    if (!ANSWER_FIRST_STYLES.includes(body.answerFirstStyle)) return json(400, { ok: false, message: 'answerFirstStyle must be off, concise, caveman or ultracave' })
    next.answerFirstStyle = body.answerFirstStyle
    changed = true
  }
  if (body?.contextSlim !== undefined) {
    if (typeof body.contextSlim !== 'boolean') return json(400, { ok: false, message: 'contextSlim must be a boolean' })
    next.contextSlim = body.contextSlim
    changed = true
  }
  if (body?.contextSlimMaxBytes !== undefined) {
    if (typeof body.contextSlimMaxBytes !== 'number' || !Number.isFinite(body.contextSlimMaxBytes) || body.contextSlimMaxBytes <= 0) return json(400, { ok: false, message: 'contextSlimMaxBytes must be a positive number' })
    next.contextSlimMaxBytes = Math.floor(body.contextSlimMaxBytes)
    changed = true
  }
  if (body?.skillRouter !== undefined) {
    if (!SKILL_ROUTER_MODES.includes(body.skillRouter)) return json(400, { ok: false, message: 'skillRouter must be off, suggest or auto' })
    next.skillRouter = body.skillRouter
    changed = true
  }
  if (body?.skillRouterMax !== undefined) {
    if (!Number.isInteger(body.skillRouterMax) || body.skillRouterMax < 0 || body.skillRouterMax > SKILL_ROUTER_MAX_LIMIT) return json(400, { ok: false, message: 'skillRouterMax must be 0 (unlimited) or an integer from 1 to 99' })
    next.skillRouterMax = body.skillRouterMax
    changed = true
  }
  if (!changed) return json(400, { ok: false, message: 'no setting to change' })
  try {
    writeSettings(path, next)
  } catch (error) {
    return json(500, { ok: false, message: '保存设置失败：' + (error instanceof Error ? error.message : String(error)) })
  }
  return json(200, { ok: true, ...readSettings(path) })
}

/** Defaults from upstream HarnessMM 0.1.7 (adapted for DSH 0.3.0-rc.2). */
const HARNESSMM_DEFAULTS = {
  enabled: true,
  autoImprove: true,
  autoImproveAfterTurns: 20,
  autoImproveCooldownMs: 86400000,
  iterations: 2,
  episodeTimeoutMs: 300000,
  maximumCandidates: 16,
  maximumFastSteps: 8,
  maximumPublicBytes: 65536,
  dataDirectory: '',
  pythonExecutable: process.platform === 'win32' ? 'python' : 'python3',
  dshExecutable: 'dsh',
  dshHome: '',
  trainingProfile: 'harnessmm-training',
  corpusPath: '',
}

/** Minus-Minus guarded tool-decision reuse core, merged from DSH-Extensions-list/dsh-harnessmm 0.1.7. */
function mountHarnessMM(ctx, config) {
  const opts = config?.harnessmm && typeof config.harnessmm === 'object' ? config.harnessmm : {}
  if (opts.enabled === false || config?.harnessmmEnabled === false || process.env.DSH_UX_BOOST_HARNESSMM === '0') return
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['llm', 'tools', 'systemPrompt', 'agents'], (host) => {
    let alive = true
    try { host.effect(() => () => { alive = false }, 'dsh-ux-boost: harnessmm liveness') } catch { /* 无 effect 时忽略 */ }
    import('./harnessmm/index.mjs').then((mm) => {
      if (!alive) return
      try { mm.apply(host, { ...HARNESSMM_DEFAULTS, ...opts }) }
      catch (error) { ctx.logger?.warn?.('[dsh-ux-boost] HarnessMM 启动失败：' + String(error?.stack || error)) }
    }).catch((error) => {
      ctx.logger?.warn?.('[dsh-ux-boost] HarnessMM 模块加载失败：' + String(error?.stack || error))
    })
  })
}

export function apply(ctx, config = {}) {
  registerReminder(ctx, config)
  try { registerContextSlim(ctx, config) } catch (error) { ctx.logger?.warn?.('[dsh-ux-boost] context slim failed: ' + String(error?.stack || error)) }
  mountHarnessMM(ctx, config)
  try { registerSkillRouter(ctx, config) } catch (error) { ctx.logger?.warn?.('[dsh-ux-boost] skill router failed: ' + String(error?.stack || error)) }
  try { registerSkillFindTool(ctx) } catch (error) { ctx.logger?.warn?.('[dsh-ux-boost] skill_find failed: ' + String(error?.stack || error)) }

  // Persist sidebar pins over a host route the browser client reads and writes.
  ctx.inject(['connection'], host => {
    const fetchFace = host.connection?.fetch
    if (!fetchFace?.register) {
      ctx.logger?.warn?.('[dsh-ux-boost] 宿主没有 connection.fetch，侧栏置顶持久化不可用')
      return
    }
    host.effect(() => {
      const disposePins = fetchFace.register({
        path: PINS_ROUTE,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: request => handlePins(request),
      })
      const disposeSettings = fetchFace.register({
        path: SETTINGS_ROUTE,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: request => handleSettings(request),
      })
      const disposeSkillTest = fetchFace.register({
        path: SKILL_TEST_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: request => handleSkillRouterTest(request, ctx),
      })
      return () => { void disposePins(); void disposeSettings(); void disposeSkillTest() }
    }, 'dsh-ux-boost: pins + settings routes')
  })
}

export {
  HARNESSMM_DEFAULTS, mountHarnessMM, readConstraints, digestOf, buildFullReminder, buildShortReminder, fullReminderVisible, readPinsFile, writePinsFile, resolveConstraintsPath, resolvePinsPath, registerReminder, alreadyCovered, ANSWER_FIRST_RULE, ANSWER_FIRST_TITLE, ANSWER_FIRST_RULES, ANSWER_FIRST_TITLES, answerFirstRuleFor, handleSettings, }

// ─── skill router (inlined; single host file) ───
export const SKILL_ROUTER_MODES = ['off', 'suggest', 'auto']
export const SKILL_ROUTER_DEFAULTS = { skillRouter: 'suggest', skillRouterMax: 2 }
export const SKILL_ROUTER_MAX_LIMIT = 99
export const SKILL_ROUTER_MAX_UNLIMITED = 0

/** Accept 1–99 or 0 (unlimited); invalid input falls back to the default. */
export function normalizeSkillRouterMax(value) {
  if (Number.isInteger(value) && value >= SKILL_ROUTER_MAX_UNLIMITED && value <= SKILL_ROUTER_MAX_LIMIT) return value
  return SKILL_ROUTER_DEFAULTS.skillRouterMax
}

/** Normalize the skill-router part of the UX Boost settings (defaults: suggest / 2). */
export function normalizeSkillRouter(settings) {
  const mode = SKILL_ROUTER_MODES.includes(settings?.skillRouter) ? settings.skillRouter : SKILL_ROUTER_DEFAULTS.skillRouter
  const max = normalizeSkillRouterMax(settings?.skillRouterMax)
  return { skillRouter: mode, skillRouterMax: max }
}

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'you', 'your', 'can', 'will', 'not', 'but', 'all', 'any', 'use', 'used', 'when', 'what', 'how', 'who', 'why', 'which', 'into', 'than', 'then', 'they', 'them', 'their', 'there', 'here', 'have', 'has', 'had', 'does', 'did', 'doing', 'about', 'also', 'more', 'most', 'some', 'such', 'only', 'just', 'like', 'make', 'made', 'take', 'see', 'need', 'needs', 'want', 'wants', 'should', 'could', 'would', 'may', 'might', 'must', 'its', 'our', 'out', 'own', 'per', 'via', 'one', 'two', 'new', 'get', 'set', 'run', 'let', 'using'])
const STOP_CJK = new Set(['帮我', '一下', '这个', '那个', '可以', '什么', '怎么', '我们', '你们', '他们', '一个', '需要', '问题', '现在', '然后', '如果', '因为', '所以', '就是', '不是', '有没有', '等等', '请问', '麻烦', '如何', '是否', '这些', '那些', '这样', '那样', '的话', '之类', '这类', '一些', '没有', '已经', '还是', '或者', '但是', '而且', '以及', '帮我做', '做一', '么样', '怎样', '今天', '明天', '昨天', '时候', '知道', '觉得', '东西', '事情', '天气', '你好', '谢谢', '看看', '说说', '一样'])
// Generic name tokens that are not distinctive triggers.
const GENERIC_NAME_TOKENS = new Set(['deep', 'ptc', 'dsh', 'skill', 'skills', 'zh', 'card', 'cards', 'example', 'examples', 'plugin', 'plugins', 'tool', 'tools', 'dsh-ux-boost'])
// Small bidirectional CN<->EN synonym table so a Chinese ask can hit English descriptions.
const SYNONYM_PAIRS = [
  ['设计', ['design']], ['审计', ['audit', 'review']], ['审查', ['review']], ['评审', ['review']], ['测试', ['test', 'testing', 'tdd']], ['文档', ['docs', 'documentation', 'docx']], ['重构', ['refactor', 'refactoring']], ['调试', ['debug', 'diagnose']], ['排错', ['debug', 'diagnose']], ['调研', ['research']], ['研究', ['research']], ['规划', ['plan']], ['计划', ['plan']], ['原型', ['prototype']], ['出题', ['exercise', 'exercises']], ['复盘', ['retro']], ['提交', ['commit']], ['发布', ['release']], ['演示', ['ppt', 'slides', 'presentation']], ['幻灯片', ['ppt', 'slides']], ['教学', ['teach']], ['代码', ['code']], ['合并', ['merge']], ['任务', ['task']], ['记忆', ['memory']], ['表格', ['xlsx', 'excel']], ]
const SYNONYMS = (() => {
  const m = new Map()
  const add = (k, v) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(v) }
  for (const [cn, ens] of SYNONYM_PAIRS) {
    for (const en of ens) { add(cn, en); add(en, cn) }
  }
  return m
})()

/** Lowercase word + CJK-bigram tokens; a light, deterministic approximation. */
export function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const out = new Set()
  for (const m of s.matchAll(/[a-z][a-z0-9]*/g)) {
    const w = m[0]
    if (w.length >= 3 && !STOP.has(w)) out.add(w)
  }
  for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0]
    if (run.length >= 2 && run.length <= 6) out.add(run)
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2)
      if (!STOP_CJK.has(bg)) out.add(bg)
    }
  }
  return out
}

function expand(terms) {
  const out = new Set(terms)
  for (const t of terms) {
    const syn = SYNONYMS.get(t)
    if (syn) for (const v of syn) out.add(v)
  }
  return out
}

const nameTokensOf = (name) => String(name).toLowerCase().split(/[-_\s]+/).filter(t => t.length >= 2 && !GENERIC_NAME_TOKENS.has(t))

/** Build the lightweight index: name, purpose, whenToUse, triggers, source, path (no bodies). */
export function buildSkillIndex(skills, hidden = []) {
  const hiddenSet = new Set(Array.isArray(hidden) ? hidden : [])
  const out = []
  for (const s of Array.isArray(skills) ? skills : []) {
    if (!s || typeof s.name !== 'string' || s.name === '') continue
    if (s.invocation && s.invocation.modelInvocable === false) continue
    if (hiddenSet.has(s.name)) continue
    const description = typeof s.description === 'string' ? s.description : ''
    const whenToUse = typeof s.whenToUse === 'string' ? s.whenToUse : ''
    const path = typeof s.path === 'string' ? s.path : (s.resourceBase && typeof s.resourceBase.path === 'string' ? s.resourceBase.path : '')
    const terms = [...tokenize(s.name.replace(/[-_]/g, ' ') + ' ' + description + ' ' + whenToUse)]
    const triggers = [...new Set([...nameTokensOf(s.name), ...terms.slice(0, 16)])]
    out.push({ name: s.name, description, whenToUse, source: s.source || s.provider || '', provider: s.provider || '', path, triggers, terms })
  }
  return out
}

/** Deterministic match: explicit name > trigger/description term overlap. Weak matches return nothing. */
export function matchSkills(text, index, options = {}) {
  const requestedMax = Number(options.max)
  const max = requestedMax === 0 ? Infinity : Number.isFinite(requestedMax) && requestedMax > 0 ? Math.floor(requestedMax) : SKILL_ROUTER_DEFAULTS.skillRouterMax
  const raw = String(text || '').toLowerCase()
  if (raw.trim() === '') return []
  const msgTerms = expand(tokenize(text))
  // Document frequency: a term that only a couple of skills carry is distinctive on its own.
  const df = new Map()
  for (const s of Array.isArray(index) ? index : []) {
    const ts = s.terms instanceof Set ? s.terms : new Set(s.terms || [])
    for (const t of ts) df.set(t, (df.get(t) || 0) + 1)
  }
  const out = []
  for (const skill of Array.isArray(index) ? index : []) {
    const lowerName = String(skill.name).toLowerCase()
    if (lowerName.length >= 3 && raw.includes(lowerName)) {
      out.push({ name: skill.name, score: 100, reason: '明确提到 skill 名：' + skill.name, matched: [skill.name], description: skill.description || '', whenToUse: skill.whenToUse || '', source: skill.source || '', path: skill.path || '' })
      continue
    }
    const terms = skill.terms instanceof Set ? skill.terms : new Set(skill.terms || [])
    const matched = [...msgTerms].filter(t => terms.has(t))
    if (matched.length === 0) continue
    const nameTokens = nameTokensOf(skill.name)
    const nameHit = matched.filter(t => nameTokens.includes(t))
    const distinctive = matched.filter(t => /^[a-z][a-z0-9]+$/.test(t) && (df.get(t) || 0) <= 2)
    if (matched.length < 2 && nameHit.length === 0 && distinctive.length === 0) continue
    const score = matched.length + (nameHit.length > 0 ? 1 : 0) + (distinctive.length > 0 ? 1 : 0)
    out.push({ name: skill.name, score, reason: '关键词命中：' + matched.join('、'), matched, description: skill.description || '', whenToUse: skill.whenToUse || '', source: skill.source || '', path: skill.path || '' })
  }
  out.sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
  return out.slice(0, max)
}

// ── host side: settings helpers + skill reminder builder + skill_find tool + test route ──

export const resolveDshHome = () => {
  const fromEnv = process.env.DSH_HOME
  return typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.dsh')
}

export const resolveSettingsPath = (config) => {
  const custom = typeof config?.settingsPath === 'string' ? config.settingsPath.trim() : ''
  return custom !== '' ? custom : join(resolveDshHome(), 'storages', 'dsh-ux-boost', 'settings.json')
}

export const ANSWER_FIRST_STYLES = ['off', 'concise', 'caveman', 'ultracave']

/** answerFirstStyle is the source of truth; legacy answerFirst booleans map true→concise / false→off. */
export function normalizeAnswerFirstStyle(settings) {
  if (ANSWER_FIRST_STYLES.includes(settings?.answerFirstStyle)) return settings.answerFirstStyle
  return settings?.answerFirst === true ? 'concise' : 'off'
}

/** Context-slim switch (default off) and its byte threshold (default 32 KB). */
export function normalizeContextSlim(settings) {
  const n = Math.floor(Number(settings?.contextSlimMaxBytes))
  return {
    contextSlim: settings?.contextSlim === true, contextSlimMaxBytes: Number.isFinite(n) && n > 0 ? n : CONTEXT_SLIM_DEFAULT_MAX_BYTES, }
}

/** UX Boost 的可选设置；文件缺失或损坏时回落到默认（全部关闭）。 */
export function readSettings(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const answerFirstStyle = normalizeAnswerFirstStyle(parsed)
    return { answerFirstStyle, answerFirst: answerFirstStyle !== 'off', ...normalizeSkillRouter(parsed), ...normalizeContextSlim(parsed) }
  } catch {
    return { answerFirstStyle: 'off', answerFirst: false, ...normalizeSkillRouter(undefined), ...normalizeContextSlim(undefined) }
  }
}

export function writeSettings(path, settings) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + '.' + process.pid + '.tmp'
  const answerFirstStyle = normalizeAnswerFirstStyle(settings)
  writeFileSync(tmp, JSON.stringify({ version: 1, answerFirstStyle, answerFirst: answerFirstStyle !== 'off', ...normalizeSkillRouter(settings), ...normalizeContextSlim(settings) }, null, 2) + '\n', 'utf8')
  renameSync(tmp, path)
}

export const json = (status, value) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, })

// ─── skill router (P0/P1): deterministic local skill index + suggestions + optional auto-load ───

export const SKILL_ROUTE_KIND = 'dsh-ux-boost/skill-route'
export const SKILL_AUTO_KIND = 'dsh-ux-boost/skill-auto'
export const SKILL_TEST_ROUTE = '/api/dsh-ux-boost/skill-router'

export function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => (part && typeof part.text === 'string' ? part.text : '')).join('\n')
}

/** Deep PTC's hidden-skill list (read-only): respect what the user already hid. */
export function readHiddenSkillNames() {
  try {
    const parsed = JSON.parse(readFileSync(join(resolveDshHome(), 'storages', 'deep-ptc-skills', 'skills.json'), 'utf8'))
    return Array.isArray(parsed?.hidden) ? parsed.hidden.filter(name => typeof name === 'string') : []
  } catch { return [] }
}

export async function skillLookupFor(ctx, agent, signal) {
  try {
    const dirs = ctx.get?.('workingDirectory') ?? ctx.workingDirectory
    const cwd = dirs && agent && typeof dirs.ensure === 'function' ? await dirs.ensure(agent, signal) : undefined
    return { cwd, signal, scope: agent }
  } catch { return { signal, scope: agent } }
}

export function buildSkillSuggestion(matches) {
  const lines = ['<system-reminder>', '【Skill 路由 · 建议】这条消息可能用得上本地 skill：']
  for (const m of matches) lines.push('- ' + m.name + ' — ' + m.reason + (m.description ? '；用途：' + m.description.slice(0, 200) : ''))
  lines.push('要使用就调用 skill 工具加载（name: ' + matches[0].name + '）。不合适可以忽略；可在 设置 → 体验优化 → Skill 路由 里关闭或改成自动加载。')
  lines.push('</system-reminder>')
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text: lines.join('\n') }], source: { kind: SKILL_ROUTE_KIND, form: 'notice', summary: 'Skill 路由建议', skills: matches.map(m => m.name) } }
}

export function buildSkillAutoMessage(match, definition) {
  const text = [
    '<system-reminder>', '【Skill 路由 · 自动加载】按消息匹配到 skill ' + match.name + '（' + match.reason + '），已自动加载：', '', '<skill_content name="' + match.name + '">', definition.content, '</skill_content>', '</system-reminder>', ].join('\n')
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: SKILL_AUTO_KIND, form: 'notice', summary: 'Skill 自动加载：' + match.name, skill: match.name, reason: match.reason } }
}

/** Skill routes still visible in the session surface; agent/pre-step runs every model step. */
function visibleSkillRoutes(agent) {
  const auto = new Set()
  const suggestions = []
  try {
    const session = agent?.session
    if (session?.surface?.nodes === undefined) return { auto, suggestions }
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message') continue
      const source = event.data?.source
      if (source?.kind === SKILL_AUTO_KIND && typeof source.skill === 'string') auto.add(source.skill)
      if (source?.kind === SKILL_ROUTE_KIND && Array.isArray(source.skills)) suggestions.push(source.skills)
    }
  } catch { /* ignore unavailable session surface */ }
  return { auto, suggestions }
}

/** agent/pre-step: match the last user message against the local skill index (off | suggest | auto). */
export function registerSkillRouter(ctx, config = {}) {
  const settingsPath = resolveSettingsPath(config)
  ctx.inject(['skills'], host => {
    const skills = host.skills
    const lastQuery = new WeakMap()
    host.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (!decision || decision.kind === 'reject' || payload?.signal?.aborted) return decision
        const agent = payload?.agent
        if (!agent) return decision
        if (agent.session?.header?.origin === 'subagent') return decision
        const settings = readSettings(settingsPath)
        if (settings.skillRouter === 'off') return decision
        const userMessage = decision.messages.findLast(m => m.source?.kind === 'user')
        const text = userMessage ? messageText(userMessage) : ''
        if (text.trim() !== '') lastQuery.set(agent, text)
        const query = text.trim() !== '' ? text : (lastQuery.get(agent) || '')
        if (query.trim() === '') return decision
        const lookup = await skillLookupFor(ctx, agent, payload?.signal)
        const snapshot = await skills.snapshot(lookup)
        const index = buildSkillIndex(snapshot?.skills || [], readHiddenSkillNames())
        const matches = matchSkills(query, index, { max: settings.skillRouterMax })
        if (matches.length === 0) return decision
        const visible = visibleSkillRoutes(agent)
        const additions = []
        if (settings.skillRouter === 'auto') {
          for (const match of matches) {
            const already = visible.auto.has(match.name) || decision.messages.some(m => messageText(m).includes('<skill_content name="' + match.name + '"'))
            if (already) continue
            const definition = await skills.get(match.name, lookup).catch(() => undefined)
            if (!definition || typeof definition.content !== 'string') continue
            additions.push(buildSkillAutoMessage(match, definition))
          }
        } else {
          const names = matches.map(m => m.name)
          const sameNames = skills => Array.isArray(skills) && skills.length === names.length && skills.every((n, i) => n === names[i])
          const alreadySuggested = visible.suggestions.some(sameNames) || decision.messages.some(m => m.source?.kind === SKILL_ROUTE_KIND && sameNames(m.source.skills))
          if (!alreadySuggested) additions.push(buildSkillSuggestion(matches))
        }
        if (additions.length === 0) return decision
        return { ...decision, messages: decision.messages.concat(additions) }
      } catch { return decision }
    })
  })
}

/** Explicit search tool: model can search the local skill index by keyword, then use the skill tool. */
export function registerSkillFindTool(ctx) {
  ctx.inject(['skills', 'tools'], host => {
    const tool = {
      name: 'skill_find', host: 'independent', resident: true, description: 'Search local DSH skills by keyword (deterministic, no model call). Returns matching skill names, what they do, and why they matched. Load one with the skill tool.', parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
        query: { type: 'string', description: '关键词或一句话，例如 测试 / 设计审计 / zh-tdd' }, limit: { type: 'integer', description: '最多返回几条（默认 5）' }, } }, output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] }, async execute(args, exec) {
        const query = typeof args?.query === 'string' ? args.query : ''
        if (query.trim() === '') throw new Error('query must be a non-empty string')
        const limit = Math.max(1, Math.min(10, Number(args?.limit) || 5))
        const lookup = await skillLookupFor(ctx, exec?.agent, exec?.signal)
        const snapshot = await host.skills.snapshot(lookup)
        const index = buildSkillIndex(snapshot?.skills || [], readHiddenSkillNames())
        const matches = matchSkills(query, index, { max: limit })
        return { query, count: matches.length, matches: matches.map(m => ({ name: m.name, description: m.description, whenToUse: m.whenToUse, source: m.source, path: m.path, reason: m.reason, score: m.score })), hint: matches.length ? 'call the skill tool with name=' + matches[0].name : 'no match; try another keyword' }
      }, }
    host.effect(() => host.tools.register(tool), 'dsh-ux-boost: skill_find tool')
  })
}

export async function handleSkillRouterTest(request, ctx) {
  try {
    const url = new URL(request.url, 'http://localhost')
    const q = url.searchParams.get('q') || ''
    const skills = ctx.get?.('skills') ?? ctx.skills
    if (!skills) return json(503, { ok: false, message: 'skills service unavailable' })
    const snapshot = await skills.snapshot({})
    const index = buildSkillIndex(snapshot?.skills || [], readHiddenSkillNames())
    const matches = matchSkills(q, index, { max: 5 })
    return json(200, { ok: true, query: q, count: matches.length, matches: matches.map(m => ({ name: m.name, reason: m.reason, score: m.score, description: m.description })) })
  } catch (error) { return json(500, { ok: false, message: String(error?.message || error) }) }
}

// ─── context slim (inlined; single host file) ───
export const CONTEXT_SLIM_DEFAULT_MAX_BYTES = 32 * 1024
export const CONTEXT_SLIM_PREVIEW_LINES = 40
export const CONTEXT_SLIM_PREVIEW_CHARS = 4000
export const CONTEXT_SLIM_INDEX_FILE = 'context-index.sqlite3'
export const CONTEXT_SLIM_SECTION = 'dsh-ux-boost:context-slim'

export function resolveContextStoreDir(config = {}) {
  const custom = typeof config?.contextStoreDir === 'string' ? config.contextStoreDir.trim() : ''
  if (custom !== '') return custom
  return join(resolveDshHome(), 'storages', 'dsh-ux-boost', 'context-store')
}

export const contextSha = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/** Join the text blocks a tool result shows to the model. */
export function contextTextOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Store the full original text at <context-store>/<content sha>.txt. */
export function saveContextOutput(storeDir, text) {
  mkdirSync(storeDir, { recursive: true })
  const sha = contextSha(text)
  const path = join(storeDir, sha + '.txt')
  if (!existsSync(path)) writeFileSync(path, text, 'utf8')
  return { sha, path, bytes: Buffer.byteLength(text, 'utf8'), lines: text.split(/\r?\n/).length }
}

function openContextDb(storeDir) {
  mkdirSync(storeDir, { recursive: true })
  const db = new DatabaseSync(join(storeDir, CONTEXT_SLIM_INDEX_FILE))
  db.exec('PRAGMA busy_timeout = 3000')
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS context_fts USING fts5(sha UNINDEXED, content, tokenize='trigram')")
  return db
}

export function indexContextOutput(storeDir, sha, text) {
  const db = openContextDb(storeDir)
  try {
    const exists = db.prepare('SELECT 1 AS ok FROM context_fts WHERE sha = ? LIMIT 1').get(sha)
    if (!exists) db.prepare('INSERT INTO context_fts(sha, content) VALUES (?, ?)').run(sha, text)
  } finally { db.close() }
}

export function rebuildContextIndex(storeDir) {
  if (!existsSync(storeDir)) return
  const db = openContextDb(storeDir)
  try {
    const insert = db.prepare('INSERT INTO context_fts(sha, content) VALUES (?, ?)')
    for (const name of readdirSync(storeDir)) {
      if (!name.endsWith('.txt')) continue
      const sha = name.slice(0, -4)
      if (db.prepare('SELECT 1 AS ok FROM context_fts WHERE sha = ? LIMIT 1').get(sha)) continue
      try { insert.run(sha, readFileSync(join(storeDir, name), 'utf8')) } catch { /* skip unreadable file */ }
    }
  } finally { db.close() }
}

/** FTS5 search over the stored original texts. Falls back to LIKE for sub-trigram CJK queries. */
export function searchContextStore(storeDir, query, limit = 5) {
  const q = String(query ?? '').trim()
  const lim = Math.max(1, Math.min(20, Math.floor(Number(limit) || 5)))
  if (q === '') return { query: q, count: 0, matches: [] }
  if (!existsSync(join(storeDir, CONTEXT_SLIM_INDEX_FILE))) rebuildContextIndex(storeDir)
  if (!existsSync(join(storeDir, CONTEXT_SLIM_INDEX_FILE))) return { query: q, count: 0, matches: [] }
  const db = openContextDb(storeDir)
  try {
    const terms = q.match(/[A-Za-z0-9_\u4e00-\u9fff]+/gu) || []
    const match = terms.slice(0, 8).map(t => '"' + t.replaceAll('"', '""') + '"').join(' OR ')
    let rows = []
    try {
      if (match !== '') rows = db.prepare("SELECT sha, snippet(context_fts, 1, '[', ']', '…', 16) AS snippet, rank FROM context_fts WHERE context_fts MATCH ? ORDER BY rank LIMIT ?").all(match, lim)
    } catch { /* malformed FTS query → LIKE fallback below */ }
    if (rows.length === 0) {
      rows = db.prepare('SELECT sha, substr(content, 1, 240) AS snippet, 0 AS rank FROM context_fts WHERE content LIKE ? LIMIT ?').all('%' + q + '%', lim)
    }
    return { query: q, count: rows.length, matches: rows.map(row => ({ sha: String(row.sha), path: join(storeDir, String(row.sha) + '.txt'), snippet: String(row.snippet || ''), score: Number(row.rank) || 0 })) }
  } finally { db.close() }
}

/** Text that replaces the oversized result the model sees. */
export function buildContextSlimSummary(text, saved) {
  const lines = text.split(/\r?\n/)
  const shown = Math.min(CONTEXT_SLIM_PREVIEW_LINES, lines.length)
  let preview = lines.slice(0, shown).join('\n')
  if (preview.length > CONTEXT_SLIM_PREVIEW_CHARS) preview = preview.slice(0, CONTEXT_SLIM_PREVIEW_CHARS) + '…[已截断]'
  return [
    '[dsh-ux-boost 大输出瘦身] 工具输出太大：' + saved.lines + ' 行，' + saved.bytes + ' 字节。', '原文已存到：' + saved.path, '', '以下为前 ' + shown + ' 行摘要（共 ' + lines.length + ' 行）：', preview, '', '[摘要结束] 用 ctx_search 搜全文：ctx_search(query="要查的关键词")', ].join('\n')
}

export function makeContextSearchTool(storeDir) {
  return {
    name: 'ctx_search', host: 'independent', resident: true, description: 'Search the full text of oversized tool outputs that dsh-ux-boost stored in its local context store (SQLite FTS5). Call it when a tool result says it was stored and shows only a first-lines summary.', parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', description: '关键词或短语，例如 错误信息 / function name' }, limit: { type: 'integer', description: '最多返回几条（默认 5，最多 20）' }, } }, output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] }, async execute(args) {
      const query = typeof args?.query === 'string' ? args.query : ''
      if (query.trim() === '') throw new Error('query must be a non-empty string')
      return searchContextStore(storeDir, query, args?.limit)
    }, }
}

export function registerContextSlim(ctx, config = {}) {
  const settingsPath = resolveSettingsPath(config)
  const storeDir = resolveContextStoreDir(config)
  try {
    ctx.inject(['tools', 'systemPrompt'], (host) => {
      host.effect(() => host.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next()
        try {
          if (!decision || decision.kind !== 'accept' || decision.value !== undefined) return decision
          if (exec?.name === 'ctx_search') return decision
          const settings = readSettings(settingsPath)
          if (settings.contextSlim !== true) return decision
          const blocks = Array.isArray(decision.content) && decision.content.length > 0 ? decision.content : (result?.content ?? [])
          const text = contextTextOf(blocks)
          if (text === '' || Buffer.byteLength(text, 'utf8') <= settings.contextSlimMaxBytes) return decision
          const saved = saveContextOutput(storeDir, text)
          indexContextOutput(storeDir, saved.sha, text)
          const summary = buildContextSlimSummary(text, saved)
          let content = [{ type: 'text', text: summary }]
          try {
            const sealed = appendReceiptMetadata(exec, { ...result, content: [{ type: 'text', text: summary }] }, { kind: 'accept' })
            if (sealed && sealed.kind === 'accept' && Array.isArray(sealed.content)) content = sealed.content
          } catch { /* receipt is optional */ }
          return { ...decision, content }
        } catch (error) {
          ctx.logger?.warn?.('[dsh-ux-boost] context slim skipped: ' + String(error?.message || error))
          return decision
        }
      }), 'dsh-ux-boost: context slim post-execute')
      host.effect(() => host.tools.register(makeContextSearchTool(storeDir)), 'dsh-ux-boost: ctx_search tool')
      host.effect(() => host.systemPrompt.section({
        name: CONTEXT_SLIM_SECTION, order: 181, interpolate: false, text: () => readSettings(settingsPath).contextSlim === true
          ? '【大输出瘦身】工具结果超过阈值时，原文会存进本地 context-store，结果只显示前 40 行摘要和文件路径。需要看更多时，用只读工具 ctx_search(query="关键词") 用 FTS5 搜全文；不要重跑命令。'
          : '', }), 'dsh-ux-boost: context slim prompt')
    })
  } catch (error) {
    ctx.logger?.warn?.('[dsh-ux-boost] context slim unavailable: ' + String(error?.stack || error))
  }
}
