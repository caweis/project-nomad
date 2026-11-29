import { DateTime } from 'luxon'
import type { BaseCommand } from '@adonisjs/core/ace'

export type UpdatePreviewItem = { target: string; eligible: boolean; reason: string }
export type UpdatePreview = {
  status: keyof typeof outcomes
  detail?: string
  items: UpdatePreviewItem[]
}

const outcomes = {
  'disabled': 'Automatic updates are switched off.',
  'outside-window': 'Outside the configured update window.',
  'skip-offline': 'The release service could not confirm the latest version.',
  'up-to-date': 'The current release is up to date.',
  'not-eligible-version': 'The release must be newer and in the same major series.',
  'cool-off': 'Waiting for the release cool-off period.',
  'backoff-disabled': 'Automatic updates paused after previous failures.',
  'check-failed': 'The content update check failed.',
  'no-eligible-updates': 'No updates qualify.',
  'eligible': 'The scheduler would request an update.',
}

export const previewClockDescription =
  'Evaluate at this ISO date and time in the scheduler time zone. Defaults to the current time.'

export async function runUpdatePreview(
  command: BaseCommand,
  at: string | undefined,
  service: { dryRun(now: DateTime): Promise<UpdatePreview> }
) {
  const clock = at === undefined ? DateTime.now() : DateTime.fromISO(at)
  if (!clock.isValid || (at !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/i.test(at))) {
    command.logger.error('Use an ISO date and time for --now, for example 2026-06-04T03:00:00.')
    command.exitCode = 1
    return
  }
  const result = await service.dryRun(clock)
  command.logger.log(`Update policy preview at ${clock.toISO()}`)
  command.logger.log(outcomes[result.status])
  if (result.detail) command.logger.log(result.detail)
  for (const item of result.items) {
    command.logger.log(`${item.eligible ? 'Eligible' : 'Skip'} · ${item.target} · ${item.reason}`)
  }
  if (result.status === 'check-failed' || result.status === 'skip-offline') command.exitCode = 1
}
