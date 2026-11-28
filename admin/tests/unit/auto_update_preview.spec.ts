import { test } from '@japa/runner'
import { DateTime } from 'luxon'
import { mock } from 'node:test'
import db from '@adonisjs/lucid/services/db'
import ace from '@adonisjs/core/services/ace'
import axios from 'axios'
import { SystemService } from '#services/system_service'
import { DockerService } from '#services/docker_service'
import { ContainerRegistryService } from '#services/container_registry_service'
import { CollectionManifestService } from '#services/collection_manifest_service'
import { CollectionUpdateService } from '#services/collection_update_service'
import { QueueService } from '#services/queue_service'
import InstalledResource from '#models/installed_resource'
import CollectionManifest from '#models/collection_manifest'
import Service from '#models/service'
import KV from '../../database/migrations/1769400000002_create_kv_store_table.js'
import Resources from '../../database/migrations/1770849119787_create_create_installed_resources_table.js'
import Manifest from '../../database/migrations/1770849108030_create_create_collection_manifests_table.js'
import Offers from '../../database/migrations/1778700000007_add_content_auto_update_fields_to_installed_resources.js'
import Services from '../../database/migrations/1751086751801_create_services_table.js'
import Images from '../../database/migrations/1771000000001_add_update_fields_to_services.js'
import Preferences from '../../database/migrations/1772000000003_add_app_auto_update_fields_to_services.js'
import KVStore from '#models/kv_store'
import { AutoUpdateService } from '#services/auto_update_service'
import { AppAutoUpdateService } from '#services/app_auto_update_service'
import { ContentAutoUpdateService } from '#services/content_auto_update_service'

const now = DateTime.fromISO('2026-06-03T03:00:00')

async function snapshot() {
  const tables = ['kv_store', 'services', 'installed_resources', 'collection_manifests']
  return JSON.stringify(await Promise.all(tables.map((table) => db.from(table).select('*'))))
}

async function resource(id: string, size: number, version: string | null = '2') {
  return InstalledResource.create({
    resource_id: id,
    resource_type: 'zim',
    version: '1',
    url: 'https://example.org/file.zim',
    file_path: '/storage/zim/' + id + '.zim',
    installed_at: now.minus({ days: 5 }),
    available_update_version: version,
    available_update_size_bytes: size,
    available_update_first_seen_at: version ? now.minus({ days: 3 }) : null,
  })
}

