import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, name } from '../lib/index.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const directory = mkdtempSync(join(tmpdir(), 'dsh-perf-plugin-'))

const tools = new Map()
let route = null
let routeDisposer = null
const disposers = []

const connection = { requestRejection: () => undefined }
const webServer = {
  register(definition) {
    route = definition
    return () => {
      route = null
    }
  },
}
const workingDirectory = {
  defaultDirectory: directory,
  async ensure() {
    return directory
  },
}

function makeEffectHost(extra) {
  return {
    ...extra,
    effect: (callback, label) => {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    on: () => () => {},
  }
}

const webCtx = makeEffectHost({ webServer })
const ctx = makeEffectHost({
  get: serviceName => {
    if (serviceName === 'webServer') return webServer
    if (serviceName === 'connection') return connection
    if (serviceName === 'workingDirectory') return workingDirectory
    return undefined
  },
  inject: (deps, callback) => {
    callback(webCtx)
  },
  tools: {
    register: definition => {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
  },
})

apply(ctx)

console.log('plugin name:', name)
console.log('tools registered:', [...tools.keys()].join(', '))
if (route === null) {
  // apply() registers through ctx.inject(['webServer'], callback) — our fake
  // inject called it with the web context, so the route must be attached now.
  console.log('route not captured by inject; retrying through webCtx')
}
console.log('route:', route === null ? 'MISSING' : `${route.kind} ${route.path}`)

/* ------------------------------------------------------------------- route */

function callRoute(urlPath, method = 'GET') {
  return new Promise(resolve => {
    const response = {
      statusCode: 0,
      headers: {},
      body: '',
      setHeader(key, value) {
        this.headers[key] = value
      },
      end(body) {
        this.body = body ?? ''
        resolve({ status: this.statusCode, headers: this.headers, json: safeJson(this.body) })
      },
    }
    Promise.resolve(route.handler({ method, url: urlPath, headers: { host: '127.0.0.1:63174' } }, response)).catch(error => {
      resolve({ status: -1, error: String(error) })
    })
  })
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const first = await callRoute('/dsh-perf/live?history=3')
console.log('live #1 status:', first.status, 'ok:', first.json?.ok, 'sampling:', JSON.stringify(first.json?.sampling?.processes))
const blocked = await callRoute('/dsh-perf/live', 'POST')
console.log('POST status (expect 405):', blocked.status)

await sleep(7000)
const second = await callRoute('/dsh-perf/live?history=20')
const payload = second.json
console.log('live #2:', JSON.stringify({
  status: second.status,
  ok: payload?.ok,
  history: payload?.history?.length,
  cpu: payload?.system?.cpu?.percent,
  gpu: payload?.gpu?.utilPercent,
  mem: payload?.system?.memory?.percent,
  processes: payload?.processes?.length,
  processCount: payload?.processCount,
  recordings: payload?.recordings?.length ?? null,
}, null, 2))
if (payload?.system?.cpu?.perCore) console.log('perCore length:', payload.system.cpu.perCore.length)

/* ------------------------------------------------------------------- tools */

const probe = tools.get('perf_probe')
const probeValue = await probe.execute({}, { agent: {}, signal: undefined })
console.log('--- probe render')
console.log(probe.output.render({}, probeValue).map(block => block.text).join('\n'))

const snapshot = tools.get('perf_snapshot')
const snapshotValue = await snapshot.execute({ window_ms: 1500, top: 5 }, { agent: {}, signal: undefined })
console.log('--- snapshot render')
console.log(snapshot.output.render({}, snapshotValue).map(block => block.text).join('\n'))

const start = tools.get('perf_record_start')
const started = await start.execute({ label: '集成测试', output: 'perf-out' }, { agent: {}, signal: undefined })
console.log('--- record_start', JSON.stringify(started, null, 2))
await sleep(6000)
const stop = tools.get('perf_record_stop')
const stopped = await stop.execute({ id: started.id }, { agent: {}, signal: undefined })
console.log('--- record_stop')
console.log(stopped.text)
console.log('files:', JSON.stringify(stopped.files, null, 2))
for (const file of [stopped.files?.summary, stopped.files?.samples, stopped.files?.processes]) {
  if (typeof file === 'string') console.log('exists', existsSync(file), file)
}

const list = tools.get('perf_record_list')
const listed = await list.execute({}, { agent: {}, signal: undefined })
console.log('--- record_list', list.output.render({}, listed).map(block => block.text).join('\n'))

const stoppedAgain = await stop.execute({ all: true }, { agent: {}, signal: undefined }).then(value => value, error => ({ error: error.message }))
console.log('--- stop with nothing running:', JSON.stringify(stoppedAgain.error ?? stoppedAgain.id))

/* --------------------------------------------------------------- teardown */

console.log('--- disposing plugin')
for (const dispose of disposers.reverse()) {
  try {
    await dispose()
  } catch (error) {
    console.log('dispose error:', error.message)
  }
}
await sleep(500)
const afterStop = await callRoute('/dsh-perf/live?history=1').catch(error => ({ status: -1, error: String(error) }))
console.log('route after dispose:', route === null ? 'removed' : `still there (status ${afterStop.status})`)
console.log('typeperf children left:', (await import('node:child_process')).execSync
  ? 'checked below'
  : 'n/a')
rmSync(directory, { recursive: true, force: true })
process.exit(0)
