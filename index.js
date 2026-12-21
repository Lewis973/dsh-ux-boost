/**
 * dsh-ux-boost — Host half (single file).
 *
 * 1. Appends the latest global AGENTS.md constraints reminder behind every
 *    human user message: full text on first use, after an edit or when the
 *    earlier full reminder left the visible surface (e.g. compaction); a short
 *    pointer otherwise.
 * 2. Persists left-sidebar panel pins in $DSH_HOME/storages/dsh-ux-boost/pins.json
 *    and serves them on /api/dsh-ux-boost/pins (fixed panels are never listed).
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  SKILL_ROUTER_MODES, ANSWER_FIRST_STYLES, resolveDshHome, resolveSettingsPath, readSettings, writeSettings, json,
  SKILL_ROUTE_KIND, SKILL_AUTO_KIND, SKILL_TEST_ROUTE, registerSkillRouter, registerSkillFindTool,
  handleSkillRouterTest, buildSkillSuggestion, buildSkillAutoMessage, readHiddenSkillNames, messageText,
} from './skill-router.mjs'
import { registerContextSlim, contextTextOf, contextSha, saveContextOutput, searchContextStore, buildContextSlimSummary, CONTEXT_SLIM_DEFAULT_MAX_BYTES, resolveContextStoreDir } from './context-slim.mjs'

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
    const input = decision.messages.findLast(message => message.source?.kind === 'user')
    if (input === undefined) return decision
    // 子代理有自己的上下文，不重复注入。
    if (agent?.session?.header?.origin === 'subagent') return decision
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
    if (body.skillRouterMax !== 1 && body.skillRouterMax !== 2) return json(400, { ok: false, message: 'skillRouterMax must be 1 or 2' })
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
  HARNESSMM_DEFAULTS, mountHarnessMM,
  readConstraints, digestOf, buildFullReminder, buildShortReminder, fullReminderVisible,
  readPinsFile, writePinsFile, resolveConstraintsPath, resolvePinsPath, registerReminder, alreadyCovered,
  ANSWER_FIRST_RULE, ANSWER_FIRST_TITLE, ANSWER_FIRST_RULES, ANSWER_FIRST_TITLES, ANSWER_FIRST_STYLES, answerFirstRuleFor, readSettings, writeSettings, resolveSettingsPath, handleSettings,
  registerContextSlim, contextTextOf, contextSha, saveContextOutput, searchContextStore, buildContextSlimSummary, CONTEXT_SLIM_DEFAULT_MAX_BYTES, resolveContextStoreDir,
  SKILL_ROUTE_KIND, SKILL_AUTO_KIND, SKILL_TEST_ROUTE, registerSkillRouter, registerSkillFindTool, handleSkillRouterTest,
  buildSkillSuggestion, buildSkillAutoMessage, readHiddenSkillNames, messageText,
}