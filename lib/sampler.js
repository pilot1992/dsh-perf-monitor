/**
 * The resident sampling engine.
 *
 * Two sources feed one frame timeline:
 * - `os` (in-process, free): total CPU from the `os.cpus()` delta and memory
 *   from `os.totalmem()`/`os.freemem()`, sampled once per `tickMs`.
 * - `typeperf` children: per-process CPU/working set, physical disk and network
 *   throughput on one interval, and GPU engine utilization plus adapter memory
 *   on another. The children are the reason sampling costs anything, so they
 *   are only alive while something reads the sampler.
 *
 * Every consumer (the Web HUD, the agent tools, a recording) reads the same
 * timeline; recordings additionally hold the sampler open. When nothing has
 * touched the sampler for `idleMs` it stops its children, so an idle Harness
 * pays nothing.
 *
 * Known Windows limitation: a `typeperf` query expands its instance list once,
 * so a process or GPU context that appears later is missing until the child is
 * restarted (`refreshProcesses()` / `refreshGpu()`, or the periodic refresh for
 * HUD-only sessions).
 *
 * @module dsh-perf-monitor/sampler
 */

import os from 'node:os'
import { TypeperfStream } from './typeperf.js'

/** Per-process CPU/working set plus disk and network throughput. */
const PROCESS_COUNTERS = [
  '\\Process(*)\\% Processor Time',
  '\\Process(*)\\Working Set - Private',
  '\\Process(*)\\ID Process',
  '\\PhysicalDisk(_Total)\\Disk Read Bytes/sec',
  '\\PhysicalDisk(_Total)\\Disk Write Bytes/sec',
  '\\Network Interface(*)\\Bytes Received/sec',
  '\\Network Interface(*)\\Bytes Sent/sec',
]

/** GPU engine utilization and adapter memory (dedicated VRAM plus shared system memory). */
const GPU_COUNTERS = [
  '\\GPU Engine(*)\\Utilization Percentage',
  '\\GPU Adapter Memory(*)\\Dedicated Usage',
  '\\GPU Adapter Memory(*)\\Shared Usage',
]

/** PDH instance names whose traffic or state is not real user activity. */
const IGNORED_INTERFACES = /loopback|isatap|teredo|pseudo|kernel debug/i

/** Most processes one frame keeps (union of the CPU and memory leaders). */
const TOP_PROCESSES = 12
/** Frames retained for the HUD sparklines (one per tick). */
const DEFAULT_RING = 600

