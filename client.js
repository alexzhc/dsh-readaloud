/**
 * Client half of dsh-readaloud.
 *
 * Two contributions to the Chat surface:
 * - `conversation.chat.assistant-actions`: a speaker button in the action row of
 *   every finalized answer, so one click reads that answer, a second click stops.
 * - `conversation.input.right`: one compact speaker button before the send
 *   action. Clicking it opens a small panel with the auto-read switch, the voice
 *   and speed picks, and a sample; nothing else takes room in the composer.
 *
 * Audio comes from the Host route `/dsh-readaloud/speak`; a reply is cut into
 * sentence-sized chunks so the first sentence starts playing while the rest is
 * still being synthesized, and code blocks are never read aloud. Speed is the
 * element's `playbackRate`, so the cached synthesis stays at natural speed and
 * changing it takes effect on the next sentence immediately.
 */
window.__ModuleLoader__.load({
  id: 'dsh-readaloud-plus',
  factory(require) {
    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (reactDom && typeof reactDom.createPortal === 'function') createPortal = reactDom.createPortal
    } catch {}
    // Bound in apply() from the workspace service: opens a new session whose
    // composer already holds the prompt. Null when that service is unavailable.
    let openNewSession = null
    // DSH 原生 Tooltip（与「在新对话中分支」同款弹层）；不可用时回退浏览器原生 title。
    let Tooltip = null
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
      Tooltip = primitives && primitives.Tooltip ? primitives.Tooltip : null
    } catch {}
    const BASE = '/dsh-readaloud'
    const SETTINGS_KEY = 'dsh-readaloud/settings/v1'
    const BOOT_AT = Date.now()
    const SAMPLE_ZH = '你好，我是这个对话框的朗读声音，点一下喇叭就能听。'
    const SAMPLE_EN = "Hi, I'm the voice that reads these replies."
    const VOICES = [
      { id: 'auto', label: '自动', hint: '中文用晓晓，英文用 Ava' },
      { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓', hint: '中文 · 温柔女声' },
      { id: 'zh-CN-XiaoyiNeural', label: '晓伊', hint: '中文 · 甜美女声' },
      { id: 'zh-CN-YunxiNeural', label: '云希', hint: '中文 · 清朗男声' },
      { id: 'zh-CN-YunjianNeural', label: '云健', hint: '中文 · 磁性男声' },
      { id: 'zh-CN-YunyangNeural', label: '云扬', hint: '中文 · 播报男声' },
      { id: 'en-US-AvaMultilingualNeural', label: 'Ava', hint: '英文 · 女声' },
    ]
    /** Playback speed range; the audio element applies it, the voice stays natural. */
    const SPEED_MIN = 0.5
    const SPEED_MAX = 2.5
    const SPEED_STEP = 0.1
    // Defaults dialled in against the real theme: 2.2x speech, a 20px pure-white
    // speaker. A stored choice always wins over these.
    const DEFAULT_SETTINGS = { auto: true, provider: 'deepseek', voice: 'auto', speed: 1.1, iconSize: 20, iconColor: 'white', readCode: true, readTable: true }
    // readaloud-defaults:start（dsh/patch/readaloud-settings-patch.py 生成，勿手改）
    // 一次性迁移：旧默认引擎是 auto（按可用性自动选），这里统一强制为 deepseek，
    // 保证默认 DeepSeek TTS；旧的 2.2x/不读代码/不读表格 若仍是整组旧默认则换成新默认。
    // 用户手动改过的其他字段保留。
    try {
      const 迁移键 = 'dsh-readaloud/defaults/deepseek-forced'
      if (!window.localStorage.getItem(迁移键)) {
        const 原文 = window.localStorage.getItem(SETTINGS_KEY)
        if (原文) {
          let 旧 = null
          try { 旧 = JSON.parse(原文) } catch {}
          if (旧 && typeof 旧 === 'object') {
            // 整组仍是旧默认 → 直接清掉，改用新默认（deepseek/1.1x/读代码表格）
            if (旧.speed === 2.2 && 旧.readCode === false && 旧.readTable === false) {
              window.localStorage.removeItem(SETTINGS_KEY)
            } else if (旧.provider === 'auto') {
              // 只把旧默认引擎 auto 改成 deepseek，其余用户设置保留
              旧.provider = 'deepseek'
              window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(旧))
            }
          }
        }
        window.localStorage.setItem(迁移键, '1')
      }
    } catch {}
    // readaloud-defaults:end
    // Prompts handed to the user for a fresh session. The model prompt makes the
    // next agent interview the user first (local or online? do you know the path,
    // or should I scan the disk?) instead of guessing. The debug prompt says fix
    // the Microsoft online engine rather than switch away from it.
    const MODEL_PROMPT = '帮我给 dsh-readaloud 加一个 TTS 引擎。动手前先问我、别自己假设：①要加本地模型还是在线的？②本地的话，我是直接给你模型目录，还是你全盘扫描自己找？③在线的话，服务名称、地址、key 放哪、有哪些音色？问清楚再写代码。源码在 dsh-readaloud 目录，照 providers\\deepseek.js 的结构写 providers\\×××.js，再在 providers\\index.js 注册；加完 node --check、重装插件，并告诉我在面板哪一项选到它。'
    const DEBUG_PROMPT = '朗读没声音，或者微软在线（Edge）那个引擎不好用，帮我排查 dsh-readaloud。注意：不是换引擎，而是找出它为什么不好用、修到能用（403、限流、超时、音色变空、代理、联网状态都查）。先读 %TEMP%\\dsh-readaloud-client.log；DSH 的 GUI 端口可能变过，别按旧端口试，用 /dsh-readaloud/providers 探活（401 说明路由在）；确认音频缓存目录还在。'
    const ICON_MIN = 14
    const ICON_MAX = 28
    /**
     * Colour choices for the composer speaker, so the look can be dialled in
     * against the real theme instead of guessed.
     * @type {{ id: string, label: string, color: (auto: boolean, busy: boolean) => string }[]}
     */
    const ICON_COLORS = [
      {
        id: 'auto',
        label: '跟随主题',
        color: (on, busy) =>
          busy
            ? 'var(--dsw-alias-state-business-primary)'
            : on
              ? 'var(--dsw-alias-label-primary)'
              : 'var(--dsw-alias-label-tertiary)',
      },
      { id: 'white', label: '纯白', color: () => '#ffffff' },
      { id: 'muted', label: '浅灰', color: () => 'var(--dsw-alias-label-secondary)' },
      { id: 'brand', label: '品牌蓝', color: () => 'var(--dsw-alias-state-business-primary)' },
    ]
    /**
     * @param {typeof DEFAULT_SETTINGS} current
     * @param {boolean} busy
     * @returns {string} the colour of the composer speaker right now.
     */
    function iconColor(current, busy) {
      const entry = ICON_COLORS.find((color) => color.id === current.iconColor) || ICON_COLORS[0]
      return entry.color(current.auto, busy)
    }
    /**
     * @param {unknown} raw
     * @returns {number} a speed the slider can represent.
     */
    function clampSpeed(raw) {
      const value = Number(raw)
      if (!Number.isFinite(value)) return DEFAULT_SETTINGS.speed
      const steps = Math.round((value - SPEED_MIN) / SPEED_STEP)
      const snapped = SPEED_MIN + steps * SPEED_STEP
      return Math.round(Math.min(SPEED_MAX, Math.max(SPEED_MIN, snapped)) * 10) / 10
    }
    /**
     * @param {number} speed
     * @returns {string} the multiplier as shown in the panel, e.g. `1.5×`.
     */
    function formatSpeed(speed) {
      return `${speed.toFixed(1)}×`
    }
    const STYLE = `
.dsr-settings-section{display:flex;flex-direction:column;width:100%;max-width:720px;color:var(--dsw-alias-label-primary)}
.dsr-settings-title{margin:0 0 4px;font-size:18px;font-weight:600;line-height:24px}
.dsr-settings-intro{margin:0 0 8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.dsr-set-row{border-bottom:.5px solid var(--dsw-alias-border-l2);justify-content:space-between;align-items:center;gap:24px;padding:16px 0;display:flex}
.dsr-set-row:last-child{border-bottom:none}
.dsr-set-row-text{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsr-set-row-title{font-size:14px;line-height:20px}
.dsr-set-row-desc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.dsr-set-row-control{flex:none;display:flex;align-items:center}
.dsr-set-toggle{position:relative;width:40px;height:22px;border:0;background:transparent;padding:0;cursor:pointer;flex:none}
.dsr-set-toggle-track{position:absolute;inset:0;border-radius:999px;background:var(--dsw-alias-border-l2);transition:background .16s}
.dsr-set-toggle-knob{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.2);transition:transform .16s}
.dsr-set-toggle[aria-checked="true"] .dsr-set-toggle-track{background:var(--dsw-alias-state-business-primary)}
.dsr-set-toggle[aria-checked="true"] .dsr-set-toggle-knob{transform:translateX(18px)}
.dsr-set-toggle:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.dsr-set-select{height:34px;max-width:240px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);font:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);cursor:pointer}
.dsr-set-select:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}
.dsr-set-range{width:200px;accent-color:var(--dsw-alias-state-business-primary)}
.dsr-set-btns{display:inline-flex;gap:8px}
.dsr-set-btn{height:32px;padding:0 14px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);font:inherit;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);cursor:pointer}
.dsr-set-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsr-set-btn:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}
.dsr-action{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:0;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.dsr-action svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}
@media (hover:hover){.dsr-action:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
.dsr-action:disabled{cursor:default;opacity:.35}
.dsr-action[data-busy]{color:var(--dsw-alias-state-business-primary)}
.dsr-action[data-busy] svg{animation:dsr-pulse 1.4s ease-in-out infinite}
.dsr-action:focus-visible,.dsr-switch:focus-visible,.dsr-select:focus-visible,.dsr-range:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
@keyframes dsr-pulse{0%,100%{opacity:1}50%{opacity:.5}}
.dsr-panel{position:fixed;z-index:9999;box-sizing:border-box;width:264px;padding:12px 12px 10px;display:flex;flex-direction:column;gap:10px;border:0.5px solid var(--dsw-alias-border-l1);border-radius:14px;background:var(--dsw-alias-bg-elevated);background:color-mix(in srgb,var(--dsw-alias-bg-elevated) 66%,transparent);-webkit-backdrop-filter:blur(22px) saturate(180%);backdrop-filter:blur(22px) saturate(180%);box-shadow:0 12px 34px rgba(0,0,0,.22),inset 0 0.5px 0 rgba(255,255,255,.22);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}
.dsr-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsr-name{color:var(--dsw-alias-label-secondary)}
.dsr-value{color:var(--dsw-alias-state-business-primary);font-variant-numeric:tabular-nums}
.dsr-switch{display:inline-flex;align-items:center;gap:6px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 8px 1px 2px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;line-height:16px;cursor:pointer}
.dsr-switch[aria-checked="true"]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.dsr-knob{width:14px;height:14px;border-radius:999px;background:currentColor;opacity:.35;transition:opacity .15s ease}
.dsr-switch[aria-checked="true"] .dsr-knob{opacity:1}
.dsr-selectwrap{position:relative;display:inline-flex;align-items:center}
.dsr-selectwrap::after{content:'';position:absolute;right:6px;width:5px;height:5px;border-right:1px solid var(--dsw-alias-label-tertiary);border-bottom:1px solid var(--dsw-alias-label-tertiary);transform:translateY(-2px) rotate(45deg);pointer-events:none}
.dsr-select{appearance:none;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;line-height:18px;padding:1px 18px 1px 6px;cursor:pointer}
.dsr-speed{display:flex;flex-direction:column;gap:4px}
.dsr-track{position:relative;display:flex;align-items:center;height:18px}
.dsr-ticks{position:absolute;left:7px;right:7px;top:50%;height:5px;transform:translateY(-50%);z-index:3;pointer-events:none;opacity:.45;background-image:repeating-linear-gradient(to right,var(--dsw-alias-border-l1) 0 1px,transparent 1px calc(100% / 10))}
.dsr-range{-webkit-appearance:none;appearance:none;position:relative;z-index:2;width:100%;height:18px;margin:0;background:transparent;cursor:pointer}
.dsr-range::-webkit-slider-runnable-track{height:3px;border-radius:999px;background:linear-gradient(to right,var(--dsw-alias-state-business-primary) var(--dsr-fill,50%),var(--dsw-alias-border-l2) var(--dsr-fill,50%))}
.dsr-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;margin-top:-5.5px;border-radius:50%;border:2px solid var(--dsw-alias-state-business-primary);background:var(--dsw-alias-bg-elevated);box-shadow:0 1px 3px rgba(0,0,0,.25)}
.dsr-ends{font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.dsr-more-toggle{display:flex;align-items:center;justify-content:space-between;width:100%;margin-top:2px;padding:5px 0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer}
.dsr-more-toggle:hover{color:var(--dsw-alias-label-primary)}
.dsr-more-caret{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.dsr-more{display:flex;flex-direction:column;gap:6px}
.dsr-tick{flex:none;color:var(--dsw-alias-state-business-primary);font-size:11px}
.dsr-arrow{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:9px;height:calc(22px + var(--dsh-content-font-delta,0px));margin-left:1px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;opacity:0;transition:opacity .12s ease}
.dsr-arrow[aria-expanded="true"]{opacity:1}
.dsr-arrow:hover{color:var(--dsw-alias-label-primary)}
.dsr-arrow-glyph{width:5px;height:5px;border-left:1.2px solid currentColor;border-top:1.2px solid currentColor;transform:translateY(1px) rotate(45deg);transition:transform .12s ease}
.dsr-arrow[aria-expanded="true"] .dsr-arrow-glyph{transform:translateY(-1px) rotate(-135deg)}
.dsr-actwrap{display:inline-flex;align-items:center;flex:none}
.dsr-anchor{display:none}
.dsr-portal{display:inline-flex;align-items:center;gap:1px}
.dsr-actwrap:hover .dsr-arrow,.dsr-actwrap .dsr-arrow[aria-expanded="true"]{opacity:1}
.dsr-pickwrap{position:relative;display:inline-flex;min-width:0;max-width:176px}
.dsr-pickwrap::after{content:'';position:absolute;right:7px;top:50%;width:5px;height:5px;margin-top:-4px;border-right:1px solid var(--dsw-alias-label-tertiary);border-bottom:1px solid var(--dsw-alias-label-tertiary);transform:rotate(45deg);pointer-events:none}
.dsr-pick-select{appearance:none;-webkit-appearance:none;width:100%;padding:1px 18px 1px 6px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;text-overflow:ellipsis;cursor:pointer}
.dsr-pick-select:hover{background:var(--dsw-alias-bg-l2)}
.dsr-btn{border:0.5px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 10px;font:inherit;line-height:18px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
@media (hover:hover){.dsr-btn:hover,.dsr-switch:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.dsr-note{color:var(--dsw-alias-label-tertiary)}
.dsr-ask-copy{padding:0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsr-ask-copy:hover{color:var(--dsw-alias-label-primary)}
.dsr-error{color:var(--dsw-alias-state-error-primary)}
`
    const listeners = {
      settings: new Set(),
      engine: new Set(),
      catalog: new Set(),
    }
    let settings = { ...DEFAULT_SETTINGS }
    let engine = { status: 'idle', messageId: null, error: '' }
    /**
     * Speech engines the Host offers: which ones work on this machine and which
     * voices each has. Filled from `/providers`; the edge list below is only the
     * shape used until that lands, so the panel never renders empty.
     */
    let catalog = { rows: [], loaded: false, error: '' }
    let catalogPromise = null
    /** @type {any} */
    const FALLBACK_PROVIDER = {
      id: 'edge',
      label: 'Edge 在线 · 微软自然音',
      hint: '',
      available: true,
      voices: VOICES,
    }
    /** @returns {Promise<typeof catalog>} the provider catalog, fetched once per page. */
    function loadCatalog(force) {
      if (catalogPromise && !force) return catalogPromise
      catalogPromise = (async () => {
        try {
          const response = await fetch(`${BASE}/providers`, { credentials: 'same-origin' })
          if (!response.ok) throw new Error(`引擎目录请求失败（HTTP ${response.status}）`)
          const body = await response.json()
          catalog = {
            rows: Array.isArray(body.providers) ? body.providers : [],
            loaded: true,
            error: '',
          }
        } catch (error) {
          catalog = { ...catalog, loaded: true, error: error instanceof Error ? error.message : String(error) }
        }
        notify('catalog')
        return catalog
      })()
      return catalogPromise
    }
    /** @param {typeof settings} current */
    function usableProviders(current) {
      const available = catalog.rows.filter((row) => row.available)
      if (!available.length) return [FALLBACK_PROVIDER]
      return available
    }
    /**
     * @param {typeof settings} current
     * @returns {any} the provider the settings currently point at.
     */
    function activeProvider(current) {
      const rows = usableProviders(current)
      return rows.find((row) => row.id === current.provider) || rows[0]
    }
    /**
     * @param {typeof settings} current
     * @returns {{ id: string, label: string, hint: string }[]} voices of the active provider.
     */
    function providerVoices(current) {
      const provider = activeProvider(current)
      return provider && Array.isArray(provider.voices) && provider.voices.length ? provider.voices : VOICES
    }
    /** Message ids already spoken by the auto-read watcher; survives remounts and session switches. */
    const spoken = new Set()
    /** The message id the auto-read watcher last handed to `speak`, for the autoplay recovery path. */
    let autoTargetId = null
    const notify = (channel) => {
      for (const listener of listeners[channel]) listener()
    }
    /**
     * Persist a settings patch and repaint every subscriber.
     * @param {Partial<typeof DEFAULT_SETTINGS>} patch
     */
    function updateSettings(patch) {
      settings = { ...settings, ...patch }
      saveSettings()
      // The speed lives on the element, so a change takes effect on the sentence
      // that is playing right now instead of the next one.
      if (patch && typeof patch.speed === 'number' && audio) {
        try {
          audio.playbackRate = settings.speed
        } catch {}
      }
      // A new engine needs its own cold start (Edge's first request opens a socket).
      if (patch && typeof patch.provider === 'string') {
        warmed = false
        warmHost()
      }
      notify('settings')
    }
    function saveSettings() {
      try {
        window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
      } catch {}
    }
    /**
     * @param {Partial<typeof engine>} patch
     */
    function updateEngine(patch) {
      engine = { ...engine, ...patch }
      notify('engine')
    }
    /**
     * One slot failing to render must not take its control off screen.
     */
    class SlotBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      render() {
        if (this.state.failed) return this.props.fallback || null
        return this.props.children
      }
    }
    /**
     * @param {'settings'|'engine'|'catalog'} channel
     * @returns {typeof engine|typeof settings|any}
     */
    function useChannel(channel) {
      const [, repaint] = React.useReducer((count) => count + 1, 0)
      useEffect(() => {
        const set = listeners[channel]
        if (!set) return undefined
        set.add(repaint)
        return () => {
          set.delete(repaint)
        }
      }, [channel])
      if (channel === 'engine') return engine
      if (channel === 'catalog') return catalog
      return settings
    }
    // ---------------------------------------------------------------------
    // Reading the reply text out of the Chat snapshot
    // ---------------------------------------------------------------------
    /** Chat renderer kind of an assistant step; `assistant` is the legacy record kind. */
    const ASSISTANT_STEP = 'assistant-step'
    /**
     * @param {readonly { kind: string, text?: string }[]|undefined} blocks
     * @returns {string} the visible reply text, excluding reasoning and tool calls.
     */
    function blocksText(blocks) {
      if (!blocks || !blocks.length) return ''
      let out = ''
      for (const block of blocks) {
        if (block && block.kind === 'text' && typeof block.text === 'string' && block.text) out += `${block.text}\n`
      }
      return out.trim()
    }
    /**
     * @param {any} snapshot
     * @returns {readonly any[]} currently materialized Chat nodes.
     */
    function chatNodes(snapshot) {
      const store = snapshot && snapshot.nodes
      if (!store || typeof store.values !== 'function') return []
      try {
        return store.values() || []
      } catch {
        return []
      }
    }
    /**
     * @param {any} snapshot
     * @returns {readonly any[]} the legacy conversation nodes, when present.
     */
    function legacyNodes(snapshot) {
      const nodes = snapshot && snapshot.legacy && snapshot.legacy.nodes
      return Array.isArray(nodes) ? nodes : []
    }
    /**
     * One pass over a snapshot's nodes, cached for that snapshot object: the Host
     * publishes a fresh snapshot on every change, so the cache invalidates itself,
     * while the N action buttons of one frame share a single scan.
     * @type {WeakMap<object, { texts: Map<string, string>, latest: { messageId: string, time: number, text: string }|null }>}
     */
    const indexCache = new WeakMap()
    /**
     * @param {any} snapshot
     * @returns {{ texts: Map<string, string>, latest: { messageId: string, time: number, text: string }|null }}
     */
    function snapshotIndex(snapshot) {
      const key = snapshot && typeof snapshot === 'object' ? snapshot : null
      if (key && indexCache.has(key)) return indexCache.get(key)
      const texts = new Map()
      let latest = null
      for (const node of chatNodes(snapshot)) {
        if (!node || node.kind !== ASSISTANT_STEP || !node.data) continue
        const data = node.data
        const final = data.finalNode
        if (!final || !final.messageId) continue
        const text = blocksText(data.blocks) || blocksText(final.blocks)
        if (!text) continue
        texts.set(final.messageId, text)
        if (data.status === 'running') continue
        const time = typeof data.time === 'number' ? data.time : 0
        if (!latest || time >= latest.time) latest = { messageId: final.messageId, time, text, status: data.status }
      }
      if (!latest) {
        const legacy = legacyNodes(snapshot)
        for (let index = legacy.length - 1; index >= 0; index -= 1) {
          const node = legacy[index]
          if (node && node.kind === 'assistant' && node.messageId) {
            const text = blocksText(node.blocks)
            if (text) {
              texts.set(node.messageId, text)
              latest = { messageId: node.messageId, time: typeof node.time === 'number' ? node.time : 0, text }
              break
            }
          }
        }
      }
      const index = { texts, latest }
      if (key) indexCache.set(key, index)
      return index
    }
    /**
     * @param {any} snapshot
     * @param {string} messageId
     * @returns {string} that finalized assistant message's text.
     */
    function answerText(snapshot, messageId) {
      if (!snapshot || !messageId) return ''
      return snapshotIndex(snapshot).texts.get(messageId) || ''
    }
    /**
     * @param {any} snapshot
     * @returns {{ messageId: string, time: number, text: string }|null} the newest settled answer.
     */
    function latestAnswer(snapshot) {
      if (!snapshot) return null
      return snapshotIndex(snapshot).latest
    }
    // ---------------------------------------------------------------------
    // Speech: text cleanup, chunking, and one audio pipeline
    // ---------------------------------------------------------------------
    /**
     * Turn Markdown into something worth hearing: no URLs, no markup.
     * Code blocks and tables are skippable — reading a table row by row or a
     * block of source code is only sometimes wanted, so it is opt-in.
     * @param {unknown} raw
     * @param {{ readCode?: boolean, readTable?: boolean }} [options]
     * @returns {string}
     */
    function speakable(raw, options) {
      if (!raw) return ''
      const readCode = !!(options && options.readCode)
      const readTable = !!(options && options.readTable)
      let text = String(raw)
      text = text.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_match, body) => (readCode ? `\n${body}\n` : ' '))
      text = text.replace(/~~~[^\n]*\n?([\s\S]*?)~~~/g, (_match, body) => (readCode ? `\n${body}\n` : ' '))
      text = text.replace(/`([^`\n]*)`/g, (_match, body) => (readCode ? body : ' '))
      text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      text = text.replace(/^\s{0,3}>\s?/gm, '')
      text = text.replace(/^\s{0,3}#{1,6}\s*/gm, '')
      text = text.replace(/^\s{0,3}([-*+]|\d+[.)])\s+/gm, '')
      text = text.replace(/^\s*\|.*\|\s*$/gm, (line) => {
        if (!readTable) return ' '
        if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) return ' '
        const cells = line
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim())
          .filter(Boolean)
        return cells.length ? `${cells.join('，')}。` : ' '
      })
      text = text.replace(/^\s*([-*_])\s*\1\s*\1[\s-]*$/gm, ' ')
      text = text.replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
      text = text.replace(/https?:\/\/\S+/g, ' ')
      text = text.replace(/[*_~]+/g, '')
      text = text.replace(/[ \t]+/g, ' ')
      text = text.replace(/\n{2,}/g, '\n')
      return text.trim().slice(0, 12000)
    }
    /**
     * Cut text into sentence-sized pieces, so audio starts after one short synth.
     * @param {string} text
     * @param {number} max
     * @returns {string[]}
     */
    function chunkText(text, max = 220) {
      const trimmed = String(text || '').trim()
      if (!trimmed) return []
      const sentences = trimmed.match(/[^。！？!?；;\n]+[。！？!?；;]?|\n+/g) || [trimmed]
      const chunks = []
      let buffer = ''
      const join = (left, right) => {
        if (!left) return right
        return /[\u3400-\u4dbf\u4e00-\u9fff]$/.test(left) ? left + right : `${left} ${right}`
      }
      for (const sentence of sentences) {
        const piece = sentence.replace(/\s+/g, ' ').trim()
        if (!piece) continue
        if (!buffer) buffer = piece
        else if (join(buffer, piece).length <= max) buffer = join(buffer, piece)
        else {
          chunks.push(buffer)
          buffer = piece
        }
        while (buffer.length > max) {
          chunks.push(buffer.slice(0, max))
          buffer = buffer.slice(max)
        }
      }
      if (buffer) chunks.push(buffer)
      return chunks.length ? chunks : [trimmed]
    }
    /**
     * @param {string} text
     * @param {string} preference
     * @returns {string} the voice actually used for this text.
     */
    function resolveVoice(text, preference) {
      if (preference && preference !== 'auto') return preference
      return /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text) ? 'zh-CN-XiaoxiaoNeural' : 'en-US-AvaMultilingualNeural'
    }
    /**
     * @param {string} voice
     * @returns {string} a sample sentence in the language of that voice.
     */
    function sampleFor(voice) {
      // `auto` and engine-specific names (Tingting, Microsoft Huihui…) are Chinese
      // by default; only an explicit `en-…` / `ja-…` locale prefix switches sample.
      const resolved = resolveVoice(SAMPLE_ZH, voice)
      return /^(en|ja|ko|fr|de|es)-/.test(resolved) ? SAMPLE_EN : SAMPLE_ZH
    }
    let generation = 0
    // readaloud-resume:start —— 停止后续读的状态（dsh/patch/readaloud-resume-patch.py 注入）
    let 续读快照 = null
    let 当前块索引 = 0
    let 当前上下文 = null
    /** 该消息是否有一段可续读的暂停快照。 */
    const 待续快照匹配 = (messageId) => !!(续读快照 && 续读快照.messageId === messageId)
    // readaloud-resume:end
    let audio = null
    let objectUrls = []
    let warmed = false
    let pending = null
    /**
     * Ask the Host to start its synthesizer now, so a first click does not wait
     * for the interpreter and the TLS session. Runs once per page load.
     */
    function warmHost() {
      if (warmed) return
      warmed = true
      const provider = activeProvider(settings).id
      fetch(`${BASE}/warm?provider=${encodeURIComponent(provider)}`, { credentials: 'same-origin' }).catch(() => {})
    }
    function releaseObjectUrls() {
      for (const url of objectUrls) {
        try {
          URL.revokeObjectURL(url)
        } catch {}
      }
      objectUrls = []
    }
    /** Stop whatever is playing and retire the in-flight synthesis. */
    function halt() {
      // 停止前记录续读位置：只在真的在播/准备中、且有当前上下文时记录；
      // 读完或没有上下文时清空，避免拿旧快照误续读。
      if (engine.messageId && (engine.status === 'playing' || engine.status === 'preparing') && 当前上下文) {
        续读快照 = {
          messageId: 当前上下文.messageId,
          text: 当前上下文.text,
          voice: 当前上下文.voice,
          provider: 当前上下文.provider,
          speed: 当前上下文.speed,
          index: 当前块索引,
          time: audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
        }
      }
      generation += 1
      if (pending) {
        try {
          pending.abort()
        } catch {}
        pending = null
      }
      if (audio) {
        try {
          audio.pause()
        } catch {}
        audio = null
      }
      releaseObjectUrls()
      updateEngine({ status: 'idle', messageId: null })
    }
    /**
     * @param {string} text
     * @param {string} voice
     * @param {string} provider
     * @param {AbortSignal} signal
     * @returns {Promise<string>} a blob URL for one synthesized chunk.
     */
    async function fetchChunk(text, voice, provider, signal) {
      const params = new URLSearchParams({ text, voice, provider })
      const response = await fetch(`${BASE}/speak?${params.toString()}`, {
        credentials: 'same-origin',
        signal,
      })
      if (!response.ok) {
        let detail = ''
        try {
          const body = await response.json()
          detail = body && body.error ? String(body.error) : ''
        } catch {}
        if (!detail && (response.status === 401 || response.status === 403)) {
          detail = '朗读接口没有通过连接校验，刷新页面后再试'
        }
        throw new Error(detail || `语音合成失败（HTTP ${response.status}）`)
      }
      const blob = await response.blob()
      if (!blob.size) throw new Error('语音合成返回了空音频，再点一次试试')
      const url = URL.createObjectURL(blob)
      objectUrls.push(url)
      return url
    }
    /**
     * Play one chunk and resolve when it ends (or fails).
     * @param {string} url
     * @param {number} speed playback multiplier.
     * @param {number} expected generation this playback belongs to.
     * @returns {Promise<void>}
     */
    function playUrl(url, speed, expected, startTime) {
      return new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          resolve()
        }
        const element = new Audio(url)
        audio = element
        if (typeof startTime === 'number' && startTime > 0) {
          // 元数据就绪才能 seek；只挂一次，避免反复设置。
          element.addEventListener('loadedmetadata', () => {
            try { element.currentTime = startTime } catch {}
          }, { once: true })
        }
        element.preservesPitch = true
        try {
          element.playbackRate = speed
        } catch {}
        element.onended = () => {
          if (audio === element) audio = null
          finish()
        }
        element.onerror = () => {
          if (audio === element) audio = null
          if (expected === generation) {
            updateEngine({ status: 'idle', messageId: null, error: '这段音频没能播放，换一条或再点一次试试' })
          }
          finish()
        }
        element.play().then(
          () => {
            if (expected === generation) updateEngine({ status: 'playing' })
          },
          (error) => {
            if (audio === element) audio = null
            if (expected === generation) {
              // 两种原因一定要分开报：拦自动播放是浏览器策略，解码失败是音频本身有问题。
              // 混成一句「拦截了自动播放」，真出解码问题时会被这条文案盖住。
              const blocked = error && error.name === 'NotAllowedError'
              const undecodable = error && error.name === 'NotSupportedError'
              if (blocked && autoTargetId) spoken.delete(autoTargetId)
              updateEngine({
                status: 'idle',
                messageId: null,
                error: blocked
                  ? '这一条没念成：浏览器拦截了自动播放。点一下页面，再点这条回答的扬声器按钮'
                  : undecodable
                    ? `这段音频没能解码（${error.message || error.name}），先删掉临时目录里的 dsh-readaloud-cache 再试`
                    : '音频没能播放，再点一次试试',
              })
            }
            finish()
          },
        )
      })
    }
    /**
     * Read one text aloud, chunk by chunk, prefetching the next while one plays.
     * @param {string} messageId - the message this read belongs to, for button state.
     * @param {string} rawText - Markdown reply.
     * @param {{ voice?: string, speed?: number }} [options]
     */
    async function speak(messageId, rawText, options) {
      const text = speakable(rawText, { readCode: settings.readCode, readTable: settings.readTable })
      if (!text) {
        updateEngine({ error: '这条回答没有可朗读的文字（可能只有代码或表格）' })
        return
      }
      halt()
      const expected = generation
      const voice = resolveVoice(text, (options && options.voice) || settings.voice)
      // Before the catalog lands we do not know which engines this machine has,
      // so let the Host pick instead of naming the fallback engine.
      const provider = catalog.rows.length ? activeProvider(settings).id : 'auto'
      const speed = options && typeof options.speed === 'number' ? options.speed : settings.speed
      const chunks = chunkText(text)
      const 待续 = 续读快照
      const 续读 = !!(待续 && 待续.messageId === messageId)
      const 起始块 = 续读 ? Math.min(待续.index || 0, Math.max(0, chunks.length - 1)) : 0
      const 起始时间 = 续读 ? (待续.time || 0) : 0
      if (!续读) 续读快照 = null
      当前上下文 = { messageId, text, voice, provider, speed }
      当前块索引 = 起始块
      const controller = new AbortController()
      pending = controller
      updateEngine({ status: 'preparing', messageId, error: '' })
      /** Start one chunk and keep the promise observed, so a halt mid-flight cannot raise an unhandled rejection. */
      const startChunk = (chunk) => {
        const promise = fetchChunk(chunk, voice, provider, controller.signal)
        promise.catch(() => {})
        return promise
      }
      try {
        let next = startChunk(chunks[起始块])
        for (let index = 起始块; index < chunks.length; index += 1) {
          const url = await next
          if (expected !== generation) return
          当前块索引 = index
          if (index + 1 < chunks.length) next = startChunk(chunks[index + 1])
          await playUrl(url, speed, expected, index === 起始块 ? 起始时间 : 0)
          if (expected !== generation) return
        }
        if (expected === generation) {
          updateEngine({ status: 'idle', messageId: null })
          续读快照 = null
        }
      } catch (error) {
        if (expected !== generation) return
        const message = error instanceof Error ? error.message : String(error)
        updateEngine({ status: 'idle', messageId: null, error: message })
      } finally {
        if (pending === controller) pending = null
      }
    }
    // ---------------------------------------------------------------------
    // Components
    // ---------------------------------------------------------------------
    /**
     * Stand-in for the Chat snapshot hook when a host renders the entry without it.
     * @returns {string} no snapshot-derived value.
     */
    function useNoChat() {
      return ''
    }
    /**
     * Fills its box the way the composer's stock microphone glyph does (the old
     * shape only covered half the viewBox, which read as "too small" beside it).
     * @param {{ active?: boolean }} props
     */
    function SpeakerGlyph(props) {
      const body = h('path', { key: 'body', d: 'M12 4.8 6.8 8.6H3.6v6.8h3.2L12 19.2z' })
      const waves = h('path', {
        key: 'waves',
        d: props.active
          ? 'M15.4 9.2a4.2 4.2 0 0 1 0 5.6M18.2 6.5a8.3 8.3 0 0 1 0 11'
          : 'M15.4 9.6a3.6 3.6 0 0 1 0 4.8M18.2 7.2a7.4 7.4 0 0 1 0 9.6',
      })
      const size = typeof props.size === 'number' ? props.size : 18
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          style: { width: `${size}px`, height: `${size}px` },
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          focusable: 'false',
          'aria-hidden': true,
        },
        [body, waves],
      )
    }
    /** One answer's speaker button, beside copy and the feedback thumbs. */
    function ReadAloudAction(props) {
      const useChat = typeof props.useChat === 'function' ? props.useChat : useNoChat
      const text = useChat((snapshot) => answerText(snapshot, props.messageId))
      const latestKey = useChat((snapshot) => {
        const latest = latestAnswer(snapshot)
        return latest ? `${latest.messageId}\u0000${latest.time}` : ''
      })
      const latestText = useChat((snapshot) => latestAnswer(snapshot)?.text || '')
      const latestStatus = useChat((snapshot) => latestAnswer(snapshot)?.status || '')
      const state = useChannel('engine')
      const current = useChannel('settings')
      const busy = state.messageId === props.messageId && (state.status === 'preparing' || state.status === 'playing')
      const buttonRef = useRef(null)
      // Only the newest answer owns the menu and the auto-read trigger, so the
      // arrow appears once (at the end of the conversation) and the effects do
      // not multiply with every message in the transcript.
      const isLatest = latestKey.startsWith(`${props.messageId}\u0000`)
      useEffect(() => {
        if (!isLatest) return undefined
        void loadCatalog().then(() => warmHost())
        return undefined
      }, [isLatest])
      useEffect(() => {
        if (!isLatest || !current.auto || !latestKey) return
        // 对话被强行中断（点停止/中止生成）时回答不完整，不朗读。
        if (latestStatus === 'interrupted') return
        const messageId = latestKey.split('\u0000')[0]
        if (!messageId) return
        const time = Number(latestKey.split('\u0000')[1])
        // Node times are epoch milliseconds; anything else is not comparable to BOOT_AT,
        // in which case the spoken set is the only guard against re-reading history.
        if (Number.isFinite(time) && time >= 1e12 && time < BOOT_AT) return
        if (spoken.has(messageId)) return
        spoken.add(messageId)
        autoTargetId = messageId
        if (latestText) void speak(messageId, latestText)
      }, [isLatest, current.auto, latestKey, latestText, latestStatus])
      useEffect(() => {
        if (!state.error) return undefined
        const timer = window.setTimeout(() => updateEngine({ error: '' }), 9000)
        return () => window.clearTimeout(timer)
      }, [state.error])
      const label = busy
        ? '暂停朗读'
        : text
          ? 待续快照匹配(props.messageId)
            ? '继续朗读'
            : '朗读这条回答'
          : '这条回答没有可朗读的文字'
      // The host renders the branch button AFTER the whole assistant-actions slot,
      // so no slot order can put us behind it. Move our own node into a holder that
      // sits between the branch button and the clock instead.
      const wrapRef = useRef(null)
      const [holder, setHolder] = useState(null)
      useEffect(() => {
        const self = wrapRef.current
        if (!self) return undefined
        const row = self.closest('[data-clock]')
        if (!row) return undefined
        const last = row.lastElementChild
        if (!last || last === self) return undefined
        const slot = document.createElement('span')
        slot.className = 'dsr-portal'
        row.insertBefore(slot, last)
        setHolder(slot)
        return () => {
          setHolder(null)
          slot.remove()
        }
      }, [])
      const glyphButton = h(
        'button',
        {
          type: 'button',
          className: 'dsr-action',
          ref: buttonRef,
          ...(Tooltip ? {} : { title: label }),
          'aria-label': label,
          'aria-pressed': busy,
          'data-busy': busy ? '' : undefined,
          disabled: !text && !busy,
          onClick: () => {
            if (busy) halt()
            else if (待续快照匹配(props.messageId)) void speak(props.messageId, text, { __resume: true })
            else void speak(props.messageId, text)
          },
        },
        h(SpeakerGlyph, { active: busy }),
      )
      // 提示弹层用 DSH 原生 Tooltip（与「在新对话中分支」一致），不可用时退回原生 title。
      const glyph = Tooltip ? h(Tooltip, { label, side: 'bottom' }, glyphButton) : glyphButton
      if (holder) {
        return h(
          React.Fragment,
          null,
          h('span', { className: 'dsr-anchor', ref: wrapRef }),
          createPortal(h('span', { className: 'dsr-actwrap' }, glyph), holder),
        )
      }
      return h('span', { className: 'dsr-actwrap', ref: wrapRef }, glyph)
    }
    /** The panel body: auto-read switch, engine, voice, speed, sample and status. */
    function ReadAloudPanel(props) {
      const current = useChannel('settings')
      const state = useChannel('engine')
      const busy = state.status === 'preparing' || state.status === 'playing'
      const provider = activeProvider(current)
      const voices = providerVoices(current)
      const voiceHint = (voices.find((voice) => voice.id === current.voice) || voices[0] || { hint: '' }).hint
      const providers = usableProviders(current)
      const [copiedAsk, setCopiedAsk] = useState('')
      const copyAsk = (key, value) => {
        const done = () => {
          setCopiedAsk(key)
          window.setTimeout(() => setCopiedAsk(''), 1600)
        }
        try {
          void navigator.clipboard.writeText(value).then(done, () => {})
        } catch (error) {
          // Clipboard refused; the text is on screen to select by hand.
        }
      }
      // Preferred path: open a new session with the prompt already in its composer.
      // The clipboard stays as the fallback for hosts without the workspace service.
      const runAsk = (key, value) => {
        if (openNewSession) {
          try {
            openNewSession(value)
            return
          } catch {
            // Fall through to the clipboard so the click still does something.
          }
        }
        copyAsk(key, value)
      }
      const spot = props.position
      const engineRow = () =>
        providers.length > 1
          ? h(
              'div',
              { className: 'dsr-row' },
              h('span', { className: 'dsr-name' }, '引擎'),
              h(
                'span',
                { className: 'dsr-selectwrap' },
                h(
                  'select',
                  {
                    className: 'dsr-select',
                    value: provider.id,
                    'aria-label': `朗读引擎：${provider.label}`,
                    title: provider.hint || provider.label,
                    onChange: (event) => updateSettings({ provider: event.target.value, voice: 'auto' }),
                  },
                  providers.map((row) => h('option', { key: row.id, value: row.id }, row.label)),
                ),
              ),
            )
          : null
      const readingRow = (key, label, note) => {
        const value = key === 'readCode' ? current.readCode : current.readTable
        return h(
          'div',
          { className: 'dsr-row' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsr-switch',
              role: 'switch',
              'aria-checked': value,
              title: note,
              onClick: () => updateSettings({ [key]: !value }),
            },
            h('span', { className: 'dsr-knob' }),
            h('span', null, label),
          ),
          h('span', { className: 'dsr-note' }, value ? '念' : '跳过'),
        )
      }
      const readingRows = () => [
        readingRow('readCode', '读代码块', '连 ``` 里的代码、行内代码也念出来'),
        readingRow('readTable', '读表格', '表格按行念，单元格之间用逗号隔开'),
      ]
      const 设置页 = props.section === true
      return h(
        'div',
        设置页
          ? { className: 'dsr-settings-section', 'aria-label': '朗读设置' }
          : {
              className: 'dsr-panel',
              role: 'dialog',
              'aria-label': '朗读设置',
              ref: props.panelRef,
              style: {
                left: spot ? spot.left : 0,
                bottom: spot ? spot.bottom : 0,
                visibility: spot ? 'visible' : 'hidden',
              },
            },
        ...(设置页
          ? [
              h('h2', { key: 'readaloud-title', className: 'dsr-settings-title' }, '朗读'),
              h(
                'p',
                { key: 'readaloud-intro', className: 'dsr-settings-intro' },
                '把每条新回答读出来：自动朗读、引擎、音色、语速，可读代码块与表格。',
              ),
            ]
          : []),
        h(
          'div',
          { className: 'dsr-row' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsr-switch',
              role: 'switch',
              'aria-checked': current.auto,
              title: current.auto ? '每条新回答写完就念，点一下关掉' : '点一下，每条新回答写完就念',
              onClick: () => (typeof props.onToggleAuto === 'function' ? props.onToggleAuto() : updateSettings({ auto: !current.auto })),
            },
            h('span', { className: 'dsr-knob' }),
            h('span', null, '自动朗读'),
          ),
          h('span', { className: 'dsr-note' }, current.auto ? '每条新回答' : '已关'),
        ),
        engineRow(),
        h(
          'div',
          { className: 'dsr-row' },
          h('span', { className: 'dsr-name', title: voiceHint }, '音色'),
          h(
            'span',
            { className: 'dsr-pickwrap' },
            h(
              'select',
              {
                className: 'dsr-pick-select',
                value: current.voice,
                'aria-label': `朗读音色：${voiceHint}`,
                title: voiceHint,
                onChange: (event) => updateSettings({ voice: event.target.value }),
              },
              voices.map((voice) =>
                h(
                  'option',
                  { key: voice.id, value: voice.id },
                  voice.hint ? `${voice.label} — ${voice.hint}` : voice.label,
                ),
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dsr-row' },
          busy
            ? h('span', { className: 'dsr-note' }, state.status === 'preparing' ? '准备中…' : '正在朗读…')
            : h('span', { className: 'dsr-note' }, '先试一句？'),
          h(
            'span',
            { className: 'dsr-row' },
            busy
              ? h('button', { type: 'button', className: 'dsr-btn', onClick: () => halt() }, '停止')
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'dsr-btn',
                onClick: () => void speak('sample', sampleFor(current.voice)),
              },
              '试听',
            ),
          ),
        ),
        h(
          'div',
          { className: 'dsr-speed' },
          h(
            'div',
            { className: 'dsr-row' },
            h('span', { className: 'dsr-name' }, '语速'),
            h('span', { className: 'dsr-value' }, formatSpeed(current.speed)),
          ),
          h(
            'div',
            { className: 'dsr-track' },
            h('div', { className: 'dsr-ticks' }),
            h('input', {
              type: 'range',
              className: 'dsr-range',
              min: SPEED_MIN,
              max: SPEED_MAX,
              step: SPEED_STEP,
              value: String(current.speed),
              'aria-label': `朗读语速 ${formatSpeed(current.speed)}`,
              style: {
                '--dsr-fill': `${((current.speed - SPEED_MIN) / (SPEED_MAX - SPEED_MIN)) * 100}%`,
              },
              onChange: (event) => updateSettings({ speed: clampSpeed(event.target.value) }),
            }),
          ),
          h(
            'div',
            { className: 'dsr-row dsr-ends' },
            h('span', null, `慢 ${formatSpeed(SPEED_MIN)}`),
            h('span', null, `快 ${formatSpeed(SPEED_MAX)}`),
          ),
        ),
        h(
          'div',
          { className: 'dsr-more' },
              ...readingRows(),
              h(
                'div',
                { className: 'dsr-row', title: MODEL_PROMPT },
                h('span', { className: 'dsr-name' }, '添加模型'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsr-ask-copy',
                    onClick: () => runAsk('model', MODEL_PROMPT),
                  },
                  copiedAsk === 'model' ? '已复制' : '开新会话设置',
                ),
              ),
              h(
                'div',
                { className: 'dsr-row', title: DEBUG_PROMPT },
                h('span', { className: 'dsr-name' }, '没声音时排查'),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsr-ask-copy',
                    onClick: () => runAsk('debug', DEBUG_PROMPT),
                  },
                  copiedAsk === 'debug' ? '已复制' : '开新会话设置',
                ),
              ),
            ),
        state.error ? h('div', { className: 'dsr-error', role: 'status' }, state.error) : null,
      )
    }
    /**
     * 设置页「朗读」：行式排版，对齐 DSH「通用」设置（title 14px + desc 12px + 右侧控件 + 分割线）。
     */
    function ReadAloudSettingsSection() {
      const current = useChannel('settings')
      const state = useChannel('engine')
      const busy = state.status === 'preparing' || state.status === 'playing'
      const providers = usableProviders(current)
      const voices = providerVoices(current)
      const voiceHint = (voices.find((voice) => voice.id === current.voice) || voices[0] || { hint: '' }).hint

      const Row = ({ title, desc, children }) =>
        h(
          'div',
          { className: 'dsr-set-row' },
          h(
            'div',
            { className: 'dsr-set-row-text' },
            h('div', { className: 'dsr-set-row-title' }, title),
            desc ? h('div', { className: 'dsr-set-row-desc' }, desc) : null,
          ),
          h('div', { className: 'dsr-set-row-control' }, children),
        )

      const Toggle = ({ checked, onToggle, label }) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsr-set-toggle',
            role: 'switch',
            'aria-checked': checked,
            'aria-label': label,
            onClick: onToggle,
          },
          h('span', { className: 'dsr-set-toggle-track' }),
          h('span', { className: 'dsr-set-toggle-knob' }),
        )

      const Select = ({ value, onChange, label, options }) =>
        h(
          'select',
          {
            className: 'dsr-set-select',
            value,
            'aria-label': label,
            onChange: (event) => onChange(event.target.value),
          },
          options.map((opt) => h('option', { key: opt.id, value: opt.id }, opt.label)),
        )

      return h(
        'section',
        { className: 'dsr-settings-section', 'aria-label': '朗读设置' },
        h('h2', { className: 'dsr-settings-title' }, '朗读'),
        h('p', { className: 'dsr-settings-intro' }, '把每条新回答读出来：自动朗读、引擎、音色、语速，可读代码块与表格。'),
        h(Row, { title: '自动朗读', desc: '每条新回答写完就念，点一下关掉' },
          h(Toggle, { checked: current.auto, onToggle: () => updateSettings({ auto: !current.auto }), label: '自动朗读' })),
        providers.length > 1
          ? h(Row, { title: '引擎', desc: '文本转语音引擎' },
              h(Select, {
                value: current.provider,
                onChange: (value) => updateSettings({ provider: value }),
                label: '引擎',
                options: providers.map((pp) => ({ id: pp.id, label: pp.label })),
              }))
          : null,
        h(Row, { title: '音色', desc: voiceHint },
          h(Select, {
            value: current.voice,
            onChange: (value) => updateSettings({ voice: value }),
            label: '音色',
            options: voices.map((vv) => ({ id: vv.id, label: vv.hint ? `${vv.label} — ${vv.hint}` : vv.label })),
          })),
        h(Row, { title: '语速', desc: `当前 ${formatSpeed(current.speed)}` },
          h('input', {
            className: 'dsr-set-range',
            type: 'range',
            min: SPEED_MIN,
            max: SPEED_MAX,
            step: SPEED_STEP,
            value: String(current.speed),
            'aria-label': '语速',
            onChange: (event) => updateSettings({ speed: clampSpeed(event.target.value) }),
          })),
        h(Row, { title: '读代码块', desc: '连 ``` 里的代码、行内代码也念出来' },
          h(Toggle, { checked: current.readCode, onToggle: () => updateSettings({ readCode: !current.readCode }), label: '读代码块' })),
        h(Row, { title: '读表格', desc: '表格按行念，单元格之间用逗号隔开' },
          h(Toggle, { checked: current.readTable, onToggle: () => updateSettings({ readTable: !current.readTable }), label: '读表格' })),
        h(Row, { title: '试听', desc: '先听一句再调' },
          h('span', { className: 'dsr-set-btns' },
            busy ? h('button', { type: 'button', className: 'dsr-set-btn', onClick: () => halt() }, '停止') : null,
            h('button', { type: 'button', className: 'dsr-set-btn', onClick: () => void speak('sample', sampleFor(current.voice)) }, '试听'))),
        state.error ? h('div', { className: 'dsr-error', role: 'status' }, state.error) : null,
      )
    }
    /** @param {any} props */
    function ActionSpeaker(props) {
      return h(SlotBoundary, null, h(ReadAloudAction, props))
    }
    /** Install the stylesheet for the lifetime of this plugin. */
    function installStyles(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.dshReadaloud = 'styles'
        style.textContent = STYLE
        document.head.appendChild(style)
        return () => {
          style.remove()
        }
      })
    }
    /**
     * @param {unknown} saved
     * @returns {typeof DEFAULT_SETTINGS}
     */
    function restoreSettings(saved) {
      const next = { ...DEFAULT_SETTINGS }
      if (!saved || typeof saved !== 'object') return next
      if (typeof saved.auto === 'boolean') next.auto = saved.auto
      // Voice ids are engine-specific, so the catalog is only known after it loads;
      // keep whatever was saved and let the Host fall back for an unknown name.
      if (typeof saved.voice === 'string' && saved.voice.length > 0 && saved.voice.length <= 80) {
        next.voice = saved.voice
      }
      if (typeof saved.provider === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(saved.provider)) {
        // 旧默认引擎 auto 不再使用：强制默认 DeepSeek TTS（deepseek 不可用时 activeProvider 会回退可用引擎）
        next.provider = saved.provider === 'auto' ? 'deepseek' : saved.provider
      }
      if (typeof saved.speed === 'number') next.speed = clampSpeed(saved.speed)
      else if (typeof saved.rate === 'number') {
        // Older builds stored a percentage; map it onto the multiplier the slider expresses.
        next.speed = clampSpeed(1 + saved.rate / 100)
      }
      if (typeof saved.iconSize === 'number') {
        next.iconSize = Math.round(Math.min(ICON_MAX, Math.max(ICON_MIN, saved.iconSize)))
      }
      if (typeof saved.iconColor === 'string' && ICON_COLORS.some((color) => color.id === saved.iconColor)) {
        next.iconColor = saved.iconColor
      }
      return next
    }
    return {
      // Only the always-present slot service is a hard dependency. `uiWorkspace` is
      // claimed through the dynamic form below, so a missing provider can never park
      // this plugin (a hard inject once removed the speaker entirely).
      inject: ['slots'],
      apply(ctx) {
        try {
          settings = restoreSettings(JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || 'null'))
        } catch {}
        installStyles(ctx)
        // Dynamic injection: bind "new session with a prefilled draft" only when the
        // workspace service is really there, and release it when it goes away.
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['uiWorkspace'], (scope) => {
              try {
                const workspace = scope.uiWorkspace
                if (!workspace || typeof workspace.startSession !== 'function') return undefined
                openNewSession = (prompt) => {
                  workspace.startSession(undefined, { prompt, whenDraftExists: 'replace' })
                }
                return () => {
                  openNewSession = null
                }
              } catch {
                return undefined
              }
            })
          }
        } catch {}
        ctx.slots.inject('conversation.chat.assistant-actions', () => {
          try {
            const handle = ctx.slots.register(
              { name: 'conversation.chat.assistant-actions', id: 'read-aloud-action', order: 90 },
              ActionSpeaker,
            )
            return handle
          } catch {
            return undefined
          }
        })
        // 设置页「朗读」：复用朗读面板的配置项（More→设置→朗读），不再只藏在聊天页喇叭浮层里。
        ctx.slots.inject('settings.section', () => {
          try {
            return ctx.slots.register(
              { name: 'settings.section', id: 'readaloud', order: 80, label: () => '朗读' },
              () => h(ReadAloudSettingsSection),
            )
          } catch {
            return undefined
          }
        })
        // 设置页导航图标：喇叭（朗读=播放声音，覆盖 navIcon 的默认齿轮）
        ctx.slots.inject('settings.section.icon', () => {
          try {
            return ctx.slots.register(
              { name: 'settings.section.icon', id: 'readaloud' },
              () =>
                h(
                  'svg',
                  {
                    width: 16,
                    height: 16,
                    viewBox: '0 0 24 24',
                    fill: 'none',
                    stroke: 'currentColor',
                    strokeWidth: 2,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                    'aria-hidden': 'true',
                  },
                  h('path', { d: 'M11 5 6 9H2v6h4l5 4V5z' }),
                  h('path', { d: 'M15.54 8.46a5 5 0 0 1 0 7.07' }),
                  h('path', { d: 'M19.07 4.93a10 10 0 0 1 0 14.14' }),
                ),
            )
          } catch {
            return undefined
          }
        })
        ctx.effect(() => () => halt())
      },
    }
  },
})
