// Browser half of dsh-conversation-browser: a composer-toolbar button that shows and
// starts the current conversation's own CDP browser. There is deliberately no
// startup popup; the session-scoped button is the status surface.
window.__ModuleLoader__.load({
  id: 'dsh-conversation-browser',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-conversation-browser'

    const zh = {
      buttonRunning: 'CDP 已开',
      buttonStart: '启动 CDP',
      checking: '检测中…',
      starting: '启动中…',
      titleRunning: '当前对话的独立 CDP 浏览器运行中',
      titleDown: '当前对话未启动 CDP 浏览器 — 点击启动一个独立浏览器',
      titleChecking: '正在检测当前对话的 CDP 浏览器…',
      titleStarting: '正在为当前对话启动独立 CDP 浏览器…',
      startTimeout: '启动超时：当前对话的浏览器 40 秒内没有响应。',
      port: '调试端口',
    }
    const en = {
      buttonRunning: 'CDP on',
      buttonStart: 'Start CDP',
      checking: 'Checking…',
      starting: 'Starting…',
      titleRunning: "This conversation's CDP browser is running",
      titleDown: 'This conversation has no CDP browser — click to start one',
      titleChecking: "Checking this conversation's CDP browser…",
      titleStarting: "Starting this conversation's own CDP browser…",
      startTimeout: 'Startup timed out: this conversation\'s browser did not answer within 40s.',
      port: 'Debug port',
    }

    async function callHost(action, sessionId) {
      const response = await fetch('api/cdp-browser', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sessionId ? { action, sessionId } : { action }),
      })
      let data = null
      try {
        data = await response.json()
      } catch {
        /* keep the HTTP status */
      }
      if (!response.ok || !data || data.ok === false) {
        throw new Error((data && data.error) || 'HTTP ' + response.status)
      }
      return data
    }

    const CSS = [
      '.cdp-pill{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:999px;',
      'border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);',
      'font:inherit;font-size:12px;line-height:22px;white-space:nowrap;cursor:pointer}',
      '.cdp-pill:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.cdp-pill:disabled{cursor:default;opacity:.6}',
      '.cdp-pill[data-cdp-status="down"],.cdp-pill[data-cdp-status="error"]{border-color:var(--dsw-alias-state-error-primary)}',
      '.cdp-pill[data-cdp-status="starting"]{border-color:var(--dsw-alias-state-warn-primary)}',
      '.cdp-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}',
      '.cdp-dot-running{background:var(--dsw-alias-state-success-primary)}',
      '.cdp-dot-down,.cdp-dot-error{background:var(--dsw-alias-state-error-primary)}',
      '.cdp-dot-starting{background:var(--dsw-alias-state-warn-primary)}',
    ].join('')

    function BrowserGlyph(props) {
      const size = props.size || 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2 }),
        h('path', { d: 'M1.5 5.5h13' }),
        h('circle', { cx: 3.7, cy: 4, r: 0.45, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M5.2 10.6l1.5 1.5-1.5 1.5M8.2 13.6h2.8' }),
      )
    }

    const EMPTY = { phase: 'unknown', port: null, browser: '', error: '' }

    function useCdpStatus(sessionId) {
      const [snapshot, setSnapshot] = React.useState(EMPTY)
      const current = React.useRef(EMPTY)
      const busy = React.useRef(false)
      const launching = React.useRef(false)
      const mounted = React.useRef(true)

      const update = React.useCallback((patch) => {
        current.current = { ...current.current, ...patch }
        if (mounted.current) setSnapshot(current.current)
      }, [])

      const applyStatus = React.useCallback((data) => {
        if (data.running) {
          update({
            phase: 'running',
            port: data.port === undefined ? null : data.port,
            browser: data.browser || '',
            error: '',
          })
        } else if (data.starting) {
          update({
            phase: 'starting',
            port: data.port === undefined ? null : data.port,
            browser: '',
            error: '',
          })
        } else {
          update({
            phase: data.launchFailed ? 'error' : 'down',
            port: data.port === undefined ? null : data.port,
            browser: '',
            error: data.error || '',
          })
        }
      }, [update])

      const refresh = React.useCallback(async () => {
        if (!sessionId || busy.current || launching.current || !mounted.current) return
        busy.current = true
        try {
          const data = await callHost('status', sessionId)
          if (mounted.current) applyStatus(data)
        } catch (error) {
          if (mounted.current) {
            update({ phase: 'error', error: (error && error.message) || String(error) })
          }
        } finally {
          busy.current = false
        }
      }, [sessionId, applyStatus, update])

      React.useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])

      React.useEffect(() => {
        current.current = EMPTY
        setSnapshot(EMPTY)
        if (!sessionId) {
          update({ phase: 'down', error: 'no session' })
          return undefined
        }
        let cancelled = false
        const tick = () => {
          if (!cancelled && document.visibilityState === 'visible') refresh()
        }
        refresh()
        const timer = setInterval(tick, 15000)
        document.addEventListener('visibilitychange', tick)
        return () => {
          cancelled = true
          clearInterval(timer)
          document.removeEventListener('visibilitychange', tick)
        }
      }, [sessionId, refresh, update])

      const start = React.useCallback(async () => {
        if (!sessionId || busy.current || launching.current || !mounted.current) return
        if (current.current.phase === 'starting') return
        launching.current = true
        update({ phase: 'starting', port: null, browser: '', error: '' })
        try {
          let data
          try {
            data = await callHost('start', sessionId)
          } catch (error) {
            if (mounted.current) {
              update({ phase: 'error', error: (error && error.message) || String(error) })
            }
            return
          }
          if (!mounted.current) return
          if (data.alreadyRunning || data.running === true) {
            update({
              phase: 'running',
              port: data.port === undefined ? null : data.port,
              browser: data.browser || '',
              error: '',
            })
            return
          }

          const deadline = Date.now() + 40000
          while (Date.now() < deadline && mounted.current) {
            await new Promise((resolve) => { setTimeout(resolve, 600) })
            if (!mounted.current) return
            try {
              const status = await callHost('status', sessionId)
              if (!mounted.current) return
              applyStatus(status)
              if (status.running) return
              if (status.launchFailed) return
            } catch {
              /* keep polling until the deadline */
            }
          }
          if (mounted.current && current.current.phase === 'starting') {
            update({ phase: 'error', error: 'timeout' })
          }
        } finally {
          launching.current = false
        }
      }, [sessionId, applyStatus, update])

      return { snapshot, start, refresh }
    }

    function CdpStatusButton(props) {
      const tr = props.t || ((key) => zh[key] || key)
      const sessionId = typeof props.sessionId === 'string' && props.sessionId ? props.sessionId : null
      const { snapshot, start, refresh } = useCdpStatus(sessionId)
      const running = snapshot.phase === 'running'
      const starting = snapshot.phase === 'starting'
      const unknown = snapshot.phase === 'unknown'
      const label = unknown
        ? tr('checking')
        : starting
          ? tr('starting')
          : running
            ? tr('buttonRunning')
            : tr('buttonStart')
      const baseTitle = unknown
        ? tr('titleChecking')
        : starting
          ? tr('titleStarting')
          : running
            ? tr('titleRunning')
            : snapshot.phase === 'error' && snapshot.error
              ? tr('titleDown') + ' — ' + (snapshot.error === 'timeout' ? tr('startTimeout') : snapshot.error)
              : tr('titleDown')
      const title = running && snapshot.port !== null && snapshot.port !== undefined
        ? baseTitle + ' (' + tr('port') + ': 127.0.0.1:' + String(snapshot.port) + ')'
        : baseTitle
      return h(
        React.Fragment,
        null,
        h('style', { key: 'cdp-style' }, CSS),
        h(
          'button',
          {
            type: 'button',
            className: 'cdp-pill',
            title,
            'aria-label': label,
            'data-cdp-status': snapshot.phase,
            disabled: starting || unknown || !sessionId,
            onClick: () => {
              if (starting || unknown) return
              if (running) refresh()
              else start()
            },
          },
          h(BrowserGlyph, { size: 14 }),
          h('span', null, label),
          h('span', { className: 'cdp-dot cdp-dot-' + snapshot.phase, 'aria-hidden': true }),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-conversation-browser: dictionaries')
        const t = ctx.locale.bind(NS)

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.input.right', () =>
              ctx.slots.register(
                { name: 'conversation.input.right', id: 'dsh-conversation-browser-status', order: 30, locale: NS },
                (props) =>
                  h(CdpStatusButton, {
                    key: props.sessionId || 'no-session',
                    ...props,
                    t: props.t || t,
                  }),
              ),
            ),
          'dsh-conversation-browser: composer status button',
        )
      },
    }
  },
})
