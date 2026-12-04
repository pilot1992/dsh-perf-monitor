/**
 * One-shot machine profile: CPU model, memory, GPU adapters, disks, and the
 * native tools the sampler needs.
 *
 * The profile changes rarely, so the first call runs one PowerShell script and
 * later calls reuse the answer for `CACHE_TTL_MS`. Every field is optional: a
 * machine that cannot answer a query reports null there and still profiles.
 *
 * @module dsh-perf-monitor/probe
 */

import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROBE_SCRIPT = join(packageDir, 'scripts', 'probe.ps1')

/** Static facts are reused for five minutes; the probe is not a hot path. */
const CACHE_TTL_MS = 5 * 60_000
const PROBE_TIMEOUT_MS = 30_000

/**
 * Spawn one bounded command and collect its output.
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runCommand(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  return new Promise((resolvePromise, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    /** @type {ReturnType<typeof setTimeout>} */
    let timer
    let child
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error !== undefined) reject(error)
      else resolvePromise(value)
    }
    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      finish(new Error(`${command} 超过 ${timeoutMs}ms 未返回`))
    }, timeoutMs)
    if (timer.unref !== undefined) timer.unref()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      stdout += chunk
      if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-2 * 1024 * 1024)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      stderr = `${stderr}${chunk}`.slice(-4000)
    })
    child.on('error', error => finish(error))
    child.on('close', code => finish(undefined, { code: code ?? -1, stdout, stderr }))
  })
}

/** @type {{ at: number, value: object } | null} */
let cached = null

/**
 * Read the machine profile, reusing the last answer while it is fresh.
 * @param {{ force?: boolean }} [options]
 */
export async function probeMachine(options = {}) {
  if (cached !== null && options.force !== true && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ...cached.value, cached: true }
  }
  const fallback = fallbackProfile()
  if (process.platform !== 'win32') {
    cached = { at: Date.now(), value: fallback }
    return { ...fallback, cached: false }
  }
  let profile = fallback
  try {
    const result = await runCommand(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PROBE_SCRIPT],
      { timeoutMs: PROBE_TIMEOUT_MS },
    )
    const text = result.stdout.replace(/^\uFEFF/, '').trim()
    const parsed = text === '' ? null : JSON.parse(text.slice(text.indexOf('{')))
    if (parsed !== null && typeof parsed === 'object' && parsed.ok !== false) profile = parsed
    else if (parsed !== null && typeof parsed.error === 'string') fallback.warnings.push(`PowerShell 探测失败：${parsed.error}`)
  } catch (error) {
    fallback.warnings.push(`PowerShell 探测失败：${error instanceof Error ? error.message : String(error)}`)
  }
  profile.warnings = profile.warnings ?? []
  profile.cached = false
  cached = { at: Date.now(), value: profile }
  return profile
}

/** Best-effort profile from Node alone, and the shape every consumer expects. */
function fallbackProfile() {
  return {
    ok: true,
    machine: os.hostname(),
    os: {
      caption: `${os.type()} ${os.release()}`,
      version: os.version?.() ?? null,
      build: null,
      arch: os.arch(),
      uptimeMs: Math.round(os.uptime() * 1000),
    },
    cpu: {
      name: null,
      manufacturer: null,
      cores: null,
      logicalProcessors: os.cpus().length,
      maxClockMhz: null,
      currentClockMhz: null,
      l2CacheKb: null,
      l3CacheKb: null,
    },
    memory: { totalBytes: os.totalmem() },
    gpus: [],
    disks: [],
    capabilities: {
      typeperf: process.platform === 'win32',
      powershell: null,
      processCount: null,
    },
    warnings: [],
  }
}

/** @param {number | null | undefined} bytes */
export function formatBytes(bytes) {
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

/** @param {number | null | undefined} value */
export function formatPercent(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${value.toFixed(1)}%`
}

/** @param {number | null | undefined} bps */
export function formatRate(bps) {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return '—'
  return `${formatBytes(bps)}/s`
}
