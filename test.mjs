import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const mod = await import('./index.js')
const sr = await import('./index.js')
const {
  readConstraints, digestOf, buildFullReminder, buildShortReminder, fullReminderVisible,
  readPinsFile, writePinsFile, registerReminder,
  ANSWER_FIRST_RULE, ANSWER_FIRST_TITLE, ANSWER_FIRST_RULES, ANSWER_FIRST_TITLES, ANSWER_FIRST_STYLES, answerFirstRuleFor, readSettings, writeSettings, handleSettings, buildSkillSuggestion, registerSkillRouter,
  registerContextSlim, contextTextOf, contextSha, saveContextOutput, searchContextStore, buildContextSlimSummary, CONTEXT_SLIM_DEFAULT_MAX_BYTES, resolveContextStoreDir,
} = mod
const dir = mkdtempSync(join(tmpdir(), 'dsh-ux-boost-'))
const DEFAULT_SETTINGS = { answerFirstStyle: 'off', answerFirst: false, skillRouter: 'suggest', skillRouterMax: 2, contextSlim: false, contextSlimMaxBytes: 32768 }


test('readConstraints reads trimmed file and tolerates missing file', () => {
  const file = join(dir, 'AGENTS.md')
  writeFileSync(file, '  # 规则\n- 先计划\n  ', 'utf8')
  assert.equal(readConstraints(file, 1024), '# 规则\n- 先计划')
  assert.equal(readConstraints(join(dir, 'missing.md'), 1024), '')
  assert.equal(readConstraints(file, 4).length <= 4, true)
})

test('digest changes with content', () => {
  assert.notEqual(digestOf('abc'), digestOf('abd'))
  assert.equal(digestOf('abc'), digestOf('abc'))
})

test('full reminder carries constraints and digest; short reminder only points', () => {
  const full = buildFullReminder('C:/x/AGENTS.md', '约束正文', 'd1')
  const short = buildShortReminder('C:/x/AGENTS.md', 'd1')
  assert.match(full.content[0].text, /约束正文/)
  assert.equal(full.source.full, true)
  assert.equal(full.source.digest, 'd1')
  assert.equal(typeof full.id, 'string')
  assert.equal(short.source.full, false)
  assert.doesNotMatch(short.content[0].text, /约束正文/)
  assert.match(short.content[0].text, /d1/)
})

test('fullReminderVisible finds latest full reminder only', () => {
  const events = [
    { type: 'user/message', data: { source: { kind: 'dsh-ux-boost/constraints', full: true, digest: 'd1' } } },
    { type: 'user/message', data: { source: { kind: 'user' } } },
  ]
  const agent = { session: { surface: { nodes: [1, 2] }, eventAt: n => events[n - 1] } }
  assert.equal(fullReminderVisible(agent, 'd1'), true)
  assert.equal(fullReminderVisible(agent, 'd2'), false)
})

test('runtime dedupe skips reminder when DSH or another plugin already carries AGENTS.md', async () => {
  const host = await import('./index.js')
  const path = join(dir, 'AGENTS-dedupe.md')
  writeFileSync(path, '# 去重测试\n- 已有其他来源注入\n', 'utf8')
  let listener
  const ctx = { on: (name, fn) => { if (name === 'agent/pre-step') listener = fn; return () => {} } }
  host.registerReminder(ctx, { enabled: true, constraintsPath: path })
  const agent = { session: { header: { origin: undefined }, surface: { nodes: [] }, eventAt: () => undefined } }
  const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
  const next = async () => ({ kind: 'enter', messages: [userMsg] })
  // DSH built-in agent-instructions message in this step's messages
  const builtin = {
    id: 'ctx1', role: 'user', source: { kind: 'agent-instructions', form: 'instructions', changes: [] },
    content: [{ type: 'text', text: 'Instructions from: ' + path + '\n\n# 去重测试' }],
  }
  const withBuiltin = await listener({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [userMsg, builtin] }))
  assert.equal(withBuiltin.messages.length, 2)
  // previous step's agent-instructions event in the visible surface
  const surfaceAgent = { session: { header: { origin: undefined }, surface: { nodes: [1] }, eventAt: () => ({ type: 'user/message', data: builtin }) } }
  const withSurface = await listener({ agent: surfaceAgent, signal: { aborted: false } }, next)
  assert.equal(withSurface.messages.length, 1)
  // a plugin-injected message containing the same file also counts
  const otherPlugin = { id: 'p1', role: 'user', source: { kind: 'some-plugin' }, content: [{ type: 'text', text: 'Instructions from: ' + path + '\n# 去重测试' }] }
  const withOther = await listener({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [userMsg, otherPlugin] }))
  assert.equal(withOther.messages.length, 2)
  // no other source: our reminder is still appended
  const alone = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(alone.messages.length, 2)
  assert.equal(alone.messages[1].source.kind, 'dsh-ux-boost/constraints')
})

test('pins file round-trips and strips the fixed plugins entry', () => {
  const file = join(dir, 'pins.json')
  writePinsFile(file, { initialized: true, pinnedPanelIds: ['plugins', 'schedules'] })
  const state = readPinsFile(file)
  assert.equal(state.initialized, true)
  assert.deepEqual(state.pinnedPanelIds, ['schedules'])
  assert.equal(readPinsFile(join(dir, 'none.json')).initialized, false)
})

