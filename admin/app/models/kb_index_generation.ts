import { sanitizeVectorText } from '../utils/rag_context.js'
import { withKbDispatchLock } from '../utils/kb_dispatch_lock.js'
import { BaseModel, column } from '@adonisjs/lucid/orm'

/** A durable source owner and the exact generation visible to retrieval. */
export default class KbIndexGeneration extends BaseModel {
  static selfAssignPrimaryKey = true
  static table = 'kb_index_generations'

  @column({ isPrimary: true }) declare file_path: string
  @column() declare current_run: string | null
  @column() declare published_run: string | null
  @column() declare job_id: string

  private static async publications(source?: string) {
    const query = this.query().select('file_path', 'published_run').whereNotNull('published_run')
    if (source) query.where('file_path', source)
    return await query.orderBy('file_path')
  }

  private static filter(published: KbIndexGeneration[]) {
    const legacy = { is_empty: { key: 'kb_generation' } }
    if (!published.length) return legacy
    return {
      should: [
        {
          must: [legacy],
          must_not: [
            {
              key: 'source',
              match: { any: published.map((row) => sanitizeVectorText(row.file_path)) },
            },
          ],
        },
        { key: 'kb_generation', match: { any: published.map((row) => row.published_run!) } },
      ],
    }
  }
  /** A publication can retire the previous points between the SQL and vector reads.
   * Retry under the admission lock only when a publication changed in that window. */
  static async readVisible<T>(
    read: (filter: ReturnType<typeof this.filter>) => Promise<T>,
    source?: string
  ) {
    const before = await this.publications(source)
    const result = await read(this.filter(before))
    const after = await this.publications(source)
    if (
      before.length === after.length &&
      before.every((row, i) => row.published_run === after[i].published_run)
    )
      return result
    return await withKbDispatchLock(async () => read(this.filter(await this.publications(source))))
  }
}
