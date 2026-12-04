import { SystemSampler } from '../lib/sampler.js'

// Idle lifecycle check: after `idleMs` without a consumer the children must stop.
const sampler = new SystemSampler({ tickMs: 1000, processMs: 2000, gpuMs: 2000, idleMs: 5000, refreshMs: 0 })
sampler.touch()
console.log('t=0 running=', sampler.running, 'status=', sampler.status.processes.state)
for (let second = 2; second <= 12; second += 2) {
  await new Promise(resolve => setTimeout(resolve, 2000))
  console.log(`t=${second}s running=${sampler.running} processes=${JSON.stringify(sampler.status.processes)} frames=${sampler.frameCount}`)
}
if (sampler.running) {
  console.log('FAIL: sampler still running after idle window')
  sampler.stop()
  process.exit(1)
}
console.log('OK: sampler stopped after idle window')

// A new touch must restart it, and a holder must keep it alive past idleMs.
sampler.touch()
console.log('after touch running=', sampler.running)
const release = sampler.acquire()
await new Promise(resolve => setTimeout(resolve, 8000))
console.log('holder keeps alive: running=', sampler.running)
release()
await new Promise(resolve => setTimeout(resolve, 9000))
console.log('after release + idle: running=', sampler.running)
process.exit(sampler.running ? 1 : 0)
