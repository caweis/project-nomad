import db from '@adonisjs/lucid/services/db'
import { randomUUID } from 'node:crypto'
import Generations from '../../database/migrations/1795870000000_create_kb_index_generations.js'

/** Keep worker-only tests independent of the operator's database. */
export async function useGenerationDatabase() {
  const previous = db.primaryConnectionName
  const name = randomUUID()
  db.manager.add(name, {
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  })
  db.primaryConnectionName = name
  const close = async () => {
    db.primaryConnectionName = previous
    await db.manager.close(name, true)
  }
  try {
    await new Generations(db.connection(), 'CreateKbIndexGenerations').execUp()
    return close
  } catch (error) {
    await close()
    throw error
  }
}
