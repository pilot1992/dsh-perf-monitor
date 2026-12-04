/**
 * DeepSeek Harness performance monitor.
 *
 * Two faces over one sampler:
 * - a floating Web HUD that reads `GET /dsh-perf/live` every second, so a
 *   human can watch CPU/GPU/memory while running a build, a game, or a test;
 * - five model-facing tools that probe the machine, snapshot what is happening
 *   now, and record a run into a report an agent can reason about.
 *
 * Sampling is demand-driven: the first reader starts the native counter
 * children, and the sampler stops them again after `idleMs` without a reader or
 * an active recording, so an unused plugin costs nothing.
 *
 * @module dsh-perf-monitor
 */

import { tmpdir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { probeMachine, formatBytes, formatPercent, formatRate } from './probe.js'
import { RecordingManager, defaultReportRoot } from './recordings.js'
import { stats } from './report.js'
import { SystemSampler } from './sampler.js'

/** Plugin name used by Loader diagnostics. */
export const name = 'perf-monitor'

/** The tool registry is the only hard dependency; the Web route is optional. */
export const inject = ['tools']

/** Host route the HUD polls (absolute; the browser addresses the document-relative form). */
const LIVE_PATH = '/dsh-perf/live'

/** One tool call may block inside these bounds. */
const PROBE_TIMEOUT_MS = 60_000
const SNAPSHOT_TIMEOUT_MS = 45_000
const RECORD_STOP_TIMEOUT_MS = 30_000

/**
 * Sampling cadence from the environment, so a profile patch can tune the cost
 * without a plugin config schema (this bundle keeps to Node builtins only).
 */
function samplerOptions() {
  const read = (key, fallback) => {
    const raw = process.env[key]
    if (raw === undefined || raw.trim() === '') return fallback
    const value = Number(raw)
    return Number.isFinite(value) ? value : fallback
  }
  return {
    tickMs: read('DSH_PERF_TICK_MS', 1000),
    processMs: read('DSH_PERF_PROCESS_MS', 2000),
    gpuMs: read('DSH_PERF_GPU_MS', 2000),
    idleMs: read('DSH_PERF_IDLE_MS', 45_000),
    refreshMs: read('DSH_PERF_REFRESH_MS', 300_000),
  }
}

/** @param {number} value @param {number} min @param {number} max */
function clampInt(value, min, max) {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * The session's working directory, falling back to the temp directory.
 * @param {any} ctx
 * @param {any} exec
 */
async function sessionDirectory(ctx, exec) {
  try {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      if (exec?.agent !== undefined) {
        const directory = await workingDirectory.ensure(exec.agent, exec.signal)
        if (typeof directory === 'string' && directory !== '') return directory
      }
      if (typeof workingDirectory.defaultDirectory === 'string') return workingDirectory.defaultDirectory
    }
  } catch {
    /* fall through to the temp directory */
  }
  return tmpdir()
}

/**
 * Wait until the sampler produced a frame that satisfies `accept`.
 * @param {SystemSampler} sampler
 * @param {number} timeoutMs
 * @param {(frame: object) => boolean} accept
 */
async function waitForAcceptedFrame(sampler, timeoutMs, accept) {
  const deadline = Date.now() + timeoutMs
  let frame = sampler.latest()
  while (Date.now() < deadline) {
    if (frame !== null && accept(frame)) return frame
    const next = await sampler.waitForFrame(Date.now() - 1, Math.min(2000, Math.max(200, deadline - Date.now())))
    if (next !== null) frame = next
    else if (sampler.latest() !== null) frame = sampler.latest()
  }
  return sampler.latest()
}

/**
 * Aggregate the per-process lists a window of frames saw.
 * @param {Array<object>} frames
 * @returns {Array<{ name: string, avgCpuPercent: number, maxCpuPercent: number, avgMemoryBytes: number, maxMemoryBytes: number, instances: number }>}
 */
function aggregateProcesses(frames) {
  /** @type {Map<string, { cpuSum: number, cpuMax: number, memSum: number, memMax: number, samples: number, instances: number }>} */
  const map = new Map()
  for (const frame of frames) {
    const list = frame.allProcesses
    if (!Array.isArray(list)) continue
    /** @type {Map<string, { cpu: number, mem: number, count: number }>} */
    const perName = new Map()
    for (const entry of list) {
      const current = perName.get(entry.name)
      if (current === undefined) perName.set(entry.name, { cpu: entry.cpu, mem: entry.memBytes, count: 1 })
      else {
        current.cpu += entry.cpu
        current.mem += entry.memBytes
        current.count += 1
      }
    }
    for (const [entryName, value] of perName) {
      const current = map.get(entryName)
      if (current === undefined) {
        map.set(entryName, {
          cpuSum: value.cpu,
          cpuMax: value.cpu,
          memSum: value.mem,
          memMax: value.mem,
          samples: 1,
          instances: value.count,
        })
        continue
      }
      current.cpuSum += value.cpu
      current.cpuMax = Math.max(current.cpuMax, value.cpu)
      current.memSum += value.mem
      current.memMax = Math.max(current.memMax, value.mem)
      current.samples += 1
      current.instances = value.count
    }
  }
  const rows = []
  for (const [entryName, value] of map) {
    rows.push({
      name: entryName,
      avgCpuPercent: Math.round((value.cpuSum / value.samples) * 10) / 10,
      maxCpuPercent: Math.round(value.cpuMax * 10) / 10,
      avgMemoryBytes: Math.round(value.memSum / value.samples),
      maxMemoryBytes: Math.round(value.memMax),
      instances: value.instances,
    })
  }
  return rows
}

/**
 * Sum the matching processes of one frame for a name/PID filter.
 * @param {object} frame
 * @param {string} filter
 */
function targetOf(frame, filter) {
  const list = frame?.allProcesses
  if (!Array.isArray(list)) return { observed: false, cpuPercent: 0, memoryBytes: 0, instances: 0 }
  const needle = filter.toLowerCase()
  const numeric = /^\d+$/.test(needle) ? Number(needle) : null
  let cpu = 0
  let memory = 0
  let instances = 0
  for (const entry of list) {
    const hit = numeric !== null
      ? entry.pid === numeric
      : entry.name.toLowerCase() === needle || entry.name.toLowerCase().includes(needle)
    if (!hit) continue
    cpu += entry.cpu
    memory += entry.memBytes
    instances += 1
  }
  return {
    observed: instances > 0,
    cpuPercent: Math.round(cpu * 10) / 10,
    memoryBytes: Math.round(memory),
    instances,
  }
}

/** @param {number | undefined} value @param {number} fallback */
function finiteOr(value, fallback) {
  return Number.isFinite(value) ? Number(value) : fallback
}

/** Plugin entry point. */
export function apply(ctx) {
  const sampler = new SystemSampler(samplerOptions())
  const recordings = new RecordingManager(sampler)

  ctx.effect(() => () => {
    recordings.shutdown()
    sampler.stop()
  }, 'perf-monitor: sampler lifecycle')

  /* ------------------------------------------------------- live data route */

  ctx.inject(['webServer'], webCtx => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: LIVE_PATH,
      handler: (req, res) => {
        const rejection = rejectionOf(ctx, req)
        if (rejection !== undefined) {
          res.statusCode = rejection
          res.end()
          return
        }
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.setHeader('allow', 'GET')
          res.end()
          return
        }
        let limit = 90
        let refresh = ''
        try {
          const url = new URL(String(req.url ?? LIVE_PATH), 'http://localhost')
          limit = clampInt(Number(url.searchParams.get('history') ?? '90'), 0, 600)
          refresh = url.searchParams.get('refresh') ?? ''
        } catch {
          /* keep the defaults */
        }
        sampler.touch()
        if (refresh === 'processes' || refresh === 'all') sampler.refreshProcesses()
        if (refresh === 'gpu' || refresh === 'all') sampler.refreshGpu()
        const payload = livePayload(limit)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(payload))
      },
    }), 'perf-monitor: live HUD route')
  })

  /**
   * Latest sample plus the recent series the HUD draws.
   * @param {number} historyLimit - Frames to include (0 for none).
   */
  function livePayload(historyLimit) {
    const status = sampler.status
    const latest = sampler.latest()
    const options = sampler.options
    return {
      ok: true,
      now: Date.now(),
      history: sampler.history(clampInt(historyLimit, 0, 600)).map(frame => ({
        t: frame.t,
        cpu: frame.cpu.percent,
        mem: frame.mem.percent,
        gpu: frame.gpu === null ? null : frame.gpu.utilPercent,
      })),
      sampling: {
        running: status.running,
        tickMs: options.tickMs,
        processMs: options.processMs,
        gpuMs: options.gpuMs,
        processAgeMs: status.processAgeMs,
        gpuAgeMs: status.gpuAgeMs,
        processes: status.processes,
        gpu: status.gpu,
      },
      system: latest === null
        ? null
        : {
          cpu: {
            percent: latest.cpu.percent,
            cores: latest.cpu.cores,
            speedMhz: latest.cpu.speedMhz,
            perCore: latest.cpu.perCore.slice(0, 32),
          },
          memory: latest.mem,
          disk: latest.disk,
          net: latest.net,
          host: latest.host,
        },
      gpu: latest === null ? null : latest.gpu,
      processes: latest === null || latest.processes === null ? [] : latest.processes,
      processCount: latest === null ? null : latest.processCount,
      recordings: recordings.active(),
    }
  }

  /* --------------------------------------------------------------- tools */

  ctx.tools.register(makeProbeTool(ctx, sampler, recordings))
  ctx.tools.register(makeSnapshotTool(ctx, sampler, recordings))
  ctx.tools.register(makeRecordStartTool(ctx, sampler, recordings))
  ctx.tools.register(makeRecordStopTool(recordings))
  ctx.tools.register(makeRecordListTool(recordings))
}

