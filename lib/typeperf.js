/**
 * Streaming wrapper around Windows' native `typeperf.exe`.
 *
 * One `typeperf` child process samples every counter on one fixed interval and
 * writes one CSV line per sample to stdout, so a whole family of counters costs
 * one process and one native query. The instance list is expanded once when the
 * query opens: a process that starts later is invisible to that child, which is
 * why the sampler restarts it explicitly when it needs a fresh view.
 *
 * This module stays free of metric semantics: it only parses the CSV envelope
 * and hands the owning sampler `{ descriptors, values }`.
 *
 * @module dsh-perf-monitor/typeperf
 */

import { spawn } from 'node:child_process'

/** A sample line starts with its quoted timestamp (`"11/18/2026 16:21:12.082"`). */
const SAMPLE_LINE = /^"\d/
/** The header line typeperf writes once, before the first sample. */
const HEADER_PREFIX = '"(PDH-CSV'
/** `\\MACHINE\Object(Instance)\Counter` — object names never contain a backslash. */
const COUNTER_PATH = /^\\\\[^\\]+\\([^(\\]+?)(?:\(([^)]*)\))?\\(.+)$/
/** Cap the line buffer so a malformed child can never grow it without bound. */
const MAX_BUFFER = 8 * 1024 * 1024

/**
 * Split one typeperf CSV line into its column values.
 * @param line - One line without the trailing newline.
 * @returns Trimmed, unquoted values in column order.
 */
export function splitCsvLine(line) {
  const text = line.trim()
  if (text === '') return []
  let inner = text
  if (inner.startsWith('"')) inner = inner.slice(1)
  if (inner.endsWith('"')) inner = inner.slice(0, -1)
  return inner.split('","')
}

/**
 * Decompose one counter path from the header.
 * @param path - `\\MACHINE\Object(Instance)\Counter` as written by typeperf.
 * @returns Object, instance (empty when the counter has none), and counter, or null.
 */
export function parseCounterPath(path) {
  const match = COUNTER_PATH.exec(path)
  if (match === null) return null
  return { object: match[1], instance: match[2] ?? '', counter: match[3] }
}

/**
 * The native counter query behind one sampling family.
 *
 * Lifecycle: `start()` opens the query; a child that exits unexpectedly is
 * restarted once per `RESTART_DELAY_MS` up to `MAX_RESTARTS` times, then the
 * stream reports itself failed and stays failed until `restart()` or `start()`.
 * `stop()` kills the child and leaves the stream stopped.
 */
export class TypeperfStream {
  /** @type {readonly string[]} */
  #counters
  /** @type {number} */
  #intervalSeconds
  /** @type {(sample: { descriptors: Array<object>, values: string[] }) => void} */
  #onSample
  /** @type {(status: object) => void | undefined} */
  #onStatus
  /** @type {import('node:child_process').ChildProcess | null} */
  #child = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  #restartTimer = null
  #buffer = ''
  /** @type {Array<object> | null} */
  #descriptors = null
  #samples = 0
  #restarts = 0
  #stopped = true
  #stderr = ''
  #status

  /**
   * @param {object} options
   * @param {string[]} options.counters - Counter paths, wildcards allowed.
   * @param {number} options.intervalMs - Sampling interval; typeperf takes whole seconds.
   * @param {(sample: { descriptors: Array<object>, values: string[] }) => void} options.onSample
   * @param {(status: object) => void} [options.onStatus] - Called on every state change.
   */
  constructor({ counters, intervalMs, onSample, onStatus }) {
    this.#counters = counters
    this.#intervalSeconds = Math.max(1, Math.round(intervalMs / 1000))
    this.#onSample = onSample
    this.#onStatus = onStatus
    this.#status = { state: 'idle', error: null, samples: 0, intervalMs: this.#intervalSeconds * 1000 }
  }

  /** Latest lifecycle facts for consumers that can only read state. */
  get status() {
    return this.#status
  }

  /** Number of samples received since the current child started. */
  get samples() {
    return this.#samples
  }

  /** Whether a child is currently attached. */
  get live() {
    return this.#child !== null
  }

