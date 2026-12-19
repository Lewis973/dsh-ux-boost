/**
 * dsh-ux-boost — Client half (single file).
 *
 * 1. Sidebar panel pin policy: on first enable unpin every customizable panel
 *    (plugins and the More menu are fixed); afterwards remember manual pins in
 *    /api/dsh-ux-boost/pins, with localStorage as a fallback.
 * 2. Session deletion UI (merged from dsh-session-clean-delete): a “删除会话”
 *    row-menu item and the confirmation dialog over shell.overlay.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-ux-boost',
  factory(require) {
    const React = require('react')
    const Primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    const FIXED_PANEL_ID = 'plugins'
    const ROUTE = '/api/dsh-ux-boost/pins'
    const SETTINGS_ROUTE = '/api/dsh-ux-boost/settings'
    const SKILL_TEST_ROUTE = '/api/dsh-ux-boost/skill-router'
    const STORAGE_KEY = 'dsh-ux-boost.pins.v1'
    const DELETE_NS = 'uxBoostSessionDelete'

    // ─── pin policy ───

    const cleanIds = (value) => Array.isArray(value)
      ? [...new Set(value.filter(id => typeof id === 'string' && id !== FIXED_PANEL_ID))]
      : []

    const sameIds = (a, b) => {
      const x = cleanIds(a).sort()
      const y = cleanIds(b).sort()
      return x.length === y.length && x.every((id, index) => id === y[index])
    }

    function loadLocal() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (!raw) return undefined
        const parsed = JSON.parse(raw)
        if (!parsed || !Array.isArray(parsed.pinnedPanelIds)) return undefined
        return { initialized: parsed.initialized === true, pinnedPanelIds: cleanIds(parsed.pinnedPanelIds) }
      } catch { return undefined }
    }

    function saveLocal(state) {
      try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state)) } catch { /* 忽略存储不可用 */ }
    }

    async function loadRemote() {
      try {
        const res = await fetch(ROUTE, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' })
        if (!res.ok) return undefined
        const data = await res.json()
        if (!data || data.ok !== true || !Array.isArray(data.pinnedPanelIds)) return undefined
        return { initialized: data.initialized === true, pinnedPanelIds: cleanIds(data.pinnedPanelIds) }
      } catch { return undefined }
    }

    async function saveRemote(state) {
      try {
        const res = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(state),
        })
        if (!res.ok) return false
        const data = await res.json().catch(() => undefined)
        return Boolean(data && data.ok === true)
      } catch { return false }
    }

    function applyPins(ctx) {
      let disposed = false
      let attached = null
      let state = null
      let applying = false

      const panelsOf = () => attached?.panels.getSnapshot() || []
      const derivePinned = (panels) => {
        const unpinned = new Set(attached?.pins.getSnapshot() || [])
        return panels
          .filter(panel => panel && panel.id !== FIXED_PANEL_ID && !unpinned.has(panel.id))
          .map(panel => panel.id)
      }

      /** Apply the saved policy: anything outside the allow-list is unpinned. */
      const enforce = () => {
        if (!attached || !state) return
        const allowed = new Set(state.pinnedPanelIds)
        applying = true
        try {
          for (const panel of panelsOf()) {
            if (!panel || panel.id === FIXED_PANEL_ID) continue
            if (!allowed.has(panel.id)) attached.face.setPinned(panel.id, false)
          }
        } finally { applying = false }
      }

      const persist = (nextPinned) => {
        if (disposed || !state) return
        const normalized = cleanIds(nextPinned).sort()
        if (state.initialized === true && sameIds(normalized, state.pinnedPanelIds)) return
        state = { initialized: true, pinnedPanelIds: normalized }
        saveLocal(state)
        void saveRemote(state)
      }

      /** First run: unpin every customizable panel and record initialization. */
      const initializeIfNeeded = () => {
        if (!attached || !state || state.initialized === true) return
        const panels = panelsOf()
        if (panels.length === 0) return
        enforce()
        state = { initialized: true, pinnedPanelIds: derivePinned(panels) }
        saveLocal(state)
        void saveRemote(state)
      }

      const onPinsChange = () => {
        if (applying || !attached || !state) return
        const panels = panelsOf()
        if (panels.length === 0) return
        const registered = new Set(panels.map(panel => panel.id))
        // 暂时未注册的面板入口（例如对应插件被停用）保留原来的置顶记忆。
        const preserved = state.pinnedPanelIds.filter(id => !registered.has(id))
        persist([...derivePinned(panels), ...preserved])
      }

      const onPanelsChange = () => {
        if (applying || !attached || !state) return
        enforce()
        initializeIfNeeded()
      }

      const detach = () => {
        if (!attached) return
        try { attached.unsubPins() } catch { /* 忽略 */ }
        try { attached.unsubPanels() } catch { /* 忽略 */ }
        attached = null
        state = null
      }

      const findFace = () => {
        const entries = ctx.slots.entriesOfSlot('sidebar') || []
        for (const entry of entries) {
          if (!entry || typeof entry.inject !== 'function') continue
          try {
            const face = entry.inject()
            if (face && typeof face.setPinned === 'function'
              && face.hooks && face.hooks.entryPins && face.hooks.panels) return face
          } catch { /* 不是侧栏的注入面 */ }
        }
        return undefined
      }

      const attach = (face) => {
        if (disposed) return
        if (attached && attached.face.setPinned === face.setPinned) return
        detach()
        const pins = face.hooks.entryPins
        const panels = face.hooks.panels
        const mine = {
          face, pins, panels,
          unsubPins: pins.subscribe(onPinsChange),
          unsubPanels: panels.subscribe(onPanelsChange),
        }
        attached = mine
        void (async () => {
          const remote = await loadRemote()
          const local = loadLocal()
          if (disposed || attached !== mine) return
          let loaded = remote
          // 远端尚未初始化（如数据文件被删）而本地有已初始化记录时，以本地为准并回写。
          if ((!remote || remote.initialized !== true) && local && local.initialized === true) loaded = local
          state = loaded
            ? { initialized: loaded.initialized === true, pinnedPanelIds: loaded.pinnedPanelIds }
            : { initialized: false, pinnedPanelIds: [] }
          if (loaded && remote && remote.initialized !== true && loaded.initialized === true) {
            saveLocal(state)
            void saveRemote(state)
          }
          enforce()
          initializeIfNeeded()
        })()
      }

      ctx.effect(() => {
        let stopSubscribe
        const tryAttach = () => {
          const face = findFace()
          if (face) attach(face)
        }
        const stopInject = ctx.slots.inject('sidebar', () => {
          stopSubscribe = ctx.slots.subscribe('sidebar', tryAttach)
          tryAttach()
          return () => {
            if (stopSubscribe) { stopSubscribe(); stopSubscribe = undefined }
          }
        })
        return () => {
          disposed = true
          try { stopInject() } catch { /* 忽略 */ }
          if (stopSubscribe) { try { stopSubscribe() } catch { /* 忽略 */ } }
          detach()
        }
      }, 'dsh-ux-boost: sidebar pin policy')
    }

    // ─── session deletion UI (merged from dsh-session-clean-delete) ───

    const zh = {
      'menu.delete': '删除会话',
      'dialog.title': '永久删除会话？',
      'dialog.desc': '将永久删除“{title}”的会话记录及其派生数据。此操作无法撤销，也不会放入回收站。',
      'dialog.loading': '正在读取会话信息…',
      'dialog.live': '该会话当前仍在本机打开中；删除后无法再打开或恢复。',
      'dialog.stop': '正在运行的工作会先被停止，与该会话绑定的提醒也会一并删除。',
      'dialog.reminders': '将一并删除 {n} 个提醒。',
      'dialog.size': '会话日志约 {size}。',
      'activity.aria': '将被一并删除的内容',
      'activity.turn.one': '{n} 个进行中的轮次',
      'activity.turn.other': '{n} 个进行中的轮次',
      'activity.subagent.one': '{names}',
      'activity.subagent.other': '{names}',
      'activity.job.one': '{names}',
      'activity.job.other': '{names}',
      'activity.schedule.one': '{names}',
      'activity.schedule.other': '{names}',
      'activity.other': '{n} 项其他活动',
      'close': '关闭',
      'cancel': '取消',
      'confirm': '永久删除',
      'pending': '正在删除…',
      'failed': '删除失败',
    }

    const en = {
      'menu.delete': 'Delete session',
      'dialog.title': 'Permanently delete this session?',
      'dialog.desc': '“{title}” and its derived data are removed for good. This cannot be undone and nothing goes to a trash folder.',
      'dialog.loading': 'Reading session details…',
      'dialog.live': 'This session is still open on this machine. It cannot be reopened or restored afterwards.',
      'dialog.stop': 'Any running work is stopped first, and reminders bound to the session are deleted with it.',
      'dialog.reminders': '{n} reminder will be deleted with it.',
      'dialog.size': 'The session log is about {size}.',
      'activity.aria': 'What else this removes',
      'activity.turn.one': '{n} turn in progress',
      'activity.turn.other': '{n} turns in progress',
      'activity.subagent.one': '{names}',
      'activity.subagent.other': '{names}',
      'activity.job.one': '{names}',
      'activity.job.other': '{names}',
      'activity.schedule.one': '{names}',
      'activity.schedule.other': '{names}',
      'activity.other': '{n} other activity',
      'close': 'Close',
      'cancel': 'Cancel',
      'confirm': 'Delete permanently',
      'pending': 'Deleting…',
      'failed': 'Deletion failed',
    }

    /** Tiny observable store for the pending delete request. */
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
        set(next) { value = next; for (const listener of [...listeners]) listener() },
      }
    }

    /** Call one `sessionDelete` host method over /api RPC and unwrap the result envelope. */
    async function callHost(ctx, method, request) {
      const result = await ctx.connection.rpc.call('/api', `sessionDelete/${method}`, { args: { request } })
      if (!result.ok) {
        const failure = new Error(result.error?.message ?? `the host refused sessionDelete/${method}`)
        failure.code = result.error?.code
        throw failure
      }
      return result.value
    }

    function formatSize(bytes) {
      if (bytes < 1024) return `${bytes} B`
      const units = ['KB', 'MB', 'GB']
      let value = bytes / 1024
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
      return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
    }

    function DeleteSessionMenuItem(props) {
      const { sessionId, displayTitle, useMenuOpenState, requestSessionDelete, t } = props
      const [, setMenuOpen] = useMenuOpenState()
      return React.createElement(Primitives.MenuItemButton, {
        icon: React.createElement(Primitives.IconTrashOutlineRegular, { size: 14 }),
        danger: true,
        separatorBefore: true,
        onSelect: (event) => {
          try {
            const rect = event?.currentTarget?.getBoundingClientRect?.()
            if (rect && (rect.width || rect.height)) { deleteAnchor.x = rect.left; deleteAnchor.y = rect.bottom }
            else if (event?.clientX != null) { deleteAnchor.x = event.clientX; deleteAnchor.y = event.clientY }
            else if (typeof window !== 'undefined') { deleteAnchor.x = Math.round(window.innerWidth / 2 - 134); deleteAnchor.y = 120 }
          } catch { /* 锚点失败就用默认位置 */ }
          setMenuOpen(false)
          requestSessionDelete({ sessionId, displayTitle })
        },
      }, t('menu.delete'))
    }

    /** One activity family as one line; unknown kinds fall through to a generic count. */
    function activityLine(entry, t) {
      const n = entry.items.length
      const names = entry.items.map(item => item.label ?? item.id).join(', ')
      if (!['turn', 'subagent', 'job', 'schedule'].includes(entry.kind)) return t('activity.other', { n })
      const plural = n === 1 ? 'one' : 'other'
      if (entry.kind === 'turn') return t(`activity.turn.${plural}`, { n, names })
      return t(`activity.${entry.kind}.${plural}`, { n, names })
    }

    /** The lightweight confirmation card: a small popover near the session row. */
    const deleteAnchor = { x: 0, y: 0 }
    function DeleteSessionForm(props) {
      const { request, describeSession, deleteSession, onSettle, t } = props
      const [details, setDetails] = React.useState(null)
      const [loadError, setLoadError] = React.useState(null)
      const [deleting, setDeleting] = React.useState(false)
      const [error, setError] = React.useState(null)
      const cardRef = React.useRef(null)
      React.useEffect(() => {
        let live = true
        describeSession(request.sessionId).then((described) => {
          if (live) setDetails(described)
        }).catch((reason) => {
          if (live) setLoadError(reason instanceof Error ? reason.message : String(reason))
        })
        return () => { live = false }
      }, [request.sessionId])
      React.useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); if (!deleting) onSettle() } }
        const onDown = (event) => { if (cardRef.current && !cardRef.current.contains(event.target)) onSettle() }
        document.addEventListener('keydown', onKey, true)
        document.addEventListener('pointerdown', onDown, true)
        return () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('pointerdown', onDown, true) }
      }, [deleting])
      const close = () => { if (!deleting) onSettle() }
      const confirm = () => {
        if (deleting) return
        setDeleting(true)
        setError(null)
        deleteSession(request.sessionId).then(() => onSettle()).catch((reason) => {
          setDeleting(false)
          setError(reason instanceof Error ? reason.message : String(reason))
        })
      }
      const active = (details?.activity ?? []).filter(entry => entry.items.length > 0)
      const reminders = active
        .filter(entry => entry.kind === 'schedule')
        .reduce((sum, entry) => sum + entry.items.length, 0)
      const metaBits = []
      if (details?.live) metaBits.push(t('dialog.live'))
      if (reminders > 0) metaBits.push(t('dialog.reminders', { n: reminders }))

      const width = 268
      let left = deleteAnchor.x + 8
      let top = deleteAnchor.y + 8
      if (typeof window !== 'undefined') {
        if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - width - 8)
        if (top + 140 > window.innerHeight - 8) top = Math.max(8, deleteAnchor.y - 132)
      }
      const smallButton = (label, onClick, color) => React.createElement('button', {
        type: 'button', disabled: deleting, onClick,
        style: { padding: '4px 10px', borderRadius: 6, border: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', background: 'transparent', color: color || 'var(--dsw-alias-label-primary, #1f2328)', fontSize: 12, lineHeight: '18px', cursor: 'pointer' },
      }, label)

      return React.createElement('div', {
        ref: cardRef,
        role: 'dialog', 'aria-modal': 'false', 'aria-label': t('dialog.title'),
        'data-uxboost-delete-card': '',
        onClick: (event) => event.stopPropagation(),
        style: { position: 'fixed', zIndex: 2147483, left: left + 'px', top: top + 'px', width: width + 'px', boxSizing: 'border-box', padding: '10px 12px', borderRadius: 12, background: 'var(--dsw-alias-bg-layer-2, #fff)', color: 'var(--dsw-alias-label-primary, #1f2328)', border: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))', boxShadow: '0 8px 24px rgba(0,0,0,.18)', font: '12px/1.45 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif' },
      },
        React.createElement('div', { style: { fontSize: 13, fontWeight: 500, marginBottom: 4 } }, t('dialog.title')),
        React.createElement('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8a8f98)', fontSize: 12, marginBottom: 6 } }, t('dialog.desc', { title: request.displayTitle })),
        metaBits.length > 0 && React.createElement('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8a8f98)', fontSize: 11, marginBottom: 6 } }, metaBits.join(' · ')),
        details === null && loadError === null && React.createElement('div', { role: 'status', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #8a8f98)' } }, t('dialog.loading')),
        (error ?? loadError) !== null && React.createElement('div', { role: 'alert', style: { fontSize: 11, color: 'var(--dsw-alias-danger, #d93025)' } }, t('failed') + ': ' + (error ?? loadError)),
        React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 8 } },
          smallButton(t('cancel'), close),
          smallButton(deleting ? t('pending') : t('confirm'), confirm, 'var(--dsw-alias-danger, #d93025)'),
        ),
      )
    }

    /** The `shell.overlay` entry: nothing without a request, otherwise one dialog per request. */
    function DeleteSessionDialog(props) {
      const { useDeleteRequest, settleDeleteRequest, describeSession, deleteSession, t } = props
      const request = useDeleteRequest((pending) => pending)
      if (request === null) return null
      return React.createElement(DeleteSessionForm, {
        key: request.sessionId,
        request, describeSession, deleteSession, onSettle: settleDeleteRequest, t,
      })
    }

    function applySessionDelete(ctx) {
      const deleteRequest = createStore(null)
      /** Ids this page deleted, re-retired after each refresh until the Host agrees. */
      const retired = new Set()
      ctx.effect(() => ctx.locale.register(DELETE_NS, { zh, en }), 'dsh-ux-boost: session delete dictionaries')

      const menuInjected = () => ({
        hooks: { deleteRequest },
        requestSessionDelete: (request) => deleteRequest.set(request),
      })
      const dialogInjected = () => ({
        hooks: { deleteRequest },
        settleDeleteRequest: () => deleteRequest.set(null),
        describeSession: (sessionId) => callHost(ctx, 'describe', { sessionId }),
        deleteSession: async (sessionId) => {
          const result = await callHost(ctx, 'deleteSession', { sessionId })
          retired.add(sessionId)
          const sessions = ctx.get('sessions')
          await sessions?.refresh()
          for (const id of retired) sessions?.handleSessionRemoved(id)
          return result
        },
      })

      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'dsh-ux-boost-session-delete',
        order: 500,
        locale: DELETE_NS,
        inject: menuInjected,
      }, DeleteSessionMenuItem))

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-ux-boost-session-delete',
        locale: DELETE_NS,
        inject: dialogInjected,
      }, DeleteSessionDialog))
    }

    // ─── settings page folding + settings page ───
    // 设置侧栏按用户选择折叠任意设置项；开关、功能说明和全局约束编辑都在「设置 → 体验优化」。

    const FOLD_KEY = 'dsh-ux-boost.settingsFold.v1'
    const SETTINGS_NS = 'uxBoostSettings'
    const SETTINGS_SECTION_ID = 'ux-boost'

    const loadFold = () => {
      try {
        const v = JSON.parse(window.localStorage.getItem(FOLD_KEY) || 'null')
        if (v && typeof v === 'object') {
          return {
            enabled: v.enabled !== false,
            expanded: v.expanded === true,
            folded: Array.isArray(v.folded) ? v.folded.filter(id => typeof id === 'string') : null,
            defaultSection: typeof v.defaultSection === 'string' && v.defaultSection ? v.defaultSection : null,
          }
        }
      } catch { /* 忽略脏数据 */ }
      return { enabled: true, expanded: false, folded: null, defaultSection: null }
    }

    const sectionEntry = (entry) => ({
      id: entry?.options?.id,
      order: entry?.options?.order ?? 0,
      module: entry?.module ?? '',
      label: typeof entry?.options?.label === 'function' ? entry.options.label() : entry?.options?.label,
    })

    /** 显示名排序（忽略大小写），同名的按 id。 */
    const byName = (a, b) => String(a.label || a.id || '').localeCompare(String(b.label || b.id || ''), 'zh-Hans-CN') || String(a.id).localeCompare(String(b.id))

    /** 折叠设置的部分更新：调用方没传 defaultSection 时沿用旧值（修“拨开关就把默认打开项清空”）。 */
    const mergeFoldPatch = (prev, patch) => {
      const p = prev || {}
      const next = patch || {}
      const keepDefault = next.defaultSection !== undefined ? next.defaultSection : p.defaultSection
      return {
        enabled: next.enabled !== false,
        expanded: next.expanded === true,
        folded: Array.isArray(next.folded) ? [...new Set(next.folded.filter(id => typeof id === 'string'))] : null,
        defaultSection: typeof keepDefault === 'string' && keepDefault ? keepDefault : null,
      }
    }

    /** 需要折叠的条目：用户已保存选择时用保存值（仅保留当前存在的 id）；否则默认第三方插件 + 体验优化自己。 */
    const foldedIdsFor = (state, entries) => {
      const existing = new Set(entries.map(entry => entry.id))
      if (Array.isArray(state?.folded)) return state.folded.filter(id => existing.has(id))
      return entries.filter(entry => entry.id === SETTINGS_SECTION_ID || !String(entry.module || '').startsWith('@deepseek-ai/')).map(entry => entry.id)
    }


    function applySettingsFold(ctx) {
      const zh = {
        nav: '体验优化',
        title: '体验优化',
        features: '全局约束提醒 · 侧栏置顶管理 · 会话永久删除 · 设置页折叠 · 模型渠道合并 · HarnessMM 受守卫工具复用与自我改进 · 答案先行 / 精简输出（可选）',
        usageTitle: '功能与入口',
        usageConstraints: '全局约束提醒：每条消息自动附上 ~/.dsh/AGENTS.md；DSH 已内置注入时自动跳过。',
        usagePins: '侧栏置顶管理：左侧栏“更多”菜单里固定或取消入口，重启后保持。',
        usageDelete: '会话永久删除：左侧栏会话行右侧“…”→“删除会话”，出现贴近行的小确认卡片，确认后永久删除。',
        usageFold: '设置页折叠：在本页勾选要折叠的设置项，收进侧栏底部“折叠项”；还可用“打开设置时默认打开”选择进入设置时首先显示哪一页。',
        usageModels: '模型渠道合并：同名模型合并一行，模型名后显示渠道标签（如 CodeArts），不再显示模型上方的分组字样；悬停换渠道，不列 DeepSeek 账号。',
        foldTitle: '设置页折叠',
        enabled: '启用折叠',
        enabledDesc: '关闭后设置侧栏恢复原生平铺。',
        expanded: '展开折叠项',
        expandedDesc: '切换折叠分组的展开或收起；也可直接点击设置侧栏里的分组行。',
        choose: '选择要折叠的设置项',
        chooseDesc: '勾选的设置项会收进设置侧栏底部的折叠分组；当前打开的页面保持可见。',
        foldedCount: '折叠项（{n}）',
        defaultOpen: '打开设置时默认打开',
        defaultOpenDesc: '选中一项，打开设置时直接进入该页；不选则跟随原生默认（第一项）。',
        defaultOpenNone: '跟随原生默认',
        answerFirstTitle: '答案先行 / 精简输出',
        answerFirst: '答案先行 / 精简输出',
        answerFirstDesc: '开启后，每条消息的约束提醒末尾追加一小段中文规则：先给结论、少套话、列表精简、结尾给下一步。默认关闭。',
        usageAnswerFirst: '答案先行 / 精简输出（可选，默认关闭）：打开后，每条消息的约束提醒末尾追加一段简短中文规则（先结论、少套话、列表 ≤5 项、给下一步）；不改 ~/.dsh/AGENTS.md。',
        skillRouterTitle: 'Skill 路由',
        skillRouterDesc: '不用记 skill 名字：按你这条消息的关键词，从本地 skill 目录里做确定性匹配（不调用模型）。',
        skillRouterMode: 'Skill 路由模式',
        skillRouterModeDesc: '关闭 = 不匹配不提醒；仅提醒 = 强匹配时在提醒里建议用某个 skill；自动加载 = 高置信度时直接把 skill 内容加载进来。',
        skillRouterOff: '关闭',
        skillRouterSuggest: '仅提醒',
        skillRouterAuto: '自动加载',
        skillRouterMax: '自动加载最多',
        skillRouterMaxDesc: '自动加载时一次最多加载几个 skill（1–2）。',
        skillRouterTest: '测试匹配',
        skillRouterTestPlaceholder: '输入一句话，例如：帮我做设计审计',
        skillRouterTestBtn: '测试',
        skillRouterTestNone: '没有强匹配（不会提醒）',
        usageSkillRouter: 'Skill 路由：默认「仅提醒」——按消息关键词确定性匹配本地 skill，强匹配才给建议（带命中理由）；可切到「自动加载」或「关闭」。',
      }
      const en = {
        nav: 'UX Boost',
        title: 'UX Boost',
        features: 'Global constraints reminder · Sidebar pin management · Permanent session delete · Settings folding · Model channel merge · HarnessMM guarded reuse and self-improvement · Answer first / terse output (optional)',
        usageTitle: 'Features and entry points',
        usageConstraints: 'Global constraints reminder: every message appends ~/.dsh/AGENTS.md; skipped automatically when DSH already injects it.',
        usagePins: 'Sidebar pin management: pin or unpin entries from the sidebar “More” menu; kept across restarts.',
        usageDelete: 'Permanent session delete: sidebar session row “…” → “Delete session”, then a small card next to the row asks you to confirm before deleting for good.',
        usageFold: 'Settings folding: tick entries here to fold them into the “Folded” group at the bottom of the sidebar; use “Open settings on” to choose the section shown first when settings opens.',
        usageModels: 'Model channel merge: same-name models merge into one row; a channel tag (e.g. CodeArts) follows the model name and provider group headings are hidden; hover to switch channels, no DeepSeek account entry.',
        foldTitle: 'Settings page folding',
        enabled: 'Enable folding',
        enabledDesc: 'Turn off to restore the native flat settings navigation.',
        expanded: 'Expand folded items',
        expandedDesc: 'Toggle the folded group; you can also click the group row in the settings sidebar.',
        choose: 'Choose settings to fold',
        chooseDesc: 'Checked entries move into the folded group at the bottom of the settings sidebar; the page you are viewing stays visible.',
        foldedCount: 'Folded ({n})',
        defaultOpen: 'Open settings on',
        defaultOpenDesc: 'Pick the section to show first when settings opens; leave as native default to use the first item.',
        defaultOpenNone: 'Native default',
        answerFirstTitle: 'Answer first / terse output',
        answerFirst: 'Answer first / terse output',
        answerFirstDesc: 'When on, each message’s constraints reminder ends with a short Chinese rule: lead with the conclusion, skip filler, keep lists short, end with a next step. Off by default.',
        usageAnswerFirst: 'Answer first / terse output (optional, off by default): when enabled, each message’s constraints reminder ends with a short Chinese rule (conclusion first, no filler, lists ≤5, a next step); it does not change ~/.dsh/AGENTS.md.',
        skillRouterTitle: 'Skill routing',
        skillRouterDesc: 'No need to remember skill names: deterministic keyword matching over the local skill index (no model call).',
        skillRouterMode: 'Skill routing mode',
        skillRouterModeDesc: 'Off = no matching; Suggest = show a hint when the match is strong; Auto = load the matched skill content when confidence is high.',
        skillRouterOff: 'Off',
        skillRouterSuggest: 'Suggest only',
        skillRouterAuto: 'Auto load',
        skillRouterMax: 'Auto load at most',
        skillRouterMaxDesc: 'How many skills auto-load may inject per message (1–2).',
        skillRouterTest: 'Test match',
        skillRouterTestPlaceholder: 'Type a sentence, e.g. 帮我做设计审计',
        skillRouterTestBtn: 'Test',
        skillRouterTestNone: 'No strong match (nothing would be suggested)',
        usageSkillRouter: 'Skill routing: default “Suggest only” — deterministic keyword match against local skills, hint only on a strong match (with the reason); switch to “Auto load” or “Off”.',
      }
      ctx.effect(() => ctx.locale.register(SETTINGS_NS, { zh, en }), 'dsh-ux-boost: settings dictionary')

      const store = { state: loadFold(), listeners: new Set() }
      const commit = (next) => {
        store.state = mergeFoldPatch(store.state, next)
        try { window.localStorage.setItem(FOLD_KEY, JSON.stringify(store.state)) } catch { /* 忽略存储不可用 */ }
        for (const listener of [...store.listeners]) listener()
        schedule()
      }
      const subscribe = (listener) => { store.listeners.add(listener); return () => { store.listeners.delete(listener) } }
      const getSnapshot = () => store.state

      let timer = 0
      const listCells = (list) => [...list.children].filter(el => el.tagName === 'BUTTON' && el.dataset.uxfold !== 'head')
      const findNav = () => {
        const lists = document.querySelectorAll('[class*="navList"]')
        for (const list of lists) {
          if (!list.closest || !list.closest('[role="dialog"]')) continue
          if (listCells(list).length >= 3) return list
        }
        return null
      }
      const entries = () => {
        const raw = ctx.slots.entriesOfSlot('settings.section') || []
        return raw.map(sectionEntry).filter(entry => typeof entry.id === 'string').sort((a, b) => a.order - b.order)
      }
      const foldedIdsOf = (state, rowEntries) => foldedIdsFor(state, rowEntries)

      const HEAD_CSS = 'display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;height:36px;padding:6px 14px;border:none;border-radius:0;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer;user-select:none;'
      // 默认打开：按“设置对话框 DOM 身份”判断每一次新的打开（不靠关闭瞬间的 mutation 报点）。
      // 打开瞬间分区/导航可能尚未对齐（动态注册）；等对齐后再判断，届时若已有非首项 active 说明是显式 openSection(id)，尊重它。
      // 点击后校验 aria-current 是否到目标；没到就有限次重试，成功或用户手动改选后收手。
      // 默认打开：每个设置对话框 DOM 只处理一次，状态机 phase: idle → pending → done。
      // - 新对话框先看面板 activeId：显式 actions.openSection(id)（含打开首项）直接 done，不覆盖。
      // - 分区/导航数量未对齐时等待（不放弃）；对齐后若已在目标项则 done。
      // - 点击目标后校验 aria-current；没到就有限次重试（≤6）；用户手动切到别的页立即 done，不再拉回。
      let seenDialog = null
      let defaultAttempt = null // { dialog, phase: 'idle' | 'pending' | 'done', wantedId, tries }
      const activeCellIndex = (cells) => cells.findIndex(cell => cell.getAttribute('aria-current') === 'true')
      // 显式打开会把面板的 activeId 设成具体 id；普通 open() 时是 undefined。
      const explicitActiveIdOf = (list) => {
        try {
          const key = Object.keys(list).find(name => name.startsWith('__reactFiber$'))
          if (!key) return null
          let fiber = list[key]
          for (let depth = 0; fiber && depth < 40; depth++) {
            const props = fiber.memoizedProps
            if (props && typeof props === 'object' && 'activeId' in props && 'rows' in props) {
              return typeof props.activeId === 'string' && props.activeId ? props.activeId : null
            }
            fiber = fiber.return
          }
        } catch { /* 宿主结构变化时退回按 aria-current 判断 */ }
        return null
      }
      const applyDefaultSection = (list, dialog) => {
        const rowEntries = entries()
        const cells = listCells(list)
        if (!defaultAttempt || defaultAttempt.dialog !== dialog) {
          seenDialog = dialog
          defaultAttempt = { dialog, phase: 'idle', wantedId: null, tries: 0 }
          if (explicitActiveIdOf(list)) defaultAttempt.phase = 'done'
        }
        const state = defaultAttempt
        if (state.phase === 'done') return
        if (cells.length !== rowEntries.length) return // 还没对齐：等下一轮
        const activeIdx = activeCellIndex(cells)
        const idxOf = (id) => rowEntries.findIndex(entry => entry.id === id)
        if (state.phase === 'idle') {
          const wanted = store.state.defaultSection
          if (!wanted) { state.phase = 'done'; return }
          const wantedIdx = idxOf(wanted)
          if (wantedIdx < 0) return // 该分区可能稍后才注册上来
          if (activeIdx === wantedIdx) { state.phase = 'done'; return }
          if (activeIdx > 0) { state.phase = 'done'; return } // 非首项已 active：显式打开的页面，尊重它
          state.wantedId = wanted
          state.phase = 'pending'
        }
        const wantedIdx = idxOf(state.wantedId)
        if (wantedIdx < 0) { state.phase = 'done'; return }
        if (activeIdx === wantedIdx) { state.phase = 'done'; return } // 已到目标
        if (state.tries > 0 && activeIdx > 0) { state.phase = 'done'; return } // 用户手动切到别的页（含首项）
        if (state.tries >= 6) { state.phase = 'done'; return }
        state.tries += 1
        cells[wantedIdx].click()
        schedule()
      }
      const sync = () => {
        try {
          const list = findNav()
          if (!list) return
          const rowEntries = entries()
          const cells = listCells(list)
          try { applyDefaultSection(list, list.closest('[role="dialog"]')) } catch { /* 默认定位失败不影响折叠 */ }
          // 数量对不上时宁可不动，避免把入口认错位置。
          if (cells.length !== rowEntries.length) return
          const foldSet = new Set(foldedIdsOf(store.state, rowEntries))
          const foldedIdx = []
          for (let i = 0; i < rowEntries.length; i++) if (foldSet.has(rowEntries[i].id)) foldedIdx.push(i)
          let head = list.querySelector('[data-uxfold="head"]')
          if (!store.state.enabled || foldedIdx.length === 0) {
            if (head) { head.remove(); head = null }
            for (const cell of cells) {
              if (cell.style.display === 'none') cell.style.display = ''
              if (cell.style.order !== '') cell.style.order = ''
            }
            return
          }
          const active = cells.findIndex(cell => cell.getAttribute('aria-current') === 'true')
          const isFlex = /^(flex|grid)$/.test(getComputedStyle(list).display)
          const foldedSet = new Set(foldedIdx)
          for (let i = 0; i < cells.length; i++) {
            const wantOrder = isFlex ? (foldedSet.has(i) ? '2' : '0') : ''
            if (cells[i].style.order !== wantOrder) cells[i].style.order = wantOrder
            const hide = foldedSet.has(i) && !store.state.expanded && i !== active
            const wantDisplay = hide ? 'none' : ''
            if (cells[i].style.display !== wantDisplay) cells[i].style.display = wantDisplay
          }
          if (!head) {
            head = document.createElement('button')
            head.type = 'button'
            head.dataset.uxfold = 'head'
            head.setAttribute('aria-expanded', 'false')
            head.addEventListener('click', () => {
              const latest = loadFold()
              commit({ enabled: latest.enabled, expanded: !latest.expanded, folded: latest.folded, defaultSection: latest.defaultSection })
            })
          }
          if (head.parentElement !== list) list.appendChild(head)
          const t = ctx.locale.bind(SETTINGS_NS)
          const label = (store.state.expanded ? '▾ ' : '▸ ') + t('foldedCount', { n: foldedIdx.length })
          if (head.textContent !== label) head.textContent = label
          const aria = String(store.state.expanded)
          if (head.getAttribute('aria-expanded') !== aria) head.setAttribute('aria-expanded', aria)
          if (head.style.cssText !== HEAD_CSS) head.style.cssText = HEAD_CSS
          if (head.style.order !== '1') head.style.order = '1'
        } catch { /* 绝不因折叠破坏设置页 */ }
      }

      const schedule = () => {
        if (timer) return
        timer = setTimeout(() => { timer = 0; sync() }, 60)
      }

      const ROW_STYLE = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: '14px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)' }
      const TEXT_STYLE = { minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }
      const TITLE_STYLE = { fontSize: 13, lineHeight: '20px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }
      const DESC_STYLE = { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #8a8f98)' }
      const H3_STYLE = { margin: '18px 0 2px', fontSize: 13, lineHeight: '22px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }
      const GUIDE_STYLE = { fontSize: 12, lineHeight: '20px', padding: '3px 0', color: 'var(--dsw-alias-label-secondary, #5b6470)' }

      function SettingsPage(props) {
        const t = props.t || ((key) => key)
        const current = React.useSyncExternalStore(subscribe, getSnapshot)
        const version = React.useSyncExternalStore(
          (notify) => typeof ctx.slots.subscribe === 'function' ? ctx.slots.subscribe('settings.section', notify) : () => {},
          () => typeof ctx.slots.getVersion === 'function' ? ctx.slots.getVersion('settings.section') : 0,
        )
        const sections = entries().sort(byName)
        const foldedIds = foldedIdsFor(current, entries())
        void version
        const [answerFirst, setAnswerFirst] = React.useState(null)
        const [answerFirstBusy, setAnswerFirstBusy] = React.useState(false)
        const [skillRouter, setSkillRouter] = React.useState('suggest')
        const [skillRouterMax, setSkillRouterMax] = React.useState(2)
        const [skillTestQuery, setSkillTestQuery] = React.useState('')
        const [skillTestResult, setSkillTestResult] = React.useState(null)
        React.useEffect(() => {
          let alive = true
          fetch(SETTINGS_ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store' })
            .then(res => (res.ok ? res.json() : null))
            .then(data => {
              if (!alive || !data || data.ok !== true) return
              setAnswerFirst(data.answerFirst === true)
              if (data.skillRouter) setSkillRouter(data.skillRouter)
              if (data.skillRouterMax === 1 || data.skillRouterMax === 2) setSkillRouterMax(data.skillRouterMax)
            })
            .catch(() => {})
          return () => { alive = false }
        }, [])
        const saveSkillRouter = (patch) => {
          const next = { skillRouter, skillRouterMax, ...patch }
          setSkillRouter(next.skillRouter)
          setSkillRouterMax(next.skillRouterMax)
          fetch(SETTINGS_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ skillRouter: next.skillRouter, skillRouterMax: next.skillRouterMax }) })
            .then(res => (res.ok ? res.json() : null))
            .then(data => { if (data && data.ok === true) { setSkillRouter(data.skillRouter); setSkillRouterMax(data.skillRouterMax) } })
            .catch(() => {})
        }
        const runSkillTest = () => {
          const q = String(skillTestQuery || '').trim()
          if (!q) { setSkillTestResult({ query: '', count: 0, matches: [] }); return }
          fetch(SKILL_TEST_ROUTE + '?q=' + encodeURIComponent(q), { headers: { accept: 'application/json' }, cache: 'no-store' })
            .then(res => (res.ok ? res.json() : null))
            .then(data => { if (data && data.ok === true) setSkillTestResult(data) })
            .catch(() => {})
        }
        const toggleAnswerFirst = (next) => {
          setAnswerFirstBusy(true)
          fetch(SETTINGS_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answerFirst: next }) })
            .then(res => (res.ok ? res.json() : null))
            .then(data => { if (data && data.ok === true) setAnswerFirst(data.answerFirst === true) })
            .catch(() => {})
            .then(() => setAnswerFirstBusy(false))
        }
        const toggleFold = (id, checked) => {
          const next = new Set(foldedIds)
          if (checked) next.add(id); else next.delete(id)
          commit({ enabled: current.enabled, expanded: current.expanded, folded: [...next] })
        }
        const makeSwitch = (checked, onChange, label, disabled) => Primitives.Switch
          ? React.createElement(Primitives.Switch, { checked, onChange, label, disabled: Boolean(disabled) })
          : React.createElement('input', { type: 'checkbox', role: 'switch', checked, disabled: Boolean(disabled), 'aria-label': label, onChange: () => onChange(!checked) })
        return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', width: '100%', gap: 0 } },
          React.createElement('h2', { style: { margin: '0 0 4px', fontSize: 18, lineHeight: '28px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, t('title')),
          React.createElement('div', { style: { fontSize: 12, lineHeight: '18px', marginBottom: 8, color: 'var(--dsw-alias-label-tertiary, #8a8f98)' } }, t('features')),
          React.createElement('h3', { style: H3_STYLE }, t('usageTitle')),
          ...['usageConstraints', 'usagePins', 'usageDelete', 'usageFold', 'usageModels', 'usageAnswerFirst', 'usageSkillRouter'].map((key) => React.createElement('div', { key, style: GUIDE_STYLE }, t(key))),
          React.createElement('h3', { style: H3_STYLE }, t('foldTitle')),
          React.createElement('div', { style: ROW_STYLE },
            React.createElement('div', { style: TEXT_STYLE },
              React.createElement('div', { style: TITLE_STYLE }, t('enabled')),
              React.createElement('div', { style: DESC_STYLE }, t('enabledDesc')),
            ),
            makeSwitch(current.enabled, (next) => commit({ enabled: next, expanded: current.expanded, folded: current.folded }), t('enabled'), false),
          ),
          React.createElement('div', { style: ROW_STYLE },
            React.createElement('div', { style: TEXT_STYLE },
              React.createElement('div', { style: TITLE_STYLE }, t('expanded')),
              React.createElement('div', { style: DESC_STYLE }, t('expandedDesc')),
            ),
            makeSwitch(current.expanded, (next) => commit({ enabled: current.enabled, expanded: next, folded: current.folded }), t('expanded'), !current.enabled),
          ),
          React.createElement('div', { style: ROW_STYLE },
            React.createElement('div', { style: TEXT_STYLE },
              React.createElement('div', { style: TITLE_STYLE }, t('defaultOpen')),
              React.createElement('div', { style: DESC_STYLE }, t('defaultOpenDesc')),
            ),
            React.createElement('select', {
              'aria-label': t('defaultOpen'),
              value: current.defaultSection || '',
              disabled: !current.enabled,
              onChange: (event) => commit({ enabled: current.enabled, expanded: current.expanded, folded: current.folded, defaultSection: event.target.value || null }),
              style: { minWidth: 180, padding: '4px 8px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2, #fff)', color: 'var(--dsw-alias-label-primary)', fontSize: 13 },
            },
              React.createElement('option', { value: '' }, t('defaultOpenNone')),
              ...sections.map(section => React.createElement('option', { key: section.id, value: section.id }, section.label || section.id)),
            ),
          ),
          React.createElement('div', { style: { padding: '12px 0 4px' } },
            React.createElement('div', { style: TITLE_STYLE }, t('choose')),
            React.createElement('div', { style: DESC_STYLE }, t('chooseDesc')),
            ...sections.map(section => React.createElement('label', { key: section.id, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)', cursor: current.enabled ? 'pointer' : 'default', opacity: current.enabled ? 1 : 0.5 } },
              React.createElement('input', { type: 'checkbox', checked: foldedIds.includes(section.id), disabled: !current.enabled, onChange: (event) => toggleFold(section.id, event.target.checked) }),
              React.createElement('span', null, section.label || section.id),
            )),
          ),
          React.createElement('h3', { style: H3_STYLE }, t('answerFirstTitle')),
          React.createElement('div', { style: ROW_STYLE },
            React.createElement('div', { style: TEXT_STYLE },
              React.createElement('div', { style: TITLE_STYLE }, t('answerFirst')),
              React.createElement('div', { style: DESC_STYLE }, t('answerFirstDesc')),
            ),
            makeSwitch(answerFirst === true, (next) => toggleAnswerFirst(next), t('answerFirst'), Boolean(answerFirstBusy)),
          ),
          React.createElement('h3', { style: H3_STYLE }, t('skillRouterTitle')),
          React.createElement('div', { style: DESC_STYLE }, t('skillRouterDesc')),
          React.createElement('div', { style: ROW_STYLE },
            React.createElement('div', { style: TEXT_STYLE },
              React.createElement('div', { style: TITLE_STYLE }, t('skillRouterMode')),
              React.createElement('div', { style: DESC_STYLE }, t('skillRouterModeDesc')),
            ),
            React.createElement('select', {
              'aria-label': t('skillRouterMode'),
              value: skillRouter || 'suggest',
              onChange: (event) => saveSkillRouter({ skillRouter: event.target.value }),
              style: { minWidth: 140, padding: '4px 8px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2, #fff)', color: 'var(--dsw-alias-label-primary)', fontSize: 13 },
            },
              React.createElement('option', { value: 'off' }, t('skillRouterOff')),
              React.createElement('option', { value: 'suggest' }, t('skillRouterSuggest')),
              React.createElement('option', { value: 'auto' }, t('skillRouterAuto')),
            ),
          ),
          React.createElement('div', { style: ROW_STYLE },
            React.createElement('div', { style: TEXT_STYLE },
              React.createElement('div', { style: TITLE_STYLE }, t('skillRouterMax')),
              React.createElement('div', { style: DESC_STYLE }, t('skillRouterMaxDesc')),
            ),
            React.createElement('select', {
              'aria-label': t('skillRouterMax'),
              value: skillRouterMax,
              onChange: (event) => saveSkillRouter({ skillRouterMax: Number(event.target.value) }),
              style: { minWidth: 80, padding: '4px 8px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2, #fff)', color: 'var(--dsw-alias-label-primary)', fontSize: 13 },
            },
              React.createElement('option', { value: 1 }, '1'),
              React.createElement('option', { value: 2 }, '2'),
            ),
          ),
          React.createElement('div', { style: { padding: '8px 0 4px' } },
            React.createElement('div', { style: TITLE_STYLE }, t('skillRouterTest')),
            React.createElement('div', { style: { display: 'flex', gap: 8, marginTop: 6 } },
              React.createElement('input', {
                'aria-label': t('skillRouterTest'),
                placeholder: t('skillRouterTestPlaceholder'),
                value: skillTestQuery,
                onChange: (event) => setSkillTestQuery(event.target.value),
                style: { flex: 1, padding: '4px 8px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2, #fff)', color: 'var(--dsw-alias-label-primary)', fontSize: 13 },
              }),
              React.createElement('button', { type: 'button', onClick: () => runSkillTest() }, t('skillRouterTestBtn')),
            ),
            skillTestResult ? React.createElement('div', { style: { fontSize: 12, marginTop: 6 } }, skillTestResult.count > 0 ? skillTestResult.matches.map(m => m.name + ' — ' + m.reason).join(' ; ') : t('skillRouterTestNone')) : null,
          ),
        )
      }

      // 设置页入口：默认也在折叠项里，但当前打开时始终可见。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SETTINGS_SECTION_ID,
        order: 900,
        label: () => ctx.locale.bind(SETTINGS_NS)('nav'),
        locale: SETTINGS_NS,
      }, SettingsPage))

      // DOM 折叠跟随 React 重渲染；组件不可用（如纯 Node 测试）时静默跳过。
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      const observer = new MutationObserver(() => schedule())
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'class', 'style'] })
      schedule()
      ctx.effect(() => () => { observer.disconnect(); if (timer) clearTimeout(timer) }, 'dsh-ux-boost: settings fold observer')
    }

    // ─── model menu: merge same-name models across providers ───
    // 模型菜单里同名/相似名模型合并成一行；一级行只显示模型名，悬停按渠道显示名（如 CodeArts）选渠道，不显示 DeepSeek 账号。

    /** 清理展示名里的价格/促销修饰：' · x0.06'、闲时 5 折、夜间折扣、限时免费等。 */
    const modelCleanName = (name) => String(name || '')
      .replace(/\s*[·•]\s*x\s*\d+(?:\.\d+)?/giu, ' ')
      .replace(/(闲时\s*\d+\s*折|夜间折扣|限时免费)/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
    /** 去掉末尾数字后缀的模型基名：deepseek-v4.1-flash-1214 → deepseek-v4.1-flash。 */
    const modelBaseName = (name) => {
      const cleaned = modelCleanName(name)
      const base = cleaned.replace(/[\s_\-.·]*\d+\s*$/u, '').trim()
      return base || cleaned || String(name || '')
    }
    /** 合并分组键：基名忽略大小写与分隔符，'类似名字'归到同一组。 */
    const modelGroupKey = (name) => modelBaseName(name).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/gu, '')
    /** 渠道短后缀：取清理后名称末尾的数字（v4.1f1017 → 1017）；仅保留解析，不再用于渠道标签。 */
    const modelSuffix = (name) => {
      const m = modelCleanName(name).match(/(\d+)\s*$/u)
      return m ? m[1] : ''
    }
    /** 把模型行按基名分组，只返回成员 > 1 的组（纯函数，供测试）。 */
    const groupModels = (items) => {
      const groups = new Map()
      for (const item of items) {
        const key = modelGroupKey(item.name) || item.modelId
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(item)
      }
      return [...groups.values()].filter(list => list.length > 1)
    }
    /** 渠道标签：统一用渠道显示名（CodeArts/Qwen/Trae…）区分来源（纯函数，供测试）。 */
    const modelChannelTags = (list) => list.map(item => item.providerName || item.providerId || '')

    /** 渠道列表（去掉 DeepSeek 账号；纯函数，供测试）。 */
    const modelChannels = (list, tags) => list
      .map((item, index) => ({ item, tag: tags[index] }))
      .filter(entry => entry.item.providerId !== 'deepseek-account')

    function applyModelMerge(ctx) {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
      let timer = 0
      let panel = null
      let hideTimer = 0

      const closePanel = () => { if (panel) { panel.remove(); panel = null } }
      const scheduleClose = () => {
        if (hideTimer) return
        hideTimer = setTimeout(() => { hideTimer = 0; closePanel() }, 180)
      }

      const openPanel = (repBtn, list, tags, base) => {
        if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0 }
        // 渠道列表里去掉 DeepSeek 账号（deepseek-account），不展示也不可选。
        const visible = modelChannels(list, tags)
        if (visible.length === 0) { closePanel(); return }
        const key = visible.map(entry => entry.item.providerId + '/' + entry.item.modelId + ':' + entry.tag).join('|')
        if (panel && panel.dataset.uxmergeFor === key) return
        closePanel()
        const rect = repBtn.getBoundingClientRect()
        const el = document.createElement('div')
        el.dataset.uxmergePanel = ''
        el.dataset.uxmergeFor = key
        el.style.cssText = 'position:fixed;z-index:9999;display:flex;flex-direction:column;gap:2px;min-width:150px;max-width:280px;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);border:0.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));box-shadow:0 8px 24px rgba(0,0,0,.18);'
        for (let i = 0; i < visible.length; i++) {
          const item = visible[i].item
          const tag = visible[i].tag
          const selected = item.btn.getAttribute('aria-checked') === 'true'
          const row = document.createElement('button')
          row.type = 'button'
          row.dataset.uxmergeChannel = tag
          row.textContent = base + ' · ' + tag
          row.title = item.name + ' (' + item.providerName + ')'
          row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:6px 10px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer;white-space:nowrap;'
          if (selected) row.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))'
          // 面板挂在 body 上：阻止事件冒泡到 document，否则菜单的 closeOutside 会在点击前关掉菜单。
          const keep = (event) => { event.preventDefault(); event.stopPropagation() }
          row.addEventListener('pointerdown', keep)
          row.addEventListener('mousedown', keep)
          row.addEventListener('mouseenter', () => { row.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.08))' })
          row.addEventListener('mouseleave', () => { row.style.background = selected ? 'var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))' : 'transparent' })
          row.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); closePanel(); item.btn.click() })
          el.appendChild(row)
        }
        document.body.appendChild(el)
        const pr = el.getBoundingClientRect()
        let left = rect.right + 6
        if (left + pr.width > window.innerWidth - 8) left = Math.max(8, rect.left - pr.width - 6)
        let top = rect.top
        if (top + pr.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - pr.height - 8)
        el.style.left = left + 'px'
        el.style.top = top + 'px'
        el.addEventListener('pointerdown', (event) => event.stopPropagation())
        el.addEventListener('mousedown', (event) => event.stopPropagation())
        el.addEventListener('mouseenter', () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0 } })
        el.addEventListener('mouseleave', scheduleClose)
        panel = el
      }

      /** 最近一次菜单扫描得到的合并信息（菜单关闭后仍用于更新触发器）。 */
      let lastMerge = []
      const applyTrigger = () => {
        try {
          const triggerBtn = document.querySelector('button[aria-label^="选择模型"]')
          const triggerHolder = triggerBtn?.querySelector('[data-model-id]')
          if (!triggerHolder) return
          const tProvider = triggerHolder.getAttribute('data-provider-id') || ''
          const tModel = triggerHolder.getAttribute('data-model-id') || ''
          const hit = lastMerge.find(info => info.providerId === tProvider && info.modelId === tModel && info.merged)
          const parent = triggerHolder.parentElement
          let tLabel = parent?.querySelector('[data-uxmerge-trigger]')
          if (hit && parent) {
            if (!tLabel) {
              tLabel = document.createElement('span')
              tLabel.dataset.uxmergeTrigger = ''
              tLabel.style.cssText = 'display:inline-flex;align-items:center;gap:4px;min-width:0;overflow:hidden;white-space:nowrap;'
              const nameSpan = document.createElement('span')
              nameSpan.textContent = hit.merged.base
              nameSpan.style.cssText = 'overflow:hidden;text-overflow:ellipsis;'
              const tag = document.createElement('span')
              tag.textContent = hit.merged.tag
              tag.style.cssText = 'flex:none;padding:0 5px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06));color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:11px;line-height:16px;'
              tLabel.append(nameSpan, tag)
              triggerHolder.style.display = 'none'
              parent.appendChild(tLabel)
            } else {
              const spans = tLabel.children
              if (spans[0] && spans[0].textContent !== hit.merged.base) spans[0].textContent = hit.merged.base
              if (spans[1] && spans[1].textContent !== hit.merged.tag) spans[1].textContent = hit.merged.tag
            }
          } else if (tLabel) {
            tLabel.remove()
            if (triggerHolder.style.display === 'none') triggerHolder.style.display = ''
          }
        } catch { /* 触发器合并失败不影响菜单 */ }
      }

      const sync = () => {
        try {
          const menu = document.querySelector('[data-model-menu]')
          if (!menu) { closePanel(); applyTrigger(); return }
          const rows = [...menu.querySelectorAll('button[role="menuitemradio"]')].filter(btn => btn.querySelector('[data-model-id]'))
          const infos = rows.map(btn => {
            const holder = btn.querySelector('[data-model-id]')
            const group = btn.closest('[data-menu-group]')
            const heading = group?.querySelector('[data-menu-group-heading]')?.textContent?.trim() || ''
            return {
              btn, holder,
              providerId: holder.getAttribute('data-provider-id') || '',
              modelId: holder.getAttribute('data-model-id') || '',
              name: (holder.textContent || '').trim(),
              providerName: heading || holder.getAttribute('data-provider-id') || '',
              merged: null,
            }
          })
          for (const list of groupModels(infos)) {
            const tags = modelChannelTags(list)
            const selected = list.find(item => item.btn.getAttribute('aria-checked') === 'true')
            const rep = selected || list[0]
            const base = modelBaseName(list[0].name) || list[0].name
            for (let i = 0; i < list.length; i++) list[i].merged = { rep, base, tag: tags[i], list, tags }
          }
          if (infos.length > 0) lastMerge = infos
          for (const info of infos) {
            const m = info.merged
            const isRep = Boolean(m) && m.rep === info
            const wantHide = Boolean(m) && !isRep
            const curHide = info.btn.style.display === 'none'
            if (wantHide !== curHide) info.btn.style.display = wantHide ? 'none' : ''
            const existing = info.btn.querySelector('[data-uxmerge-label]')
            if (isRep) {
              if (!existing) {
                const label = document.createElement('span')
                label.dataset.uxmergeLabel = ''
                label.style.cssText = 'display:inline-flex;align-items:center;gap:4px;min-width:0;overflow:hidden;white-space:nowrap;'
                const nameSpan = document.createElement('span')
                nameSpan.textContent = m.base
                nameSpan.style.cssText = 'overflow:hidden;text-overflow:ellipsis;'
                const tagSpan = document.createElement('span')
                tagSpan.dataset.uxmergeTag = ''
                tagSpan.textContent = m.tag
                tagSpan.style.cssText = 'flex:none;padding:0 5px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06));color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:11px;line-height:16px;'
                const caret = document.createElement('span')
                caret.textContent = '▾'
                caret.style.cssText = 'flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary,#8a8f98);'
                // 渠道标签统一放在模型名后面，模型上方不再显示分组标题。
                label.append(nameSpan, tagSpan, caret)
                info.holder.style.display = 'none'
                info.holder.parentElement.appendChild(label)
              } else {
                const spans = existing.children
                if (spans[0] && spans[0].textContent !== m.base) spans[0].textContent = m.base
                if (spans[1] && spans[1].textContent !== m.tag) spans[1].textContent = m.tag
              }
              info.btn.onmouseenter = () => openPanel(info.btn, m.list, m.tags, m.base)
              info.btn.onmouseleave = scheduleClose
            } else {
              if (existing) existing.remove()
              if (info.holder.style.display === 'none') info.holder.style.display = ''
              if (info.btn.onmouseenter) { info.btn.onmouseenter = null; info.btn.onmouseleave = null }
            }
          }
          for (const info of infos) {
            const parent = info.holder.parentElement
            let tagEl = parent ? parent.querySelector(':scope > [data-uxmerge-tag]') : null
            if (info.merged) {
              if (tagEl) tagEl.remove()
            } else if (tagEl) {
              if (tagEl.textContent !== info.providerName) tagEl.textContent = info.providerName
            } else if (parent && info.providerName) {
              tagEl = document.createElement('span')
              tagEl.dataset.uxmergeTag = ''
              tagEl.textContent = info.providerName
              tagEl.style.cssText = 'flex:none;padding:0 5px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06));color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:11px;line-height:16px;'
              parent.appendChild(tagEl)
            }
          }
          for (const group of menu.querySelectorAll('[data-menu-group]')) {
            const heading = group.querySelector(':scope > [data-menu-group-heading]')
            if (heading && heading.style.display !== 'none') heading.style.display = 'none'
            const buttons = [...group.querySelectorAll('button[role="menuitemradio"]')].filter(b => b.querySelector('[data-model-id]'))
            const allHidden = buttons.length > 0 && buttons.every(b => b.style.display === 'none')
            if (allHidden) { if (group.style.display !== 'none') group.style.display = 'none' }
            else if (group.style.display === 'none') group.style.display = ''
          }
          applyTrigger()
        } catch { /* 绝不因合并破坏模型菜单 */ }
      }

      const schedule = () => {
        if (timer) return
        timer = setTimeout(() => { timer = 0; sync() }, 60)
      }

      const observer = new MutationObserver(() => schedule())
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['aria-checked', 'class', 'style'] })
      schedule()
      ctx.effect(() => () => { observer.disconnect(); if (timer) clearTimeout(timer); if (hideTimer) clearTimeout(hideTimer); closePanel() }, 'dsh-ux-boost: model merge observer')
    }

    function apply(ctx) {
      applyPins(ctx)
      try { applySessionDelete(ctx) } catch (error) { console.error('[dsh-ux-boost] session delete UI failed to register:', error) }
      try { applySettingsFold(ctx) } catch (error) { console.error('[dsh-ux-boost] settings fold failed to register:', error) }
      try { applyModelMerge(ctx) } catch (error) { console.error('[dsh-ux-boost] model merge failed to register:', error) }
    }

    return { name: 'dsh-ux-boost', inject: ['slots', 'locale', 'connection'], apply, __test__: { loadFold, foldedIdsFor, mergeFoldPatch, byName, modelCleanName, modelBaseName, modelGroupKey, modelSuffix, groupModels, modelChannelTags, modelChannels } }
  },
})