// dsh-ux-boost — skill router: a small deterministic local skill index + matcher.
//
// Built from DSH's own skill registry snapshot (ctx.skills.snapshot) — no extra dependency,
// no semantic model. Pure helpers only so `node --test` can exercise them directly.

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const SKILL_ROUTER_MODES = ['off', 'suggest', 'auto']
export const SKILL_ROUTER_DEFAULTS = { skillRouter: 'suggest', skillRouterMax: 2 }

/** Normalize the skill-router part of the UX Boost settings (defaults: suggest / 2). */
export function normalizeSkillRouter(settings) {
  const mode = SKILL_ROUTER_MODES.includes(settings?.skillRouter) ? settings.skillRouter : SKILL_ROUTER_DEFAULTS.skillRouter
  const max = Number(settings?.skillRouterMax) === 1 ? 1 : SKILL_ROUTER_DEFAULTS.skillRouterMax
  return { skillRouter: mode, skillRouterMax: max }
}

const STOP = new Set(['the','and','for','with','that','this','from','are','was','you','your','can','will','not','but','all','any','use','used','when','what','how','who','why','which','into','than','then','they','them','their','there','here','have','has','had','does','did','doing','about','also','more','most','some','such','only','just','like','make','made','take','see','need','needs','want','wants','should','could','would','may','might','must','its','our','out','own','per','via','one','two','new','get','set','run','let','using'])
const STOP_CJK = new Set(['帮我','一下','这个','那个','可以','什么','怎么','我们','你们','他们','一个','需要','问题','现在','然后','如果','因为','所以','就是','不是','有没有','等等','请问','麻烦','如何','是否','这些','那些','这样','那样','的话','之类','这类','一些','没有','已经','还是','或者','但是','而且','以及','帮我做','做一','么样','怎样','今天','明天','昨天','时候','知道','觉得','东西','事情','天气','你好','谢谢','看看','说说','一样'])
// Generic name tokens that are not distinctive triggers.
const GENERIC_NAME_TOKENS = new Set(['deep','ptc','dsh','skill','skills','zh','card','cards','example','examples','plugin','plugins','tool','tools','dsh-ux-boost'])
// Small bidirectional CN<->EN synonym table so a Chinese ask can hit English descriptions.
const SYNONYM_PAIRS = [
  ['设计', ['design']],  ['审计', ['audit', 'review']],  ['审查', ['review']],  ['评审', ['review']],  ['测试', ['test', 'testing', 'tdd']],
  ['文档', ['docs', 'documentation', 'docx']],  ['重构', ['refactor', 'refactoring']],  ['调试', ['debug', 'diagnose']],
  ['排错', ['debug', 'diagnose']],  ['调研', ['research']],  ['研究', ['research']],  ['规划', ['plan']],  ['计划', ['plan']],
  ['原型', ['prototype']],  ['出题', ['exercise', 'exercises']],  ['复盘', ['retro']],  ['提交', ['commit']],
  ['发布', ['release']],  ['演示', ['ppt', 'slides', 'presentation']],  ['幻灯片', ['ppt', 'slides']],  ['教学', ['teach']],
  ['代码', ['code']],  ['合并', ['merge']],  ['任务', ['task']],  ['记忆', ['memory']],  ['表格', ['xlsx', 'excel']],
]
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
  const max = Math.min(3, Math.max(1, Number(options.max) || 2))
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
export const CONTEXT_SLIM_DEFAULT_MAX_BYTES = 32 * 1024

/** answerFirstStyle is the source of truth; legacy answerFirst booleans map true→concise / false→off. */
export function normalizeAnswerFirstStyle(settings) {
  if (ANSWER_FIRST_STYLES.includes(settings?.answerFirstStyle)) return settings.answerFirstStyle
  return settings?.answerFirst === true ? 'concise' : 'off'
}

/** Context-slim switch (default off) and its byte threshold (default 32 KB). */
export function normalizeContextSlim(settings) {
  const n = Math.floor(Number(settings?.contextSlimMaxBytes))
  return {
    contextSlim: settings?.contextSlim === true,
    contextSlimMaxBytes: Number.isFinite(n) && n > 0 ? n : CONTEXT_SLIM_DEFAULT_MAX_BYTES,
  }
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
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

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
    '<system-reminder>',
    '【Skill 路由 · 自动加载】按消息匹配到 skill ' + match.name + '（' + match.reason + '），已自动加载：',
    '',
    '<skill_content name="' + match.name + '">',
    definition.content,
    '</skill_content>',
    '</system-reminder>',
  ].join('\n')
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: SKILL_AUTO_KIND, form: 'notice', summary: 'Skill 自动加载：' + match.name, skill: match.name, reason: match.reason } }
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
        const additions = []
        if (settings.skillRouter === 'auto') {
          for (const match of matches.slice(0, settings.skillRouterMax)) {
            const already = decision.messages.some(m => messageText(m).includes('<skill_content name="' + match.name + '"'))
            if (already) continue
            const definition = await skills.get(match.name, lookup).catch(() => undefined)
            if (!definition || typeof definition.content !== 'string') continue
            additions.push(buildSkillAutoMessage(match, definition))
          }
        } else {
          const names = matches.map(m => m.name)
          const alreadySuggested = decision.messages.some(m => m.source?.kind === SKILL_ROUTE_KIND && Array.isArray(m.source.skills) && m.source.skills.length === names.length && m.source.skills.every((n, i) => n === names[i]))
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
      name: 'skill_find',
      host: 'independent',
      resident: true,
      description: 'Search local DSH skills by keyword (deterministic, no model call). Returns matching skill names, what they do, and why they matched. Load one with the skill tool.',
      parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
        query: { type: 'string', description: '关键词或一句话，例如 测试 / 设计审计 / zh-tdd' },
        limit: { type: 'integer', description: '最多返回几条（默认 5）' },
      } },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
      async execute(args, exec) {
        const query = typeof args?.query === 'string' ? args.query : ''
        if (query.trim() === '') throw new Error('query must be a non-empty string')
        const limit = Math.max(1, Math.min(10, Number(args?.limit) || 5))
        const lookup = await skillLookupFor(ctx, exec?.agent, exec?.signal)
        const snapshot = await host.skills.snapshot(lookup)
        const index = buildSkillIndex(snapshot?.skills || [], readHiddenSkillNames())
        const matches = matchSkills(query, index, { max: limit })
        return { query, count: matches.length, matches: matches.map(m => ({ name: m.name, description: m.description, whenToUse: m.whenToUse, source: m.source, path: m.path, reason: m.reason, score: m.score })), hint: matches.length ? 'call the skill tool with name=' + matches[0].name : 'no match; try another keyword' }
      },
    }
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
