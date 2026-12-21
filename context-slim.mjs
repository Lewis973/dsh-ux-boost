// dsh-ux-boost — 大输出瘦身 (context slim).
// Idea from mksglu/context-mode: keep oversized tool output out of context.
// Small local implementation on DSH's tools/post-execute; no npm dependency.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readSettings, resolveDshHome, resolveSettingsPath } from './skill-router.mjs'
import { appendReceiptMetadata } from './harnessmm/controller.mjs'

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
    '[dsh-ux-boost 大输出瘦身] 工具输出太大：' + saved.lines + ' 行，' + saved.bytes + ' 字节。',
    '原文已存到：' + saved.path,
    '',
    '以下为前 ' + shown + ' 行摘要（共 ' + lines.length + ' 行）：',
    preview,
    '',
    '[摘要结束] 用 ctx_search 搜全文：ctx_search(query="要查的关键词")',
  ].join('\n')
}

export function makeContextSearchTool(storeDir) {
  return {
    name: 'ctx_search',
    host: 'independent',
    resident: true,
    description: 'Search the full text of oversized tool outputs that dsh-ux-boost stored in its local context store (SQLite FTS5). Call it when a tool result says it was stored and shows only a first-lines summary.',
    parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
      query: { type: 'string', description: '关键词或短语，例如 错误信息 / function name' },
      limit: { type: 'integer', description: '最多返回几条（默认 5，最多 20）' },
    } },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
    async execute(args) {
      const query = typeof args?.query === 'string' ? args.query : ''
      if (query.trim() === '') throw new Error('query must be a non-empty string')
      return searchContextStore(storeDir, query, args?.limit)
    },
  }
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
        name: CONTEXT_SLIM_SECTION,
        order: 181,
        interpolate: false,
        text: () => readSettings(settingsPath).contextSlim === true
          ? '【大输出瘦身】工具结果超过阈值时，原文会存进本地 context-store，结果只显示前 40 行摘要和文件路径。需要看更多时，用只读工具 ctx_search(query="关键词") 用 FTS5 搜全文；不要重跑命令。'
          : '',
      }), 'dsh-ux-boost: context slim prompt')
    })
  } catch (error) {
    ctx.logger?.warn?.('[dsh-ux-boost] context slim unavailable: ' + String(error?.stack || error))
  }
}
