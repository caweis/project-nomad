import { test } from '@japa/runner'
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CountriesService } from '#services/countries_service'
import { CountryExtractService } from '#services/country_extract_service'

const request = { countries: ['US'], maxzoom: 3 }
const buildKey = '20261128.pmtiles'

test.group('country maps', () => {
  test('packages unique countries and six selectable groups with mainland geometries', async ({
    assert,
  }) => {
    const service = CountriesService.getInstance()
    const list = await service.list()
    const groups = await service.listGroups()
    assert.equal(new Set(list.map((c) => c.code)).size, list.length)
    assert.lengthOf(groups, 6)
    assert.deepEqual(await service.resolveCodes(['us', 'ca', 'US']), ['CA', 'US'])
    assert.isTrue(groups.find((g) => g.id === 'north-america')!.countries.includes('CA'))
    const path = await service.withRegionFile(['AU', 'TW'], async (file) => {
      const features = JSON.parse(await readFile(file, 'utf8')).features
      assert.deepEqual(
        features.map((f: any) => f.properties.iso),
        ['AU', 'TW']
      )
      assert.match(features[0].properties.name, /Australia/)
      return file
    })
    await assert.rejects(() => readFile(path), /ENOENT/)
  })

  test('rejects unknown or empty selections, invalid zooms and untrusted build keys', async ({
    assert,
  }) => {
    const service = new CountryExtractService()
    for (const countries of [[], ['ZZ'], ['../US'], [42]]) {
      await assert.rejects(() => service.plan({ ...request, countries } as any, buildKey))
    }
    for (const maxzoom of [Number.NaN, Infinity, 1.1, -1, 16]) {
      await assert.rejects(() => service.plan({ ...request, maxzoom }, buildKey))
    }
    await assert.rejects(() => service.plan(request, '../20261128.pmtiles'))
    const { filename } = await service.plan(request, buildKey)
    assert.equal(filename, 'extract-us-z3_2026-11-28.pmtiles')
  })

  test('reaps the estimate and removes its polygon after cancellation', async ({ assert }) => {
    const abort = new AbortController()
    let polygon = ''
    const run = async (args: string[], signal: AbortSignal) => {
      polygon = args.find((arg) => arg.startsWith('--region='))!.slice(9)
      abort.abort()
      signal.throwIfAborted()
      return ''
    }
    const service = new CountryExtractService(undefined, run)
    await assert.rejects(() => service.estimate(request, buildKey, abort.signal), /cancel/i)
    assert.isNotEmpty(polygon)
    await assert.rejects(() => readFile(polygon), /ENOENT/)
  })

  test('failed and cancelled extracts keep the installed map and remove partial files', async ({
    assert,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'nomad-country-'))
    try {
      for (const cancel of [false, true]) {
        const abort = new AbortController()
        const service = new CountryExtractService(dir, async (args, signal) => {
          await writeFile(args[2], 'partial')
          if (cancel) abort.abort('user-cancel')
          signal.throwIfAborted()
          throw new Error('extract failed')
        })
        const plan = await service.plan(request, buildKey)
        const file = join(dir, plan.filename)
        await writeFile(file, 'previous map')
        await assert.rejects(() => service.install(plan, abort.signal))
        assert.equal(await readFile(file, 'utf8'), 'previous map')
        assert.deepEqual(await readdir(dir), [plan.filename])
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
