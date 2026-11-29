import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import MapsController from '#controllers/maps_controller'
import { MapService } from '#services/map_service'
import { CountriesService } from '#services/countries_service'
import {
  CountryExtractService,
  MapEstimateTimeout,
  parseCountryEstimate,
  runCountryPmtiles,
} from '#services/country_extract_service'
import { CollectionManifestService } from '#services/collection_manifest_service'
import { DownloadService } from '#services/download_service'
import { RunExtractPmtilesJob } from '#jobs/run_extract_pmtiles_job'
import { QueueService } from '#services/queue_service'
import queueConfig from '#config/queue'
import { acquireDownloadLock } from '../../app/utils/downloads.js'
import InstalledResource from '#models/installed_resource'
import { mapExtractValidator } from '#validators/common'
import Installed from '../../database/migrations/1770849119787_create_create_installed_resources_table.js'
import Updates from '../../database/migrations/1778700000007_add_content_auto_update_fields_to_installed_resources.js'
import Manifests from '../../database/migrations/1770849108030_create_create_collection_manifests_table.js'
import Wikipedia from '../../database/migrations/1769500000001_create_wikipedia_selection_table.js'

// One compressed vector tile deduplicated across a z0–2 MBTiles fixture, converted with go-pmtiles.
const fixture = Buffer.from(
  'UE1UaWxlcwN/AAAAAAAAAB0AAAAAAAAAnAAAAAAAAABeAAAAAAAAAPoAAAAAAAAAAAAAAAAAAAD6AAAAAAAAAB4AAAAAAAAAFQAAAAAAAAABAAAAAAAAAAEAAAAAAAAAAQICAQAAAC62lIAHVs0A0klrgPipMgAAAAAAAAAAAB+LCAAAAAAAAv9iZBCVYwQEAAD//3+w6UIFAAAAH4sIAAAAAAAC/6pWSssvyk0sUbJSKkhKU9JRyk2sqMrPz1WyUjIC8TLzoDwDJR2lvMTcVCUrpZLU4hIlHaWy1OSS/KL4nMTK1KJiJavo2FpAAAAA//9fSLAMTQAAAB+LCAAAAAAAAv+T4uBiKUktLqlgAgBSCarvCgAAAA==',
  'base64'
)
const buildKey = '20261128.pmtiles'
const selection = { countries: ['US'], maxzoom: 2 }

test('country API accepts only selection, zoom and estimate fields', async ({ assert }) => {
  const clean = await mapExtractValidator.validate({
    ...selection,
    sourceUrl: 'file:///tmp/file',
    outputFilepath: '/tmp/output',
    binary: 'ignored',
  })
  assert.deepEqual(clean, selection)
  for (const data of [
    { countries: [] },
    { countries: ['US'], maxzoom: 2.5 },
    { countries: ['US'], estimatedBytes: -1 },
    { countries: ['US'], estimatedBuildKey: '../source' },
  ]) {
    await assert.rejects(() => mapExtractValidator.validate(data))
  }
})

test('a group quick pick resolves to a bounded stable name and retains its zoom identity', async ({
  assert,
}) => {
  const groups = await CountriesService.getInstance().listGroups()
  const europe = groups.find((g) => g.id === 'europe')!
  const service = new CountryExtractService()
  const plan = await service.plan(
    { countries: [...europe.countries].reverse(), maxzoom: 9 },
    buildKey
  )
  assert.equal(plan.resourceId, 'extract-europe-z9')
  assert.deepEqual(CollectionManifestService.parseMapFilename(plan.filename), {
    resource_id: plan.resourceId,
    version: '2026-11-28',
  })
  assert.deepEqual(CollectionManifestService.parseMapFilename('alaska_2025-12.pmtiles'), {
    resource_id: 'alaska',
    version: '2025-12',
  })
})

