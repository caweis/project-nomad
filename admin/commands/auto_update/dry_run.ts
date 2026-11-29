import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import { previewClockDescription, runUpdatePreview } from '../../app/utils/update_preview.js'

export default class AutoUpdateDryRun extends BaseCommand {
  static commandName = 'auto-update:dry-run'
  static description = 'Preview the current core update policy.'
  static options: CommandOptions = { startApp: true }

  @flags.string({ description: previewClockDescription })
  declare now?: string

  async run() {
    const { AutoUpdateService } = await import('#services/auto_update_service')
    await runUpdatePreview(this, this.now, new AutoUpdateService())
  }
}