/**
 * Trust fence shared with every other local API route: the Host/Origin check
 * defeats DNS rebinding and cross-site calls. The service is optional, so a
 * headless profile without the browser carrier still registers the route.
 * @param {any} ctx
 * @param {import('node:http').IncomingMessage} req
 * @returns {number | undefined}
 */
function rejectionOf(ctx, req) {
  try {
    const connection = ctx.get('connection')
    if (connection === undefined || typeof connection.requestRejection !== 'function') return undefined
    return connection.requestRejection(req)
  } catch {
    return undefined
  }
}

/* ----------------------------------------------------------------- perf_probe */

const PROBE_DESCRIPTION = [
  '自检这台电脑的性能采样能力：CPU 型号与核心数、内存总量、GPU 适配器、系统版本，并当场起一次采样确认 CPU/GPU/进程计数器真的能读到。',
  '在答应“测一下性能”之前、或者 perf_snapshot 报采样失败时先跑它。静态信息缓存 5 分钟，加 refresh=true 强制重查。',
].join('\n')

const PROBE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    refresh: {
      type: 'boolean',
      description: '重新探测静态信息（默认复用 5 分钟内的缓存）。',
    },
  },
}

/**
 * Output schemas must stay inside the Harness JSON-Schema subset (single type
 * strings, no unions or numeric bounds), so nullable facts are simply not
 * declared — `additionalProperties: true` still carries them to `render`.
 */