test('the ten-minute estimate deadline reports a timeout and drops its region file', async ({
  assert,
}) => {
  const timeout = AbortSignal.timeout
  const deadline = new AbortController()
  let duration: number | undefined
  let file = ''
  AbortSignal.timeout = (ms) => {
    duration = ms
    return deadline.signal
  }
  try {
    const service = new CountryExtractService(undefined, async (args, signal) => {
      file = args.find((a) => a.startsWith('--region='))!.slice(9)
      deadline.abort()
      signal.throwIfAborted()
      return ''
    })
    await assert.rejects(() => service.estimate(selection, buildKey), MapEstimateTimeout)
    assert.equal(duration, 600000)
    await assert.rejects(() => readFile(file), /ENOENT/)
  } finally {
    AbortSignal.timeout = timeout
  }
})

test('disconnecting the response terminates the active child and removes its boundary', async ({
  assert,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'nomad-estimate-child-'))
  const pidPath = join(dir, 'pid')
  let polygon = ''
  const map = new MapService()
  const service = new CountryExtractService(undefined, (args, signal) => {
    polygon = args.find((a) => a.startsWith('--region='))!.slice(9)
    return runCountryPmtiles(
      [
        '-e',
        "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 2000)",
        pidPath,
      ],
      signal,
      process.execPath
    )
  })
  map.extractPreflight = (params, signal) => service.estimate(params, buildKey, signal)
  const response = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false })
  let finished: Promise<unknown> | undefined
  try {
    finished = new MapsController(map).extractPreflight({
      request: { validateUsing: async () => selection },
      response: { response },
    } as any)
    for (let i = 0; i < 200 && !(await stat(pidPath).catch(() => null)); i++) await delay(10)
    const pid = Number(await readFile(pidPath, 'utf8'))
    response.emit('close')
    await finished
    assert.throws(() => process.kill(pid, 0), /ESRCH/)
    await assert.rejects(() => readFile(polygon), /ENOENT/)
    assert.equal(response.listenerCount('close'), 0)
  } finally {
    response.emit('close')
    await finished
    await rm(dir, { recursive: true, force: true })
  }
})

test('parses the pinned CLI output and rejects incomplete estimates', ({ assert }) => {
  assert.deepEqual(
    parseCountryEstimate(
      'Region tiles 1,234, result tile entries 72\nExtract transferred 6.2 MB (overfetch 0.2) for an archive size of 5.3 MB'
    ),
    { tiles: 1234, bytes: 5300000 }
  )
  assert.throws(() => parseCountryEstimate('directory unavailable'))
  assert.throws(() =>
    parseCountryEstimate('Region tiles 0, result tile entries 0\narchive size of 0 B')
  )
})

