/**
 * Performance HUD: the browser half of the performance monitor.
 *
 * It renders into the frame-wide `shell.overlay` slot as a small floating pill
 * that expands into the detail panel. All data comes from the Host half's
 * `GET /dsh-perf/live` route (relative to the document, so it follows whatever
 * mount served the page); no session state or Host Remote is involved.
 *
 * Polling is what keeps the Host sampler alive, so the HUD slows down when
 * collapsed and stops entirely while the page is hidden — a background Harness
 * window must not keep a performance monitor running.
 *
 * Layout notes: the frame overlay covers the whole window, so the HUD would sit
 * on top of the composer's Send button if it were pinned to the bottom-right
 * corner alone. It is therefore draggable (position persisted) and expands into
 * a panel above the anchor point.
 *
 * @module dsh-perf-monitor/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-perf-monitor',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Live route, document-relative like every other plugin route. */
    const LIVE_ROUTE = 'dsh-perf/live'
    /** Persisted UI state: expanded flag plus a dragged position, if any. */
    const STATE_KEY = 'dsh-perf-monitor.hud'
    /** Sparkline depth; the Host keeps far more, this is what the panel draws. */
    const SPARK_POINTS = 90
    /** Poll cadence per UI state, in milliseconds. */
    const EXPANDED_POLL_MS = 1000
    const COLLAPSED_POLL_MS = 3000
    /** Default anchor: bottom-right corner, clear of the composer card. */
    const DEFAULT_ANCHOR = { right: 16, bottom: 16 }
    /** Viewport margin kept on every edge while dragging. */
    const DRAG_MARGIN = 8
    /** Pointer travel (px) after which a press becomes a drag, not a click. */
    const DRAG_THRESHOLD = 4
    /** A refresh is considered stuck after this long. */
    const REFRESH_TIMEOUT_MS = 15_000

    /** Dictionary keys; English is the fallback, Chinese ships as the second locale. */
    const DICTIONARY = {
      en: {
        title: 'Performance monitor',
        cpu: 'CPU',
        gpu: 'GPU',
        memory: 'Memory',
        disk: 'Disk',
        network: 'Network',
        read: 'read',
        write: 'write',
        receive: 'Rx',
        send: 'Tx',
        processes: 'Processes',
        byCpu: 'CPU',
        byMemory: 'Memory',
        connecting: 'Connecting to the sampler…',
        noGpu: 'n/a',
        gpuFailed: 'GPU counters unavailable',
        processesFailed: 'Process/disk/network counters unavailable',
        recording: 'REC',
        collapse: 'Collapse the performance panel',
        expandHint: 'open the performance panel',
        refresh: 'Rebuild the process list',
        refreshing: 'Rebuilding…',
        stale: 'sampled {seconds}s ago',
        sampled: 'every {seconds}s',
        processCount: '{count} processes',
        cores: '{count} threads',
        error: 'Monitor error',
        retry: 'Retry',
        drag: 'Drag to move',
      },
      zh: {
        title: '性能监视器',
        cpu: 'CPU',
        gpu: 'GPU',
        memory: '内存',
        disk: '磁盘',
        network: '网络',
        read: '读',
        write: '写',
        receive: '收',
        send: '发',
        processes: '进程',
        byCpu: 'CPU',
        byMemory: '内存',
        connecting: '正在连接采样器…',
        noGpu: '暂无数据',
        gpuFailed: 'GPU 计数器读取失败',
        processesFailed: '进程/磁盘/网络计数器不可用',
        recording: '记录中',
        collapse: '收起性能面板',
        expandHint: '展开性能面板',
        refresh: '重建进程清单',
        refreshing: '重建中…',
        stale: '{seconds} 秒前采样',
        sampled: '每 {seconds} 秒',
        processCount: '{count} 个进程',
        cores: '{count} 线程',
        error: '监视器出错',
        retry: '重试',
        drag: '按住拖动可移动',
      },
    }

    /** Read persisted HUD state (expanded flag and dragged position). */
    function readState() {
      try {
        const raw = window.localStorage.getItem(STATE_KEY)
        if (raw === null) return { open: false, position: null }
        const parsed = JSON.parse(raw)
        const position = parsed?.position
        const valid = position !== null && typeof position === 'object'
          && Number.isFinite(position.x) && Number.isFinite(position.y)
        return { open: parsed?.open === true, position: valid ? { x: position.x, y: position.y } : null }
      } catch {
        return { open: false, position: null }
      }
    }

    /** @param {{ open: boolean, position: { x: number, y: number } | null }} state */
    function writeState(state) {
      try {
        window.localStorage.setItem(STATE_KEY, JSON.stringify(state))
      } catch {
        /* storage may be unavailable; the HUD still works for this page */
      }
    }

    /** @param {number | null | undefined} value */
    function formatPercent(value) {
      if (value === null || value === undefined || !Number.isFinite(value)) return '—'
      return `${value.toFixed(value >= 100 ? 0 : 1)}%`
    }

    /** @param {number | null | undefined} bytes */
    function formatBytes(bytes) {
      if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let value = bytes
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      const digits = value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2
      return `${value.toFixed(digits)} ${units[unit]}`
    }

    /** @param {number | null | undefined} bps */
    function formatRate(bps) {
      if (bps === null || bps === undefined || !Number.isFinite(bps)) return '—'
      return `${formatBytes(bps)}/s`
    }

    /**
     * Load level → the status color used for fills, dots and sparklines only.
     * Text stays on label-primary: the status colors are too low-contrast for
     * 12px readouts on the panel surface in both themes.
     */
    function levelColor(percent) {
      if (percent === null || percent === undefined) return 'var(--dsw-alias-border-l2)'
      if (percent >= 85) return 'var(--dsw-alias-state-error-primary)'
      if (percent >= 65) return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-state-success-primary)'
    }

    /** `{name}` interpolation without a locale framework. */
    function fill(template, values) {
      return template.replace(/\{(\w+)\}/g, (whole, key) => {
        const value = values[key]
        return value === undefined ? whole : String(value)
      })
    }

    /**
     * One sparkline as an inline SVG polyline. Values are percentages; gaps
     * (null) are skipped so a sampling gap does not draw a fake slope.
     * @param {{ values: Array<number | null>, color: string }} props
     */
    function Sparkline({ values, color }) {
      const height = 18
      const points = []
      const usable = values.filter(value => typeof value === 'number' && Number.isFinite(value))
      if (usable.length >= 2) {
        for (let index = 0; index < values.length; index += 1) {
          const value = values[index]
          if (typeof value !== 'number' || !Number.isFinite(value)) continue
          const x = values.length <= 1 ? 0 : (index / (values.length - 1)) * 100
          const y = height - Math.max(0, Math.min(100, value)) / 100 * height
          points.push(`${x.toFixed(2)},${y.toFixed(2)}`)
        }
      }
      return h('svg', {
        viewBox: `0 0 100 ${height}`,
        preserveAspectRatio: 'none',
        width: '100%',
        height,
        'aria-hidden': true,
        style: { display: 'block', overflow: 'visible' },
      }, points.length >= 2
        ? h('polyline', {
          points: points.join(' '),
          fill: 'none',
          stroke: color,
          strokeWidth: 1.6,
          strokeLinejoin: 'round',
          strokeLinecap: 'round',
          vectorEffect: 'non-scaling-stroke',
        })
        : h('line', {
          x1: 0, y1: height - 1, x2: 100, y2: height - 1,
          stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 1, strokeDasharray: '3 3',
        }))
    }

    /**
     * One metric row: label, value, optional detail, bar and sparkline.
     * @param {{ label: string, value: string, detail?: string, percent: number | null, series: Array<number | null> }} props
     */
    function MetricRow({ label, value, detail, percent, series }) {
      const color = levelColor(percent)
      const width = percent === null || percent === undefined ? 0 : Math.max(0, Math.min(100, percent))
      return h('div', { className: 'dpm-metric' }, [
        h('div', { className: 'dpm-metric-head', key: 'head' }, [
          h('span', { className: 'dpm-metric-label', key: 'label' }, label),
          h('span', { className: 'dpm-metric-value', key: 'value' }, value),
          detail === undefined || detail === ''
            ? null
            : h('span', { className: 'dpm-metric-detail', key: 'detail' }, detail),
        ]),
        h('div', { className: 'dpm-bar', key: 'bar' }, h('div', {
          className: 'dpm-bar-fill',
          style: { width: `${width}%`, background: color },
        })),
        h('div', { className: 'dpm-spark', key: 'spark' },
          h(Sparkline, { values: series, color })),
      ])
    }

    /** Small inline glyphs (the shell renders icons as SVG; text glyphs vary by font). */
    function IconRefresh() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true },
        h('path', {
          d: 'M13 8a5 5 0 1 1-1.6-3.7M13 2v3.2h-3.2',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
    }

    /** @param {{ direction: 'down' | 'up' }} props */
    function IconChevron({ direction }) {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true },
        h('path', {
          d: direction === 'down' ? 'M4 6.5 8 10.5 12 6.5' : 'M4 9.5 8 5.5 12 9.5',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
    }

    /**
     * The floating monitor. `translate` comes from the plugin closure.
     * @param {(key: string, values?: object) => string} translate
     */
    function createHud(translate) {
      return function PerformanceHud() {
        const initial = readState()
        const [open, setOpen] = React.useState(initial.open)
        const [position, setPosition] = React.useState(initial.position)
        const [data, setData] = React.useState(null)
        const [failure, setFailure] = React.useState(null)
        const [generation, setGeneration] = React.useState(0)
        const [tab, setTab] = React.useState('cpu')
        const [refreshing, setRefreshing] = React.useState(false)
        const refreshingRef = React.useRef(false)
        const markRefreshing = (value) => {
          refreshingRef.current = value
          setRefreshing(value)
        }
        const rootRef = React.useRef(null)
        const pillRef = React.useRef(null)
        const focusAfterCollapseRef = React.useRef(false)
        const dragRef = React.useRef(null)
        const suppressClickRef = React.useRef(false)
        const lastPayloadRef = React.useRef(null)
        const previousOpenRef = React.useRef(initial.open)

        // Persist expanded/position state.
        React.useEffect(() => {
          writeState({ open, position })
        }, [open, position])

        // Restore keyboard focus to the pill after collapsing the panel.
        React.useEffect(() => {
          if (open) {
            previousOpenRef.current = true
            return
          }
          if (previousOpenRef.current && focusAfterCollapseRef.current) {
            focusAfterCollapseRef.current = false
            pillRef.current?.focus()
          }
          previousOpenRef.current = false
        }, [open])

        // The process instance list is expanded once per typeperf child, so a
        // program started after sampling began is invisible until a rebuild.
        // Opening the panel is the moment a user looks for their new program;
        // an active recording needs the continuity, so it is left alone.
        React.useEffect(() => {
          if (!open) return
          if (lastPayloadRef.current === null) return
          if ((lastPayloadRef.current.recordings ?? []).length > 0) return
          refreshProcesses(false)
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [open])

        // Keep a dragged HUD inside the viewport when the window resizes.
        React.useEffect(() => {
          if (position === null) return undefined
          const onResize = () => setPosition(current => (current === null ? current : clampPosition(current)))
          window.addEventListener('resize', onResize)
          return () => window.removeEventListener('resize', onResize)
        }, [position])

        const liveUrl = (params) => {
          const target = new URL(LIVE_ROUTE, document.baseURI)
          for (const [key, value] of Object.entries(params)) target.searchParams.set(key, String(value))
          return target
        }

        const refreshProcesses = (soft = false) => {
          if (!soft) markRefreshing(true)
          const timeout = setTimeout(() => markRefreshing(false), REFRESH_TIMEOUT_MS)
          fetch(liveUrl({ history: 0, refresh: 'all' }), { cache: 'no-store', credentials: 'same-origin' })
            .then(response => (response.ok ? response.json() : null))
            .then(payload => {
              if (payload !== null) {
                const start = lastPayloadRef.current?.now ?? 0
                lastPayloadRef.current = payload
                setData(current => (current === null || payload.now >= start ? payload : current))
              }
            })
            .catch(() => {
              /* the regular poll reports transport failures */
            })
            .finally(() => {
              clearTimeout(timeout)
              setGeneration(value => value + 1)
            })
        }

        React.useEffect(() => {
          let alive = true
          let timer = null
          const interval = open ? EXPANDED_POLL_MS : COLLAPSED_POLL_MS
          const load = async () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
              schedule()
              return
            }
            try {
              const target = liveUrl({ history: SPARK_POINTS })
              const response = await fetch(target, {
                headers: { accept: 'application/json' },
                cache: 'no-store',
                credentials: 'same-origin',
              })
              if (!response.ok) throw new Error(`HTTP ${response.status}`)
              const payload = await response.json()
              if (!alive) return
              lastPayloadRef.current = payload
              setData(payload)
              setFailure(null)
              // A rebuilt typeperf child resets its sample counter; the first
              // new sample means the fresh instance list is live again.
              if (refreshingRef.current && (payload.sampling?.processes?.samples ?? 0) > 0) markRefreshing(false)
            } catch (error) {
              if (!alive) return
              setFailure(error instanceof Error ? error.message : String(error))
            } finally {
              schedule()
            }
          }
          const schedule = () => {
            if (!alive) return
            timer = setTimeout(load, interval)
          }
          const onVisibility = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible' && alive) {
              if (timer !== null) clearTimeout(timer)
              load()
            }
          }
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
          load()
          return () => {
            alive = false
            if (timer !== null) clearTimeout(timer)
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          }
        }, [open, generation])

        /** Keep the whole HUD inside the viewport and at least partly grabbable. */
        function clampPosition(next) {
          const root = rootRef.current
          const width = root === null ? 220 : root.getBoundingClientRect().width
          const height = root === null ? 40 : root.getBoundingClientRect().height
          const maxX = Math.max(DRAG_MARGIN, window.innerWidth - width - DRAG_MARGIN)
          const maxY = Math.max(DRAG_MARGIN, window.innerHeight - height - DRAG_MARGIN)
          return {
            x: Math.min(maxX, Math.max(DRAG_MARGIN, next.x)),
            y: Math.min(maxY, Math.max(DRAG_MARGIN, next.y)),
          }
        }

        /** Begin a drag from the pill or the panel header. */
        const beginDrag = (event, fromPill) => {
          if (event.button !== 0) return
          const root = rootRef.current
          if (root === null) return
          const rect = root.getBoundingClientRect()
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: rect.left,
            originY: rect.top,
            width: rect.width,
            height: rect.height,
            moved: false,
            fromPill: fromPill === true,
          }
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            /* pointer capture is best effort */
          }
        }

        const moveDrag = (event) => {
          const drag = dragRef.current
          if (drag === null || drag.pointerId !== event.pointerId) return
          const dx = event.clientX - drag.startX
          const dy = event.clientY - drag.startY
          if (!drag.moved && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return
          drag.moved = true
          const maxX = Math.max(DRAG_MARGIN, window.innerWidth - drag.width - DRAG_MARGIN)
          const maxY = Math.max(DRAG_MARGIN, window.innerHeight - drag.height - DRAG_MARGIN)
          setPosition({
            x: Math.min(maxX, Math.max(DRAG_MARGIN, drag.originX + dx)),
            y: Math.min(maxY, Math.max(DRAG_MARGIN, drag.originY + dy)),
          })
        }

        const endDrag = (event) => {
          const drag = dragRef.current
          if (drag === null || drag.pointerId !== event.pointerId) return
          dragRef.current = null
          // Only a press on the pill competes with its click-to-open action.
          if (drag.fromPill) suppressClickRef.current = drag.moved
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            /* already released */
          }
        }

        /** Header presses on the refresh/collapse buttons must not start a drag. */
        const beginHeaderDrag = (event) => {
          if (event.target instanceof Element && event.target.closest('button') !== null) return
          beginDrag(event, false)
        }

        const collapse = () => {
          focusAfterCollapseRef.current = true
          setOpen(false)
        }

        const onPanelKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            collapse()
          }
        }

        const system = data?.system ?? null
        const gpu = data?.gpu ?? null
        const sampling = data?.sampling ?? null
        const processes = Array.isArray(data?.processes) ? data.processes : []
        const recordings = Array.isArray(data?.recordings) ? data.recordings : []
        const history = Array.isArray(data?.history) ? data.history : []
        const cpuPercent = system === null ? null : system.cpu.percent
        const gpuPercent = gpu === null ? null : gpu.utilPercent
        const memoryPercent = system === null ? null : system.memory.percent
        const cores = system === null ? null : system.cpu.cores
        const processAgeMs = sampling === null ? null : sampling.processAgeMs
        const processMs = sampling?.processMs ?? 2000
        const stale = typeof processAgeMs === 'number' && processAgeMs > Math.max(8000, processMs * 3)
        const gpuState = sampling?.gpu?.state ?? null
        const processState = sampling?.processes?.state ?? null
        const processesUnavailable = processState === 'failed'
        const gpuUnavailable = gpuState === 'failed'
        const offline = processesUnavailable || gpuUnavailable
        const connecting = data === null || system === null
        const activeRecording = recordings[0] ?? null

        const statusColor = failure !== null
          ? 'var(--dsw-alias-state-error-primary)'
          : connecting || offline
            ? 'var(--dsw-alias-state-warn-primary)'
            : 'var(--dsw-alias-state-success-primary)'

        const cpuSeries = history.map(frame => frame.cpu)
        const gpuSeries = history.map(frame => frame.gpu)
        const memorySeries = history.map(frame => frame.mem)
        const sortedByMemory = [...processes].sort((left, right) => right.memBytes - left.memBytes)
        const processRows = tab === 'memory' ? sortedByMemory : processes

        const recordingLabel = activeRecording === null
          ? null
          : (() => {
            const started = Date.parse(activeRecording.startedAt)
            const elapsed = Number.isFinite(started) ? Math.max(0, Math.round((Date.now() - started) / 1000)) : null
            const clock = elapsed === null ? '' : elapsed >= 60 ? `${Math.floor(elapsed / 60)}m${elapsed % 60}s` : `${elapsed}s`
            return clock === '' ? activeRecording.label : `${activeRecording.label} · ${clock}`
          })()

        const rootStyle = position === null
          ? { right: `${DEFAULT_ANCHOR.right}px`, bottom: `${DEFAULT_ANCHOR.bottom}px` }
          : { left: `${position.x}px`, top: `${position.y}px`, right: 'auto', bottom: 'auto' }

        const dragProps = {
          onPointerDown: event => beginDrag(event, true),
          onPointerMove: moveDrag,
          onPointerUp: endDrag,
          onPointerCancel: endDrag,
        }
        const headerDragProps = {
          onPointerDown: beginHeaderDrag,
          onPointerMove: moveDrag,
          onPointerUp: endDrag,
          onPointerCancel: endDrag,
        }

        const pillReadings = `CPU ${formatPercent(cpuPercent)}, GPU ${gpu === null ? translate('noGpu') : formatPercent(gpuPercent)}, ${translate('memory')} ${formatPercent(memoryPercent)}`

        const pill = h('button', {
          type: 'button',
          ref: pillRef,
          className: 'dpm-pill',
          'aria-label': `${translate('title')}: ${pillReadings} — ${translate('expandHint')}`,
          'aria-expanded': false,
          'aria-controls': 'dsh-perf-panel',
          title: `${translate('title')} · ${translate('expandHint')} · ${translate('drag')}`,
          onClick: () => {
            if (suppressClickRef.current === true) {
              suppressClickRef.current = false
              return
            }
            setOpen(true)
          },
          ...dragProps,
        }, [
          h('span', { key: 'dot', className: 'dpm-dot', style: { background: statusColor } }),
          h('span', { key: 'cpu', className: 'dpm-pill-item' }, `CPU ${formatPercent(cpuPercent)}`),
          h('span', { key: 'gpu', className: 'dpm-pill-item' }, `GPU ${gpu === null ? translate('noGpu') : formatPercent(gpuPercent)}`),
          h('span', { key: 'mem', className: 'dpm-pill-item' }, `${translate('memory')} ${formatPercent(memoryPercent)}`),
          activeRecording === null
            ? null
            : h('span', { key: 'rec', className: 'dpm-pill-rec', title: `${translate('recording')} ${recordingLabel}` }, [
              h('span', { key: 'dot', className: 'dpm-rec-dot' }),
              `${translate('recording')} ${recordingLabel}`,
            ]),
          h('span', { key: 'chevron', className: 'dpm-chevron' }, h(IconChevron, { direction: 'up' })),
        ])

        const metricCpu = h(MetricRow, {
          key: 'cpu',
          label: translate('cpu'),
          value: formatPercent(cpuPercent),
          detail: cores === null ? '' : fill(translate('cores'), { count: cores }),
          percent: cpuPercent,
          series: cpuSeries,
        })
        const metricGpu = h(MetricRow, {
          key: 'gpu',
          label: translate('gpu'),
          value: gpu === null
            ? (gpuUnavailable ? translate('noGpu') : '…')
            : formatPercent(gpuPercent),
          detail: gpu === null ? '' : formatBytes(gpu.memBytes > 0 ? gpu.memBytes : (gpu.sharedBytes ?? 0)),
          percent: gpuPercent,
          series: gpuSeries,
        })
        const metricMemory = h(MetricRow, {
          key: 'memory',
          label: translate('memory'),
          value: formatPercent(memoryPercent),
          detail: system === null ? '' : `${formatBytes(system.memory.usedBytes)} / ${formatBytes(system.memory.totalBytes)}`,
          percent: memoryPercent,
          series: memorySeries,
        })

        const footerWarnings = []
        if (failure !== null) footerWarnings.push({ key: 'transport', text: failure, title: translate('error') })
        else if (processesUnavailable) footerWarnings.push({ key: 'processes', text: translate('processesFailed'), title: sampling?.processes?.error ?? '' })
        else if (gpuUnavailable) footerWarnings.push({ key: 'gpu', text: translate('gpuFailed'), title: sampling?.gpu?.error ?? '' })

        const panel = h('section', {
          className: 'dpm-panel',
          id: 'dsh-perf-panel',
          role: 'region',
          'aria-label': translate('title'),
          onKeyDown: onPanelKeyDown,
        }, [
          h('header', { key: 'header', className: 'dpm-header', ...headerDragProps }, [
            h('span', { key: 'dot', className: 'dpm-dot', style: { background: statusColor }, 'aria-hidden': true }),
            h('span', { key: 'title', className: 'dpm-title' }, translate('title')),
            h('span', { key: 'spacer', className: 'dpm-spacer' }),
            h('button', {
              key: 'refresh',
              type: 'button',
              className: refreshing ? 'dpm-icon-button dpm-icon-button-busy' : 'dpm-icon-button',
              title: refreshing ? translate('refreshing') : translate('refresh'),
              'aria-label': translate('refresh'),
              'aria-busy': refreshing,
              disabled: refreshing,
              onClick: () => refreshProcesses(false),
            }, h(IconRefresh)),
            h('button', {
              key: 'collapse',
              type: 'button',
              className: 'dpm-icon-button',
              title: translate('collapse'),
              'aria-label': translate('collapse'),
              onClick: collapse,
            }, h(IconChevron, { direction: 'down' })),
          ]),

          failure !== null
            ? h('div', { key: 'error', className: 'dpm-error' }, [
              h('div', { key: 'label', className: 'dpm-error-label' }, translate('error')),
              h('div', { key: 'message', className: 'dpm-error-text' }, failure),
              h('button', {
                key: 'retry',
                type: 'button',
                className: 'dpm-text-button',
                onClick: () => setGeneration(value => value + 1),
              }, translate('retry')),
            ])
            : null,

          connecting
            ? h('div', { key: 'connecting', className: 'dpm-connecting' }, translate('connecting'))
            : h('div', { key: 'metrics', className: 'dpm-metrics' }, [metricCpu, metricGpu, metricMemory]),

          system === null || system.disk === null ? null : h('div', { key: 'io', className: 'dpm-io' }, [
            h('span', { key: 'disk' },
              `${translate('disk')} ${translate('read')} ${formatRate(system.disk.readBps)} · ${translate('write')} ${formatRate(system.disk.writeBps)}`),
            system.net === null
              ? null
              : h('span', { key: 'net' },
                `${translate('network')} ${translate('receive')} ${formatRate(system.net.rxBps)} · ${translate('send')} ${formatRate(system.net.txBps)}`),
          ]),

          h('div', { key: 'process-head', className: 'dpm-process-head' }, [
            h('span', { key: 'label', className: 'dpm-process-label' }, translate('processes')),
            h('span', { key: 'count', className: 'dpm-muted' },
              refreshing
                ? translate('refreshing')
                : processAgeMs === null
                  ? ''
                  : stale
                    ? fill(translate('stale'), { seconds: Math.round(processAgeMs / 1000) })
                    : `${data?.processCount ?? processes.length}`),
            h('span', { key: 'spacer', className: 'dpm-spacer' }),
            h('button', {
              key: 'by-cpu',
              type: 'button',
              className: tab === 'cpu' ? 'dpm-tab dpm-tab-active' : 'dpm-tab',
              'aria-pressed': tab === 'cpu',
              onClick: () => setTab('cpu'),
            }, translate('byCpu')),
            h('button', {
              key: 'by-memory',
              type: 'button',
              className: tab === 'memory' ? 'dpm-tab dpm-tab-active' : 'dpm-tab',
              'aria-pressed': tab === 'memory',
              onClick: () => setTab('memory'),
            }, translate('byMemory')),
          ]),

          h('div', { key: 'process-list', className: 'dpm-process-list' }, processRows.slice(0, 8).map(entry => h('div', {
            key: `${entry.pid}`,
            className: 'dpm-process-row',
          }, [
            h('span', { key: 'name', className: 'dpm-process-name', title: `${entry.name} (${entry.pid})` }, entry.name),
            h('span', { key: 'cpu', className: 'dpm-process-cpu' }, formatPercent(entry.cpu)),
            h('span', { key: 'mem', className: 'dpm-process-mem' }, formatBytes(entry.memBytes)),
          ]))),

          activeRecording === null
            ? null
            : h('div', { key: 'recording', className: 'dpm-recording' }, [
              h('span', { key: 'dot', className: 'dpm-rec-dot' }),
              h('span', { key: 'text' }, `${translate('recording')} · ${recordingLabel}`),
            ]),

          h('footer', { key: 'footer', className: 'dpm-footer' }, [
            h('span', { key: 'rate' }, sampling === null
              ? ''
              : fill(translate('sampled'), { seconds: Math.round(sampling.processMs / 1000) })),
            h('span', { key: 'count' }, processes.length === 0
              ? ''
              : fill(translate('processCount'), { count: data?.processCount ?? processes.length })),
            ...footerWarnings.map(warning => h('span', {
              key: warning.key,
              className: 'dpm-footer-warn',
              title: warning.title,
            }, warning.text)),
          ]),
        ])

        return h('div', {
          ref: rootRef,
          className: 'dpm-root',
          style: rootStyle,
        }, [
          h('style', { key: 'style' }, CSS),
          open ? panel : pill,
        ])
      }
    }

    /** Component-local stylesheet: rendered as an element, gone with the HUD. */
    const CSS = `
      .dpm-root {
        position: fixed;
        z-index: 40;
        pointer-events: auto;
        font-family: inherit;
        font-size: 12px;
        line-height: 1.45;
        color: var(--dsw-alias-label-primary);
        user-select: none;
        max-width: calc(100vw - 32px);
      }
      .dpm-pill {
        display: flex;
        align-items: center;
        gap: 7px;
        padding: 5px 10px 5px 9px;
        border-radius: 999px;
        border: 1px solid var(--dsw-elevation-stroke-color, var(--dsw-alias-border-l1));
        background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2));
        box-shadow: var(--dsw-elevation-prominent, 0 6px 18px rgba(0, 0, 0, 0.16));
        color: var(--dsw-alias-label-primary);
        font: inherit;
        cursor: grab;
        touch-action: none;
        backdrop-filter: var(--dsw-menu-backdrop-filter, blur(8px));
      }
      .dpm-pill:active { cursor: grabbing; }
      .dpm-pill:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 2px;
      }
      .dpm-pill-item { font-variant-numeric: tabular-nums; white-space: nowrap; }
      .dpm-pill-rec {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        white-space: nowrap;
        color: var(--dsw-alias-label-primary);
        font-variant-numeric: tabular-nums;
      }
      .dpm-chevron { display: inline-flex; color: var(--dsw-alias-label-secondary); }
      .dpm-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex: none;
        display: inline-block;
      }
      .dpm-rec-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        flex: none;
        display: inline-block;
        background: var(--dsw-alias-state-error-primary);
      }
      .dpm-panel {
        width: 328px;
        max-width: calc(100vw - 32px);
        max-height: min(70vh, 520px);
        overflow: auto;
        padding: 10px 12px 8px;
        border-radius: 12px;
        border: 1px solid var(--dsw-elevation-stroke-color, var(--dsw-alias-border-l1));
        background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2));
        box-shadow: var(--dsw-elevation-prominent, 0 16px 40px rgba(0, 0, 0, 0.22));
        backdrop-filter: var(--dsw-menu-backdrop-filter, blur(8px));
      }
      .dpm-header {
        display: flex;
        align-items: center;
        gap: 7px;
        margin: -2px -2px 6px;
        padding: 2px;
        border-radius: 8px;
        cursor: grab;
        touch-action: none;
      }
      .dpm-header:active { cursor: grabbing; }
      .dpm-title { font-weight: 600; font-size: 12.5px; }
      .dpm-spacer { flex: 1 1 auto; }
      .dpm-icon-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 24px;
        min-height: 24px;
        padding: 0 4px;
        border: none;
        border-radius: 6px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        cursor: pointer;
      }
      .dpm-icon-button:hover {
        background: var(--dsw-alias-interactive-bg-hover);
        color: var(--dsw-alias-label-primary);
      }
      .dpm-icon-button:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 1px;
      }
      .dpm-icon-button:disabled { opacity: 0.55; cursor: default; }
      .dpm-icon-button-busy { color: var(--dsw-alias-brand-primary); }
      .dpm-metric { margin-bottom: 9px; }
      .dpm-metric-head {
        display: grid;
        grid-template-columns: 42px auto 1fr;
        align-items: baseline;
        column-gap: 8px;
      }
      .dpm-metric-label { color: var(--dsw-alias-label-secondary); }
      .dpm-metric-value { font-weight: 600; font-variant-numeric: tabular-nums; }
      .dpm-metric-detail {
        justify-self: end;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
      }
      .dpm-bar {
        height: 3px;
        margin: 5px 0 3px;
        border-radius: 999px;
        background: var(--dsw-alias-bg-skeleton, var(--dsw-alias-border-l1));
        overflow: hidden;
      }
      .dpm-bar-fill {
        height: 100%;
        border-radius: 999px;
        transition: width 240ms ease-out;
      }
      @media (prefers-reduced-motion: reduce) {
        .dpm-bar-fill { transition: none; }
      }
      .dpm-spark { opacity: 0.95; }
      .dpm-io {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 6px 0 4px;
        border-top: 1px solid var(--dsw-alias-border-l1);
        color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
        font-size: 11px;
      }
      .dpm-process-head {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 6px;
        padding-top: 7px;
        border-top: 1px solid var(--dsw-alias-border-l1);
      }
      .dpm-process-label { font-weight: 600; }
      .dpm-muted { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
      .dpm-tab {
        min-height: 24px;
        padding: 0 8px;
        border: none;
        border-radius: 6px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 11.5px;
        cursor: pointer;
      }
      .dpm-tab:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .dpm-tab:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary);
        outline-offset: 1px;
      }
      .dpm-tab-active {
        color: var(--dsw-alias-label-primary);
        background: var(--dsw-alias-interactive-bg-hover);
      }
      .dpm-process-list { margin-top: 2px; }
      .dpm-process-row {
        display: grid;
        grid-template-columns: 1fr 56px 66px;
        align-items: center;
        column-gap: 8px;
        padding: 2px 0;
      }
      .dpm-process-name {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .dpm-process-cpu {
        text-align: right;
        font-variant-numeric: tabular-nums;
      }
      .dpm-process-mem {
        text-align: right;
        color: var(--dsw-alias-label-secondary);
        font-variant-numeric: tabular-nums;
      }
      .dpm-recording {
        display: flex;
        align-items: center;
        gap: 5px;
        margin-top: 7px;
        padding-top: 6px;
        border-top: 1px solid var(--dsw-alias-border-l1);
        color: var(--dsw-alias-label-primary);
        font-variant-numeric: tabular-nums;
      }
      .dpm-footer {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 10px;
        margin-top: 7px;
        padding-top: 6px;
        border-top: 1px solid var(--dsw-alias-border-l1);
        color: var(--dsw-alias-label-secondary);
        font-size: 11px;
      }
      .dpm-footer-warn { color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }
      .dpm-error { padding: 6px 0 2px; }
      .dpm-error-label { font-weight: 600; color: var(--dsw-alias-state-error-primary); }
      .dpm-error-text {
        color: var(--dsw-alias-label-secondary);
        margin: 2px 0 4px;
        word-break: break-all;
      }
      .dpm-text-button {
        min-height: 24px;
        padding: 0 8px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 6px;
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font: inherit;
        cursor: pointer;
      }
      .dpm-text-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .dpm-connecting {
        padding: 6px 0;
        color: var(--dsw-alias-label-secondary);
      }
    `

    /**
     * Browser plugin: registers the HUD into the frame-wide overlay and the
     * HUD's strings into the active locale.
     * @param {any} ctx
     */
    function apply(ctx) {
      const namespace = 'perf-monitor'
      const fallback = DICTIONARY.en
      /** @type {(key: string, values?: object) => string} */
      let translate = (key, values) => {
        const template = fallback[key] ?? key
        return values === undefined ? template : fill(template, values)
      }
      const locale = ctx.get('locale')
      if (locale !== undefined && typeof locale.register === 'function' && typeof locale.bind === 'function') {
        ctx.effect(() => {
          const disposers = Object.entries(DICTIONARY).map(([localeId, dict]) => locale.register(namespace, localeId, dict))
          return () => {
            for (const dispose of disposers) dispose()
          }
        }, 'perf-monitor: locale dictionaries')
        translate = (key, values) => {
          const template = locale.bind(namespace)(key)
          const resolved = typeof template === 'string' && template !== '' ? template : (fallback[key] ?? key)
          return values === undefined ? resolved : fill(resolved, values)
        }
      }
      const PerformanceHud = createHud(translate)
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'perf-monitor.hud',
        order: 40,
      }, PerformanceHud)), 'perf-monitor: performance HUD')
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
