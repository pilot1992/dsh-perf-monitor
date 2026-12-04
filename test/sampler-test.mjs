import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RecordingManager } from '../lib/recordings.js'
import { SystemSampler } from '../lib/sampler.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const directory = mkdtempSync(join(tmpdir(), 'dsh-perf-test-'))

const sampler = new SystemSampler({ tickMs: 1000, processMs: 2000, gpuMs: 2000, idleMs: 60_000 })
sampler.touch()
await sleep(9000)

const status = sampler.status
console.log('--- status')
console.log(JSON.stringify({
  running: status.running,
  frames: status.frames,
  gpu: status.gpu,
  processes: status.processes,
  processAgeMs: status.processAgeMs,
  gpuAgeMs: status.gpuAgeMs,
}, null, 2))

const latest = sampler.latest()
console.log('--- latest frame')
console.log(JSON.stringify({
  t: latest.t,
  cpu: latest.cpu,
  mem: { ...latest.mem, usedPercent: latest.mem.percent },
  gpu: latest.gpu,
  disk: latest.disk,
  net: latest.net,
  processCount: latest.processCount,
}, null, 2))
console.log('--- top processes by cpu')
for (const entry of latest.processes.slice(0, 8)) {
  console.log(`  ${entry.name.padEnd(24)} pid=${String(entry.pid).padEnd(7)} cpu=${String(entry.cpu).padStart(7)}% mem=${(entry.memBytes / 1048576).toFixed(1)}MB`)
}
console.log('--- history length', sampler.history(600).length)

const recordings = new RecordingManager(sampler)
const started = recordings.start({ label: '测试 场景 1080p', intervalMs: 1000, process: 'node', directory })
console.log('--- recording started', started)
await sleep(7000)
const report = recordings.stop({ id: started.id })
console.log('--- report')
console.log(report.text)
console.log('--- files', JSON.stringify(report.files, null, 2))
if (report.files !== null) {
  const summary = JSON.parse(readFileSync(report.files.summary, 'utf8'))
  console.log('--- summary keys', Object.keys(summary).join(','))
  const csv = readFileSync(report.files.samples, 'utf8').split('\n')
  console.log('--- samples.csv lines', csv.length)
  console.log(csv.slice(0, 3).join('\n'))
  console.log('--- processes.csv head')
  console.log(readFileSync(report.files.processes, 'utf8').split('\n').slice(0, 4).join('\n'))
  console.log('--- gpu frame', JSON.stringify(latest.gpu))
  const deepseekRows = readFileSync(report.files.processes, 'utf8').split('\n').filter(line => line.startsWith('DeepSeek') || line.startsWith('"DeepSeek'))
  console.log('--- deepseek rows', deepseekRows.join(' | '))
}

// Second recording, verifying list() and stop-of-already-stopped behaviour.
console.log('--- list', JSON.stringify(recordings.list(), null, 2))

sampler.stop()
recordings.shutdown()
console.log('--- files on disk', readdirSync(directory))
console.log('--- status after stop', JSON.stringify(sampler.status.gpu), JSON.stringify(sampler.status.processes))
rmSync(directory, { recursive: true, force: true })
process.exit(0)
