/**
 * Recording sessions.
 *
 * A recording holds the sampler open and copies one aggregated sample per
 * interval into its own series, so a measurement survives the HUD being closed
 * and the sampler's ring buffer scrolling. Stopping a recording computes the
 * percentile report and writes it under the DSH home directory (never inside the
 * session workspace), and the same report is returned to the calling tool.
 *
 * @module dsh-perf-monitor/recordings
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildReport, renderReport, slugify, writeReportFiles } from './report.js'

/** Hard cap on retained samples, so a forgotten recording cannot eat the heap. */
const MAX_SAMPLES = 200_000
/** How many recordings may run at once. */
const MAX_RUNNING = 4
/** How many stopped recordings stay queryable. */
const KEEP_FINISHED = 20
/** Longest recording the tools allow without an explicit override. */
const MAX_DURATION_MS = 4 * 60 * 60_000

/** @param {number} value @param {number} min @param {number} max */
function clampInt(value, min, max) {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** @param {number} date */
function stampOf(date) {
  const value = new Date(date)
  const pad = part => String(part).padStart(2, '0')
  return `${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}-${pad(value.getHours())}${pad(value.getMinutes())}${pad(value.getSeconds())}`
}

/**
 * The Harness home directory: `$DSH_HOME` when the host sets it, `~/.dsh`
 * otherwise. Reports live here so a recording never leaves an untracked folder
 * in the repository the agent happens to be working in.
 * @returns {string}
 */
export function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured.trim())
  return join(homedir(), '.dsh')
}

/**
 * Default parent directory for reports: `$DSH_HOME/perf`. One recording appends
 * `<label>-<id>` to it, so a run lands in `$DSH_HOME/perf/<label>-<id>/`.
 * @returns {string}
 */
export function defaultReportRoot() {
  return join(dshHome(), 'perf')
}

/**
 * Owns every recording for one plugin instance.
 */
export class RecordingManager {
  #sampler
  #recordings = new Map()
  #sequence = 0

  /** @param {{ latest: () => object | null, acquire: () => () => void, options: object }} sampler */
  constructor(sampler) {
    this.#sampler = sampler
  }