test('reminder listener appends full then short for main and subagent conversations, and skips tool steps', async () => {
  let listener
  const ctx = { on: (name, fn) => { if (name === 'agent/pre-step') listener = fn; return () => {} } }
  registerReminder(ctx, { enabled: true, constraintsPath: join(dir, 'AGENTS.md') })
  writeFileSync(join(dir, 'AGENTS.md'), '# 规则A', 'utf8')
  const events = []
  const agent = { session: { header: { origin: undefined }, surface: { nodes: [] }, eventAt: n => events[n - 1] } }
  const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
  const next = async () => ({ kind: 'enter', messages: [userMsg] })
  const first = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(first.messages.length, 2)
  const reminder = first.messages[1]
  assert.equal(reminder.source.kind, 'dsh-ux-boost/constraints')
  assert.equal(reminder.source.full, true)
  assert.match(reminder.content[0].text, /规则A/)
  events.push({ type: 'user/message', data: { source: reminder.source } })
  agent.session.surface.nodes = [1]
  const second = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(second.messages[1].source.full, false)
  writeFileSync(join(dir, 'AGENTS.md'), '# 规则B', 'utf8')
  const third = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(third.messages[1].source.full, true)
  assert.match(third.messages[1].content[0].text, /规则B/)
  const subEvents = []
  const subAgent = { session: { header: { origin: 'subagent' }, surface: { nodes: [] }, eventAt: n => subEvents[n - 1] } }
  const subMsg = { id: 's1', role: 'user', content: [{ type: 'text', text: '子任务' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' } }
  const subNext = async () => ({ kind: 'enter', messages: [subMsg] })
  const sub = await listener({ agent: subAgent, signal: { aborted: false } }, subNext)
  assert.equal(sub.messages.length, 2)
  assert.equal(sub.messages[1].source.kind, 'dsh-ux-boost/constraints')
  assert.equal(sub.messages[1].source.full, true)
  assert.match(sub.messages[1].content[0].text, /规则B/)
  subEvents.push({ type: 'user/message', data: { source: sub.messages[1].source } })
  subAgent.session.surface.nodes = [1]
  const subAgain = await listener({ agent: subAgent, signal: { aborted: false } }, subNext)
  assert.equal(subAgain.messages.length, 2)
  assert.equal(subAgain.messages[1].source.full, false)
  const toolOnly = await listener({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [{ id: 't', role: 'user', content: [], source: { kind: 'tool' } }] }))
  assert.equal(toolOnly.messages.length, 1)
})

test('host entry is a single file exporting name and apply', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const entry = readFileSync(join(here, 'index.js'), 'utf8')
  assert.equal(mod.name, 'dsh-ux-boost')
  assert.equal(typeof mod.apply, 'function')
})

// ─── client half ───

const here = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(join(here, 'client.js'), 'utf8')

function createStore(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    set: next => { value = next; for (const fn of [...listeners]) fn() },
  }
}

function makeServer(initial) {
  let state = initial
  return {
    get: () => state,
    handle: async (method, body) => {
      if (method === 'GET') return { ok: true, ...state, fixedPanelId: 'plugins' }
      state = { initialized: body.initialized !== false, pinnedPanelIds: body.pinnedPanelIds.filter(id => id !== 'plugins') }
      return { ok: true, ...state }
    },
  }
}

function makeRuntime(server, panelsInitial, pinsInitial) {
  const panels = createStore(panelsInitial)
  const unpinned = createStore(pinsInitial)
  const face = {
    setPinned: (id, pinned) => {
      if (id === 'plugins') return
      const current = unpinned.getSnapshot()
      if (pinned !== current.includes(id)) return
      unpinned.set(pinned ? current.filter(entry => entry !== id) : [...current, id])
    },
    hooks: { entryPins: unpinned, panels },
  }
  const entries = [{ inject: () => face }]
  const disposers = []
  const registered = []
  const sections = [{ options: { id: 'general', order: 0 }, module: '@deepseek-ai/dsh-client-ui-settings-general' }, { options: { id: 'models', order: 10 }, module: '@deepseek-ai/dsh-client-ui-settings-models' }, { options: { id: 'dsh-plugin-demo', order: 30 }, module: 'dsh-plugin-demo' }]
  const ctx = {
    effect: (fn) => { const d = fn(); disposers.push(d); return d },
    slots: {
      entriesOfSlot: (key) => key === 'settings.section' ? sections : entries,
      getVersion: () => 1,
      subscribe: () => () => {},
      inject: (key, cb) => { const d = cb(); if (typeof d === 'function') disposers.push(d); return () => {} },
      register: (entry, component) => { registered.push({ entry, component }); return () => {} },
    },
    locale: { register: () => () => {}, bind: () => (key, params) => String(key) + (params ? JSON.stringify(params) : '') },
  }
  return { ctx, panels, unpinned, face, registered, dispose: () => disposers.forEach(d => d?.()) }
}

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  Fragment: 'Fragment',
  useState: () => [null, () => {}],
  useEffect: () => {},
  useSyncExternalStore: (_sub, get) => get(),
}
const fakePrimitives = {
  MenuItemButton: (props, ...children) => ({ type: 'MenuItemButton', props: { ...props, children } }),
  IconTrashOutlineRegular: () => ({ type: 'IconTrashOutlineRegular' }),
  Button: (props, ...children) => ({ type: 'Button', props: { ...props, children } }),
  Modal: (props, ...children) => ({ type: 'Modal', props: { ...props, children } }),
}
const requireStub = (name) => name === 'react' ? fakeReact : fakePrimitives

