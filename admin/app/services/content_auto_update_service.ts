import { DateTime } from 'luxon'
import logger from '@adonisjs/core/services/logger'
import KVStore from '#models/kv_store'
import InstalledResource from '#models/installed_resource'
import { CollectionUpdateService } from './collection_update_service.js'
import { isWithinWindow } from '../utils/update_window.js'
import { isCooloffElapsed } from '../utils/auto_update_cooloff.js'
import { isContentUpdateEligible } from '../utils/content_update_eligibility.js'
import { recordResourceUpdateFailure } from '../utils/content_auto_update_backoff.js'
import { MAX_CONSECUTIVE_FAILURES } from '../utils/auto_update_backoff.js'
import type { UpdatePreview, UpdatePreviewItem } from '../utils/update_preview.js'
import type { ResourceUpdateInfo } from '../../types/collections.js'

const DEFAULT_WINDOW_START = '02:00'
const DEFAULT_WINDOW_END = '05:00'
const DEFAULT_COOLOFF_HOURS = 48

export interface ContentAutoUpdateRunResult {
  status: 'disabled' | 'outside-window' | 'check-failed' | 'applied' | 'no-eligible-updates'
  applied: string[]
  detail?: string
}

type OfferState = Pick<
  InstalledResource,
  'available_update_version' | 'available_update_size_bytes' | 'available_update_first_seen_at'
>

/**
 * Opt-in automatic content (ZIM/map) updates. Runs hourly; only acts when the
 * master switch is on AND `now` is inside the configured window. Reuses the
 * existing (external-API) update check and the hardened RunDownloadJob apply
 * path — it does NOT rewire the check (the in-process catalog is a separate
 * self-reliance change). Per-resource it stamps a cool-off anchor on first sight
 * of a new version, then applies only versions whose cool-off has elapsed, that
 * aren't backoff-disabled, and that fit the per-window byte cap.
 */
export class ContentAutoUpdateService {
  private collectionUpdateService = new CollectionUpdateService()

  async dryRun(now: DateTime = DateTime.now()): Promise<UpdatePreview> {
    const items: UpdatePreviewItem[] = []
    const result = await this.evaluate(now, items)
    return {
      status: result.status === 'applied' ? 'eligible' : result.status,
      detail: result.detail,
      items,
    }
  }

  async run(now: DateTime = DateTime.now()): Promise<ContentAutoUpdateRunResult> {
    const result = await this.evaluate(now)
    if (result.status === 'check-failed')
      await KVStore.setValue('contentAutoUpdate.lastError', result.detail ?? '')
    return this.finish(result, now)
  }