const PROBE_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    machine: { type: 'string' },
    os: {
      type: 'object',
      additionalProperties: true,
      properties: {
        caption: { type: 'string' },
        version: { type: 'string' },
        build: { type: 'string' },
        arch: { type: 'string' },
      },
    },
    gpus: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          name: { type: 'string' },
          driverVersion: { type: 'string' },
          videoMode: { type: 'string' },
          status: { type: 'string' },
        },
      },
    },
    sampler: {
      type: 'object',
      additionalProperties: true,
      properties: {
        cpu: { type: 'string' },
        gpu: { type: 'string' },
        processes: { type: 'string' },
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'notes'],
}

/** @param {any} ctx @param {SystemSampler} sampler @param {RecordingManager} recordings */
function makeProbeTool(ctx, sampler, recordings) {
  return {
    name: 'perf_probe',
    description: PROBE_DESCRIPTION,
    parameters: PROBE_PARAMETERS,
    timeoutMs: PROBE_TIMEOUT_MS,
    output: {
      schema: PROBE_OUTPUT,
      render(_args, value) {
        const lines = []
        const head = value.ok === true ? '性能采样环境可用。' : '性能采样环境有问题。'
        lines.push(head)
        if (typeof value.machine === 'string' && value.machine !== '') lines.push(`机器：${value.machine}`)
        if (value.cpu !== undefined) {
          const cpu = value.cpu
          const name = typeof cpu.name === 'string' && cpu.name !== '' ? cpu.name : '未知 CPU'
          const cores = cpu.cores === null || cpu.cores === undefined ? '?' : cpu.cores
          const threads = cpu.logicalProcessors === null || cpu.logicalProcessors === undefined ? '?' : cpu.logicalProcessors
          const clock = cpu.maxClockMhz === null || cpu.maxClockMhz === undefined ? '' : ` @ ${(cpu.maxClockMhz / 1000).toFixed(2)}GHz`
          lines.push(`CPU：${name}（${cores} 核 / ${threads} 线程${clock}）`)
        }
        if (value.memory?.totalBytes !== null && value.memory?.totalBytes !== undefined) {
          lines.push(`内存：${formatBytes(value.memory.totalBytes)}`)
        }
        if (Array.isArray(value.gpus) && value.gpus.length > 0) {
          lines.push(`GPU：${value.gpus.map(gpu => gpu.name).filter(name => name !== '').join('、')}`)
        } else {
          lines.push('GPU：没有识别到适配器')
        }
        if (value.os !== undefined) lines.push(`系统：${[value.os.caption, value.os.version].filter(Boolean).join(' ')}`)
        if (value.sampler !== undefined) {
          lines.push(`采样器：CPU ${value.sampler.cpu}，GPU ${value.sampler.gpu}，进程 ${value.sampler.processes}`)
        }
        if (value.reading !== undefined) {
          const reading = value.reading
          lines.push(`当前读数：CPU ${formatPercent(reading.cpuPercent)}，GPU ${formatPercent(reading.gpuPercent)}，内存 ${formatPercent(reading.memoryPercent)}，进程 ${reading.processCount ?? '?'} 个`)
        }
        for (const note of value.notes ?? []) lines.push(`注意：${note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall() {
      return { card: 'generic', title: '性能环境自检', kind: 'execute' }
    },
    async execute(args) {
      const profile = await probeMachine({ force: args?.refresh === true })
      sampler.touch()
      const frame = await waitForAcceptedFrame(sampler, 15_000, candidate => candidate.processes !== null)
      const status = sampler.status
      const notes = [...(profile.warnings ?? [])]
      if (process.platform !== 'win32') notes.push('只有 Windows 提供性能计数器，其它系统只能读到 CPU/内存总量。')
      if (status.processes.state === 'failed') notes.push(`进程采样不可用：${status.processes.error ?? 'typeperf 启动失败'}`)
      if (status.gpu.state === 'failed') notes.push(`GPU 采样不可用：${status.gpu.error ?? 'GPU 计数器读取失败'}`)
      if (frame === null) notes.push('采样器还没有产出第一帧，稍后再试一次。')
      return {
        ok: frame !== null && status.processes.state !== 'failed',
        machine: profile.machine ?? '',
        cpu: {
          name: profile.cpu?.name ?? null,
          manufacturer: profile.cpu?.manufacturer ?? null,
          cores: profile.cpu?.cores ?? null,
          logicalProcessors: profile.cpu?.logicalProcessors ?? null,
          maxClockMhz: profile.cpu?.maxClockMhz ?? null,
          currentClockMhz: profile.cpu?.currentClockMhz ?? null,
          l2CacheKb: profile.cpu?.l2CacheKb ?? null,
          l3CacheKb: profile.cpu?.l3CacheKb ?? null,
        },
        memory: { totalBytes: profile.memory?.totalBytes ?? null },
        gpus: Array.isArray(profile.gpus)
          ? profile.gpus.map(gpu => ({
            name: String(gpu.name ?? ''),
            driverVersion: String(gpu.driverVersion ?? ''),
            videoMode: String(gpu.videoMode ?? ''),
            status: String(gpu.status ?? ''),
          }))
          : [],
        os: {
          caption: String(profile.os?.caption ?? ''),
          version: String(profile.os?.version ?? ''),
          build: String(profile.os?.build ?? ''),
          arch: String(profile.os?.arch ?? ''),
          uptimeMs: profile.os?.uptimeMs ?? null,
        },
        reading: {
          cpuPercent: frame === null ? null : frame.cpu.percent,
          memoryPercent: frame === null ? null : frame.mem.percent,
          gpuPercent: frame === null || frame.gpu === null ? null : frame.gpu.utilPercent,
          processCount: frame === null ? null : frame.processCount,
        },
        sampler: {
          cpu: process.platform === 'win32' ? 'ok' : 'unsupported',
          gpu: status.gpu.state,
          processes: status.processes.state,
        },
        notes,
      }
    },
  }
}

/* -------------------------------------------------------------- perf_snapshot */

const SNAPSHOT_DESCRIPTION = [
  '立刻采一次现场：给出一小段时间窗内 CPU/GPU/内存/磁盘/网络的均值和峰值，外加占用最高的进程，用来回答“现在什么在吃资源”。',
  'window_ms 是观察窗口（默认 2000ms），process 可以填进程名（支持部分匹配）或 PID 来单独看一个目标；fresh=true（默认）会重建进程清单，让刚开始的程序也能被看到。',
].join('\n')

const SNAPSHOT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    window_ms: { type: 'integer', description: '观察窗口（毫秒，300–30000），默认 2000ms。' },
    top: { type: 'integer', description: '每类返回几个进程（1–25），默认 8。' },
    process: { type: 'string', description: '只看匹配这个名称（或 PID）的进程。' },
    fresh: { type: 'boolean', description: '重建进程/GPU 清单，让新启动的程序进入统计（默认 true）。' },
  },
}

const SNAPSHOT_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    windowMs: { type: 'integer' },
    samples: { type: 'integer' },
    processes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          name: { type: 'string' },
          avgCpuPercent: { type: 'number' },
          maxCpuPercent: { type: 'number' },
          avgMemoryBytes: { type: 'integer' },
          instances: { type: 'integer' },
        },
      },
    },
    memoryProcesses: { type: 'array', items: { type: 'object', additionalProperties: true } },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'notes'],
}

/** @param {any} ctx @param {SystemSampler} sampler @param {RecordingManager} recordings */
function makeSnapshotTool(ctx, sampler, recordings) {
  return {
    name: 'perf_snapshot',
    description: SNAPSHOT_DESCRIPTION,
    parameters: SNAPSHOT_PARAMETERS,
    timeoutMs: SNAPSHOT_TIMEOUT_MS,
    output: {
      schema: SNAPSHOT_OUTPUT,
      render(_args, value) {
        const lines = []
        lines.push(`最近 ${Math.round(value.windowMs / 1000 * 10) / 10}s（${value.samples} 个样本）：`)
        lines.push(`CPU：平均 ${formatPercent(value.cpu.avg)}，p95 ${formatPercent(value.cpu.p95)}，峰值 ${formatPercent(value.cpu.max)}`)
        if (value.gpu.available === true) {
          lines.push(`GPU：平均 ${formatPercent(value.gpu.avg)}，峰值 ${formatPercent(value.gpu.max)}`)
        } else if (value.gpu.state === 'failed') {
          lines.push(`GPU：读不到（${value.gpu.error ?? 'GPU 计数器不可用'}）`)
        } else {
          lines.push('GPU：这次窗口没采到数据（计数器还没就绪），稍等再试')
        }
        lines.push(`内存：平均 ${formatPercent(value.memory.percentAvg)}（${formatBytes(value.memory.usedAvgBytes)}），峰值 ${formatBytes(value.memory.usedMaxBytes)} / 共 ${formatBytes(value.memory.totalBytes)}`)
        if ((value.disk.readAvgBps ?? 0) > 0 || (value.disk.writeAvgBps ?? 0) > 0) {
          lines.push(`磁盘：读 ${formatRate(value.disk.readAvgBps)}，写 ${formatRate(value.disk.writeAvgBps)}`)
        }
        if ((value.net.rxAvgBps ?? 0) > 0 || (value.net.txAvgBps ?? 0) > 0) {
          lines.push(`网络：收 ${formatRate(value.net.rxAvgBps)}，发 ${formatRate(value.net.txAvgBps)}`)
        }
        if (value.target !== null && value.target !== undefined) {
          lines.push(value.target.observed === true
            ? `目标进程 “${value.target.filter}”：CPU ${formatPercent(value.target.cpuPercent)}，内存 ${formatBytes(value.target.memoryBytes)}，${value.target.instances} 个实例`
            : `目标进程 “${value.target.filter}”：没找到`)
        }
        if (value.processes.length > 0) {
          lines.push('最吃 CPU 的进程：')
          for (const entry of value.processes) {
            lines.push(`  ${entry.name}：CPU ${formatPercent(entry.avgCpuPercent)}（峰值 ${formatPercent(entry.maxCpuPercent)}），内存 ${formatBytes(entry.avgMemoryBytes)}`)
          }
        }
        if (Array.isArray(value.memoryProcesses) && value.memoryProcesses.length > 0) {
          lines.push('最占内存的进程：')
          for (const entry of value.memoryProcesses.slice(0, 5)) {
            lines.push(`  ${entry.name}：${formatBytes(entry.avgMemoryBytes)}（峰值 ${formatBytes(entry.maxMemoryBytes)}）`)
          }
        }
        for (const note of value.notes ?? []) lines.push(`注意：${note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall() {
      return { card: 'generic', title: '性能快照', kind: 'execute' }
    },
    async execute(args) {
      const windowMs = clampInt(finiteOr(args?.window_ms, 2000), 300, 30_000)
      const top = clampInt(finiteOr(args?.top, 8), 1, 25)
      const filter = typeof args?.process === 'string' && args.process.trim() !== '' ? args.process.trim() : null
      const notes = []
      const wasRunning = sampler.running
      sampler.touch()
      const refreshAt = Date.now()
      let freshRequested = false
      if (args?.fresh !== false && wasRunning && recordings.active().length === 0) {
        sampler.refreshProcesses()
        sampler.refreshGpu()
        freshRequested = true
        notes.push('已重建进程/GPU 清单（typeperf 需要重新展开实例，读数会晚几秒）。')
      }
      // A restarted child is only useful once *its* first frame lands, so wait
      // for a process frame newer than the refresh request, not merely any frame.
      await waitForAcceptedFrame(sampler, 20_000, frame => frame.processes !== null
        && (freshRequested === false || (typeof frame.processesAt === 'number' && frame.processesAt >= refreshAt)))
      // A restarted GPU query needs its own first sample; a machine without GPU
      // counters fails the query instead of ever producing one.
      if (freshRequested) {
        await waitForAcceptedFrame(sampler, 15_000, frame => sampler.status.gpu.state === 'failed'
          || (typeof frame.gpuAt === 'number' && frame.gpuAt >= refreshAt))
      }
      // The observation window starts at the last ready frame, so the process
      // data and the metric samples describe the same span (and a 2s window
      // still holds two or three ticks instead of one).
      const readyFrame = sampler.latest()
      const sampledFrom = readyFrame === null ? Date.now() : readyFrame.t
      await waitForAcceptedFrame(sampler, windowMs, () => false)
      const allFrames = sampler.history(600)
      const frames = allFrames.filter(frame => frame.t >= sampledFrom)
      if (frames.length === 0) {
        const fallback = sampler.latest()
        if (fallback !== null) frames.push(fallback)
      }
      const cpuStats = stats(frames.map(frame => frame.cpu.percent))
      const gpuStats = stats(frames.map(frame => (frame.gpu === null ? null : frame.gpu.utilPercent)))
      const memoryPercent = stats(frames.map(frame => frame.mem.percent))
      const memoryUsed = stats(frames.map(frame => frame.mem.usedBytes))
      const diskRead = stats(frames.map(frame => (frame.disk === null ? null : frame.disk.readBps)))
      const diskWrite = stats(frames.map(frame => (frame.disk === null ? null : frame.disk.writeBps)))
      const netRx = stats(frames.map(frame => (frame.net === null ? null : frame.net.rxBps)))
      const netTx = stats(frames.map(frame => (frame.net === null ? null : frame.net.txBps)))
      const aggregate = aggregateProcesses(frames)
      const byCpu = [...aggregate].sort((left, right) => right.avgCpuPercent - left.avgCpuPercent).slice(0, top)
      const byMemory = [...aggregate].sort((left, right) => right.avgMemoryBytes - left.avgMemoryBytes).slice(0, top)
      const latest = sampler.latest()
      const gpuState = sampler.status.gpu
      const target = filter === null
        ? null
        : {
          filter,
          ...(latest === null ? { observed: false, cpuPercent: 0, memoryBytes: 0, instances: 0 } : targetOf(latest, filter)),
        }
      if (filter !== null && target !== null && target.observed === false) {
        notes.push(`没找到匹配 “${filter}” 的进程，确认名字或先把它启动起来再试。`)
      }
      if (gpuStats.count === 0) {
        notes.push(gpuState.state === 'failed'
          ? `GPU 计数器不可用：${gpuState.error ?? '未知原因'}`
          : '这次窗口里没有采到 GPU 数据（GPU 计数器可能还没就绪，稍等再试）。')
      }
      if (cpuStats.count === 0) notes.push('没有采到 CPU 样本，稍等再试一次。')
      // Report the span the samples actually cover, not the wall time spent
      // waiting for a rebuilt counter child first.
      const sampledMs = frames.length >= 2
        ? Math.max(0, frames[frames.length - 1].t - frames[0].t)
        : Date.now() - sampledFrom
      return {
        ok: frames.length > 0,
        windowMs: sampledMs,
        samples: frames.length,
        cpu: { avg: cpuStats.avg, p95: cpuStats.p95, max: cpuStats.max },
        gpu: {
          available: gpuStats.count > 0,
          avg: gpuStats.avg,
          max: gpuStats.max,
          state: gpuState.state,
          error: gpuState.error,
        },
        memory: {
          totalBytes: latest === null ? null : latest.mem.totalBytes,
          percentAvg: memoryPercent.avg,
          percentMax: memoryPercent.max,
          usedAvgBytes: memoryUsed.avg === null ? null : Math.round(memoryUsed.avg),
          usedMaxBytes: memoryUsed.max === null ? null : Math.round(memoryUsed.max),
        },
        disk: { readAvgBps: diskRead.avg, writeAvgBps: diskWrite.avg },
        net: { rxAvgBps: netRx.avg, txAvgBps: netTx.avg },
        processes: byCpu,
        memoryProcesses: byMemory,
        target,
        notes,
      }
    },
  }
}

/* --------------------------------------------------------- perf_record_start */

const RECORD_START_DESCRIPTION = [
  '开始一段持续的性能记录：后台采样写进内存，等你调用 perf_record_stop 时汇总成报告（平均值、p95、峰值、进程排名、CSV/JSON 文件）。',
  '典型用法：先 perf_record_start，再跑构建/游戏/压测/自动化脚本，最后 perf_record_stop 看报告。process 可以锁定一个目标进程名或 PID。',
  '报告默认写到 $DSH_HOME/perf/<标签>-<id>/（DSH_HOME 未设置时用 ~/.dsh），不往会话工作目录里写；要换位置就给 output。',
].join('\n')

const RECORD_START_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    label: { type: 'string', description: '这次记录的名字，用于文件命名，比如 "arena 场景 1080p"。' },
    process: { type: 'string', description: '锁定观察的进程名（部分匹配）或 PID。' },
    interval_ms: { type: 'integer', description: '采样间隔（毫秒，500–10000），默认 1000ms。' },
    duration_ms: { type: 'integer', description: '自动停止时长（毫秒，0–14400000）；0 表示手动停（默认 0）。' },
    output: { type: 'string', description: '报告目录；省略时写 $DSH_HOME/perf/<标签>-<id>/（DSH_HOME 未设置时用 ~/.dsh），相对路径按会话工作目录解析。' },
  },
}

const RECORD_START_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    id: { type: 'string' },
    label: { type: 'string' },
    startedAt: { type: 'string' },
    intervalMs: { type: 'integer' },
    durationMs: { type: 'integer' },
    directory: { type: 'string' },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'id', 'notes'],
}