async function loadClient(server, storage) {
  let definition
  const sandbox = {
    window: {
      __ModuleLoader__: { load: def => { definition = def } },
      localStorage: {
        getItem: key => (key in storage ? storage[key] : null),
        setItem: (key, value) => { storage[key] = String(value) },
      },
    },
    fetch: async (url, init = {}) => {
      const method = init.method || 'GET'
      const body = init.body ? JSON.parse(init.body) : undefined
      const data = await server.handle(method, body)
      return { ok: true, status: 200, json: async () => data }
    },
    JSON, Set, Array, Boolean, String, console,
  }
  vm.runInNewContext(clientSource, sandbox)
  return definition.factory(requireStub)
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

test('first run unpins every customizable panel except plugins and persists', async () => {
  const server = makeServer({ initialized: false, pinnedPanelIds: [] })
  const storage = {}
  const client = await loadClient(server, storage)
  const rt = makeRuntime(server, [
    { id: 'plugins', label: '插件' }, { id: 'schedules', label: '自动化任务' }, { id: 'forge', label: '工作台' },
  ], [])
  client.apply(rt.ctx)
  await flush(); await flush()
  assert.deepEqual(rt.unpinned.getSnapshot().slice().sort(), ['forge', 'schedules'])
  assert.deepEqual(server.get().pinnedPanelIds, [])
  assert.equal(server.get().initialized, true)
  rt.dispose()
})

test('manual re-pin after first run is remembered across restart', async () => {
  const server = makeServer({ initialized: true, pinnedPanelIds: [] })
  const storage = {}
  const first = await loadClient(server, storage)
  const rt1 = makeRuntime(server, [
    { id: 'plugins', label: '插件' }, { id: 'schedules', label: '自动化任务' }, { id: 'forge', label: '工作台' },
  ], ['schedules', 'forge'])
  first.apply(rt1.ctx)
  await flush(); await flush()
  // 模拟用户在“更多”里重新置顶“自动化任务”
  rt1.face.setPinned('schedules', true)
  await flush(); await flush()
  assert.deepEqual(server.get().pinnedPanelIds, ['schedules'])
  rt1.dispose()
  // 重启：新的模块实例、新的侧栏存储（默认全部显示）
  const second = await loadClient(server, storage)
  const rt2 = makeRuntime(server, [
    { id: 'plugins', label: '插件' }, { id: 'schedules', label: '自动化任务' }, { id: 'forge', label: '工作台' },
  ], [])
  second.apply(rt2.ctx)
  await flush(); await flush()
  assert.deepEqual(rt2.unpinned.getSnapshot().slice().sort(), ['forge'])
  rt2.dispose()
})

test('waiting for panels avoids marking initialized on an empty list', async () => {
  const server = makeServer({ initialized: false, pinnedPanelIds: [] })
  const storage = {}
  const client = await loadClient(server, storage)
  const rt = makeRuntime(server, [], [])
  client.apply(rt.ctx)
  await flush(); await flush()
  assert.equal(server.get().initialized, false)
  rt.panels.set([{ id: 'plugins', label: '插件' }, { id: 'forge', label: '工作台' }])
  await flush(); await flush()
  assert.equal(server.get().initialized, true)
  assert.deepEqual(rt.unpinned.getSnapshot(), ['forge'])
  rt.dispose()
})

test('settings fold defaults follow installed plugins and sort by name', async () => {
  const client = await loadClient(makeServer({ initialized: true, pinnedPanelIds: [] }), {})
  const fold = client.__test__
  const entries = [
    { id: 'general', module: '@deepseek-ai/dsh-client-ui-settings-general', label: '通用设置' },
    { id: 'models', module: '@deepseek-ai/dsh-client-ui-settings-models', label: '模型' },
    { id: 'dsh-plugin-demo', module: 'dsh-plugin-demo', label: '演示插件' },
    { id: 'anysearch', module: '@anysearch/anysearch-dsh', label: 'AnySearch' },
    { id: 'ux-boost', module: '@local/dsh-ux-boost', label: '体验优化' },
  ]
  // 默认折叠：第三方插件 + 体验优化自己
  assert.deepEqual(fold.foldedIdsFor({ folded: null }, entries).sort(), ['anysearch', 'dsh-plugin-demo', 'ux-boost'])
  // 用户已保存选择时只保留当前仍存在的插件（卸载后自动消失）
  assert.deepEqual(fold.foldedIdsFor({ folded: ['models', 'removed-plugin'] }, entries), ['models'])
  // 按名字排序（中文按拼音，英文按字母）
  const sorted = [...entries].sort(fold.byName).map(e => e.id)
  assert.deepEqual(sorted, ['models', 'ux-boost', 'general', 'dsh-plugin-demo', 'anysearch'])
  // 没有保存选择时 folded 为 null，保持“随安装插件动态默认”
  const foldState = fold.loadFold()
  assert.equal(foldState.enabled, true)
  assert.equal(foldState.expanded, false)
  assert.equal(foldState.folded, null)
  const loaded = (await loadClient(makeServer({ initialized: true, pinnedPanelIds: [] }), {
    'dsh-ux-boost.settingsFold.v1': JSON.stringify({ enabled: true, expanded: true, folded: ['models'] }),
  })).__test__.loadFold()
  assert.equal(loaded.expanded, true)
  assert.deepEqual([...loaded.folded], ['models'])
})

test('settings fold patches keep the chosen default-open section', async () => {
  const client = await loadClient(makeServer({ initialized: true, pinnedPanelIds: [] }), {})
  const fold = client.__test__
  const base = { enabled: true, expanded: false, folded: ['ux-boost'], defaultSection: 'models' }
  // 拨动“启用折叠”开关：调用方没传 defaultSection，不能把已选默认项清掉
  const toggled = fold.mergeFoldPatch(base, { enabled: false, expanded: false, folded: null })
  assert.equal(toggled.enabled, false)
  assert.equal(toggled.defaultSection, 'models')
  // 展开/折叠、勾选折叠项也一样保留
  assert.equal(fold.mergeFoldPatch(base, { enabled: true, expanded: true, folded: base.folded }).defaultSection, 'models')
  assert.equal(fold.mergeFoldPatch(base, { enabled: true, expanded: false, folded: ['models'] }).defaultSection, 'models')
  // 设置页里改默认项：显式传入才覆盖；清空选择变成 null
  assert.equal(fold.mergeFoldPatch(base, { ...base, defaultSection: 'general' }).defaultSection, 'general')
  assert.equal(fold.mergeFoldPatch(base, { ...base, defaultSection: null }).defaultSection, null)
  assert.equal(fold.mergeFoldPatch(base, { ...base, defaultSection: '' }).defaultSection, null)
  // 旧数据没有 defaultSection 时不出错
  assert.equal(fold.mergeFoldPatch(undefined, { enabled: true, expanded: true, folded: null }).defaultSection, null)
})
test('client registers the UX Boost settings page without constraints editor', async () => {
  const server = makeServer({ initialized: true, pinnedPanelIds: [] })
  const client = await loadClient(server, {})
  const rt = makeRuntime(server, [{ id: 'plugins' }], [])
  client.apply(rt.ctx)
  await flush()
  const section = rt.registered.find(r => r.entry.name === 'settings.section' && r.entry.id === 'ux-boost')
  assert.ok(section)
  assert.equal(section.entry.order, 900)
  const rendered = section.component({ t: (k, p) => k + (p ? String(p.n ?? '') : '') })
  const json = JSON.stringify(rendered)
  for (const key of ['settingsIntro', 'answerFirstTitle', 'answerFirstDesc', 'contextSlimTitle', 'foldTitle', 'skillRouterTitle', 'enabled', 'expanded', 'choose']) assert.ok(json.includes(key), key)
  for (const key of ['features', 'usageTitle', 'usageConstraints', 'usagePins', 'usageFold', 'usageConstraints', 'answerFirst"']) assert.equal(json.includes(key), false, key)
  assert.ok(json.includes('aria-live'))
  assert.ok(json.includes('aria-checked'))
  assert.ok(json.includes(':focus-visible'))
  assert.ok(json.includes('prefers-reduced-motion'))
  assert.ok(json.includes('@media (max-width:520px)'))
  assert.equal(json.includes('dsh-client-ui-primitives'), false)
  assert.equal(json.includes('constraintsTitle'), false)
  assert.equal(json.includes('textarea'), false)
  assert.equal(rendered.children.filter(c => c && c.type === 'p').length, 0)
  rt.dispose()
})

test('host entry no longer registers a constraints route', async () => {
  const host = await import('./index.js')
  assert.equal(host.handleConstraints, undefined)
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  assert.equal(/\/api\/dsh-ux-boost\/constraints/.test(source), false)
  assert.equal(/handleConstraints/.test(source), false)
})

test('model merge helpers normalize names, group similar models, and tag channels', async () => {
  const client = await loadClient(makeServer({ initialized: true, pinnedPanelIds: [] }), {})
  const m = client.__test__
  // 清理价格/促销修饰
  assert.equal(m.modelCleanName('DeepSeek-V4.1-Flash · x0.06闲时 5 折'), 'DeepSeek-V4.1-Flash')
  assert.equal(m.modelCleanName('Deepseek-V4.1-Flash · x0.00限时免费'), 'Deepseek-V4.1-Flash')
  assert.equal(m.modelCleanName('DeepSeek-V4.1-Flash · x0.11夜间折扣'), 'DeepSeek-V4.1-Flash')
  // 基名去掉末尾数字后缀
  assert.equal(m.modelBaseName('deepseek-v4.1-flash-1214'), 'deepseek-v4.1-flash')
  assert.equal(m.modelBaseName('DeepSeek-V4.1-Flash1214'), 'DeepSeek-V4.1-Flash')
  assert.equal(m.modelBaseName('v4.1f1017'), 'v4.1f')
  assert.equal(m.modelSuffix('v4.1f1017'), '1017')
  assert.equal(m.modelSuffix('DeepSeek-V4.1-Flash1214'), '1214')
  assert.equal(m.modelSuffix('plain-name'), '')
  assert.equal(m.modelGroupKey('deepseek-v4.1-flash-1214'), m.modelGroupKey('DeepSeek-V4.1-Flash · x0.06'))
  const list = [
    { providerId: 'deepseek-account', providerName: 'DeepSeek 账号', modelId: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash1214' },
    { providerId: 'qwen', providerName: 'Qwen', modelId: 'deepseek-v4.1-flash-1214', name: 'deepseek-v4.1-flash-1214' },
    { providerId: 'workbuddy', providerName: 'WorkBuddy', modelId: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · x0.11夜间折扣' },
  ]
  const groups = m.groupModels(list)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].length, 3)
  // 渠道标签统一用渠道显示名（CodeArts 等），不再用数字后缀
  const tags = m.modelChannelTags(groups[0])
  assert.equal(tags.join(','), 'DeepSeek 账号,Qwen,WorkBuddy')
  const named = m.modelChannelTags([
    { providerId: 'dsh-codearts', providerName: 'CodeArts', modelId: 'm-1017', name: 'v4.1f1017' },
    { providerId: 'qwen', providerName: 'Qwen', modelId: 'm-1214', name: 'v4.1f1214' },
  ])
  assert.equal(named.join(','), 'CodeArts,Qwen')
  // 渠道面板过滤掉 deepseek-account
  const shown = m.modelChannels(groups[0], tags)
  assert.equal(shown.map(entry => entry.tag).join(','), 'Qwen,WorkBuddy')
  assert.equal(shown.every(entry => entry.item.providerId !== 'deepseek-account'), true)
  assert.equal(m.groupModels([{ providerId: 'a', modelId: 'm', name: 'unique-model' }]).length, 0)
})

test('answer-first styles: off default, four texts distinct, legacy booleans map', () => {
  const settingsPath = join(dir, 'settings.json')
  assert.deepEqual(readSettings(settingsPath), DEFAULT_SETTINGS)
  assert.deepEqual(ANSWER_FIRST_STYLES, ['off', 'concise', 'caveman', 'ultracave'])
  assert.equal(answerFirstRuleFor('off'), '')
  assert.equal(answerFirstRuleFor('concise'), ANSWER_FIRST_RULE)
  assert.equal(answerFirstRuleFor('nope'), '')
  for (const style of ['concise', 'caveman', 'ultracave']) {
    assert.ok(ANSWER_FIRST_RULES[style].includes(ANSWER_FIRST_TITLES[style]), style)
    const full = buildFullReminder('C:/x/AGENTS.md', '约束正文', 'd1', { answerFirstStyle: style })
    assert.equal(full.content[0].text.split(ANSWER_FIRST_TITLES[style]).length - 1, 1, style)
    assert.equal(full.content[0].text.includes(ANSWER_FIRST_TITLES.concise) && style !== 'concise', false)
    const short = buildShortReminder('C:/x/AGENTS.md', 'd1', { answerFirstStyle: style })
    assert.ok(short.content[0].text.includes(ANSWER_FIRST_TITLES[style]), style)
  }
  assert.equal(buildFullReminder('C:/x/AGENTS.md', '约束正文', 'd1').content[0].text.includes('【答案先行'), false)
  assert.equal(buildFullReminder('C:/x/AGENTS.md', '约束正文', 'd1', { answerFirstStyle: 'off' }).content[0].text.includes('【答案先行'), false)
  // legacy boolean mirrors: true -> concise, false -> off
  writeSettings(settingsPath, { answerFirst: true })
  assert.equal(readSettings(settingsPath).answerFirstStyle, 'concise')
  assert.equal(readSettings(settingsPath).answerFirst, true)
  assert.equal(buildFullReminder('C:/x/AGENTS.md', '约束正文', 'd1', { answerFirst: true }).content[0].text, buildFullReminder('C:/x/AGENTS.md', '约束正文', 'd1', { answerFirstStyle: 'concise' }).content[0].text)
  writeSettings(settingsPath, { answerFirst: false })
  assert.equal(readSettings(settingsPath).answerFirstStyle, 'off')
  writeSettings(settingsPath, { answerFirstStyle: 'caveman' })
  assert.equal(readSettings(settingsPath).answerFirstStyle, 'caveman')
  assert.equal(readSettings(settingsPath).answerFirst, true)
})

test('caveman / ultracave rules keep Say less points and leave original code and errors intact', () => {
  const cav = ANSWER_FIRST_RULES.caveman
  for (const phrase of ['先答后因', '≤20 词', 'not/never/no/only', '数字和单位要准', '代码/命令/路径/报错逐字原样', '不寒暄不预告', '安全/不可逆/用户困惑时说完整句', '不改用户的 prompt']) assert.ok(cav.includes(phrase), phrase)
  const ultra = ANSWER_FIRST_RULES.ultracave
  assert.ok(ultra.includes('≤10 词'))
  assert.ok(ultra.includes('not/never/no/only'))
  const payload = '报错：TypeError: x is not a function\n命令：npm test -- --watch\n路径：D:\\work\\a.js\nconst answer = "not never no only"'
  const full = buildFullReminder('C:/x/AGENTS.md', '约束正文\n' + payload, 'd1', { answerFirstStyle: 'caveman' })
  assert.ok(full.content[0].text.includes(payload))
})

test('reminder listener appends the answer-first rule only when on, once, and not when AGENTS.md already has it', async () => {
  let listener
  const ctx = { on: (name, fn) => { if (name === 'agent/pre-step') listener = fn; return () => {} } }
  const agentsFile = join(dir, 'AGENTS-answer-first.md')
  const settingsFile = join(dir, 'settings-answer-first.json')
  writeFileSync(agentsFile, '# 规则AF', 'utf8')
  writeSettings(settingsFile, { answerFirst: true })
  registerReminder(ctx, { enabled: true, constraintsPath: agentsFile, settingsPath: settingsFile })
  const events = []
  const agent = { session: { header: { origin: undefined }, surface: { nodes: [] }, eventAt: n => events[n - 1] } }
  const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
  const next = async () => ({ kind: 'enter', messages: [userMsg] })
  const on = await listener({ agent, signal: { aborted: false } }, next)
  const textOn = on.messages[1].content[0].text
  assert.ok(textOn.includes(ANSWER_FIRST_TITLE))
  assert.equal(textOn.split(ANSWER_FIRST_TITLE).length - 1, 1)
  events.push({ type: 'user/message', data: { source: on.messages[1].source } })
  agent.session.surface.nodes = [1]
  const on2 = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(on2.messages[1].source.full, false)
  assert.ok(on2.messages[1].content[0].text.includes(ANSWER_FIRST_TITLE))
  writeSettings(settingsFile, { answerFirst: false })
  const off = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(off.messages[1].content[0].text.includes(ANSWER_FIRST_TITLE), false)
  writeSettings(settingsFile, { answerFirst: true })
  writeFileSync(agentsFile, '# 规则AF\n' + ANSWER_FIRST_RULE, 'utf8')
  const covered = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(covered.messages[1].content[0].text.split(ANSWER_FIRST_TITLE).length - 1, 1)
})

test('settings route reads and writes answerFirstStyle with legacy booleans and contextSlim', async () => {
  const settingsFile = join(dir, 'settings-route.json')
  const headers = { get: () => null }
  const res1 = await handleSettings({ method: 'GET', headers }, settingsFile)
  const j1 = await res1.json()
  assert.equal(j1.ok, true)
  assert.equal(j1.answerFirst, false)
  assert.equal(j1.answerFirstStyle, 'off')
  assert.equal(j1.contextSlim, false)
  assert.equal(j1.contextSlimMaxBytes, 32768)
  const res2 = await handleSettings({ method: 'POST', headers, json: async () => ({ answerFirst: true }) }, settingsFile)
  const j2 = await res2.json()
  assert.equal(j2.ok, true)
  assert.equal(j2.answerFirst, true)
  assert.equal(j2.answerFirstStyle, 'concise')
  assert.deepEqual(readSettings(settingsFile), { ...DEFAULT_SETTINGS, answerFirstStyle: 'concise', answerFirst: true })
  const resStyle = await handleSettings({ method: 'POST', headers, json: async () => ({ answerFirstStyle: 'caveman' }) }, settingsFile)
  const jStyle = await resStyle.json()
  assert.equal(jStyle.answerFirstStyle, 'caveman')
  const resOff = await handleSettings({ method: 'POST', headers, json: async () => ({ answerFirst: false }) }, settingsFile)
  assert.equal((await resOff.json()).answerFirstStyle, 'off')
  const resBad = await handleSettings({ method: 'POST', headers, json: async () => ({ answerFirst: 'yes' }) }, settingsFile)
  assert.equal(resBad.status, 400)
  const resBadStyle = await handleSettings({ method: 'POST', headers, json: async () => ({ answerFirstStyle: 'nope' }) }, settingsFile)
  assert.equal(resBadStyle.status, 400)
  const resCs = await handleSettings({ method: 'POST', headers, json: async () => ({ contextSlim: true, contextSlimMaxBytes: 4096 }) }, settingsFile)
  const jCs = await resCs.json()
  assert.equal(jCs.ok, true)
  assert.equal(jCs.contextSlim, true)
  assert.equal(jCs.contextSlimMaxBytes, 4096)
  const resCsBad = await handleSettings({ method: 'POST', headers, json: async () => ({ contextSlimMaxBytes: -1 }) }, settingsFile)
  assert.equal(resCsBad.status, 400)
})

test('skill router: explicit name wins, keyword overlap suggests, small talk stays silent', () => {
  const skills = [
    { name: 'zh-tdd', description: '测试驱动开发。适用于用户想用先写测试的方式构建功能或修复缺陷。', invocation: { modelInvocable: true } },
    { name: 'deep-ptc-clean-code', description: 'Design, refactor or review readable code.', invocation: { modelInvocable: true } },
    { name: 'zh-code-review', description: '按 Standards 和 Spec 两个轴线审查变更。', invocation: { modelInvocable: true } },
    { name: 'hidden-skill', description: '设计审计专用', invocation: { modelInvocable: true } },
    { name: 'not-invocable', description: '设计审计专用', invocation: { modelInvocable: false } },
  ]
  const index = sr.buildSkillIndex(skills, ['hidden-skill'])
  assert.equal(index.length, 3)
  const named = sr.matchSkills('用 zh-tdd 来写', index, { max: 2 })
  assert.equal(named[0].name, 'zh-tdd')
  assert.match(named[0].reason, /明确提到/)
  const design = sr.matchSkills('帮我做设计审计', index, { max: 2 })
  assert.ok(design.length > 0)
  assert.ok(design.every(m => m.reason.includes('关键词命中')))
  assert.deepEqual(sr.matchSkills('你好，今天天气怎么样', index, { max: 2 }), [])
})

test('settings include skillRouter defaults and accept updates', async () => {
  const f = join(dir, 'settings-router.json')
  assert.deepEqual(readSettings(f), DEFAULT_SETTINGS)
  const res = await handleSettings({ method: 'POST', headers: { get: () => null }, json: async () => ({ skillRouter: 'auto', skillRouterMax: 1 }) }, f)
  const j = await res.json()
  assert.equal(j.ok, true)
  assert.equal(j.skillRouter, 'auto')
  assert.equal(j.skillRouterMax, 1)
  const bad = await handleSettings({ method: 'POST', headers: { get: () => null }, json: async () => ({ skillRouter: 'nope' }) }, f)
  assert.equal(bad.status, 400)
})

test('skill router max accepts 1–99 and 0=unlimited, rejects invalid, and normalizes old values', async () => {
  const f = join(dir, 'settings-router-range.json')
  const post = value => handleSettings({ method: 'POST', headers: { get: () => null }, json: async () => ({ skillRouterMax: value }) }, f)
  for (const value of [3, 42, 99, 0]) {
    const res = await post(value)
    assert.equal(res.status, 200)
    assert.equal((await res.json()).skillRouterMax, value)
  }
  for (const bad of [-1, 100, 1.5, '3', null]) assert.equal((await post(bad)).status, 400)
  assert.equal(readSettings(f).skillRouterMax, 0)
  writeSettings(f, { skillRouterMax: 77 })
  assert.equal(readSettings(f).skillRouterMax, 77)
  writeSettings(f, { skillRouterMax: 100 })
  assert.equal(readSettings(f).skillRouterMax, 2)
  assert.equal(sr.normalizeSkillRouter({ skillRouterMax: 5 }).skillRouterMax, 5)
  assert.equal(sr.normalizeSkillRouter({ skillRouterMax: 0 }).skillRouterMax, 0)
})

test('skill router matchSkills respects 1–99 and 0=unlimited without a hidden cap of 3', () => {
  const names = ['skill-alpha', 'skill-beta', 'skill-gamma', 'skill-delta', 'skill-epsilon']
  const index = sr.buildSkillIndex(names.map(name => ({ name, description: 'helper', invocation: { modelInvocable: true } })), [])
  const query = names.join(' ')
  assert.equal(sr.matchSkills(query, index, { max: 99 }).length, 5)
  assert.equal(sr.matchSkills(query, index, { max: 5 }).length, 5)
  assert.equal(sr.matchSkills(query, index, { max: 3 }).length, 3)
  assert.equal(sr.matchSkills(query, index, { max: 0 }).length, 5)
  assert.equal(sr.matchSkills(query, index).length, 2)
})

test('skill suggestion message names the skill and why', () => {
  const msg = buildSkillSuggestion([{ name: 'zh-tdd', reason: '明确提到 skill 名：zh-tdd', description: '测试驱动开发' }])
  assert.equal(msg.source.kind, 'dsh-ux-boost/skill-route')
  assert.match(msg.content[0].text, /zh-tdd/)
  assert.match(msg.content[0].text, /明确提到 skill 名/)
})

test('skill router pre-step: suggest, auto-load, off, and no duplicates', async () => {
  let listener
  const fakeSkills = {
    async snapshot() { return { skills: [{ name: 'zh-tdd', description: '测试驱动开发。适用于用户想用先写测试的方式构建功能或修复缺陷。', invocation: { modelInvocable: true } }], complete: true } },
    async get(name) { return name === 'zh-tdd' ? { name, content: 'TDD 正文内容' } : undefined },
  }
  const host = { skills: fakeSkills, on: (name, fn) => { if (name === 'agent/pre-step') listener = fn } }
  const ctx = { inject: (deps, cb) => cb(host), get: () => undefined }
  const settingsFile = join(dir, 'settings-skill-router.json')
  registerSkillRouter(ctx, { settingsPath: settingsFile })
  const agent = { session: { header: { origin: undefined } } }
  const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: '用 zh-tdd 来写这个功能' }], source: { kind: 'user' } }
  const next = async () => ({ kind: 'enter', messages: [userMsg] })
  const first = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[1].source.kind, 'dsh-ux-boost/skill-route')
  assert.match(first.messages[1].content[0].text, /zh-tdd/)
  const again = await listener({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: first.messages }))
  assert.equal(again.messages.length, first.messages.length)
  writeSettings(settingsFile, { answerFirst: false, skillRouter: 'auto', skillRouterMax: 2 })
  const auto = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(auto.messages.length, 2)
  assert.equal(auto.messages[1].source.kind, 'dsh-ux-boost/skill-auto')
  assert.match(auto.messages[1].content[0].text, /skill_content name="zh-tdd"/)
  assert.match(auto.messages[1].content[0].text, /TDD 正文内容/)
  const autoAgain = await listener({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: auto.messages }))
  assert.equal(autoAgain.messages.length, auto.messages.length)
  writeSettings(settingsFile, { answerFirst: false, skillRouter: 'off', skillRouterMax: 2 })
  const off = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(off.messages.length, 1)
  // after a compaction: no new user message and the loaded skill content is gone → re-evaluate from the remembered query
  writeSettings(settingsFile, { answerFirst: false, skillRouter: 'auto', skillRouterMax: 2 })
  const compacted = await listener({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [{ id: 'c1', role: 'user', content: [{ type: 'text', text: '（压缩摘要）' }], source: { kind: 'compact-checkpoint' } }] }))
  assert.equal(compacted.messages.length, 2)
  assert.equal(compacted.messages[1].source.kind, 'dsh-ux-boost/skill-auto')
  assert.match(compacted.messages[1].content[0].text, /skill_content name="zh-tdd"/)
})

