import { test } from '@japa/runner'
import axios from 'axios'
import { Readable } from 'node:stream'
import env from '#start/env'
import KVStore from '#models/kv_store'
import { SystemService } from '#services/system_service'
import { validateSettingValue } from '../../app/utils/setting_value.js'

// Real service, fake HTTP/DB: no installed appliance is contacted.
test.group('internet connectivity parity', (group) => {
  const originalGet = axios.get
  const originalEnv = env.get
  const originalKV = KVStore.getValue
  let environment: string | undefined
  let saved: string | null
  group.each.setup(() => {
    environment = undefined
    saved = null
    env.get = ((key: string) =>
      key === 'INTERNET_STATUS_TEST_URL'
        ? environment
        : Reflect.apply(originalEnv, env, [key])) as typeof env.get
    KVStore.getValue = (async () => saved) as typeof KVStore.getValue
  })
  group.each.teardown(() => {
    axios.get = originalGet
    env.get = originalEnv
    KVStore.getValue = originalKV
  })

  test('a blocked primary host does not mark working internet offline', async ({ assert }) => {
    const calls: string[] = []
    axios.get = (async (url: string, options: any) => {
      calls.push(url)
      if (url.includes('1.1.1.1')) throw new Error('Network unreachable')
      assert.isTrue(options.validateStatus(403))
      return { status: 403, data: Readable.from([]) }
    }) as typeof axios.get
    assert.isTrue(await new SystemService({} as never).getInternetStatus())
    assert.include(calls, 'https://api.github.com')
    assert.include(calls, 'https://api.projectnomad.us')
  })

  test('a saved endpoint accepts 204 and cancels reading its body', async ({ assert }) => {
    saved = ' https://probe.example/online '
    const calls: string[] = []
    const body = Readable.from([])
    axios.get = (async (url: string, options: any) => {
      calls.push(url)
      assert.equal(options.maxRedirects, 0)
      assert.equal(options.proxy, false)
      assert.exists(options.httpAgent.options.lookup)
      assert.exists(options.httpsAgent.options.lookup)
      return { status: 204, data: body }
    }) as typeof axios.get
    assert.isTrue(await new SystemService({} as never).getInternetStatus())
    assert.deepEqual(calls, ['https://probe.example/online'])
    assert.isTrue(body.destroyed)
  })

  test('environment override wins over the saved setting', async ({ assert }) => {
    environment = 'https://env.example/online'
    saved = 'https://saved.example/'
    const calls: string[] = []
    axios.get = (async (url: string) => {
      calls.push(url)
      return { status: 302, data: Readable.from([]) }
    }) as typeof axios.get
    assert.isTrue(await new SystemService({} as never).getInternetStatus())
    assert.deepEqual(calls, [environment])
  })

  test('unsafe stored destinations fall back without fetching them', async ({ assert }) => {
    saved = 'http://169.254.169.254/latest/meta-data/'
    const calls: string[] = []
    axios.get = (async (url: string) => {
      calls.push(url)
      return { status: 200, data: Readable.from([]) }
    }) as typeof axios.get
    assert.isTrue(await new SystemService({} as never).getInternetStatus())
    assert.notInclude(calls, saved)
    assert.lengthOf(calls, 3)
  })

  test('a failed settings read uses the default probes', async ({ assert }) => {
    KVStore.getValue = async () => {
      throw new Error('database unavailable')
    }
    const calls: string[] = []
    axios.get = (async (url: string) => {
      calls.push(url)
      return { status: 204, data: Readable.from([]) }
    }) as typeof axios.get
    assert.isTrue(await new SystemService({} as never).getInternetStatus())
    assert.lengthOf(calls, 3)
  })

  test('the first reachable host aborts outstanding probes', async ({ assert }) => {
    const signals: AbortSignal[] = []
    axios.get = (async (url: string, options: any) => {
      signals.push(options.signal)
      if (url.includes('1.1.1.1')) return { status: 204, data: Readable.from([]) }
      return new Promise((_resolve, reject) =>
        options.signal.addEventListener('abort', () => reject(new Error('cancelled')), {
          once: true,
        })
      )
    }) as typeof axios.get
    assert.isTrue(await new SystemService({} as never).getInternetStatus())
    assert.lengthOf(signals, 3)
    assert.isTrue(signals.every((signal) => signal.aborted))
  })

  test('transport failure on all endpoints stays offline after bounded retries', async ({
    assert,
  }) => {
    let calls = 0
    axios.get = (async () => {
      calls++
      throw new Error('unreachable')
    }) as typeof axios.get
    assert.isFalse(await new SystemService({} as never).getInternetStatus())
    assert.equal(calls, 9)
  }).timeout(6000)

  test('trusted default probes honor the configured proxy while custom probes stay direct', async ({
    assert,
  }) => {
    axios.get = originalGet
    const keys = ['https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY']
    const before = keys.map((key) => process.env[key])
    const originalTransport = (axios.defaults as any).transport
    const seen: string[] = []
    process.env.https_proxy = 'http://proxy.invalid:8080'
    process.env.HTTPS_PROXY = 'http://proxy.invalid:8080'
    process.env.no_proxy = ''
    process.env.NO_PROXY = ''
    ;(axios.defaults as any).transport = {
      request(options: any) {
        seen.push(options.agent?.proxy?.hostname ?? 'direct')
        throw new Error('captured transport without opening a socket')
      },
    }
    try {
      assert.isFalse(await new SystemService({} as never).getInternetStatus())
      assert.lengthOf(seen, 9)
      assert.isTrue(seen.every((host) => host === 'proxy.invalid'))
      seen.length = 0
      saved = 'https://probe.example/online'
      assert.isFalse(await new SystemService({} as never).getInternetStatus())
      assert.deepEqual(seen, ['direct', 'direct', 'direct'])
    } finally {
      keys.forEach((key, index) => {
        if (before[index] === undefined) delete process.env[key]
        else process.env[key] = before[index]
      })
      ;(axios.defaults as any).transport = originalTransport
    }
  }).timeout(10000)

  test('the URL setting supports clearing and rejects malformed or credential-bearing values', ({
    assert,
  }) => {
    const key = 'system.internetStatusTestUrl' as never
    for (const value of ['', null, undefined, 'https://probe.example/online']) {
      assert.isNull(validateSettingValue(key, value))
    }
    for (const value of [
      'file:///etc/passwd',
      'ftp://probe.example/',
      'https://user:secret@example.com',
      'https://example.com/#fragment',
      123,
      'x'.repeat(2049),
    ]) {
      assert.isString(validateSettingValue(key, value))
    }
  })
})
