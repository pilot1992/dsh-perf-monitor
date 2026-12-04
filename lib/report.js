/**
 * Recording math: turn a finished recording into percentile statistics, a
 * per-process ranking, and the files a human or another agent can read later.
 *
 * The recording itself (see `recordings.js`) only accumulates samples; every
 * derived number is computed once here, when the recording stops.
 *
 * @module dsh-perf-monitor/report
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatBytes, formatPercent, formatRate } from './probe.js'

/** @param {number} value @param {number} digits */
function round(value, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * Percentile of an ascending array with linear interpolation.
 * @param {number[]} sorted
 * @param {number} fraction
 */
function percentileOf(sorted, fraction) {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const rank = (sorted.length - 1) * fraction
  const low = Math.floor(rank)
  const high = Math.ceil(rank)
  if (low === high) return sorted[low]
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low)
}

/**
 * Descriptive statistics of one metric series, ignoring gaps.
 * @param {Array<number | null | undefined>} values
 * @returns {{ count: number, avg: number | null, min: number | null, max: number | null, p50: number | null, p95: number | null, p99: number | null }}
 */
export function stats(values) {
  const clean = values.filter(value => typeof value === 'number' && Number.isFinite(value))
  if (clean.length === 0) return { count: 0, avg: null, min: null, max: null, p50: null, p95: null, p99: null }
  let sum = 0
  for (const value of clean) sum += value
  const sorted = [...clean].sort((left, right) => left - right)
  return {
    count: clean.length,
    avg: round(sum / clean.length, 2),
    min: round(sorted[0], 2),
    max: round(sorted[sorted.length - 1], 2),
    p50: round(percentileOf(sorted, 0.5), 2),
    p95: round(percentileOf(sorted, 0.95), 2),
    p99: round(percentileOf(sorted, 0.99), 2),
  }
}

/**
 * Collapse per-process samples into one ranking row per executable name.
 * @param {Map<string, { cpuSum: number, cpuMax: number, memSum: number, memMax: number, memFirst: number, memLast: number, samples: number, instances: number }>} processes
 */
export function rankProcesses(processes) {
  const rows = []
  for (const [name, entry] of processes) {
    if (entry.samples === 0) continue
    rows.push({
      name,
      avgCpuPercent: round(entry.cpuSum / entry.samples, 1),
      maxCpuPercent: round(entry.cpuMax, 1),
      avgMemoryBytes: Math.round(entry.memSum / entry.samples),
      maxMemoryBytes: Math.round(entry.memMax),
      memoryGrowthBytes: Math.round(entry.memLast - entry.memFirst),
      samples: entry.samples,
      instances: entry.instances,
      lastSeenAt: entry.lastSeenAt,
    })
  }
  const byCpu = [...rows].sort((left, right) => right.avgCpuPercent - left.avgCpuPercent).slice(0, 10)
  const byMemory = [...rows].sort((left, right) => right.avgMemoryBytes - left.avgMemoryBytes).slice(0, 10)
  return { byCpu, byMemory, tracked: rows.length }
}

/**
 * Build the human-facing report for one finished recording.
 * @param {object} recording
 */