test('skill router pre-step: auto-load honors N (4) and unlimited (0)', async () => {
  let listener
  const names = ['skill-alpha', 'skill-beta', 'skill-gamma', 'skill-delta', 'skill-epsilon']
  const skills = names.map(name => ({ name, description: 'helper', invocation: { modelInvocable: true } }))
  const fakeSkills = {
    async snapshot() { return { skills, complete: true } },
    async get(name) { return names.includes(name) ? { name, content: '正文 ' + name } : undefined },
  }
  const host = { skills: fakeSkills, on: (name, fn) => { if (name === 'agent/pre-step') listener = fn } }
  const ctx = { inject: (deps, cb) => cb(host), get: () => undefined }
  const settingsFile = join(dir, 'settings-skill-router-many.json')
  registerSkillRouter(ctx, { settingsPath: settingsFile })
  const agent = { session: { header: { origin: undefined } } }
  const userMsg = { id: 'u-many', role: 'user', content: [{ type: 'text', text: names.join(' ') }], source: { kind: 'user' } }
  const next = async () => ({ kind: 'enter', messages: [userMsg] })
  writeSettings(settingsFile, { answerFirst: false, skillRouter: 'auto', skillRouterMax: 4 })
  const four = await listener({ agent, signal: { aborted: false } }, next)
  const fourNames = four.messages.slice(1).map(m => m.source.skill)
  assert.equal(fourNames.length, 4)
  assert.equal(new Set(fourNames).size, 4)
  writeSettings(settingsFile, { answerFirst: false, skillRouter: 'auto', skillRouterMax: 0 })
  const all = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(all.messages.length, 6)
  assert.equal(new Set(all.messages.slice(1).map(m => m.source.skill)).size, 5)
})

