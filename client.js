/**
 * dsh-ux-boost — Client half (single file).
 *
 * 1. Sidebar panel pin policy: on first enable unpin every customizable panel
 *    (plugins and the More menu are fixed); afterwards remember manual pins in
 *    /api/dsh-ux-boost/pins, with localStorage as a fallback.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-ux-boost',
  factory(require) {
    const React = require('react')

    const FIXED_PANEL_ID = 'plugins'
    const ROUTE = '/api/dsh-ux-boost/pins'
    const SETTINGS_ROUTE = '/api/dsh-ux-boost/settings'
    const SKILL_TEST_ROUTE = '/api/dsh-ux-boost/skill-router'
    const STORAGE_KEY = 'dsh-ux-boost.pins.v1'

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
  "nav": "体验优化",
  "title": "体验优化",
  "settingsIntro": "调整体验优化插件。更改会自动保存并立即生效。",
  "loadingSettings": "正在加载设置…",
  "loadFailed": "设置加载失败，请检查连接后重试。",
  "retryLoad": "重新加载",
  "statusIdle": "更改后会自动保存。",
  "statusSaving": "保存中…",
  "statusSaved": "已保存",
  "statusSaveFailed": "保存失败：{message}",
  "foldTitle": "设置页折叠",
  "enabled": "启用折叠",
  "enabledDesc": "关闭后设置侧栏恢复原生平铺。",
  "expanded": "展开折叠项",
  "expandedDesc": "切换折叠分组的展开或收起；也可直接点击设置侧栏里的分组行。",
  "choose": "选择要折叠的设置项",
  "chooseDesc": "勾选的设置项会收进设置侧栏底部的折叠分组；当前打开的页面保持可见。",
  "foldedCount": "折叠项（{n}）",
  "defaultOpen": "打开设置时默认打开",
  "defaultOpenDesc": "选中一项，打开设置时直接进入该页；不选则跟随原生默认（第一项）。",
  "defaultOpenNone": "跟随原生默认",
  "answerFirstTitle": "答案先行 / 精简输出",
  "answerFirstDesc": "选 off 不追加；concise 为原规则；caveman / ultracave 按 Say less 要点更短。只改助手回复风格，不改用户的 prompt。",
  "answerFirstOff": "关闭（off，默认）",
  "answerFirstConcise": "concise（现有规则）",
  "answerFirstCaveman": "caveman",
  "answerFirstUltracave": "ultracave",
  "contextSlimTitle": "大输出瘦身",
  "contextSlimDesc": "开启后，超过阈值的工具结果原文存到 context-store，模型只看到前 40 行摘要、文件路径和 ctx_search 搜全文的提示。默认关闭。",
  "contextSlimMax": "阈值（字节）",
  "contextSlimMaxDesc": "单个工具结果超过这个字节数才瘦身（默认 32768 = 32 KB）。",
  "skillRouterTitle": "Skill 路由",
  "skillRouterDesc": "按本条消息的关键词，从本地 skill 目录确定性匹配（不调用模型）。",
  "skillRouterMode": "Skill 路由模式",
  "skillRouterModeDesc": "关闭 = 不匹配不提醒；仅提醒 = 强匹配时在提醒里建议用某个 skill；自动加载 = 高置信度时直接把 skill 内容加载进来。",
  "skillRouterOff": "关闭",
  "skillRouterSuggest": "仅提醒",
  "skillRouterAuto": "自动加载",
  "skillRouterMax": "自动加载最多",
  "skillRouterMaxDesc": "自动加载时一次最多加载几个 skill：填 1–99，或勾选不限制（命中多少加载多少）。",
  "skillRouterMaxUnlimited": "不限制",
  "skillRouterTest": "测试匹配",
  "skillRouterTestPlaceholder": "输入一句话，例如：帮我做设计审计",
  "skillRouterTestBtn": "测试",
  "skillRouterTestNone": "没有强匹配（不会提醒）",
  "skillRouterTestFailed": "测试失败，请重试。",
  "aboutTitle": "关于这些设置",
  "aboutText": "全局约束提醒常开；侧栏置顶在左侧栏“更多”菜单里设置；模型渠道合并直接在选择模型时生效。其余设置都在本页。"
}
      const en = {
  "nav": "UX Boost",
  "title": "UX Boost",
  "settingsIntro": "Settings for the UX Boost plugin. Changes save automatically and take effect immediately.",
  "loadingSettings": "Loading settings…",
  "loadFailed": "Could not load settings. Check the connection and try again.",
  "retryLoad": "Reload",
  "statusIdle": "Changes save automatically.",
  "statusSaving": "Saving…",
  "statusSaved": "Saved",
  "statusSaveFailed": "Save failed: {message}",
  "foldTitle": "Settings page folding",
  "enabled": "Enable folding",
  "enabledDesc": "Turn off to restore the native flat settings navigation.",
  "expanded": "Expand folded items",
  "expandedDesc": "Toggle the folded group; you can also click the group row in the settings sidebar.",
  "choose": "Choose settings to fold",
  "chooseDesc": "Checked entries move into the folded group at the bottom of the settings sidebar; the page you are viewing stays visible.",
  "foldedCount": "Folded ({n})",
  "defaultOpen": "Open settings on",
  "defaultOpenDesc": "Pick the section to show first when settings opens; leave as native default to use the first item.",
  "defaultOpenNone": "Native default",
  "answerFirstTitle": "Answer-first / terse output",
  "answerFirstDesc": "off adds nothing; concise is the original rule; caveman / ultracave follow the Say less points. Changes only the reply style, never the user’s prompt.",
  "answerFirstOff": "Off (default)",
  "answerFirstConcise": "concise (existing rule)",
  "answerFirstCaveman": "caveman",
  "answerFirstUltracave": "ultracave",
  "contextSlimTitle": "Context slim",
  "contextSlimDesc": "When on, an oversized tool result is saved in context-store; the model sees only a first-40-lines summary, the file path and a ctx_search hint. Off by default.",
  "contextSlimMax": "Threshold (bytes)",
  "contextSlimMaxDesc": "A single tool result is slimmed only above this many bytes (default 32768 = 32 KB).",
  "skillRouterTitle": "Skill routing",
  "skillRouterDesc": "Deterministic keyword matching over the local skill index for this message (no model call).",
  "skillRouterMode": "Skill routing mode",
  "skillRouterModeDesc": "Off = no matching; Suggest = show a hint when the match is strong; Auto = load the matched skill content when confidence is high.",
  "skillRouterOff": "Off",
  "skillRouterSuggest": "Suggest only",
  "skillRouterAuto": "Auto load",
  "skillRouterMax": "Auto load at most",
  "skillRouterMaxDesc": "How many skills auto-load may inject per message: enter 1–99, or check No limit to load every match.",
  "skillRouterMaxUnlimited": "No limit",
  "skillRouterTest": "Test match",
  "skillRouterTestPlaceholder": "Type a sentence, e.g. 帮我做设计审计",
  "skillRouterTestBtn": "Test",
  "skillRouterTestNone": "No strong match (nothing would be suggested)",
  "skillRouterTestFailed": "Test failed. Try again.",
  "aboutTitle": "About these settings",
  "aboutText": "The global constraints reminder is always on. Sidebar pins live in the sidebar More menu; model channel merge works directly in the model picker. Everything else is on this page."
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

      const UXB_CSS = [
        '.uxb-settings{box-sizing:border-box;display:flex;flex-direction:column;width:100%;max-width:760px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-primary)}',
        '.uxb-settings *{box-sizing:border-box}',
        '.uxb-title{margin:0 0 4px;font-size:18px;line-height:1.3;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.uxb-lead{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.uxb-status{min-height:20px;margin:8px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.uxb-status[data-tone="error"]{color:var(--dsw-alias-state-error-primary)}',
        '.uxb-status[data-tone="success"]{color:var(--dsw-alias-state-success-primary)}',
        '.uxb-section{padding:14px 0 4px;border-top:0.5px solid var(--dsw-alias-border-l1)}',
        '.uxb-section > h3{margin:0 0 2px;font-size:14px;line-height:1.4;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.uxb-section > p{margin:0 0 4px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.uxb-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:16px;align-items:center;padding:9px 0}',
        '.uxb-row + .uxb-row{border-top:0.5px solid var(--dsw-alias-border-l1)}',
        '.uxb-rowtext{min-width:0}',
        '.uxb-label{font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary)}',
        '.uxb-desc{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
        '.uxb-ctl{display:flex;align-items:center;gap:8px;justify-self:end;max-width:100%}',
        '.uxb-select,.uxb-input{font:inherit;font-size:13px;min-height:32px;padding:4px 8px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);max-width:100%}',
        '.uxb-input-num{width:110px}',
        '.uxb-btn{font:inherit;font-size:12px;min-height:32px;padding:4px 12px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);cursor:pointer}',
        '.uxb-switch{display:inline-flex;align-items:center;gap:8px;min-height:32px;padding:0;border:0;background:none;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}',
        '.uxb-switch:disabled,.uxb-btn:disabled,.uxb-select:disabled,.uxb-input:disabled{cursor:not-allowed;opacity:.55}',
        '.uxb-switch-track{position:relative;width:36px;height:20px;flex:none;border-radius:999px;background:var(--dsw-alias-state-idle-primary);transition:background-color .18s ease-out}',
        '.uxb-switch[aria-checked="true"] .uxb-switch-track{background:var(--dsw-alias-brand-primary)}',
        '.uxb-switch-thumb{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .18s ease-out}',
        '.uxb-switch[aria-checked="true"] .uxb-switch-thumb{transform:translateX(16px)}',
        '.uxb-settings button:focus-visible,.uxb-settings select:focus-visible,.uxb-settings input:focus-visible,.uxb-settings summary:focus-visible{outline:2px solid var(--dsw-alias-label-primary) !important;outline-offset:2px}',
        '.uxb-check{display:flex;align-items:center;gap:8px;min-height:32px;padding:2px 0;font-size:13px;cursor:pointer}',
        '.uxb-check input{width:16px;height:16px}',
        '.uxb-details{margin-top:10px;padding-top:8px;border-top:0.5px solid var(--dsw-alias-border-l1)}',
        '.uxb-details summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.uxb-details p{margin:8px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.uxb-testresult{margin-top:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '@media (max-width:520px){.uxb-row{grid-template-columns:minmax(0,1fr);gap:4px}.uxb-ctl{justify-self:start}}',
        '@media (prefers-reduced-motion:reduce){.uxb-switch-track,.uxb-switch-thumb{transition:none}}'
      ].join('\n')

      const isSkillRouterMax = (value) => value === 0 || (Number.isInteger(value) && value >= 1 && value <= 99)

      function SettingsPage(props) {
        const t = props.t || ((key) => key)
        const h = React.createElement
        const current = React.useSyncExternalStore(subscribe, getSnapshot)
        const version = React.useSyncExternalStore(
          (notify) => typeof ctx.slots.subscribe === 'function' ? ctx.slots.subscribe('settings.section', notify) : () => {},
          () => typeof ctx.slots.getVersion === 'function' ? ctx.slots.getVersion('settings.section') : 0,
        )
        const sections = entries().sort(byName)
        const foldedIds = foldedIdsFor(current, entries())
        void version
        const [answerFirstStyle, setAnswerFirstStyle] = React.useState('off')
        const [answerFirstBusy, setAnswerFirstBusy] = React.useState(false)
        const [contextSlim, setContextSlim] = React.useState(false)
        const [contextSlimMaxBytes, setContextSlimMaxBytes] = React.useState(32768)
        const [skillRouter, setSkillRouter] = React.useState('suggest')
        const [skillRouterMax, setSkillRouterMax] = React.useState(2)
        const [skillTestQuery, setSkillTestQuery] = React.useState('')
        const [skillTestResult, setSkillTestResult] = React.useState(null)
        const [skillTestBusy, setSkillTestBusy] = React.useState(false)
        const [skillTestError, setSkillTestError] = React.useState('')
        const [phase, setPhase] = React.useState('loading')
        const [saveState, setSaveState] = React.useState('idle')
        const [saveError, setSaveError] = React.useState('')
        const [reloadKey, setReloadKey] = React.useState(0)
        React.useEffect(() => {
          let alive = true
          setPhase('loading')
          setSaveState('idle')
          fetch(SETTINGS_ROUTE, { headers: { accept: 'application/json' }, cache: 'no-store' })
            .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() })
            .then(data => {
              if (!alive) return
              if (!data || data.ok !== true) throw new Error('bad settings payload')
              setAnswerFirstStyle(typeof data.answerFirstStyle === 'string' ? data.answerFirstStyle : (data.answerFirst === true ? 'concise' : 'off'))
              setContextSlim(data.contextSlim === true)
              if (typeof data.contextSlimMaxBytes === 'number' && data.contextSlimMaxBytes > 0) setContextSlimMaxBytes(data.contextSlimMaxBytes)
              if (data.skillRouter) setSkillRouter(data.skillRouter)
              if (isSkillRouterMax(data.skillRouterMax)) setSkillRouterMax(data.skillRouterMax)
              setPhase('ready')
            })
            .catch(() => { if (alive) setPhase('failed') })
          return () => { alive = false }
        }, [reloadKey])
        const saveSetting = (payload, apply) => {
          setSaveState('saving')
          setSaveError('')
          return fetch(SETTINGS_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
            .then(async res => {
              const data = await res.json().catch(() => null)
              if (!res.ok || !data || data.ok !== true) throw new Error((data && data.message) || ('HTTP ' + res.status))
              return data
            })
            .then(data => { if (apply) apply(data); setSaveState('saved') })
            .catch(error => { setSaveState('failed'); setSaveError(String((error && error.message) || error || '')) })
        }
        const saveSkillRouter = (patch) => {
          const next = { skillRouter, skillRouterMax, ...patch }
          setSkillRouter(next.skillRouter)
          setSkillRouterMax(next.skillRouterMax)
          return saveSetting({ skillRouter: next.skillRouter, skillRouterMax: next.skillRouterMax }, data => {
            if (data.skillRouter) setSkillRouter(data.skillRouter)
            if (isSkillRouterMax(data.skillRouterMax)) setSkillRouterMax(data.skillRouterMax)
          })
        }
        const runSkillTest = () => {
          const q = String(skillTestQuery || '').trim()
          if (!q) { setSkillTestError(''); setSkillTestResult({ query: '', count: 0, matches: [] }); return }
          setSkillTestBusy(true)
          setSkillTestError('')
          setSkillTestResult(null)
          fetch(SKILL_TEST_ROUTE + '?q=' + encodeURIComponent(q), { headers: { accept: 'application/json' }, cache: 'no-store' })
            .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() })
            .then(data => { if (!data || data.ok !== true) throw new Error('bad skill test payload'); setSkillTestResult(data) })
            .catch(() => { setSkillTestError(t('skillRouterTestFailed')) })
            .then(() => setSkillTestBusy(false))
        }
        const saveAnswerFirstStyle = (next) => {
          setAnswerFirstBusy(true)
          setAnswerFirstStyle(next)
          return saveSetting({ answerFirstStyle: next }, data => setAnswerFirstStyle(data.answerFirstStyle || next)).then(() => setAnswerFirstBusy(false))
        }
        const saveContextSlim = (patch) => {
          const next = { contextSlim, contextSlimMaxBytes, ...patch }
          setContextSlim(next.contextSlim)
          setContextSlimMaxBytes(next.contextSlimMaxBytes)
          return saveSetting({ contextSlim: next.contextSlim, contextSlimMaxBytes: next.contextSlimMaxBytes }, data => {
            setContextSlim(data.contextSlim === true)
            if (typeof data.contextSlimMaxBytes === 'number' && data.contextSlimMaxBytes > 0) setContextSlimMaxBytes(data.contextSlimMaxBytes)
          })
        }
        const toggleFold = (id, checked) => {
          const now = loadFold()
          const base = Array.isArray(now.folded) ? now.folded : []
          const next = checked ? Array.from(new Set([...base, id])) : base.filter(x => x !== id)
          commit({ enabled: now.enabled, expanded: now.expanded, folded: next, defaultSection: now.defaultSection })
          setSaveState('saved'); setSaveError('')
        }
        const makeSwitch = (checked, onChange, label, disabled) => h('button', {
          type: 'button', role: 'switch', className: 'uxb-switch',
          'aria-checked': checked === true ? 'true' : 'false',
          'aria-label': label, disabled: Boolean(disabled), onClick: () => onChange(!checked),
        }, h('span', { 'aria-hidden': 'true', className: 'uxb-switch-track' }, h('span', { className: 'uxb-switch-thumb' })), h('span', null, label))
        const row = (key, label, desc, control) => h('div', { className: 'uxb-row', key },
          h('div', { className: 'uxb-rowtext' },
            label ? h('div', { className: 'uxb-label' }, label) : null,
            desc ? h('div', { className: 'uxb-desc' }, desc) : null),
          h('div', { className: 'uxb-ctl' }, control))
        const option = (value, label) => h('option', { key: value, value }, label)
        const statusText = phase === 'loading' ? t('loadingSettings')
          : phase === 'failed' ? t('loadFailed')
          : saveState === 'saving' ? t('statusSaving')
          : saveState === 'saved' ? t('statusSaved')
          : saveState === 'failed' ? t('statusSaveFailed', { message: saveError || '' })
          : t('statusIdle')
        const statusTone = phase === 'failed' || saveState === 'failed' ? 'error' : saveState === 'saved' ? 'success' : 'info'
        const ready = phase !== 'loading' && phase !== 'failed'

        return h('div', { className: 'uxb-settings' },
          h('style', null, UXB_CSS),
          h('header', { className: 'uxb-head' },
            h('h2', { className: 'uxb-title' }, t('title')),
            h('p', { className: 'uxb-lead' }, t('settingsIntro'))),
          h('div', { className: 'uxb-status', role: 'status', 'aria-live': 'polite', 'data-tone': statusTone }, statusText),
          phase === 'failed' ? h('button', { type: 'button', className: 'uxb-btn', onClick: () => setReloadKey((reloadKey || 0) + 1) }, t('retryLoad')) : null,
          ready ? h(React.Fragment, null,
            h('section', { className: 'uxb-section' },
              h('h3', null, t('answerFirstTitle')),
              h('div', { className: 'uxb-row' },
                h('div', { className: 'uxb-rowtext' }, h('div', { className: 'uxb-desc' }, t('answerFirstDesc'))),
                h('div', { className: 'uxb-ctl' }, h('select', {
                  className: 'uxb-select', 'aria-label': t('answerFirstTitle'),
                  value: answerFirstStyle || 'off', disabled: Boolean(answerFirstBusy),
                  onChange: (event) => saveAnswerFirstStyle(event.target.value),
                },
                  option('off', t('answerFirstOff')), option('concise', t('answerFirstConcise')),
                  option('caveman', t('answerFirstCaveman')), option('ultracave', t('answerFirstUltracave')))))),
            h('section', { className: 'uxb-section' },
              h('h3', null, t('contextSlimTitle')),
              row('contextSlim', null, t('contextSlimDesc'), makeSwitch(contextSlim, (next) => saveContextSlim({ contextSlim: next }), t('contextSlimTitle'), false)),
              row('contextSlimMax', t('contextSlimMax'), t('contextSlimMaxDesc'),
                h('input', {
                  type: 'number', className: 'uxb-input uxb-input-num', min: 1024, step: 1024,
                  'aria-label': t('contextSlimMax'), value: contextSlimMaxBytes || '',
                  onChange: (event) => { const n = Number(event.target.value); if (Number.isFinite(n) && n >= 1024) saveContextSlim({ contextSlimMaxBytes: Math.floor(n) }) },
                }))),
            h('section', { className: 'uxb-section' },
              h('h3', null, t('foldTitle')),
              row('foldEnabled', null, t('enabledDesc'), makeSwitch(current.enabled, (next) => {
                const now = loadFold()
                commit({ enabled: next, expanded: now.expanded, folded: now.folded, defaultSection: now.defaultSection })
                setSaveState('saved'); setSaveError('')
              }, t('enabled'), false)),
              row('foldExpanded', null, t('expandedDesc'), makeSwitch(current.expanded, (next) => {
                const now = loadFold()
                commit({ enabled: now.enabled, expanded: next, folded: now.folded, defaultSection: now.defaultSection })
                setSaveState('saved'); setSaveError('')
              }, t('expanded'), !current.enabled)),
              row('defaultOpen', t('defaultOpen'), t('defaultOpenDesc'), h('select', {
                className: 'uxb-select', 'aria-label': t('defaultOpen'), value: current.defaultSection || '',
                disabled: !current.enabled,
                onChange: (event) => { const now = loadFold(); commit({ enabled: now.enabled, expanded: now.expanded, folded: now.folded, defaultSection: event.target.value || null }); setSaveState('saved'); setSaveError('') },
              }, h('option', { value: '' }, t('defaultOpenNone')), sections.map(s => h('option', { key: s.id, value: s.id }, s.label || s.id)))),
              h('fieldset', { className: 'uxb-fieldset', disabled: !current.enabled, style: { border: 0, padding: 0, margin: 0 } },
                h('legend', { className: 'uxb-label' }, t('choose')),
                h('div', { className: 'uxb-desc' }, t('chooseDesc')),
                sections.map(s => h('label', { className: 'uxb-check', key: s.id },
                  h('input', { type: 'checkbox', checked: foldedIds.includes(s.id), disabled: !current.enabled, onChange: (event) => toggleFold(s.id, event.target.checked) }),
                  h('span', null, s.label || s.id))),
                h('div', { className: 'uxb-desc' }, t('foldedCount', { n: foldedIds.length })))),
            h('section', { className: 'uxb-section' },
              h('h3', null, t('skillRouterTitle')),
              h('p', null, t('skillRouterDesc')),
              row('skillRouterMode', t('skillRouterMode'), t('skillRouterModeDesc'), h('select', {
                className: 'uxb-select', 'aria-label': t('skillRouterMode'), value: skillRouter || 'suggest',
                onChange: (event) => saveSkillRouter({ skillRouter: event.target.value }),
              }, option('off', t('skillRouterOff')), option('suggest', t('skillRouterSuggest')), option('auto', t('skillRouterAuto')))),
              row('skillRouterMax', t('skillRouterMax'), t('skillRouterMaxDesc'), h(React.Fragment, null,
                h('input', {
                  type: 'number', className: 'uxb-input uxb-input-num', min: 1, max: 99, step: 1,
                  'aria-label': t('skillRouterMax'), value: skillRouterMax === 0 ? '' : skillRouterMax,
                  disabled: skillRouterMax === 0, placeholder: skillRouterMax === 0 ? t('skillRouterMaxUnlimited') : '1–99',
                  onChange: (event) => { const n = Number(event.target.value); if (Number.isInteger(n) && n >= 1 && n <= 99) saveSkillRouter({ skillRouterMax: n }) },
                }),
                h('label', { className: 'uxb-check' },
                  h('input', { type: 'checkbox', checked: skillRouterMax === 0, onChange: (event) => saveSkillRouter({ skillRouterMax: event.target.checked ? 0 : 2 }) }),
                  h('span', null, t('skillRouterMaxUnlimited'))))),
              row('skillTest', t('skillRouterTest'), null, h('div', { className: 'uxb-ctl' },
                h('input', { className: 'uxb-input', 'aria-label': t('skillRouterTest'), placeholder: t('skillRouterTestPlaceholder'), value: skillTestQuery || '', onChange: (event) => setSkillTestQuery(event.target.value), onKeyDown: (event) => { if (event.key === 'Enter') runSkillTest() } }),
                h('button', { type: 'button', className: 'uxb-btn', disabled: skillTestBusy, onClick: runSkillTest }, t('skillRouterTestBtn')))),
              skillTestError ? h('div', { className: 'uxb-testresult', role: 'status', 'aria-live': 'polite' }, skillTestError) : null,
              skillTestResult ? h('div', { className: 'uxb-testresult', role: 'status', 'aria-live': 'polite' }, skillTestResult.count > 0 ? skillTestResult.matches.map(m => m.name + ' — ' + m.reason).join(' ; ') : t('skillRouterTestNone')) : null),
            h('details', { className: 'uxb-details' }, h('summary', null, t('aboutTitle')), h('p', null, t('aboutText')))
          ) : null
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
      try { applySettingsFold(ctx) } catch (error) { console.error('[dsh-ux-boost] settings fold failed to register:', error) }
      try { applyModelMerge(ctx) } catch (error) { console.error('[dsh-ux-boost] model merge failed to register:', error) }
    }

    return { name: 'dsh-ux-boost', inject: ['slots', 'locale'], apply, __test__: { loadFold, foldedIdsFor, mergeFoldPatch, byName, modelCleanName, modelBaseName, modelGroupKey, modelSuffix, groupModels, modelChannelTags, modelChannels } }
  },
})