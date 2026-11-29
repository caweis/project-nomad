import { test } from '@japa/runner'
import { UnrecoverableError } from 'bullmq'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import queueConfig from '#config/queue'
import { QueueService } from '#services/queue_service'
import { RunExtractPmtilesJob } from '#jobs/run_extract_pmtiles_job'
import { CountryExtractService } from '#services/country_extract_service'

test('a cancellation from the web process stops the running map extract on its first attempt', async ({
  assert,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'nomad-map-cancel-'))
  const redis = queueConfig.connection
  const originalGet = redis.hget
  const originalEval = redis.eval
  const originalInstall = CountryExtractService.prototype.install
  const id = 'extract-fixture'
  const queue = QueueService.getInstance()
  const getQueue = queue.getQueue
  queue.getQueue = (() => ({ toKey: (jobId: string) => 'bull:pmtiles-extract:' + jobId })) as any
  const timestamp = 1400
  const key = 'bull:pmtiles-extract:' + id
  let flag: string | null = null
  redis.hget = (async (name: string) => {
    assert.equal(name, key)
    return flag
  }) as any
  redis.eval = (async (
    _script: string,
    _n: number,
    name: string,
    at: string,
    _field: string,
    action: string
  ) => {
    assert.equal(name, key)
    assert.equal(at, String(timestamp))
    if (action === 'start') return 'running'
    if (action === 'cancel') flag = 'cancel'
    return flag
  }) as any
  try {
    const service = new CountryExtractService(dir, async (args, signal) => {
      await writeFile(args[2], 'partial')
      await RunExtractPmtilesJob.cancel(id, timestamp)
      await delay(5000, undefined, { signal })
      throw new Error('worker failed to stop the extract')
    })
    const plan = await service.plan({ countries: ['CA'], maxzoom: 8 }, '20261128.pmtiles')
    const file = join(dir, plan.filename)
    await writeFile(file, 'already installed')
    CountryExtractService.prototype.install = (...params) =>
      originalInstall.call(service, ...params)
    const worker = new RunExtractPmtilesJob()
    await assert.rejects(
      () =>
        worker.handle({
          id,
          timestamp,
          data: { ...plan, estimatedBytes: 5 },
          updateProgress: async () => {},
        } as any),
      UnrecoverableError,
      'Download cancelled: by user'
    )
    assert.equal(await readFile(file, 'utf8'), 'already installed')
    assert.deepEqual(await readdir(dir), [plan.filename])
    assert.equal(flag, 'cancel')
  } finally {
    CountryExtractService.prototype.install = originalInstall
    queue.getQueue = getQueue
    redis.hget = originalGet
    redis.eval = originalEval
    await rm(dir, { recursive: true, force: true })
  }
})

test('a successful worker returns the installed archive and reports 100 percent', async ({
  assert,
}) => {
  const queue = QueueService.getInstance()
  const getQueue = queue.getQueue
  const redis = queueConfig.connection
  const evaluate = redis.eval
  const install = CountryExtractService.prototype.install
  let phase = 'running'
  const progress: number[] = []
  redis.eval = (async (
    _lua: string,
    _n: number,
    _key: string,
    _timestamp: string,
    _field: string,
    action: string
  ) => {
    if (action === 'publish') phase = 'publishing'
    return phase
  }) as any
  queue.getQueue = (() => ({ toKey: (id: string) => 'bull:pmtiles-extract:' + id })) as any
  CountryExtractService.prototype.install = async (plan, _signal, publish) => {
    await publish!()
    return { filename: plan.filename, size: 280 }
  }
  try {
    const plan = await new CountryExtractService().plan(
      { countries: ['US'], maxzoom: 2 },
      '20261128.pmtiles'
    )
    const archive = await new RunExtractPmtilesJob().handle({
      id: 'extract-ok',
      timestamp: 1234,
      data: { ...plan, estimatedBytes: 100 },
      updateProgress: async (value: number) => {
        progress.push(value)
      },
    } as any)
    assert.deepEqual(archive, { filename: plan.filename, size: 280 })
    assert.deepEqual(progress, [100])
    assert.equal(phase, 'publishing')
  } finally {
    CountryExtractService.prototype.install = install
    queue.getQueue = getQueue
    redis.eval = evaluate
  }
})