test('skill router pre-step: visible session surface stops repeat auto-loads; compaction re-arms', async () => {
  let listener
  const fakeSkills = {
    async snapshot() { return { skills: [{ name: 'zh-tdd', description: '测试驱动开发。适用于用户想用先写测试的方式构建功能或修复缺陷。', invocation: { modelInvocable: true } }], complete: true } },
    async get(name) { return name === 'zh-tdd' ? { name, content: 'TDD 正文内容' } : undefined },
  }
  const host = { skills: fakeSkills, on: (name, fn) => { if (name === 'agent/pre-step') listener = fn } }
  const ctx = { inject: (deps, cb) => cb(host), get: () => undefined }
  const settingsFile = join(dir, 'settings-skill-router-surface.json')
  const events = new Map()
  const agent = { session: { header: { origin: undefined }, surface: { nodes: [] }, eventAt: seq => events.get(seq) } }
  const userMsg = { id: 'u-surface', role: 'user', content: [{ type: 'text', text: '用 zh-tdd 来写这个功能' }], source: { kind: 'user' } }
  const next = async () => ({ kind: 'enter', messages: [userMsg] })
  writeSettings(settingsFile, { answerFirst: false, skillRouter: 'auto', skillRouterMax: 2 })
  registerSkillRouter(ctx, { settingsPath: settingsFile })
  const first = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[1].source.kind, 'dsh-ux-boost/skill-auto')
  // What the engine commits: this step's messages stay visible in the session surface.
  events.set(101, { type: 'user/message', data: userMsg })
  events.set(102, { type: 'user/message', data: first.messages[1] })
  agent.session.surface.nodes = [101, 102]
  const repeated = await listener({ agent, signal: { aborted: false } }, next)
  assert.equal(repeated.messages.length, 1)
  // After compaction the auto message leaves the visible surface → load it again from lastQuery.
  agent.session.surface.nodes = []
  const compacted = await listener({ agent, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [{ id: 'c2', role: 'user', content: [{ type: 'text', text: '（压缩摘要）' }], source: { kind: 'compact-checkpoint' } }] }))
  assert.equal(compacted.messages.length, 2)
  assert.equal(compacted.messages[1].source.kind, 'dsh-ux-boost/skill-auto')
})