test.group('automatic update previews', (group) => {
  group.each.setup(async () => {
    const original = db.primaryConnectionName
    const name = 'auto_update_preview_test'
    db.manager.add(name, {
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    })
    db.primaryConnectionName = name
    const cleanup = async () => {
      mock.restoreAll()
      db.primaryConnectionName = original
      await db.manager.close(name, true)
    }
    try {
      for (const Migration of [KV, Resources, Manifest, Offers, Services, Images, Preferences]) {
        await new Migration(db.connection(), Migration.name).execUp()
      }
      return cleanup
    } catch (error) {
      await cleanup()
      throw error
    }
  })

  test('disabled previews leave all three scheduler histories untouched', async ({ assert }) => {
    mock.method(KVStore, 'getValue', async () => false)
    const write = mock.method(KVStore, 'setValue', async () => {
      throw new Error('unexpected write')
    })
    for (const service of [
      new AutoUpdateService(),
      new AppAutoUpdateService(),
      new ContentAutoUpdateService(),
    ]) {
      const result = await service.dryRun(now)
      assert.equal(result.status, 'disabled')
    }
    assert.equal(write.mock.callCount(), 0)
  })

  test('core uses the fresh release without changing cache, cool-off, history, or the host bridge', async ({
    assert,
  }) => {
    await KVStore.setValue('autoUpdate.enabled', true)
    await KVStore.setValue('autoUpdate.cooloffHours', '48')
    await KVStore.setValue('system.latestVersion', 'previous-cache')
    let offered = '1.2.0'
    mock.method(SystemService, 'getAppVersion', () => '1.1.0')
    mock.method(axios, 'get', async () => ({ data: { tag_name: offered } }))
    const svc = new AutoUpdateService()
    const dispatch = mock.method(svc as any, 'dispatchHostUpgrade', async () => {})
    const before = await snapshot()
    const fresh = await svc.dryRun(now)
    assert.equal(fresh.status, 'cool-off')
    assert.equal(await snapshot(), before)
    await KVStore.setValue('autoUpdate.firstSeenVersion', offered)
    await KVStore.setValue('autoUpdate.firstSeenAt', now.minus({ days: 3 }).toISO()!)
    const known = await snapshot()
    const eligible = await svc.dryRun(now)
    assert.equal(eligible.status, 'eligible')
    offered = '1.1.0'
    const current = await svc.dryRun(now)
    assert.equal(current.status, 'up-to-date')
    assert.equal(await snapshot(), known)
    assert.equal(dispatch.mock.callCount(), 0)

    offered = '1.2.0'
    const scheduled = await svc.run(now)
    assert.equal(scheduled.status, 'dispatched')
    assert.equal(dispatch.mock.callCount(), 1)
    assert.equal(await KVStore.getValue('system.latestVersion'), offered)
    assert.equal(await KVStore.getValue('autoUpdate.lastResult'), 'dispatched')
  })

  test('apps apply saved consent, disk headroom, cool-off, and the native Ollama guard without touching Docker', async ({
    assert,
  }) => {
    await KVStore.setValue('appAutoUpdate.enabled', true)
    await KVStore.setValue('autoUpdate.cooloffHours', '48')
    for (const [name, optIn, version] of [
      ['reader', true, '1.2.0'],
      ['optional', false, '1.2.0'],
      ['major', true, '2.0.0'],
      ['large', true, '1.2.0'],
      ['nomad_ollama', true, '1.2.0'],
    ] as const) {
      await Service.create({
        service_name: name,
        container_image: name + ':1.1.0',
        installed: true,
        auto_update_enabled: optIn,
        available_update_version: version,
        available_update_first_seen_at: now.minus({ days: 3 }),
      })
    }
    const svc = new AppAutoUpdateService()
    mock.method((svc as any).dockerService.docker, 'info', async () => ({
      Architecture: 'aarch64',
    }))
    mock.method(DockerService, 'isNativeOllama', () => true)
    mock.method(
      ContainerRegistryService.prototype,
      'getImageDownloadSize',
      async (parsed: { fullName: string }) => (parsed.fullName.endsWith('large') ? 1000 : 10)
    )
    mock.method(SystemService.prototype, 'getFilesystemSizes', async () => [
      { mount: '/', available: 100 },
    ])
    const diagnostic = mock.method(SystemService.prototype, 'getSystemInfo', async () => {
      throw new Error('full diagnostics must not run')
    })
    const dockerUpdate = mock.method(DockerService.prototype, 'updateContainer', async () => {
      throw new Error('unexpected update')
    })
    const before = await snapshot()
    const result = await svc.dryRun(now)
    assert.equal(result.status, 'eligible')
    assert.deepEqual(
      result.items.filter((item) => item.eligible).map((item) => item.target),
      ['reader']
    )
    assert.include(
      result.items.find((item) => item.target === 'optional')?.reason,
      'off for this app'
    )
    assert.include(
      result.items.find((item) => item.target === 'large')?.reason,
      'Insufficient disk'
    )
    assert.include(result.items.find((item) => item.target === 'nomad_ollama')?.reason, 'natively')
    assert.include(result.items.find((item) => item.target === 'major')?.reason, 'major-version')
    assert.equal(await snapshot(), before)
    assert.equal(dockerUpdate.mock.callCount(), 0)
    assert.equal(diagnostic.mock.callCount(), 0)

    diagnostic.mock.restore()
    dockerUpdate.mock.restore()
    mock.method(SystemService.prototype, 'getSystemInfo', async () => ({
      fsSize: [{ mount: '/', available: 100 }],
    }))
    const update = mock.method(
      DockerService.prototype,
      'updateContainer',
      async (target: string) => {
        const reason = DockerService.nativeUpdateBlocker(target)
        return reason
          ? { success: false, message: reason }
          : { success: true, message: 'fixture applied' }
      }
    )
    const applied = await svc.run(now)
    assert.deepEqual(applied.applied, ['reader'])
    assert.equal(update.mock.callCount(), 2)
    assert.equal(await KVStore.getValue('appAutoUpdate.lastResult'), 'applied')
  })

  test('content checks the cached catalog, projects fresh anchors and byte reservations, and preserves every stored value', async ({
    assert,
  }) => {
    await KVStore.setValue('contentAutoUpdate.enabled', true)
    await KVStore.setValue('contentAutoUpdate.cooloffHours', '48')
    await KVStore.setValue('contentAutoUpdate.maxBytesPerWindow', '100')
    await KVStore.setValue('contentAutoUpdate.windowResetAt', now.plus({ hours: 2 }).toISO()!)
    await KVStore.setValue('contentAutoUpdate.windowBytesUsed', '10')
    for (const [id, size, version] of [
      ['first', 60, '2'],
      ['second', 40, '2'],
      ['fresh', 5, null],
      ['gone', 3, '2'],
      ['locked', 2, null],
    ] as const) {
      await resource(id, size, version)
    }
    await CollectionManifest.create({
      type: 'zim_categories',
      spec_version: '1',
      fetched_at: now,
      spec_data: {
        categories: [{ tiers: [{ resources: [{ id: 'locked', auth: 'nomad_app_key' }] }] }],
      },
    })
    const check = mock.method(
      axios,
      'post',
      async (_url: string, payload: { resources: { resource_id: string }[] }) => {
        assert.notInclude(
          payload.resources.map((r) => r.resource_id),
          'locked'
        )
        return {
          data: ['first', 'second', 'fresh'].map((id, i) => ({
            resource_id: id,
            resource_type: 'zim',
            installed_version: '1',
            latest_version: '2',
            size_bytes: [60, 40, 5][i],
            download_url: 'https://example.org/' + id + '.zim',
          })),
        }
      }
    )
    const refresh = mock.method(
      CollectionManifestService.prototype,
      'fetchAndCacheSpec',
      async () => {
        throw new Error('unexpected catalog write')
      }
    )
    const apply = mock.method(CollectionUpdateService.prototype, 'applyUpdate', async () => ({
      success: true,
    }))
    const queue = mock.method(QueueService.getInstance(), 'getQueue', () => {
      throw new Error('unexpected queue access')
    })
    const state = await snapshot()
    const svc = new ContentAutoUpdateService()
    for (let i = 0; i < 2; i++) {
      const result = await svc.dryRun(now)
      assert.deepEqual(
        result.items.filter((item) => item.eligible).map((item) => item.target),
        ['Library: first']
      )
      assert.include(
        result.items.find((item) => item.target === 'Library: second')?.reason,
        'data cap'
      )
      assert.include(
        result.items.find((item) => item.target === 'Library: fresh')?.reason,
        'cool-off'
      )
      assert.equal(await snapshot(), state)
    }
    assert.equal(apply.mock.callCount(), 0)
    assert.equal(queue.mock.callCount(), 0)
    assert.equal(refresh.mock.callCount(), 0)
    assert.equal(check.mock.callCount(), 2)

    const scheduled = await svc.run(now)
    assert.deepEqual(scheduled.applied, ['first'])
    assert.equal(apply.mock.callCount(), 1)
    assert.equal(await KVStore.getValue('contentAutoUpdate.windowBytesUsed'), '70')
    const fresh = await InstalledResource.findByOrFail('resource_id', 'fresh')
    const gone = await InstalledResource.findByOrFail('resource_id', 'gone')
    assert.equal(fresh.available_update_version, '2')
    assert.isNull(gone.available_update_version)
  })

  test('overlapping map and ZIM IDs keep separate offers and cool-off state', async ({
    assert,
  }) => {
    await KVStore.setValue('contentAutoUpdate.enabled', true)
    await KVStore.setValue('contentAutoUpdate.cooloffHours', '48')
    await resource('atlas', 60)
    const map = await InstalledResource.create({
      resource_id: 'atlas',
      resource_type: 'map',
      version: '1',
      url: 'https://example.org/atlas.pmtiles',
      file_path: '/storage/maps/atlas.pmtiles',
      installed_at: now.minus({ days: 5 }),
    })
    let includeMap = false
    mock.method(CollectionUpdateService.prototype, 'checkForUpdates', async () => ({
      updates: [
        {
          resource_id: 'atlas',
          resource_type: 'zim' as const,
          installed_version: '1',
          latest_version: '2',
          size_bytes: 60,
          download_url: 'https://example.org/atlas.zim',
        },
        ...(includeMap
          ? [
              {
                resource_id: 'atlas',
                resource_type: 'map' as const,
                installed_version: '1',
                latest_version: '3',
                size_bytes: 90,
                download_url: 'https://example.org/atlas.pmtiles',
              },
            ]
          : []),
      ],
    }))
    const queued: string[] = []
    mock.method(
      CollectionUpdateService.prototype,
      'applyUpdate',
      async (update: { resource_type: string }) => {
        queued.push(update.resource_type)
        return { success: true }
      }
    )
    const svc = new ContentAutoUpdateService()
    const before = await snapshot()
    for (const both of [false, true]) {
      includeMap = both
      const preview = await svc.dryRun(now)
      assert.deepEqual(
        preview.items.filter((item) => item.eligible).map((item) => item.target),
        ['Library: atlas']
      )
      assert.include(
        preview.items.find((item) => item.target === 'Map: atlas')?.reason,
        both ? 'cool-off' : 'no update offered'
      )
      assert.equal(await snapshot(), before)
    }
    includeMap = false
    const onlyLibrary = await svc.run(now)
    assert.deepEqual(onlyLibrary.applied, ['atlas'])
    await map.refresh()
    assert.isNull(map.available_update_version)
    includeMap = true
    const bothTypes = await svc.run(now)
    assert.deepEqual(bothTypes.applied, ['atlas'])
    await map.refresh()
    assert.equal(map.available_update_version, '3')
    assert.equal(map.available_update_size_bytes, 90)
    assert.deepEqual(queued, ['zim', 'zim'])
  })

  test('offline previews leave failed-check history intact', async ({ assert }) => {
    await KVStore.setValue('contentAutoUpdate.enabled', true)
    await KVStore.setValue('contentAutoUpdate.lastError', 'saved failure')
    const state = await snapshot()
    mock.method(CollectionUpdateService.prototype, 'checkForUpdates', async () => ({
      updates: [],
      error: 'external service unavailable',
    }))
    const result = await new ContentAutoUpdateService().dryRun(now)
    assert.equal(result.status, 'check-failed')
    assert.equal(result.detail, 'external service unavailable')
    assert.equal(await snapshot(), state)
  })

  test('all three registered commands accept the clock and reject an invalid clock before reading settings', async ({
    assert,
  }) => {
    const read = mock.method(KVStore, 'getValue', async () => false)
    const before = await snapshot()
    for (const prefix of ['auto-update', 'app-auto-update', 'content-auto-update']) {
      const good = await ace.exec(prefix + ':dry-run', ['--now=2026-06-03T03:00:00'])
      assert.equal(good.exitCode ?? 0, 0)
      const reads = read.mock.callCount()
      const bad = await ace.exec(prefix + ':dry-run', ['--now=tomorrow'])
      assert.equal(bad.exitCode, 1)
      assert.equal(read.mock.callCount(), reads)
    }
    assert.equal(read.mock.callCount(), 3)
    assert.equal(await snapshot(), before)
  })
})
