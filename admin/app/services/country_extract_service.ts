import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import axios from 'axios'
import { DateTime } from 'luxon'
import logger from '@adonisjs/core/services/logger'
import InstalledResource from '#models/installed_resource'
import { CountriesService, InvalidCountrySelection } from '#services/countries_service'
import { acquireDownloadLock, requireFreeSpace } from '../utils/downloads.js'
import {
  EXTRACT_DEFAULT_MAX_ZOOM,
  EXTRACT_MIN_ZOOM,
  EXTRACT_MAX_ZOOM,
} from '../../constants/map_regions.js'
import {
  latestProtomapsBuild,
  PMTILES_BINARY_PATH,
  PROTOMAPS_BUILDS_METADATA_URL,
  PROTOMAPS_BUILD_BASE_URL,
} from '../../constants/world_basemap.js'
import type { MapExtractRequest, MapExtractPreflight } from '../../types/maps.js'

export class MapEstimateTimeout extends Error {}
export class MapEstimateCancelled extends Error {}

export interface CountryExtractPlan {
  countries: string[]
  maxzoom: number
  buildKey: string
  filename: string
  resourceId: string
  version: string
}

const ESTIMATE_TIMEOUT_MS = 10 * 60_000

// Wait for close after terminating the process. Its staging file remains owned
// until then, even when a browser disconnects or Redis requests cancellation.
export function runCountryPmtiles(
  args: string[],
  signal: AbortSignal,
  binary = PMTILES_BINARY_PATH
): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let tail = ''
    let failure: Error | undefined
    let forceKill: NodeJS.Timeout | undefined
    const capture = (chunk: Buffer) => {
      tail = (tail + chunk.toString()).slice(-65536)
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.on('error', (error) => {
      failure = error
    })
    const cancel = () => {
      child.kill('SIGTERM')
      forceKill = setTimeout(() => child.kill('SIGKILL'), 3000)
      forceKill.unref()
    }
    signal.addEventListener('abort', cancel, { once: true })
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel)
      clearTimeout(forceKill)
      if (signal.aborted) reject(signal.reason)
      else if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`PMTiles extraction failed (exit ${code}).`))
      else resolve(tail)
    })
  })
}

export function parseCountryEstimate(output: string) {
  // go-pmtiles reports "Region tiles N, result tile entries M" and a final
  // "archive size of ..." in decimal units. Byte totals exclude the header.
  const count = output.match(/Region tiles ([\d,]+)/i)
  const size = output.match(/archive size of ([\d,.]+)\s*(TB|GB|MB|KB|B)\b/i)
  const units: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }
  const tiles = count && Number(count[1].replace(/,/g, ''))
  const bytes = size && Math.round(Number(size[1].replace(/,/g, '')) * units[size[2].toUpperCase()])
  if (!Number.isSafeInteger(tiles) || !Number.isSafeInteger(bytes)) {
    throw new Error('Could not read the tile count and size from PMTiles.')
  }
  if (!tiles || !bytes) throw new Error('This selection contains no map tiles.')
  return { tiles, bytes }
}

async function archiveSize(file: string) {
  const handle = await open(file, 'r')
  try {
    const header = Buffer.alloc(127)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    const { size } = await handle.stat()
    if (
      bytesRead !== header.length ||
      header.toString('ascii', 0, 7) !== 'PMTiles' ||
      header[7] !== 3 ||
      header.readBigUInt64LE(72) === 0n ||
      header.readBigUInt64LE(64) === 0n ||
      header.readBigUInt64LE(56) + header.readBigUInt64LE(64) > BigInt(size)
    ) {
      throw new Error('PMTiles produced an empty or incomplete map.')
    }
    return size
  } finally {
    await handle.close()
  }
}

