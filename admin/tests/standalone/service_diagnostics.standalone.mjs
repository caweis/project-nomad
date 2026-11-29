import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { QueryClient } from '@tanstack/react-query'
import ts from 'typescript'
const require = createRequire(import.meta.url)
const api = { getServiceStats: async () => undefined, getServiceLogs: async () => undefined }
const module = { exports: {} }
const compiled = ts.transpileModule(
  readFileSync(new URL('../../inertia/lib/service_diagnostics.ts', import.meta.url), 'utf8'),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }
).outputText
new Function('require', 'module', 'exports', compiled)(
  (name) => (name === './api' ? { __esModule: true, default: api } : require(name)),
  module,
  module.exports
)
const { serviceStatsQuery, serviceLogsQuery } = module.exports
const stats = { cpuPercent: 1, memUsageBytes: 100, memLimitBytes: 1000, memPercent: 10 }

test('stats use service-scoped keys and polling is disabled while closed', () => {
  assert.deepEqual(serviceStatsQuery('one', true).queryKey, ['service-stats', 'one'])
  assert.equal(serviceStatsQuery('one', true).refetchInterval, 2000)
  assert.equal(serviceStatsQuery('one', false).enabled, false)
  assert.equal(serviceStatsQuery('one', false).refetchInterval, false)
})
test('missing or invalid stats fail visibly rather than looking healthy', async () => {
  for (const value of [
    undefined,
    { success: false },
    { success: true, running: true, stats: {} },
    { success: true, running: true, stats: { ...stats, cpuPercent: NaN } },
  ]) {
    api.getServiceStats = async () => value
    const client = new QueryClient()
    try {
      await assert.rejects(client.fetchQuery(serviceStatsQuery('one', true)))
    } finally {
      client.clear()
    }
  }
})
test('stopped services and valid usage remain distinct', async () => {
  for (const value of [
    { success: true, running: false, stats: null },
    { success: true, running: true, stats },
  ]) {
    api.getServiceStats = async () => value
    const client = new QueryClient()
    try {
      assert.deepEqual(await client.fetchQuery(serviceStatsQuery('one', true)), value)
    } finally {
      client.clear()
    }
  }
})
test('closing a statistics query aborts its actual HTTP request', async () => {
  let signal
  api.getServiceStats = async (_name, incoming) => {
    signal = incoming
    return new Promise((_, reject) =>
      incoming.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    )
  }
  const client = new QueryClient()
  try {
    const pending = client.fetchQuery(serviceStatsQuery('one', true)).catch(() => null)
    await client.cancelQueries({ queryKey: ['service-stats', 'one'] })
    await pending
    assert.equal(signal.aborted, true)
  } finally {
    client.clear()
  }
})
test('log refresh loads new output; a failed request is not an empty log', async () => {
  let count = 0
  api.getServiceLogs = async (name, tail, signal) => {
    assert.equal(name, 'one')
    assert.equal(tail, 500)
    assert.ok(signal)
    return { success: true, logs: `line ${++count}` }
  }
  const client = new QueryClient()
  try {
    assert.equal(await client.fetchQuery(serviceLogsQuery('one', true)), 'line 1')
    assert.equal(await client.fetchQuery(serviceLogsQuery('one', true)), 'line 2')
    api.getServiceLogs = async () => undefined
    await assert.rejects(client.fetchQuery(serviceLogsQuery('one', true)))
  } finally {
    client.clear()
  }
})

// Exercise the HTTP adapter too: the query factory alone cannot prove that a
// cancellation signal reaches Axios.
test('diagnostic API methods forward cancellation to the HTTP client', async () => {
  const calls = []
  const client = {
    get: async (url, config) => {
      calls.push({ url, config })
      return { data: { success: true } }
    },
  }
  const apiModule = { exports: {} }
  const source = ts.transpileModule(
    readFileSync(new URL('../../inertia/lib/api.ts', import.meta.url), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }
  ).outputText
  new Function('require', 'module', 'exports', source)(
    (name) => {
      if (name === 'axios') return { __esModule: true, default: { create: () => client } }
      if (name === './util') return { catchInternal: (fn) => fn }
      if (name === './chat_stream') return {}
      return require(name)
    },
    apiModule,
    apiModule.exports
  )
  const signal = new AbortController().signal
  await apiModule.exports.default.getServiceLogs('one', 500, signal)
  await apiModule.exports.default.getServiceStats('one', signal)
  assert.equal(calls[0].config.signal, signal)
  assert.equal(calls[1].config.signal, signal)
  assert.deepEqual(calls[0].config.params, { tail: 500 })
})