export function buildReport(recording) {
  const samples = recording.samples
  const cpuStats = stats(samples.map(sample => sample.cpu))
  const gpuStats = stats(samples.map(sample => sample.gpu))
  const memoryPercent = stats(samples.map(sample => sample.memPercent))
  const memoryUsed = stats(samples.map(sample => sample.memUsedBytes))
  const diskRead = stats(samples.map(sample => sample.diskReadBps))
  const diskWrite = stats(samples.map(sample => sample.diskWriteBps))
  const netRx = stats(samples.map(sample => sample.netRxBps))
  const netTx = stats(samples.map(sample => sample.netTxBps))
  const targetCpu = stats(samples.map(sample => sample.targetCpu))
  const targetMemory = stats(samples.map(sample => sample.targetMemBytes))
  const { byCpu, byMemory, tracked } = rankProcesses(recording.processes)

  const warnings = [...recording.warnings]
  const gpuState = recording.samplerStatus?.gpu ?? null
  if (gpuStats.count === 0) {
    warnings.push(gpuState !== null && gpuState.state === 'failed'
      ? `GPU 计数器不可用：${gpuState.error ?? '未知原因'}`
      : '这次记录没有采到 GPU 数据（计数器还没就绪，或这台机器没有可用 GPU）。')
  } else if (gpuStats.count < Math.max(2, Math.floor(samples.length * 0.5))) {
    warnings.push(`只有 ${gpuStats.count}/${samples.length} 个样本带 GPU 数据，GPU 数值可能偏少。`)
  }
  if (recording.processFilter !== null && targetCpu.count === 0) {
    warnings.push(`没有观察到匹配 “${recording.processFilter}” 的进程：它可能在采样开始之后才启动。`)
  }
  if (recording.truncated === true) warnings.push('记录达到样本上限，后段数据被丢弃。')
  if (recording.timedOut === true) warnings.push('记录达到最长时长，已自动停止。')

  return {
    ok: true,
    id: recording.id,
    label: recording.label,
    processFilter: recording.processFilter,
    startedAt: new Date(recording.startedAt).toISOString(),
    stoppedAt: recording.stoppedAt === null ? null : new Date(recording.stoppedAt).toISOString(),
    durationMs: (recording.stoppedAt ?? Date.now()) - recording.startedAt,
    intervalMs: recording.intervalMs,
    samples: samples.length,
    sampler: recording.samplerOptions,
    cpu: cpuStats,
    gpu: { ...gpuStats, available: gpuStats.count > 0 },
    memoryPercent,
    memoryUsedBytes: memoryUsed,
    diskReadBps: diskRead,
    diskWriteBps: diskWrite,
    netRxBps: netRx,
    netTxBps: netTx,
    target: recording.processFilter === null
      ? null
      : {
        filter: recording.processFilter,
        observed: targetCpu.count > 0,
        samples: targetCpu.count,
        cpuPercent: targetCpu,
        memoryBytes: targetMemory,
        memoryGrowthBytes: targetMemory.count > 1 ? Math.round((targetMemory.max ?? 0) - (targetMemory.min ?? 0)) : null,
      },
    processes: { tracked, byCpu, byMemory },
    warnings,
    files: null,
  }
}

/**
 * Render one report as plain text for the model and other terminal readers.
 * @param {object} report
 */
export function renderReport(report) {
  const lines = []
  const seconds = Math.round(report.durationMs / 1000)
  lines.push(`性能记录 “${report.label}”（${report.samples} 个样本 / ${seconds}s / 每 ${report.intervalMs}ms 一次）`)
  const metric = (label, value) => `${label}：${value}`
  lines.push(metric('CPU', `${formatPercent(report.cpu.avg)} 平均，${formatPercent(report.cpu.p95)} p95，${formatPercent(report.cpu.max)} 峰值`))
  if (report.gpu.available) {
    lines.push(metric('GPU', `${formatPercent(report.gpu.avg)} 平均，${formatPercent(report.gpu.p95)} p95，${formatPercent(report.gpu.max)} 峰值`))
  } else {
    lines.push('GPU：不可用（没有性能计数器）')
  }
  lines.push(metric('内存', `${formatPercent(report.memoryPercent.avg)} 平均（${formatBytes(report.memoryUsedBytes.avg)}），峰值 ${formatBytes(report.memoryUsedBytes.max)}`))
  if (report.diskReadBps.count > 0) {
    lines.push(metric('磁盘', `读 ${formatRate(report.diskReadBps.avg)}，写 ${formatRate(report.diskWriteBps.avg)}（平均）`))
  }
  if (report.netRxBps.count > 0) {
    lines.push(metric('网络', `收 ${formatRate(report.netRxBps.avg)}，发 ${formatRate(report.netTxBps.avg)}（平均）`))
  }
  if (report.target !== null) {
    if (report.target.observed) {
      lines.push(metric(`目标进程 “${report.target.filter}”`, `CPU ${formatPercent(report.target.cpuPercent.avg)} 平均 / ${formatPercent(report.target.cpuPercent.max)} 峰值；内存 ${formatBytes(report.target.memoryBytes.avg)} 平均 / ${formatBytes(report.target.memoryBytes.max)} 峰值`))
    } else {
      lines.push(metric(`目标进程 “${report.target.filter}”`, '未观察到'))
    }
  }
  if (report.processes.byCpu.length > 0) {
    lines.push('CPU 占用最高的进程：')
    for (const row of report.processes.byCpu.slice(0, 6)) {
      lines.push(`  ${row.name}：${formatPercent(row.avgCpuPercent)} 平均 / ${formatPercent(row.maxCpuPercent)} 峰值，内存 ${formatBytes(row.avgMemoryBytes)}`)
    }
  }
  if (report.processes.byMemory.length > 0) {
    const growth = report.processes.byMemory.filter(row => row.memoryGrowthBytes > 32 * 1024 * 1024).slice(0, 4)
    if (growth.length > 0) {
      lines.push('内存增长明显的进程：')
      for (const row of growth) lines.push(`  ${row.name}：+${formatBytes(row.memoryGrowthBytes)}（峰值 ${formatBytes(row.maxMemoryBytes)}）`)
    }
  }
  if (report.files !== null) {
    lines.push(`文件：${report.files.summary}`)
    lines.push(`      ${report.files.samples}`)
    if (report.files.processes !== undefined) lines.push(`      ${report.files.processes}`)
  }
  for (const warning of report.warnings) lines.push(`注意：${warning}`)
  return lines.join('\n')
}

