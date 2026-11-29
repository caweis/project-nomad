import { BaseSchema } from '@adonisjs/lucid/schema'

export default class extends BaseSchema {
  async up() {
    this.schema.createTable('kb_index_generations', (table) => {
      table.string('file_path', 512).primary()
      table.string('current_run', 64).nullable()
      table.string('published_run', 64).nullable().index()
      table.string('job_id', 128).notNullable()
    })
  }

  async down() {
    this.schema.dropTable('kb_index_generations')
  }
}