test('installs a complete map under the HTTP download lock, then exposes it in the map style', async ({
  assert,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'nomad-install-map-'))
  let writes = 0
  const service = new CountryExtractService(
    dir,
    async (args) => {
      await writeFile(args[2], fixture)
      return ''
    },
    async (plan, file, bytes) => {
      assert.equal(bytes, fixture.length)
      assert.deepEqual(await readFile(file), fixture)
      assert.equal(plan.version, '2026-11-28')
      writes++
    }
  )
  try {
    const plan = await service.plan(selection, buildKey)
    const file = join(dir, plan.filename)
    const lock = await acquireDownloadLock(file, new AbortController())
    try {
      await assert.rejects(() => service.install(plan, new AbortController().signal), /lock/i)
      assert.equal(writes, 0)
    } finally {
      await lock.release()
    }
    const result = await service.install(plan, new AbortController().signal)
    assert.equal(result.filename, plan.filename)
    assert.equal(writes, 1)
    const map = new MapService()
    ;(map as any).baseDirPath = dir
    const { files } = await map.listRegions()
    const sources = (map as any).generateSourcesArray('localhost:8080', files, true)
    assert.deepEqual(Object.keys(sources[0]), ['world'])
    assert.include(sources[1][plan.resourceId].url, plan.filename)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('registers the verified map and removes only the previous matching edition', async ({
  assert,
}) => {
  const dir = await mkdtemp(join(tmpdir(), 'nomad-map-record-'))
  const query = InstalledResource.query
  const update = InstalledResource.updateOrCreate
  let row: any
  let fail = false
  ;(InstalledResource as any).query = () => ({ where: () => ({ first: async () => row }) })
  ;(InstalledResource as any).updateOrCreate = async (id: object, fields: object) => {
    if (fail) throw new Error('database offline')
    row = { ...id, ...fields }
  }
  try {
    const service = new CountryExtractService(dir, async (args) => {
      await writeFile(args[2], fixture)
      return ''
    })
    const latest = await service.plan(selection, buildKey)
    const older = await service.plan(selection, '20261127.pmtiles')
    await service.install(older, new AbortController().signal)
    assert.equal(row.file_path, join(dir, older.filename))
    await service.install(latest, new AbortController().signal)
    assert.deepEqual(
      [row.resource_id, row.version, row.file_size_bytes],
      [latest.resourceId, latest.version, fixture.length]
    )
    assert.equal(row.url, 'https://build.protomaps.com/20261128.pmtiles')
    await assert.rejects(() => readFile(join(dir, older.filename)), /ENOENT/)
    const skipped = await service.install(older, new AbortController().signal)
    assert.equal(skipped.filename, latest.filename)
    assert.equal(row.version, latest.version)
    const path = join(dir, latest.filename)
    await writeFile(path, 'installed bytes')
    await writeFile(path + '.previous', 'a stale backup from a crashed attempt')
    fail = true
    await assert.rejects(
      () => service.install(latest, new AbortController().signal),
      /database offline/
    )
    assert.equal(await readFile(path, 'utf8'), 'installed bytes')
    // If neither process left a public archive, recover its rollback link before retrying.
    await rm(path)
    await writeFile(path + '.previous', 'recover this map')
    await assert.rejects(
      () => service.install(latest, new AbortController().signal),
      /database offline/
    )
    assert.equal(await readFile(path, 'utf8'), 'recover this map')
    const absent = await service.plan(selection, '20261129.pmtiles')
    await assert.rejects(
      () => service.install(absent, new AbortController().signal),
      /database offline/
    )
    await assert.rejects(() => readFile(join(dir, absent.filename)), /ENOENT/)
  } finally {
    InstalledResource.query = query
    InstalledResource.updateOrCreate = update
    await rm(dir, { recursive: true, force: true })
  }
})

test('overlapping selection dispatches reuse a job and a failed extraction can be retried', async ({
  assert,
}) => {
  const queues = QueueService.getInstance()
  const original = queues.getQueue
  const previousEval = queueConfig.connection.eval
  queueConfig.connection.eval = (async () => 'stopped') as any
  let adds = 0
  let retries = 0
  let state = ''
  let savedId = ''
  let data: any
  const job = {
    getState: async () => state,
    retry: async () => {
      retries++
      state = 'waiting'
    },
  }
  queues.getQueue = ((name: string) => {
    assert.equal(name, RunExtractPmtilesJob.queue)
    return {
      toKey: (id: string) => 'bull:pmtiles-extract:' + id,
      getJob: async (id: string) => (id === savedId ? job : undefined),
      add: async (_name: string, payload: unknown, opts: { jobId: string }) => {
        savedId = opts.jobId
        adds++
        data = payload
        state = 'waiting'
      },
    }
  }) as any
  try {
    const service = new CountryExtractService()
    const first = await service.plan({ ...selection, countries: ['US', 'CA'] }, buildKey)
    const second = await service.plan({ ...selection, countries: ['ca', 'US', 'CA'] }, buildKey)
    assert.equal(
      await RunExtractPmtilesJob.dispatch(first),
      await RunExtractPmtilesJob.dispatch(second)
    )
    assert.equal(adds, 1)
    assert.deepEqual(Object.keys(data).sort(), [
      'buildKey',
      'countries',
      'estimatedBytes',
      'filename',
      'maxzoom',
    ])
    state = 'failed'
    assert.equal(await RunExtractPmtilesJob.dispatch(second), savedId)
    assert.equal(retries, 1)
  } finally {
    queues.getQueue = original
    queueConfig.connection.eval = previousEval
  }
})

test('lists extracts with the same active and terminal states as other downloads', async ({
  assert,
}) => {
  const data = { filename: 'extract-ca-z9_2026-11-28.pmtiles' }
  const jobs = [
    { data, id: 'extract-active', progress: 52, failedReason: 'old attempt' },
    {
      data,
      id: 'extract-failed',
      progress: 7,
      finishedOn: 5,
      failedReason: 'Download cancelled: by user',
    },
  ]
  const downloads = new DownloadService({
    getQueue: (name: string) => ({
      getJobs: async () => (name === RunExtractPmtilesJob.queue ? jobs : []),
    }),
  } as any)
  const rows = await downloads.listDownloadJobs('map')
  assert.deepEqual(
    rows.map((r) => [r.jobId, r.status, r.failedReason]),
    [
      ['extract-active', 'active', undefined],
      ['extract-failed', 'failed', 'Download cancelled.'],
    ]
  )
  assert.deepEqual(await downloads.listDownloadJobs('zim'), [])
})

if (process.env.NOMAD_TEST_PMTILES) {
  test('estimates and extracts the fixture with the native PMTiles binary', async ({ assert }) => {
    const dir = await mkdtemp(join(tmpdir(), 'nomad-native-map-'))
    const source = join(dir, 'tiny.pmtiles')
    try {
      await writeFile(source, fixture)
      // Only replace the remote input in this fixture; use production flags, real
      // country geometry, and the same child-process and atomic-publication code.
      const service = new CountryExtractService(
        dir,
        (args, signal) => {
          assert.equal(args[1], 'https://build.protomaps.com/20261128.pmtiles')
          return runCountryPmtiles(
            [args[0], source, ...args.slice(2)],
            signal,
            process.env.NOMAD_TEST_PMTILES
          )
        },
        async () => {}
      )
      const estimate = await service.estimate(selection, buildKey)
      assert.isAbove(estimate.tiles, 0)
      assert.isAbove(estimate.bytes, 0)
      const plan = await service.plan(selection, buildKey)
      const result = await service.install(plan, new AbortController().signal)
      const bytes = await readFile(join(dir, result.filename))
      assert.equal(bytes.toString('ascii', 0, 7), 'PMTiles')
      assert.isAbove(bytes.length, 127)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

test('deleting a country map cannot race its file and database publication', async ({ assert }) => {
  const root = await mkdtemp(join(tmpdir(), 'nomad-map-delete-'))
  const directory = join(root, 'pmtiles')
  const query = InstalledResource.query
  const update = InstalledResource.updateOrCreate
  let row: any
  let published!: () => void
  let release!: () => void
  const atWrite = new Promise<void>((resolve) => {
    published = resolve
  })
  const resume = new Promise<void>((resolve) => {
    release = resolve
  })
  ;(InstalledResource as any).query = () => {
    const chain = {
      where: () => chain,
      first: async () => row,
      delete: async () => {
        row = undefined
      },
    }
    return chain
  }
  ;(InstalledResource as any).updateOrCreate = async (id: object, fields: object) => {
    published()
    await resume
    row = { ...id, ...fields }
  }
  let pending: Promise<unknown> | undefined
  try {
    const extract = new CountryExtractService(directory, async (args) => {
      await writeFile(args[2], fixture)
      return ''
    })
    const plan = await extract.plan(selection, buildKey)
    const maps = new MapService()
    ;(maps as any).baseDirPath = root
    pending = extract.install(plan, new AbortController().signal)
    await atWrite
    await assert.rejects(() => maps.delete(plan.filename), 'Lock file is already being held')
    const stagedFile = await stat(join(directory, plan.filename))
    assert.equal(stagedFile.size, fixture.length)
    release()
    await pending
    const publishedFile = await stat(row.file_path)
    assert.equal(publishedFile.size, fixture.length)
    await maps.delete(plan.filename)
    assert.isUndefined(row)
    await assert.rejects(() => stat(join(directory, plan.filename)), /ENOENT/)
  } finally {
    release()
    await pending
    InstalledResource.query = query
    InstalledResource.updateOrCreate = update
    await rm(root, { recursive: true, force: true })
  }
})

test.group('map filesystem reconciliation', (group) => {
  const dbName = 'map_reconcile_test'
  const mapDirectory = () => join(process.cwd(), 'storage/maps/pmtiles')
  const countryRow = () => InstalledResource.query().where('resource_id', 'extract-us-z2').first()
  const installer = () =>
    new CountryExtractService(mapDirectory(), async (args) => {
      await writeFile(args[2], fixture)
      return ''
    })
  const signal = new AbortController().signal

  group.each.setup(async () => {
    const cwd = process.cwd()
    const primary = db.primaryConnectionName
    const directory = await mkdtemp(join(tmpdir(), 'nomad-map-reconcile-'))
    db.manager.add(dbName, {
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    })
    db.primaryConnectionName = dbName
    async function cleanup() {
      process.chdir(cwd)
      db.primaryConnectionName = primary
      await db.manager.close(dbName, true)
      await rm(directory, { recursive: true, force: true })
    }
    try {
      for (const Migration of [Installed, Updates, Manifests, Wikipedia]) {
        await new Migration(db.connection(), Migration.name).execUp()
      }
      process.chdir(directory)
      await mkdir(mapDirectory(), { recursive: true })
    } catch (error) {
      await cleanup()
      throw error
    }
    return cleanup
  })

  // The manifest lookup runs after directory enumeration. Pause there to interleave
  // a real install or deletion with the scan, independently of scheduler timing.
  async function duringScan(action: () => Promise<void>) {
    const service = new CollectionManifestService()
    const scanned = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    service.getCachedSpec = async () => {
      scanned.resolve()
      await resume.promise
      return null
    }
    const boot = service.reconcileFromFilesystem()
    try {
      await scanned.promise
      await action()
    } finally {
      resume.resolve()
      await boot
    }
    return boot
  }

  test('keeps a country installed after directory enumeration', async ({ assert }) => {
    const service = installer()
    const plan = await service.plan(selection, buildKey)
    await duringScan(async () => {
      await service.install(plan, signal)
      const installed = await countryRow()
      assert.equal(installed?.version, plan.version)
    })
    const row = await countryRow()
    assert.equal(row?.file_path, join(mapDirectory(), plan.filename))
    assert.equal(row?.file_size_bytes, fixture.length)
    assert.deepEqual(await readFile(row!.file_path), fixture)
  })

  for (const edition of ['same', 'newer'] as const) {
    test(`preserves the ${edition} edition installed while a missing row awaits cleanup`, async ({
      assert,
    }) => {
      const service = installer()
      const old = await service.plan(selection, '20261127.pmtiles')
      await service.install(old, signal)
      const before = (await countryRow())!
      await rm(before.file_path)
      const next = edition === 'same' ? old : await service.plan(selection, buildKey)
      await duringScan(async () => {
        await service.install(next, signal)
      })
      const after = await countryRow()
      assert.equal(after?.id, before.id)
      assert.equal(after?.version, next.version)
      assert.deepEqual(await readFile(after!.file_path), fixture)
    })
  }

  test('limits cleanup to the original row even when its replacement uses the same path and version', async ({
    assert,
  }) => {
    const service = installer()
    const plan = await service.plan(selection, buildKey)
    await service.install(plan, signal)
    const original = (await countryRow())!
    await rm(original.file_path)
    await duringScan(async () => {
      await original.delete()
      await service.install(plan, signal)
      await rm(original.file_path)
    })
    const replacement = await countryRow()
    assert.exists(replacement)
    assert.notEqual(replacement!.id, original.id)
    assert.equal(replacement!.version, original.version)
    assert.equal(replacement!.file_path, original.file_path)
    await new CollectionManifestService().reconcileFromFilesystem()
    assert.isNull(await countryRow())
  })

  test('keeps a newer installed edition when the scanned older file remains on disk', async ({
    assert,
  }) => {
    const service = installer()
    const old = await service.plan(selection, '20261127.pmtiles')
    const next = await service.plan(selection, buildKey)
    await service.install(old, signal)
    const oldPath = join(mapDirectory(), old.filename)
    await duringScan(async () => {
      await service.install(next, signal)
      // Leave the same pair of archives as an install whose old-file prune failed.
      await writeFile(oldPath, fixture)
    })
    const after = await countryRow()
    assert.equal(after?.version, next.version)
    assert.equal(after?.file_path, join(mapDirectory(), next.filename))
    assert.deepEqual(await readFile(after!.file_path), fixture)
    assert.deepEqual(await readFile(oldPath), fixture)
  })

  test('does not recreate a map removed by the delete service after enumeration', async ({
    assert,
  }) => {
    const service = installer()
    const plan = await service.plan(selection, buildKey)
    await service.install(plan, signal)
    const counts = await duringScan(() => new MapService().delete(plan.filename))
    assert.isNull(await countryRow())
    assert.equal(counts.map, 0)
    await assert.rejects(() => stat(join(mapDirectory(), plan.filename)), /ENOENT/)
  })

  for (const kind of ['selection', 'destination'] as const) {
    test(`skips publication and cleanup while the ${kind} lock is held`, async ({ assert }) => {
      const service = installer()
      const manifest = new CollectionManifestService()
      const plan = await service.plan(selection, buildKey)
      await service.install(plan, signal)
      const before = (await countryRow())!
      const lockedPath =
        kind === 'selection' ? join(mapDirectory(), plan.resourceId) : before.file_path
      await writeFile(join(mapDirectory(), 'alaska_2025-12.pmtiles'), fixture)
      const held = await acquireDownloadLock(lockedPath, new AbortController())
      try {
        const counts = await manifest.reconcileFromFilesystem()
        const visible = await countryRow()
        assert.equal(counts.map, 1)
        assert.equal(visible?.installed_at.toMillis(), before.installed_at.toMillis())
        await rm(before.file_path)
        await manifest.reconcileFromFilesystem()
        const pending = await countryRow()
        assert.equal(pending?.id, before.id)
        const alaska = await InstalledResource.findByOrFail('resource_id', 'alaska')
        assert.equal(alaska.file_size_bytes, fixture.length)
      } finally {
        await held.release()
      }
      await manifest.reconcileFromFilesystem()
      assert.isNull(await countryRow())
    })
  }

  test('recovers an older surviving archive when the tracked edition has disappeared', async ({
    assert,
  }) => {
    const service = installer()
    const old = await service.plan(selection, '20261127.pmtiles')
    const next = await service.plan(selection, buildKey)
    await service.install(next, signal)
    const before = (await countryRow())!
    await rm(before.file_path)
    await writeFile(join(mapDirectory(), old.filename), fixture)
    await mkdir(join(mapDirectory(), 'hawaii_2025-12.pmtiles'))
    const counts = await new CollectionManifestService().reconcileFromFilesystem()
    assert.equal(counts.map, 1)
    const after = await countryRow()
    assert.equal(after?.id, before.id)
    assert.equal(after?.version, old.version)
    assert.equal(after?.file_size_bytes, fixture.length)
    assert.isNull(await InstalledResource.findBy('resource_id', 'hawaii'))
  })
})