function makeContextSlimHarness(settingsFile, storeDir) {
  let listener
  const tools = new Map()
  const sections = []
  const host = {
    on: (name, fn) => { if (name === 'tools/post-execute') listener = fn; return () => {} },
    effect: (fn) => { const d = fn(); return d },
    tools: { register: (tool) => { tools.set(tool.name, tool); return () => {} } },
    systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
  }
  const ctx = { inject: (deps, cb) => cb(host), logger: { warn: () => {} } }
  registerContextSlim(ctx, { settingsPath: settingsFile, contextStoreDir: storeDir })
  return { get listener() { return listener }, tools, sections }
}

test('context slim: small result stays unchanged', async () => {
  const settingsFile = join(dir, 'settings-cs-small.json')
  const storeDir = join(dir, 'context-store-small')
  writeSettings(settingsFile, { contextSlim: true, contextSlimMaxBytes: 1024 })
  const h = makeContextSlimHarness(settingsFile, storeDir)
  assert.ok(h.listener, 'post-execute listener registered')
  assert.ok(h.tools.has('ctx_search'), 'ctx_search tool registered')
  assert.ok(h.sections.length === 1 && h.sections[0].text().includes('ctx_search'))
  const d = { kind: 'accept' }
  const out = await h.listener({ name: 'read_file' }, { isError: false, content: [{ type: 'text', text: 'small output' }] }, async () => d)
  assert.equal(out, d)
  assert.equal(existsSync(storeDir), false)
})