async function recordInstall(plan: CountryExtractPlan, filepath: string, size: number) {
  const identity = { resource_type: 'map' as const, resource_id: plan.resourceId }
  const existing = await InstalledResource.query().where(identity).first()
  // Another edition can finish first. The per-region lock serializes workers.
  if (existing && existing.version > plan.version && /^\d{4}-\d{2}-\d{2}$/.test(existing.version)) {
    const newer = join(dirname(filepath), `${plan.resourceId}_${existing.version}.pmtiles`)
    const newerFile =
      newer === existing.file_path &&
      (await stat(newer).catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return null
      }))
    if (newerFile) {
      await rm(filepath)
      return { filename: basename(newer), size: newerFile.size }
    }
  }
  await InstalledResource.updateOrCreate(identity, {
    version: plan.version,
    url: `${PROTOMAPS_BUILD_BASE_URL}/${plan.buildKey}`,
    file_path: filepath,
    file_size_bytes: size,
    installed_at: DateTime.now(),
  })
  if (existing && existing.version < plan.version && /^\d{4}-\d{2}-\d{2}$/.test(existing.version)) {
    const previous = join(dirname(filepath), `${plan.resourceId}_${existing.version}.pmtiles`)
    if (previous === existing.file_path) {
      // The new archive and row are durable. A later scan can still serve the
      // newest edition if the filesystem temporarily prevents pruning the old one.
      await rm(previous, { force: true }).catch(() =>
        logger.warn('Could not prune the previous country map.')
      )
    }
  }
}

export class CountryExtractService {
  constructor(
    private readonly directory = join(process.cwd(), 'storage/maps/pmtiles'),
    private readonly run = runCountryPmtiles,
    private readonly record: (
      plan: CountryExtractPlan,
      path: string,
      size: number
    ) => Promise<{ filename: string; size: number } | void> = recordInstall
  ) {}

  async latestBuild(signal?: AbortSignal) {
    const { data } = await axios.get(PROTOMAPS_BUILDS_METADATA_URL, {
      timeout: 15_000,
      maxRedirects: 0,
      signal,
    })
    return latestProtomapsBuild(data).key
  }

  async plan(selection: MapExtractRequest, buildKey: string): Promise<CountryExtractPlan> {
    if (typeof buildKey !== 'string' || !/^\d{8}\.pmtiles$/.test(buildKey))
      throw new Error('Invalid Protomaps build key.')
    const maxzoom = selection.maxzoom === undefined ? EXTRACT_DEFAULT_MAX_ZOOM : selection.maxzoom
    if (!Number.isInteger(maxzoom) || maxzoom < EXTRACT_MIN_ZOOM || maxzoom > EXTRACT_MAX_ZOOM) {
      throw new InvalidCountrySelection(
        `Max zoom must be an integer from ${EXTRACT_MIN_ZOOM} to ${EXTRACT_MAX_ZOOM}.`
      )
    }
    const service = CountriesService.getInstance()
    const countries = await service.resolveCodes(selection.countries)
    const key = countries.join(',')
    const groups = await service.listGroups()
    const group = groups.find((g) => g.countries.join(',') === key)
    const slug =
      group?.id ??
      (countries.length === 1
        ? countries[0].toLowerCase()
        : `custom-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`)
    const version = `${buildKey.slice(0, 4)}-${buildKey.slice(4, 6)}-${buildKey.slice(6, 8)}`
    const resourceId = `extract-${slug}-z${maxzoom}`
    return {
      countries,
      maxzoom,
      buildKey,
      version,
      resourceId,
      filename: `${resourceId}_${version}.pmtiles`,
    }
  }