  private async evaluate(
    now: DateTime,
    preview?: UpdatePreviewItem[]
  ): Promise<ContentAutoUpdateRunResult> {
    const enabled = await KVStore.getValue('contentAutoUpdate.enabled')
    if (enabled !== true) return { status: 'disabled', applied: [] }

    const windowStart = (await KVStore.getValue('contentAutoUpdate.windowStart')) || DEFAULT_WINDOW_START
    const windowEnd = (await KVStore.getValue('contentAutoUpdate.windowEnd')) || DEFAULT_WINDOW_END
    if (!isWithinWindow(windowStart, windowEnd, now)) {
      return { status: 'outside-window', applied: [] }
    }

    const cooloffHours = this.numKV(await KVStore.getValue('contentAutoUpdate.cooloffHours'), DEFAULT_COOLOFF_HOURS)
    const maxBytes = this.numKV(await KVStore.getValue('contentAutoUpdate.maxBytesPerWindow'), 0)
    let { bytesUsed, windowResetAt } = await this.readWindowBudget(now)

    // 1. Reuse the existing update check (no rewire).
    const result = await this.collectionUpdateService.checkForUpdates()
    if (result.error) {
      logger.error(`[ContentAutoUpdate] update check failed: ${result.error}`)
      return { status: 'check-failed', applied: [], detail: result.error }
    }
    const byResource = new Map(
      result.updates.map((update) => [`${update.resource_type}:${update.resource_id}`, update])
    )

    const installed = await InstalledResource.query()

    // 2. Reconcile the cool-off anchor: stamp first-seen on a newly-offered
    //    version, clear it when an update is no longer offered.
    const changedOffers = new Map<number, OfferState>()
    for (const res of installed) {
      const change = this.firstSeenChange(
        res,
        byResource.get(`${res.resource_type}:${res.resource_id}`) ?? null,
        now
      )
      if (!change) continue
      changedOffers.set(res.id, change)
      if (!preview) await res.merge(change).save()
    }

    // 3. Apply each eligible update through the hardened RunDownloadJob path.
    const applied: string[] = []
    for (const res of installed) {
      const target = `${res.resource_type === 'map' ? 'Map' : 'Library'}: ${res.resource_id}`
      const update = byResource.get(`${res.resource_type}:${res.resource_id}`)
      if (!update) {
        preview?.push({ target, eligible: false, reason: 'no update offered' })
        continue
      }
      const offer = changedOffers.get(res.id) ?? res
      const eligibility = isContentUpdateEligible({
        cooloffElapsed: isCooloffElapsed(offer.available_update_first_seen_at, cooloffHours, now),
        consecutiveFailures: res.auto_update_consecutive_failures ?? 0,
        disabledReason: res.auto_update_disabled_reason,
        sizeBytes: offer.available_update_size_bytes,
        bytesUsedThisWindow: bytesUsed,
        maxBytesPerWindow: maxBytes,
        maxFailures: MAX_CONSECUTIVE_FAILURES,
      })
      if (!eligibility.eligible) {
        preview?.push({ target, eligible: false, reason: eligibility.reason })
        continue
      }
      if (preview) {
        preview.push({
          target,
          eligible: true,
          reason: `${res.version} → ${update.latest_version}`,
        })
        applied.push(res.resource_id)
        // Reserve the predicted bytes only within this observation.
        bytesUsed += offer.available_update_size_bytes ?? 0
        continue
      }

      const applyResult = await this.collectionUpdateService.applyUpdate(
        { ...update, size_bytes: offer.available_update_size_bytes ?? undefined },
        { auto: true }
      )
      if (applyResult.success) {
        applied.push(res.resource_id)
        bytesUsed += offer.available_update_size_bytes ?? 0
      } else {
        // Dispatch failed to even enqueue — no job will run, so record the
        // failure here (the job/worker only see jobs that actually started).
        await recordResourceUpdateFailure(res, applyResult.error ?? 'dispatch failed')
      }
    }

    if (!preview) await this.writeWindowBudget(bytesUsed, windowResetAt)
    return { status: applied.length ? 'applied' : 'no-eligible-updates', applied }
  }

  private firstSeenChange(
    res: InstalledResource,
    update: ResourceUpdateInfo | null,
    now: DateTime
  ): OfferState | null {
    if (update && res.available_update_version !== update.latest_version) {
      return {
        available_update_version: update.latest_version,
        available_update_size_bytes: update.size_bytes ?? null,
        available_update_first_seen_at: now,
      }
    }
    if (!update && res.available_update_version !== null) {
      return {
        available_update_version: null,
        available_update_size_bytes: null,
        available_update_first_seen_at: null,
      }
    }
    return null
  }

  /** Read the rolling per-window byte budget, resetting it once the window lapses (24h). */
  private async readWindowBudget(now: DateTime): Promise<{ bytesUsed: number; windowResetAt: DateTime }> {
    const resetRaw = await KVStore.getValue('contentAutoUpdate.windowResetAt')
    const reset = resetRaw ? DateTime.fromISO(resetRaw) : null
    if (!reset || !reset.isValid || now >= reset) {
      return { bytesUsed: 0, windowResetAt: now.plus({ days: 1 }) }
    }
    return { bytesUsed: this.numKV(await KVStore.getValue('contentAutoUpdate.windowBytesUsed'), 0), windowResetAt: reset }
  }

  private async writeWindowBudget(bytesUsed: number, windowResetAt: DateTime): Promise<void> {
    await KVStore.setValue('contentAutoUpdate.windowBytesUsed', String(bytesUsed))
    await KVStore.setValue('contentAutoUpdate.windowResetAt', windowResetAt.toISO() ?? '')
  }

  private async finish(result: ContentAutoUpdateRunResult, now: DateTime): Promise<ContentAutoUpdateRunResult> {
    await KVStore.setValue('contentAutoUpdate.lastAttemptAt', now.toISO() ?? '')
    await KVStore.setValue('contentAutoUpdate.lastResult', result.status)
    if (result.status !== 'check-failed') {
      await KVStore.setValue('contentAutoUpdate.lastError', '')
    }
    if (result.applied.length) {
      logger.info(`[ContentAutoUpdate] applied ${result.applied.length}: ${result.applied.join(', ')}`)
    }
    return result
  }

  private numKV(value: string | null, fallback: number): number {
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
}