/** @param {string} text */
export function slugify(text) {
  const slug = text
    .normalize('NFKD')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug === '' ? 'perf-run' : slug
}

/**
 * Write the report triple (summary JSON, per-sample CSV, per-process CSV).
 * @param {object} report
 * @param {object} recording
 * @param {string} directory
 */
export function writeReportFiles(report, recording, directory) {
  mkdirSync(directory, { recursive: true })
  const summary = join(directory, 'summary.json')
  const samples = join(directory, 'samples.csv')
  const processes = join(directory, 'processes.csv')
  writeFileSync(summary, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

  const sampleHeader = [
    'time_iso',
    't_ms',
    'cpu_percent',
    'gpu_percent',
    'memory_percent',
    'memory_used_bytes',
    'disk_read_bps',
    'disk_write_bps',
    'net_rx_bps',
    'net_tx_bps',
    'target_cpu_percent',
    'target_memory_bytes',
  ]
  const sampleRows = [sampleHeader.join(',')]
  for (const sample of recording.samples) {
    sampleRows.push([
      new Date(sample.t).toISOString(),
      sample.t,
      csvValue(sample.cpu),
      csvValue(sample.gpu),
      csvValue(sample.memPercent),
      csvValue(sample.memUsedBytes),
      csvValue(sample.diskReadBps),
      csvValue(sample.diskWriteBps),
      csvValue(sample.netRxBps),
      csvValue(sample.netTxBps),
      csvValue(sample.targetCpu),
      csvValue(sample.targetMemBytes),
    ].join(','))
  }
  writeFileSync(samples, `${sampleRows.join('\n')}\n`, 'utf8')

  const processRows = ['name,avg_cpu_percent,max_cpu_percent,avg_memory_bytes,max_memory_bytes,memory_growth_bytes,samples,instances']
  for (const row of [...report.processes.byCpu, ...report.processes.byMemory.filter(entry => !report.processes.byCpu.some(other => other.name === entry.name))]) {
    processRows.push([
      csvText(row.name),
      row.avgCpuPercent,
      row.maxCpuPercent,
      row.avgMemoryBytes,
      row.maxMemoryBytes,
      row.memoryGrowthBytes,
      row.samples,
      row.instances,
    ].join(','))
  }
  writeFileSync(processes, `${processRows.join('\n')}\n`, 'utf8')

  return { dir: directory, summary, samples, processes }
}

/** @param {unknown} value */
function csvValue(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}

/** @param {string} value */
function csvText(value) {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}