test('context slim: large result is replaced and searchable', async () => {
  const settingsFile = join(dir, 'settings-cs-large.json')
  const storeDir = join(dir, 'context-store-large')
  writeSettings(settingsFile, { contextSlim: true, contextSlimMaxBytes: 500 })
  const h = makeContextSlimHarness(settingsFile, storeDir)
  const lines = Array.from({ length: 120 }, (_, i) => i === 40 ? 'needleword is the answer' : 'filler line ' + i + ' '.repeat(30))
  const text = lines.join('\n')
  const out = await h.listener({ name: 'read_file' }, { isError: false, content: [{ type: 'text', text }] }, async () => ({ kind: 'accept' }))
  assert.equal(out.kind, 'accept')
  assert.ok(Array.isArray(out.content) && out.content[0].type === 'text')
  const shown = out.content[0].text
  assert.ok(shown.includes('ctx_search'))
  assert.ok(shown.includes('前 40 行摘要'))
  assert.ok(shown.includes('原文已存到：'))
  const savedPath = shown.match(/原文已存到：([^\n]+)/)[1].trim()
  assert.equal(readFileSync(savedPath, 'utf8'), text)
  assert.equal(savedPath, join(storeDir, contextSha(text) + '.txt'))
  const found = searchContextStore(storeDir, 'needleword', 5)
  assert.ok(found.count >= 1)
  assert.ok(found.matches.some(m => m.path === savedPath && m.snippet.includes('needleword')))
  const tool = h.tools.get('ctx_search')
  const got = await tool.execute({ query: 'needleword' }, {})
  assert.ok(got.count >= 1)
  assert.equal(got.matches[0].path, savedPath)
})

