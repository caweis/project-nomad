import { BaseCommand, flags } from '@adonisjs/core/ace'
import type { CommandOptions } from '@adonisjs/core/types/ace'
import { previewClockDescription, runUpdatePreview } from '../../app/utils/update_preview.js'

export default class AppAutoUpdateDryRun extends BaseCommand {
  static commandName = 'app-auto-update:dry-run'
  static description = 'Preview the current installed app update policy.'
  static options: CommandOptions = { startApp: true }

  @flags.string({ description: previewClockDescription })
  declare now?: string

  async run() {
    const { AppAutoUpdateService } = await import('#services/app_auto_update_service')
    await runUpdatePreview(this, this.now, new AppAutoUpdateService())
  }
}
