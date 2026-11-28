import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import { previewClockDescription, runUpdatePreview } from '../../app/utils/update_preview.js'

export default class ContentAutoUpdateDryRun extends BaseCommand {
  static commandName = 'content-auto-update:dry-run'
  static description = 'Preview the current content update policy.'
  static options: CommandOptions = { startApp: true }

  @flags.string({ description: previewClockDescription })
  declare now?: string

  async run() {
    const { ContentAutoUpdateService } = await import('#services/content_auto_update_service')
    await runUpdatePreview(this, this.now, new ContentAutoUpdateService())
  }
}
