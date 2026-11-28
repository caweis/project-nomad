import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import { DateTime } from 'luxon'
import { BaseModel, column, SnakeCaseNamingStrategy } from '@adonisjs/lucid/orm'
import type { KbIngestStateValue } from '../../types/kb_ingest_state.js'
import { effectiveActive } from '../utils/kb_active.js'

const LAST_ERROR_MAX_LEN = 1024

/**
 * Tracks the per-file decision and outcome of AI knowledge-base ingestion.
 *
 * The row exists for any embeddable file the scanner has seen and is independent
 * of `installed_resources` (which only covers curated downloads). Replaces the
 * earlier "any chunks in qdrant ⇒ embedded" binary check, which conflated
 * partially-stalled ingestions with fully-indexed files. See RFC #883.
 */
export default class KbIngestState extends BaseModel {
  static table = 'kb_ingest_state'
  static namingStrategy = new SnakeCaseNamingStrategy()

  @column({ isPrimary: true })
  declare id: number

  @column()
  declare file_path: string

  @column()
  declare state: KbIngestStateValue

  @column()
  declare chunks_embedded: number

  @column()
  declare collection: string | null

  // Whether search may use this file (upstream f1624228). Switching it off keeps
  // the file's vectors and only leaves them out of search; see utils/kb_active.ts.
  @column({
    // MySQL returns tinyint(1) as 1/0, not a boolean.
    consume: (value: unknown) => effectiveActive(value),
  })
  declare active: boolean

  @column()
  declare last_error: string | null

  @column.dateTime({ autoCreate: true })
  declare created_at: DateTime

  @column.dateTime({ autoCreate: true, autoUpdate: true })
  declare updated_at: DateTime

  static async getOrCreate(
    filePath: string,
    collection?: string,
    trx?: TransactionClientContract
  ): Promise<KbIngestState> {
    return this.firstOrCreate(
      { file_path: filePath },
      {
        file_path: filePath,
        state: 'pending_decision',
        chunks_embedded: 0,
        collection: collection ?? null,
        active: true,
      },
      { client: trx }
    )
  }

  static async markIndexed(
    filePath: string,
    chunksEmbedded: number,
    collection?: string,
    trx?: TransactionClientContract
  ): Promise<void> {
    const row = await this.getOrCreate(filePath, collection, trx)
    row.state = 'indexed'
    row.chunks_embedded = chunksEmbedded
    row.last_error = null
    if (collection) row.collection = collection
    await row.save()
  }

  static async markFailed(
    filePath: string,
    errorMessage: string,
    trx?: TransactionClientContract
  ): Promise<void> {
    const row = await this.getOrCreate(filePath, undefined, trx)
    row.state = 'failed'
    row.last_error = errorMessage.slice(0, LAST_ERROR_MAX_LEN)
    await row.save()
  }

  static async markBrowseOnly(filePath: string): Promise<void> {
    const row = await this.getOrCreate(filePath)
    row.state = 'browse_only'
    await row.save()
  }

  static async markStalled(filePath: string): Promise<void> {
    const row = await this.getOrCreate(filePath)
    row.state = 'stalled'
    await row.save()
  }

  static async remove(filePath: string): Promise<void> {
    await this.query().where('file_path', filePath).delete()
  }
}