/** @param {any} ctx @param {SystemSampler} sampler @param {RecordingManager} recordings */
function makeRecordStartTool(ctx, sampler, recordings) {
  return {
    name: 'perf_record_start',
    description: RECORD_START_DESCRIPTION,
    parameters: RECORD_START_PARAMETERS,
    timeoutMs: 60_000,
    output: {
      schema: RECORD_START_OUTPUT,
      render(_args, value) {
        const lines = [
          `已开始性能记录 “${value.label}”（id: ${value.id}）。`,
          `采样间隔 ${value.intervalMs}ms${value.processFilter === null || value.processFilter === undefined ? '' : `，锁定进程 “${value.processFilter}”`}${value.durationMs > 0 ? `，${Math.round(value.durationMs / 1000)}s 后自动停止` : ''}。`,
          '现在去跑要测的东西，完了告诉我停止（perf_record_stop）。',
        ]
        if (typeof value.directory === 'string' && value.directory !== '') lines.push(`报告会写到：${value.directory}`)
        for (const note of value.notes ?? []) lines.push(`注意：${note}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      const label = typeof args?.label === 'string' && args.label !== '' ? args.label : '性能记录'
      return { card: 'generic', title: `开始记录：${label}`, kind: 'execute' }
    },
    async execute(args, exec) {
      // Reports default under the Harness home directory, so recording a run in
      // a git repository leaves no untracked folder behind. An explicit `output`
      // still works: absolute paths are used as given, relative ones resolve
      // against the session working directory.
      const directory = typeof args?.output === 'string' && args.output !== ''
        ? resolve(await sessionDirectory(ctx, exec), args.output)
        : defaultReportRoot()
      const notes = []
      if (recordings.active().length === 0) {
        // A fresh instance list costs one typeperf restart now and gives the
        // recording the processes that are running at its start. A sampler that
        // is not running yet expands its list on start anyway.
        if (sampler.running) {
          sampler.refreshProcesses()
          sampler.refreshGpu()
          notes.push('已重建进程清单；新启动的进程会在下一次刷新（默认 5 分钟）后才进入统计。')
        }
      }
      const started = recordings.start({
        label: args?.label,
        process: args?.process,
        intervalMs: args?.interval_ms,
        durationMs: args?.duration_ms,
        directory,
      })
      return {
        ok: true,
        id: started.id,
        label: started.label,
        startedAt: started.startedAt,
        intervalMs: started.intervalMs,
        processFilter: started.processFilter,
        durationMs: started.durationMs,
        directory,
        notes,
      }
    },
  }
}

/* ---------------------------------------------------------- perf_record_stop */

const RECORD_STOP_DESCRIPTION = [
  '停止性能记录并生成报告：时长、样本数、CPU/GPU/内存/磁盘/网络的均值 p95 和峰值、进程排名、目标进程表现，同时写出 summary.json、samples.csv、processes.csv。',
  '不传 id 就停最近一个；all=true 停掉全部。report 由本工具直接返回，读报告不用再翻文件。',
].join('\n')

const RECORD_STOP_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: '记录 id（perf_record_list 可得）；省略表示最近一个。' },
    all: { type: 'boolean', description: '停掉所有正在运行的记录。' },
    write: { type: 'boolean', description: '是否把报告写到磁盘，默认 true。' },
  },
}

const RECORD_STOP_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    id: { type: 'string' },
    label: { type: 'string' },
    durationMs: { type: 'integer' },
    samples: { type: 'integer' },
    text: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'id', 'text'],
}

/** @param {RecordingManager} recordings */
function makeRecordStopTool(recordings) {
  return {
    name: 'perf_record_stop',
    description: RECORD_STOP_DESCRIPTION,
    parameters: RECORD_STOP_PARAMETERS,
    timeoutMs: RECORD_STOP_TIMEOUT_MS,
    output: {
      schema: RECORD_STOP_OUTPUT,
      render(_args, value) {
        return [{ type: 'text', text: value.text }]
      },
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: args?.all === true ? '停止全部性能记录' : '停止性能记录',
        kind: 'execute',
      }
    },
    async execute(args) {
      const report = recordings.stop({
        id: typeof args?.id === 'string' && args.id !== '' ? args.id : undefined,
        all: args?.all === true,
        write: args?.write !== false,
      })
      const first = Array.isArray(report) ? report[0] : report
      if (first === undefined) throw new Error('没有可以停止的性能记录。')
      if (Array.isArray(report)) {
        const texts = report.map(entry => entry.text).join('\n\n')
        return {
          ok: true,
          id: first.id,
          label: report.length === 1 ? first.label : `${report.length} 个记录`,
          durationMs: first.durationMs,
          samples: first.samples,
          text: texts,
          files: first.files ?? null,
          warnings: report.flatMap(entry => entry.warnings ?? []),
        }
      }
      return {
        ok: true,
        id: first.id,
        label: first.label,
        durationMs: first.durationMs,
        samples: first.samples,
        text: first.text,
        files: first.files ?? null,
        warnings: first.warnings ?? [],
      }
    },
  }
}

/* ---------------------------------------------------------- perf_record_list */

const RECORD_LIST_DESCRIPTION = [
  '列出性能记录：正在跑的、已经跑完的，各自的 id、时长、样本数和报告文件位置。',
  '换了一轮对话、忘了上次的 id 时先跑它。',
].join('\n')

const RECORD_LIST_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    recordings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          running: { type: 'boolean' },
          durationMs: { type: 'integer' },
          samples: { type: 'integer' },
        },
      },
    },
  },
  required: ['ok', 'recordings'],
}

/** @param {RecordingManager} recordings */
function makeRecordListTool(recordings) {
  return {
    name: 'perf_record_list',
    description: RECORD_LIST_DESCRIPTION,
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    timeoutMs: 10_000,
    output: {
      schema: RECORD_LIST_OUTPUT,
      render(_args, value) {
        if (value.recordings.length === 0) return [{ type: 'text', text: '还没有任何性能记录。' }]
        const lines = value.recordings.map(recording => {
          const seconds = Math.round(recording.durationMs / 1000)
          const state = recording.running ? '进行中' : '已结束'
          const files = recording.files
          const location = files !== null && files !== undefined && typeof files.summary === 'string' ? `，报告 ${files.summary}` : ''
          return `- ${recording.label}（${recording.id}）：${state}，${seconds}s，${recording.samples} 个样本${location}`
        })
        return [{ type: 'text', text: ['性能记录：', ...lines].join('\n') }]
      },
    },
    presentCall() {
      return { card: 'generic', title: '性能记录列表', kind: 'execute' }
    },
    async execute() {
      return { ok: true, recordings: recordings.list() }
    },
  }
}

/** Re-exported for tooling that wants the same formatting helpers. */
export { formatBytes, formatPercent, formatRate, isAbsolute }