  /** Open the counter query (idempotent while a child is attached or stopped). */
  start() {
    if (!this.#stopped && (this.#child !== null || this.#restartTimer !== null)) return
    this.#stopped = false
    this.#restarts = 0
    this.#spawn()
  }

  /** Restart the query with a freshly expanded instance list. */
  restart() {
    this.#stopped = false
    this.#restarts = 0
    this.#kill()
    this.#spawn()
  }

  /** Stop the query and stop restarting it. */
  stop() {
    this.#stopped = true
    if (this.#restartTimer !== null) {
      clearTimeout(this.#restartTimer)
      this.#restartTimer = null
    }
    this.#kill()
    this.#setStatus({ state: 'stopped', error: null })
  }

  /** Kill the attached child without changing the stopped flag. */
  #kill() {
    const child = this.#child
    this.#child = null
    this.#buffer = ''
    this.#descriptors = null
    this.#samples = 0
    this.#stderr = ''
    if (child === null) return
    try {
      child.kill()
    } catch {
      /* best effort: the process is already gone */
    }
  }

  /** @param {object} patch */
  #setStatus(patch) {
    this.#status = { ...this.#status, ...patch, samples: this.#samples }
    if (this.#onStatus !== undefined) {
      try {
        this.#onStatus(this.#status)
      } catch {
        /* a broken observer must not break sampling */
      }
    }
  }

  /** Spawn one typeperf child with the configured counters. */
  #spawn() {
    const args = [...this.#counters, '-si', String(this.#intervalSeconds)]
    let child
    try {
      child = spawn('typeperf', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      this.#setStatus({ state: 'failed', error: `typeperf 无法启动：${messageOf(error)}` })
      return
    }
    this.#child = child
    this.#buffer = ''
    this.#descriptors = null
    this.#samples = 0
    this.#stderr = ''
    this.#setStatus({ state: 'starting', error: null })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => this.#consume(typeof chunk === 'string' ? chunk : String(chunk)))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      this.#stderr = `${this.#stderr}${String(chunk)}`.slice(-2000)
    })
    child.on('error', error => {
      if (this.#child !== child) return
      this.#setStatus({ state: 'failed', error: `typeperf 启动失败：${messageOf(error)}` })
      this.#child = null
    })
    child.on('close', () => {
      if (this.#child !== child) return
      this.#child = null
      if (this.#stopped) return
      const error = firstLine(this.#stderr)
      this.#restarts += 1
      if (this.#restarts > 4) {
        this.#stopped = true
        this.#setStatus({ state: 'failed', error: error === '' ? 'typeperf 反复退出' : error })
        return
      }
      this.#setStatus({ state: 'restarting', error: error === '' ? null : error })
      this.#restartTimer = setTimeout(() => {
        this.#restartTimer = null
        this.#spawn()
      }, 2000)
    })
  }

  /** @param {string} chunk */
  #consume(chunk) {
    this.#buffer += chunk
    if (this.#buffer.length > MAX_BUFFER) this.#buffer = this.#buffer.slice(-MAX_BUFFER / 2)
    let index
    while ((index = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, index).replace(/\r$/, '')
      this.#buffer = this.#buffer.slice(index + 1)
      this.#line(line)
    }
  }

  /** @param {string} line */
  #line(line) {
    if (line.startsWith(HEADER_PREFIX)) {
      const paths = splitCsvLine(line).slice(1)
      const descriptors = []
      for (const path of paths) {
        const parsed = parseCounterPath(path)
        if (parsed !== null) descriptors.push(parsed)
      }
      this.#descriptors = descriptors
      this.#samples = 0
      // A query that produced a header expanded its instances: this child is
      // healthy, so a later crash starts a fresh restart budget.
      this.#restarts = 0
      this.#setStatus({ state: 'live', error: null })
      return
    }
    if (!SAMPLE_LINE.test(line)) return
    const values = splitCsvLine(line).slice(1)
    const descriptors = this.#descriptors
    if (descriptors === null || values.length === 0) return
    this.#samples += 1
    try {
      this.#onSample({ descriptors, values })
    } catch {
      /* one malformed render must not stop the stream */
    }
  }
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** @param {string} text */
function firstLine(text) {
  return text.split(/\r?\n/).map(part => part.trim()).find(part => part !== '') ?? ''
}