  /**
   * Start one recording.
   * @param {object} request
   * @param {string} [request.label]
   * @param {string | null} [request.process] - Process name (substring) or PID filter.
   * @param {number} [request.intervalMs]
   * @param {number} [request.durationMs] - 0 or absent means "until stopped".
   * @param {string | null} [request.directory] - Absolute parent directory for the report files (`$DSH_HOME/perf` by default, as resolved by the caller).
   */
  start({ label, process, intervalMs, durationMs, directory } = {}) {
    const running = [...this.#recordings.values()].filter(recording => !recording.stopped).length
    if (running >= MAX_RUNNING) {
      throw new Error(`同时只能有 ${MAX_RUNNING} 个记录在跑，先停掉一个。`)
    }
    const filter = typeof process === 'string' && process.trim() !== '' ? process.trim() : null
    const interval = clampInt(intervalMs ?? 1000, 500, 10_000)
    const duration = clampInt(durationMs ?? 0, 0, MAX_DURATION_MS)
    this.#sequence += 1
    const startedAt = Date.now()
    const id = `perf-${stampOf(startedAt)}-${this.#sequence}`

    /** @type {object} */
    const recording = {
      id,
      label: typeof label === 'string' && label.trim() !== '' ? label.trim().slice(0, 80) : `性能记录 ${this.#sequence}`,
      processFilter: filter,
      intervalMs: interval,
      requestedDurationMs: duration,
      startedAt,
      stoppedAt: null,
      directory: directory ?? null,
      samples: [],
      processes: new Map(),
      samplerOptions: this.#sampler.options,
      warnings: [],
      truncated: false,
      timedOut: false,
      stopped: false,
      lastFrameAt: 0,
      release: null,
      sampleTimer: null,
      durationTimer: null,
      report: null,
    }
    recording.release = this.#sampler.acquire()
    recording.sampleTimer = setInterval(() => this.#sample(recording), interval)
    if (recording.sampleTimer.unref !== undefined) recording.sampleTimer.unref()
    if (duration > 0) {
      recording.durationTimer = setTimeout(() => {
        recording.timedOut = true
        this.stop({ id })
      }, duration)
      if (recording.durationTimer.unref !== undefined) recording.durationTimer.unref()
    }
    this.#recordings.set(id, recording)
    return {
      id,
      label: recording.label,
      startedAt: new Date(startedAt).toISOString(),
      intervalMs: interval,
      processFilter: filter,
      durationMs: duration,
    }
  }

  /**
   * Stop one recording (or all of them) and write its report.
   * @param {{ id?: string, all?: boolean, write?: boolean, reason?: string }} [options]
   */
  stop({ id, all = false, write = true, reason } = {}) {
    const targets = all
      ? [...this.#recordings.values()].filter(recording => !recording.stopped)
      : [this.#pick(id)]
    const reports = []
    for (const recording of targets) {
      if (recording.stopped) {
        reports.push(recording.report ?? this.#finalize(recording, false))
        continue
      }
      reports.push(this.#finish(recording, { write, reason }))
    }
    if (reports.length === 0) throw new Error('没有正在跑的性能记录。')
    return all ? reports : reports[0]
  }

  /** Status rows for `perf_record_list`. */
  list() {
    return [...this.#recordings.values()].map(recording => ({
      id: recording.id,
      label: recording.label,
      running: !recording.stopped,
      startedAt: new Date(recording.startedAt).toISOString(),
      durationMs: (recording.stoppedAt ?? Date.now()) - recording.startedAt,
      samples: recording.samples.length,
      intervalMs: recording.intervalMs,
      processFilter: recording.processFilter,
      files: recording.report?.files ?? null,
    }))
  }

  /** Whether any recording currently runs (drives the HUD indicator). */
  active() {
    const running = [...this.#recordings.values()].filter(recording => !recording.stopped)
    return running.map(recording => ({
      id: recording.id,
      label: recording.label,
      startedAt: new Date(recording.startedAt).toISOString(),
      samples: recording.samples.length,
      processFilter: recording.processFilter,
    }))
  }

  /** Stop timers on plugin unload; in-flight recordings end without a report. */
  shutdown() {
    for (const recording of this.#recordings.values()) {
      if (recording.stopped) continue
      recording.stopped = true
      if (recording.sampleTimer !== null) clearInterval(recording.sampleTimer)
      if (recording.durationTimer !== null) clearTimeout(recording.durationTimer)
      recording.release?.()
    }
    this.#recordings.clear()
  }

  /** @param {string | undefined} id */
  #pick(id) {
    if (typeof id === 'string' && id !== '') {
      const found = this.#recordings.get(id)
      if (found === undefined) throw new Error(`找不到记录 ${id}。`)
      return found
    }
    const running = [...this.#recordings.values()].filter(recording => !recording.stopped)
    if (running.length === 0) throw new Error('现在没有正在跑的性能记录。')
    return running[running.length - 1]
  }

  /**
   * Copy the sampler's newest frame into the recording.
   * @param {object} recording
   */
  #sample(recording) {
    if (recording.stopped) return
    const limit = Date.now()
    if (limit - recording.startedAt > MAX_DURATION_MS && !recording.timedOut) {
      recording.timedOut = true
      this.stop({ id: recording.id })
      return
    }
    const frame = this.#sampler.latest()
    if (frame === null || frame.t <= recording.lastFrameAt) return
    recording.lastFrameAt = frame.t
    /** @type {object} */
    const sample = {
      t: frame.t,
      cpu: frame.cpu.percent,
      gpu: frame.gpu === null ? null : frame.gpu.utilPercent,
      memPercent: frame.mem.percent,
      memUsedBytes: frame.mem.usedBytes,
      diskReadBps: frame.disk === null ? null : frame.disk.readBps,
      diskWriteBps: frame.disk === null ? null : frame.disk.writeBps,
      netRxBps: frame.net === null ? null : frame.net.rxBps,
      netTxBps: frame.net === null ? null : frame.net.txBps,
      targetCpu: null,
      targetMemBytes: null,
    }
    const processes = frame.allProcesses ?? frame.processes ?? []
    if (recording.processFilter !== null) {
      const filter = recording.processFilter.toLowerCase()
      const numeric = /^\d+$/.test(filter) ? Number(filter) : null
      let cpu = 0
      let memory = 0
      let matched = 0
      for (const entry of processes) {
        const hit = numeric !== null
          ? entry.pid === numeric
          : entry.name.toLowerCase() === filter || entry.name.toLowerCase().includes(filter)
        if (!hit) continue
        cpu += entry.cpu
        memory += entry.memBytes
        matched += 1
      }
      if (matched > 0) {
        sample.targetCpu = Math.round(cpu * 10) / 10
        sample.targetMemBytes = Math.round(memory)
      }
    }
    // One row per frame per program name: several instances of one program
    // (browsers, Electron apps) are summed, so "samples" means frames seen.
    /** @type {Map<string, { cpu: number, memory: number, instances: number }>} */
    const perName = new Map()
    for (const entry of processes) {
      const current = perName.get(entry.name)
      if (current === undefined) perName.set(entry.name, { cpu: entry.cpu, memory: entry.memBytes, instances: 1 })
      else {
        current.cpu += entry.cpu
        current.memory += entry.memBytes
        current.instances += 1
      }
    }
    for (const [entryName, value] of perName) {
      const current = recording.processes.get(entryName)
      if (current === undefined) {
        recording.processes.set(entryName, {
          instances: value.instances,
          cpuSum: value.cpu,
          cpuMax: value.cpu,
          memSum: value.memory,
          memMax: value.memory,
          memFirst: value.memory,
          memLast: value.memory,
          samples: 1,
          lastSeenAt: frame.t,
        })
        continue
      }
      current.cpuSum += value.cpu
      current.cpuMax = Math.max(current.cpuMax, value.cpu)
      current.memSum += value.memory
      current.memMax = Math.max(current.memMax, value.memory)
      current.memFirst = current.samples === 0 ? value.memory : current.memFirst
      current.memLast = value.memory
      current.samples += 1
      current.instances = value.instances
      current.lastSeenAt = frame.t
    }
    recording.samples.push(sample)
    if (recording.samples.length >= MAX_SAMPLES) {
      recording.truncated = true
      this.stop({ id: recording.id })
    }
  }

  /**
   * Stop timers, release the sampler hold, and produce the report.
   * @param {object} recording
   * @param {{ write: boolean, reason?: string }} options
   */
  #finish(recording, { write, reason }) {
    recording.stopped = true
    recording.stoppedAt = Date.now()
    if (recording.sampleTimer !== null) clearInterval(recording.sampleTimer)
    if (recording.durationTimer !== null) clearTimeout(recording.durationTimer)
    recording.sampleTimer = null
    recording.durationTimer = null
    recording.release?.()
    recording.release = null
    if (reason !== undefined && reason !== '') recording.warnings.push(reason)
    // Capture source health so the report can explain a missing metric instead
    // of guessing whether the machine lacks a counter.
    recording.samplerStatus = this.#sampler.status
    return this.#finalize(recording, write)
  }

  /**
   * Build (and maybe write) the report of a stopped recording.
   * @param {object} recording
   * @param {boolean} write
   */
  #finalize(recording, write) {
    const report = buildReport(recording)
    if (write && recording.directory !== null && recording.directory !== '') {
      try {
        const slug = slugify(recording.label)
        const folder = join(recording.directory, `${slug}-${recording.id}`)
        const files = writeReportFiles(report, recording, folder)
        report.files = files
        report.text = renderReport(report)
      } catch (error) {
        recording.warnings.push(`报告写盘失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    report.text = report.text ?? renderReport(report)
    recording.report = report
    this.#prune()
    return report
  }

  /** Keep memory bounded: only the newest finished recordings stay queryable. */
  #prune() {
    const finished = [...this.#recordings.values()].filter(recording => recording.stopped)
    while (finished.length > KEEP_FINISHED) {
      const oldest = finished.shift()
      this.#recordings.delete(oldest.id)
    }
  }
}