test('context slim: off by default and changes no behavior', async () => {
  const settingsFile = join(dir, 'settings-cs-off.json')
  const storeDir = join(dir, 'context-store-off')
  assert.equal(readSettings(settingsFile).contextSlim, false)
  assert.equal(readSettings(settingsFile).contextSlimMaxBytes, CONTEXT_SLIM_DEFAULT_MAX_BYTES)
  const h = makeContextSlimHarness(settingsFile, storeDir)
  const d = { kind: 'accept' }
  const text = 'x'.repeat(5000)
  const out = await h.listener({ name: 'read_file' }, { isError: false, content: [{ type: 'text', text }] }, async () => d)
  assert.equal(out, d)
  assert.equal(existsSync(storeDir), false)
  assert.equal(h.sections[0].text(), '')
  writeSettings(settingsFile, { contextSlim: true, contextSlimMaxBytes: 50 })
  const on = await h.listener({ name: 'read_file' }, { isError: false, content: [{ type: 'text', text }] }, async () => ({ kind: 'accept' }))
  assert.ok(on.content[0].text.includes('ctx_search'))
  writeSettings(settingsFile, { contextSlim: false })
  const offAgain = await h.listener({ name: 'read_file' }, { isError: false, content: [{ type: 'text', text }] }, async () => d)
  assert.equal(offAgain, d)
})

test.after(() => rmSync(dir, { recursive: true, force: true }))