/** @param {string} text */
function num(text) {
  if (text === undefined || text === '') return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

/** @param {number} value @param {number} max */
function clamp(value, max) {
  return value > max ? max : value < 0 ? 0 : value
}

/** @param {string} instance */
function processNameOf(instance) {
  return instance.replace(/#\d+$/, '')
}

/**
 * Precompute where each wanted counter lives in a sample line. Built once per
 * header, because typeperf's column layout is fixed for the life of a child.
 * @param {Array<{ object: string, instance: string, counter: string }>} descriptors
 */
function buildPlan(descriptors) {
  /** @type {Map<string, number>} */
  const columns = new Map()
  descriptors.forEach((descriptor, index) => {
    columns.set(`${descriptor.object}\u0000${descriptor.counter}\u0000${descriptor.instance}`, index)
  })
  const columnOf = (object, counter, instance) => columns.get(`${object}\u0000${counter}\u0000${instance}`) ?? -1

  /** @type {Array<{ instance: string, cpu: number, pid: number, mem: number }>} */
  const processes = []
  for (const [key, index] of columns) {
    const [object, counter, instance] = key.split('\u0000')
    if (object !== 'Process' || counter !== '% Processor Time') continue
    if (instance === '_Total' || instance === 'Idle') continue
    const pidColumn = columnOf('Process', 'ID Process', instance)
    if (pidColumn === -1) continue
    processes.push({
      instance,
      cpu: index,
      pid: pidColumn,
      mem: columnOf('Process', 'Working Set - Private', instance),
    })
  }

  const diskRead = columnOf('PhysicalDisk', 'Disk Read Bytes/sec', '_Total')
  const diskWrite = columnOf('PhysicalDisk', 'Disk Write Bytes/sec', '_Total')
  const netRx = []
  const netTx = []
  for (const [key, index] of columns) {
    const [object, counter, instance] = key.split('\u0000')
    if (object !== 'Network Interface') continue
    if (counter === 'Bytes Received/sec') netRx.push(index)
    else if (counter === 'Bytes Sent/sec') netTx.push(index)
  }

  return { processes, diskRead, diskWrite, netRx, netTx }
}

/** @typedef {{ object: string, instance: string, counter: string }} Descriptor */

/**
 * Precompute GPU engine columns: each instance is one process' slice of one
 * hardware engine, so per engine the values sum and per frame the busiest
 * engine is the GPU utilization figure every task manager shows.
 * @param {Descriptor[]} descriptors
 */
function buildGpuPlan(descriptors) {
  /** @type {Array<{ instance: string, column: number, type: string, engine: string }>} */
  const engines = []
  /** @type {number[]} */
  const dedicated = []
  /** @type {number[]} */
  const shared = []
  descriptors.forEach((descriptor, index) => {
    if (descriptor.object === 'GPU Engine' && descriptor.counter === 'Utilization Percentage') {
      const match = /^(?:pid_\d+_)?luid_(0x[0-9A-Fa-f]+)_0x([0-9A-Fa-f]+)_phys_(\d+)_eng_(\d+)_engtype_(\w*)$/.exec(descriptor.instance)
      const type = match === null ? 'other' : (match[5] === '' ? 'other' : match[5].toLowerCase())
      const engine = match === null ? descriptor.instance : `${match[1]}:${match[2]}:${match[3]}:${match[4]}`
      engines.push({ instance: descriptor.instance, column: index, type, engine })
    } else if (descriptor.object === 'GPU Adapter Memory' && descriptor.counter === 'Dedicated Usage') {
      dedicated.push(index)
    } else if (descriptor.object === 'GPU Adapter Memory' && descriptor.counter === 'Shared Usage') {
      shared.push(index)
    }
  })
  return { engines, dedicated, shared }
}

/**
 * Resident system sampler shared by the HUD route, the tools, and recordings.
 */
export class SystemSampler {
  /** @type {{ tickMs: number, processMs: number, gpuMs: number, idleMs: number, ring: number, refreshMs: number }} */
  #options
  #running = false
  /** @type {ReturnType<typeof setInterval> | null} */
  #tickTimer = null
  /** @type {ReturnType<typeof setInterval> | null} */
  #watchdog = null
  /** @type {ReturnType<typeof setInterval> | null} */
  #refreshTimer = null
  /** @type {Array<{ idle: number, total: number }> | null} */
  #cpuPrev = null
  /** @type {Array<object>} */
  #frames = []
  /** @type {{ at: number, list: Array<object>, count: number } | null} */
  #processFrame = null
  /** @type {{ at: number, metrics: object } | null} */
  #gpuFrame = null
  /** @type {{ readBps: number, writeBps: number } | null} */
  #disk = null
  /** @type {{ rxBps: number, txBps: number } | null} */
  #net = null
  /** @type {TypeperfStream | null} */
  #processStream = null
  /** @type {TypeperfStream | null} */
  #gpuStream = null
  #plan = null
  #gpuPlan = null
  #holders = 0
  #lastTouch = 0
  #startedAt = 0
  /** @type {Set<{ resolve: (frame: object | null) => void, since: number }>} */
  #waiters = new Set()
  #status

  /**
   * @param {Partial<{ tickMs: number, processMs: number, gpuMs: number, idleMs: number, ring: number, refreshMs: number }>} [options]
   */
  constructor(options = {}) {
    this.#options = {
      tickMs: Math.max(500, Math.round(options.tickMs ?? 1000)),
      processMs: Math.max(1000, Math.round(options.processMs ?? 2000)),
      gpuMs: Math.max(1000, Math.round(options.gpuMs ?? 2000)),
      idleMs: Math.max(5000, Math.round(options.idleMs ?? 45_000)),
      refreshMs: Math.max(0, Math.round(options.refreshMs ?? 300_000)),
      ring: Math.max(60, Math.round(options.ring ?? DEFAULT_RING)),
    }
    this.#status = {
      gpu: { state: 'idle', error: null, samples: 0 },
      processes: { state: 'idle', error: null, samples: 0 },
    }
  }

  /** Effective sampling configuration (exposed so reports can cite it). */
  get options() {
    return { ...this.#options }
  }

  /** Whether the sampling children are currently alive. */
  get running() {
    return this.#running
  }

  /** Source states for diagnostics. */
  get status() {
    return {
      running: this.#running,
      startedAt: this.#startedAt,
      tickMs: this.#options.tickMs,
      processMs: this.#options.processMs,
      gpuMs: this.#options.gpuMs,
      frames: this.#frames.length,
      gpu: { ...this.#status.gpu },
      processes: { ...this.#status.processes },
      processAgeMs: this.#processFrame === null ? null : Date.now() - this.#processFrame.at,
      gpuAgeMs: this.#gpuFrame === null ? null : Date.now() - this.#gpuFrame.at,
    }
  }

  /** Mark the sampler as read by a consumer and make sure it is alive. */
  touch() {
    this.#lastTouch = Date.now()
    this.ensureStarted()
  }

  /** Hold the sampler open (a recording): the idle watchdog ignores it until released. */
  acquire() {
    this.#holders += 1
    this.touch()
    let released = false
    return () => {
      if (released) return
      released = true
      this.#holders -= 1
      this.#lastTouch = Date.now()
    }
  }

  /** Start the sampling children if they are not already running. */
  ensureStarted() {
    if (this.#running) return
    this.#running = true
    this.#startedAt = Date.now()
    this.#lastTouch = Date.now()
    this.#cpuPrev = null
    this.#frames = []
    this.#processFrame = null
    this.#gpuFrame = null
    this.#disk = null
    this.#net = null

    this.#processStream = new TypeperfStream({
      counters: PROCESS_COUNTERS,
      intervalMs: this.#options.processMs,
      onSample: sample => this.#onProcessSample(sample),
      onStatus: status => {
        this.#status.processes = { state: status.state, error: status.error, samples: status.samples }
        this.#emit({ type: 'status' })
      },
    })
    this.#gpuStream = new TypeperfStream({
      counters: GPU_COUNTERS,
      intervalMs: this.#options.gpuMs,
      onSample: sample => this.#onGpuSample(sample),
      onStatus: status => {
        this.#status.gpu = { state: status.state, error: status.error, samples: status.samples }
        this.#emit({ type: 'status' })
      },
    })
    this.#processStream.start()
    this.#gpuStream.start()
    this.#tickTimer = setInterval(() => this.#tick(), this.#options.tickMs)
    if (this.#tickTimer.unref !== undefined) this.#tickTimer.unref()
    this.#watchdog = setInterval(() => this.#checkIdle(), 5000)
    if (this.#watchdog.unref !== undefined) this.#watchdog.unref()
    if (this.#options.refreshMs > 0) {
      this.#refreshTimer = setInterval(() => this.#refreshIfUnwatchedByRecording(), this.#options.refreshMs)
      if (this.#refreshTimer.unref !== undefined) this.#refreshTimer.unref()
    }
    this.#tick()
  }

  /** Stop sampling; frames and history are dropped so a restart starts clean. */
  stop() {
    if (!this.#running) return
    this.#running = false
    if (this.#tickTimer !== null) clearInterval(this.#tickTimer)
    if (this.#watchdog !== null) clearInterval(this.#watchdog)
    if (this.#refreshTimer !== null) clearInterval(this.#refreshTimer)
    this.#tickTimer = null
    this.#watchdog = null
    this.#refreshTimer = null
    this.#processStream?.stop()
    this.#gpuStream?.stop()
    this.#processStream = null
    this.#gpuStream = null
    this.#status.processes = { state: 'stopped', error: null, samples: 0 }
    this.#status.gpu = { state: 'stopped', error: null, samples: 0 }
    for (const waiter of [...this.#waiters]) waiter.resolve(null)
    this.#waiters.clear()
  }

  /** Restart the process query so newly started processes become visible. */
  refreshProcesses() {
    this.touch()
    this.#processStream?.restart()
  }

  /** Restart the GPU query so newly created GPU contexts become visible. */
  refreshGpu() {
    this.touch()
    this.#gpuStream?.restart()
  }

  /** Latest frame, or null before the first tick. */
  latest() {
    return this.#frames.length === 0 ? null : this.#frames[this.#frames.length - 1]
  }

  /** Recent frames, oldest first. */
  history(limit = 60) {
    const count = Math.max(1, Math.min(this.#options.ring, Math.round(limit)))
    return this.#frames.slice(-count)
  }

  /** Number of frames collected since the current sampling run started. */
  get frameCount() {
    return this.#frames.length
  }

  /**
   * Resolve with the first frame whose timestamp is newer than `since`.
   * @param {number} since - Epoch milliseconds.
   * @param {number} timeoutMs - Give up after this long (resolves null).
   */
  waitForFrame(since, timeoutMs = 15_000) {
    const newest = this.latest()
    if (newest !== null && newest.t > since) return Promise.resolve(newest)
    this.ensureStarted()
    return new Promise(resolve => {
      /** @type {{ resolve: (frame: object | null) => void, since: number }} */
      const waiter = { resolve, since }
      const timer = setTimeout(() => {
        this.#waiters.delete(waiter)
        resolve(null)
      }, Math.max(100, timeoutMs))
      if (timer.unref !== undefined) timer.unref()
      this.#waiters.add(waiter)
    })
  }

  /* -------------------------------------------------------------- internals */

  /**
   * Resolve every waiter whose frame is fresh.
   * @param {string} _event
   */
  #emit(_event) {
    if (this.#waiters.size === 0) return
    const frame = this.latest()
    if (frame === null) return
    for (const waiter of [...this.#waiters]) {
      if (frame.t <= waiter.since) continue
      this.#waiters.delete(waiter)
      waiter.resolve(frame)
    }
  }

  /** Periodic instance refresh, skipped while a recording needs continuity. */
  #refreshIfUnwatchedByRecording() {
    if (this.#holders > 0) return
    this.#processStream?.restart()
    this.#gpuStream?.restart()
  }

  /** Stop the children when no consumer is left. */
  #checkIdle() {
    if (this.#holders > 0) {
      this.#lastTouch = Date.now()
      return
    }
    if (Date.now() - this.#lastTouch < this.#options.idleMs) return
    this.stop()
  }

  /** One frame per tick: CPU and memory are read here, child data is merged. */
  #tick() {
    const now = Date.now()
    const cpu = this.#readCpu()
    const memory = this.#readMemory()
    const frame = {
      t: now,
      cpu,
      mem: memory,
      disk: this.#disk,
      net: this.#net,
      gpu: this.#gpuFrame === null ? null : this.#gpuFrame.metrics,
      gpuAt: this.#gpuFrame === null ? null : this.#gpuFrame.at,
      processes: this.#processFrame === null ? null : this.#processFrame.list,
      allProcesses: this.#processFrame === null ? null : this.#processFrame.all,
      processesAt: this.#processFrame === null ? null : this.#processFrame.at,
      processCount: this.#processFrame === null ? null : this.#processFrame.count,
      host: { pid: process.pid, rssBytes: process.memoryUsage().rss },
    }
    this.#frames.push(frame)
    if (this.#frames.length > this.#options.ring) this.#frames.splice(0, this.#frames.length - this.#options.ring)
    this.#emit({ type: 'frame' })
  }

  /** Total and per-core CPU busy percentage from the `os.cpus()` delta. */
  #readCpu() {
    /** @type {Array<{ idle: number, total: number }>} */
    let snapshot = []
    let speedMhz = null
    try {
      const cores = os.cpus()
      snapshot = cores.map(core => {
        const times = core.times
        const total = times.user + times.nice + times.sys + times.idle + times.irq
        return { idle: times.idle, total }
      })
      speedMhz = cores[0]?.speed ?? null
    } catch {
      snapshot = []
    }
    const previous = this.#cpuPrev
    this.#cpuPrev = snapshot
    const cores = snapshot.length > 0 ? snapshot.length : os.cpus().length
    if (previous === null || previous.length !== snapshot.length) {
      return { percent: null, perCore: [], cores, speedMhz }
    }
    const perCore = []
    let idleDelta = 0
    let totalDelta = 0
    for (let index = 0; index < snapshot.length; index += 1) {
      const idle = snapshot[index].idle - previous[index].idle
      const total = snapshot[index].total - previous[index].total
      totalDelta += Math.max(0, total)
      idleDelta += Math.max(0, idle)
      perCore.push(total > 0 ? Math.round(clamp((1 - idle / total) * 100, 100) * 10) / 10 : 0)
    }
    const percent = totalDelta > 0 ? Math.round(clamp((1 - idleDelta / totalDelta) * 100, 100) * 10) / 10 : null
    return { percent, perCore, cores, speedMhz }
  }

  /** Physical memory from the operating system. */
  #readMemory() {
    const totalBytes = os.totalmem()
    const freeBytes = Math.min(os.freemem(), totalBytes)
    const usedBytes = totalBytes - freeBytes
    return {
      totalBytes,
      freeBytes,
      usedBytes,
      percent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : null,
    }
  }

  /**
   * Interpret one process/disk/network sample.
   * @param {{ descriptors: Descriptor[], values: string[] }} sample
   */
  #onProcessSample({ descriptors, values }) {
    if (this.#plan === null) this.#plan = buildPlan(descriptors)
    const plan = this.#plan
    /** @type {Array<{ pid: number, name: string, cpu: number, memBytes: number }>} */
    const list = []
    for (const entry of plan.processes) {
      const cpu = num(values[entry.cpu])
      const pid = num(values[entry.pid])
      if (pid === null || pid <= 0) continue
      const processName = processNameOf(entry.instance)
      // The sampler's own counter child is measurement apparatus, not workload:
      // listing it would put the monitor itself at the top of every report.
      if (processName.toLowerCase() === 'typeperf') continue
      const memBytes = entry.mem === -1 ? 0 : (num(values[entry.mem]) ?? 0)
      list.push({
        pid: Math.round(pid),
        name: processName,
        cpu: cpu === null ? 0 : Math.round(cpu * 10) / 10,
        memBytes: Math.round(memBytes),
      })
    }
    const byCpu = [...list].sort((left, right) => right.cpu - left.cpu).slice(0, TOP_PROCESSES)
    const byMem = [...list].sort((left, right) => right.memBytes - left.memBytes).slice(0, TOP_PROCESSES)
    /** @type {Map<number, object>} */
    const merged = new Map()
    for (const entry of [...byMem, ...byCpu]) merged.set(entry.pid, entry)
    const trimmed = [...merged.values()].sort((left, right) => right.cpu - left.cpu)
    // `all` feeds target-process matching and per-name aggregation, which need
    // processes that never reach the leaders list; frames share the reference.
    this.#processFrame = { at: Date.now(), list: trimmed, all: list, count: list.length }
    this.#disk = {
      readBps: plan.diskRead === -1 ? 0 : Math.round(num(values[plan.diskRead]) ?? 0),
      writeBps: plan.diskWrite === -1 ? 0 : Math.round(num(values[plan.diskWrite]) ?? 0),
    }
    let rx = 0
    let tx = 0
    for (const column of plan.netRx) rx += num(values[column]) ?? 0
    for (const column of plan.netTx) tx += num(values[column]) ?? 0
    this.#net = { rxBps: Math.round(rx), txBps: Math.round(tx) }
  }

  /**
   * Interpret one GPU sample into per-engine loads.
   * @param {{ descriptors: Descriptor[], values: string[] }} sample
   */
  #onGpuSample({ descriptors, values }) {
    if (this.#gpuPlan === null) this.#gpuPlan = buildGpuPlan(descriptors)
    const plan = this.#gpuPlan
    /** @type {Map<string, { load: number, type: string }>} */
    const engines = new Map()
    for (const entry of plan.engines) {
      const value = num(values[entry.column])
      if (value === null) continue
      const current = engines.get(entry.engine)
      if (current === undefined) engines.set(entry.engine, { load: value, type: entry.type })
      else current.load += value
    }
    /** @type {Record<string, number>} */
    const byType = {}
    let utilPercent = 0
    let active = 0
    for (const engine of engines.values()) {
      const load = clamp(engine.load, 100)
      const type = engine.type
      byType[type] = Math.max(byType[type] ?? 0, load)
      utilPercent = Math.max(utilPercent, load)
      if (load >= 1) active += 1
    }
    let memBytes = 0
    for (const column of plan.dedicated) memBytes += num(values[column]) ?? 0
    let sharedBytes = 0
    for (const column of plan.shared) sharedBytes += num(values[column]) ?? 0
    this.#gpuFrame = {
      at: Date.now(),
      metrics: {
        utilPercent: Math.round(utilPercent * 10) / 10,
        engines: Object.fromEntries(Object.entries(byType).map(([type, load]) => [type, Math.round(load * 10) / 10])),
        memBytes: Math.round(memBytes),
        sharedBytes: Math.round(sharedBytes),
        engineCount: engines.size,
        activeEngines: active,
      },
    }
  }
}