  async estimate(
    selection: MapExtractRequest,
    buildKey: string,
    signal?: AbortSignal
  ): Promise<MapExtractPreflight> {
    const timeout = AbortSignal.timeout(ESTIMATE_TIMEOUT_MS)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      stop.throwIfAborted()
      const plan = await this.plan(selection, buildKey)
      const url = `${PROTOMAPS_BUILD_BASE_URL}/${plan.buildKey}`
      return await CountriesService.getInstance().withRegionFile(plan.countries, async (region) => {
        stop.throwIfAborted()
        const output = join(dirname(region), 'estimate.pmtiles')
        const data = await this.run(
          ['extract', url, output, `--region=${region}`, `--maxzoom=${plan.maxzoom}`, '--dry-run'],
          stop
        )
        return { ...parseCountryEstimate(data), source: { url, key: buildKey, date: plan.version } }
      })
    } catch (error) {
      if (signal?.aborted) throw new MapEstimateCancelled('Size estimate cancelled.')
      if (timeout.aborted)
        throw new MapEstimateTimeout(
          'The estimate took longer than 10 minutes. Try fewer countries or a lower zoom.'
        )
      throw error
    }
  }

  async install(
    plan: CountryExtractPlan,
    signal: AbortSignal,
    beforePublish = async () => {},
    progress?: (size: number) => Promise<void>,
    estimatedBytes = 0
  ) {
    signal.throwIfAborted()
    await mkdir(this.directory, { recursive: true })
    const filepath = join(this.directory, plan.filename)
    const previous = filepath + '.previous'
    const prefix = `.${plan.filename}.`
    const partial = join(this.directory, `${prefix}${randomUUID()}.partial`)
    const ownership = new AbortController()
    const stop = AbortSignal.any([signal, ownership.signal])
    // Coordinate editions by selection and zoom, and remote-file downloads by destination.
    const region = await acquireDownloadLock(join(this.directory, plan.resourceId), ownership)
    try {
      const file = await acquireDownloadLock(filepath, ownership)
      try {
        // A crashed worker may have left its rollback link behind. If the
        // public file exists it is the version to protect on this attempt.
        const backup = await lstat(previous).catch((error) => {
          if (error.code !== 'ENOENT') throw error
          return null
        })
        if (backup) {
          const current = await lstat(filepath).catch((error) => {
            if (error.code !== 'ENOENT') throw error
            return null
          })
          if (current) await rm(previous)
          else await rename(previous, filepath)
        }
        await requireFreeSpace(this.directory, estimatedBytes)
        // Reclaim this destination's abandoned staging files after a worker restart.
        for (const entry of await readdir(this.directory)) {
          if (
            entry.startsWith(prefix) &&
            /^[a-f0-9-]{36}\.partial$/.test(entry.slice(prefix.length))
          ) {
            await rm(join(this.directory, entry), { force: true })
          }
        }
        await CountriesService.getInstance().withRegionFile(plan.countries, async (boundary) => {
          const args = [
            'extract',
            `${PROTOMAPS_BUILD_BASE_URL}/${plan.buildKey}`,
            partial,
            `--region=${boundary}`,
            `--maxzoom=${plan.maxzoom}`,
            '--download-threads=8',
            '--overfetch=0.2',
            '--quiet',
          ]
          let polling: Promise<void> | undefined
          const timer =
            progress &&
            setInterval(() => {
              if (polling) return
              polling = stat(partial)
                .then(
                  async (s) => {
                    await requireFreeSpace(this.directory, Math.max(0, estimatedBytes - s.size))
                    await progress(s.size)
                  },
                  (error) => {
                    if (error.code !== 'ENOENT') throw error
                  }
                )
                .catch((error) => ownership.abort(error))
                .finally(() => {
                  polling = undefined
                })
            }, 2000)
          try {
            await this.run(args, stop)
          } finally {
            clearInterval(timer)
            await polling
          }
        })
        const size = await archiveSize(partial)
        await beforePublish()
        stop.throwIfAborted()
        // Capture the old inode without briefly removing the served path or
        // copying a multi-GB archive. Restore it if database registration fails.
        await link(filepath, previous).catch((error) => {
          if (error.code !== 'ENOENT') throw error
        })
        stop.throwIfAborted()
        await rename(partial, filepath)
        let result
        try {
          result = await this.record(plan, filepath, size)
        } catch (error) {
          await rename(previous, filepath).catch(async (restoreError) => {
            if (restoreError.code !== 'ENOENT') throw restoreError
            await rm(filepath, { force: true })
          })
          throw error
        }
        await rm(previous, { force: true }).catch(() =>
          logger.warn('Could not prune a previous country map inode.')
        )
        return result ?? { filename: basename(filepath), size }
      } finally {
        try {
          await rm(partial, { force: true })
        } finally {
          await file.release()
        }
      }
    } finally {
      await region.release()
    }
  }
}
