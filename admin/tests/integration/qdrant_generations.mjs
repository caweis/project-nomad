/**
 * From admin, run with an explicit path to the Qdrant 1.16 binary.
 * NOMAD_QDRANT_TEST_BINARY=/absolute/path/to/qdrant node --import ts-node-maintained/register/esm tests/integration/qdrant_generations.mjs
 * The test starts its own loopback server and removes its data directory on exit.
 */
import 'reflect-metadata'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Ignitor } from '@adonisjs/core'
import { QdrantClient } from '@qdrant/js-client-rest'

const binary = process.env.NOMAD_QDRANT_TEST_BINARY
assert.ok(
  binary && isAbsolute(binary),
  'Set NOMAD_QDRANT_TEST_BINARY to the absolute path of a Qdrant binary.'
)

async function withDisposableQdrant(run) {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve()))
  )

  const directory = await mkdtemp(join(tmpdir(), 'nomad-qdrant-test-'))
  const key = randomUUID()
  try {
    const config = join(directory, 'test.yaml')
    await writeFile(
      config,
      [
        'service:',
        '  host: 127.0.0.1',
        '  http_port: ' + port,
        '  grpc_port: null',
        '  api_key: ' + key,
      ].join('\n')
    )
    const child = spawn(binary, ['--config-path', config, '--disable-telemetry'], {
      cwd: directory,
      env: { PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    let launchError
    const capture = (chunk) => {
      output = (output + chunk.toString()).slice(-8000)
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.on('error', (error) => {
      launchError = error
    })
    const closed = new Promise((resolve) => child.once('close', resolve))
    try {
      const url = 'http://127.0.0.1:' + port
      const headers = { 'api-key': key }
      const deadline = Date.now() + 15000
      for (;;) {
        if (launchError) throw launchError
        if (child.exitCode !== null || child.signalCode) throw new Error('Qdrant exited. ' + output)
        if (output.includes('Qdrant HTTP listening on ' + port)) {
          const response = await fetch(url + '/collections', {
            headers,
            signal: AbortSignal.timeout(750),
          }).catch(() => null)
          if (response?.ok) break
        }
        if (Date.now() >= deadline) throw new Error('Qdrant did not start. ' + output)
        await delay(75)
      }
      await run(new QdrantClient({ url, headers }))
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
      const kill = setTimeout(() => child.kill('SIGKILL'), 2500)
      try {
        await closed
      } finally {
        clearTimeout(kill)
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

Object.assign(process.env, {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: '3333',
  URL: 'http://127.0.0.1:3333',
  APP_KEY: randomUUID(),
  LOG_LEVEL: 'error',
  DB_HOST: '127.0.0.1',
  DB_PORT: '1',
  DB_USER: 'fixture',
  DB_DATABASE: 'fixture',
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT: '1',
})
const root = new URL('../../', import.meta.url)
const app = new Ignitor(root, {
  importer: (file) => import(file.startsWith('.') ? new URL(file, root).href : file),
}).createApp('test')
await app.init()
await app.boot()
try {
  const { default: db } = await import('@adonisjs/lucid/services/db')
  const { default: Migration } =
    await import('../../database/migrations/1795870000000_create_kb_index_generations.js')
  const { default: Generation } = await import('#models/kb_index_generation')
  const { RagService } = await import('#services/rag_service')
  const previous = db.primaryConnectionName
  const connection = 'qdrant_generation_test'
  db.manager.add(connection, {
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  })
  db.primaryConnectionName = connection
  try {
    await withDisposableQdrant(async (qdrant) => {
      const name = RagService.CONTENT_COLLECTION_NAME
      await qdrant.createCollection(name, { vectors: { size: 2, distance: 'Cosine' } })
      const point = (id, source, text, collection, vector, extra = {}) => ({
        id,
        vector,
        payload: { source, text, collection, ...extra },
      })
      const staged = Array.from({ length: 8 }, (_, i) =>
        point(10 + i, 'A', 'staged-' + i, i < 6 ? 'books' : 'drafts', [1, 0], {
          kb_generation: 'A-2',
        })
      )
      await qdrant.upsert(name, {
        wait: true,
        points: [
          point(1, 'A', 'old A', 'books', [0.95, 0.05]),
          point(2, 'B', 'old B', 'books', [0.5, 0.9]),
          point(3, 'C', 'inactive C', 'books', [1, 0], { active: false }),
          point(4, 'D', 'other D', 'videos', [1, 0]),
          point(5, 'A', 'published A', 'books', [0.8, 0.3], { kb_generation: 'A-1' }),
          ...staged,
        ],
      })
      await new Migration(db.connection(), Migration.name).execUp()
      const ollama = {
        getModels: async () => [{ name: RagService.EMBEDDING_MODEL }],
        getClient: async () => ({ embed: async () => ({ embeddings: [[1, 0]] }) }),
      }
      const rag = new RagService({}, ollama)
      rag.qdrant = qdrant
      // The reset path immediately facets a newly recreated index.
      assert.deepEqual((await rag.getKnowledgeCollections()).sort(), ['books', 'videos'])
      assert.deepEqual([...(await rag.facetDistinctSources())].sort(), ['A', 'B', 'C', 'D'])
      const search = async (collection, limit = 10) =>
        (await rag.searchSimilarDocuments('query', limit, 0.1, collection))
          .map((hit) => hit.text)
          .sort()

      assert.deepEqual(await search('books'), ['old A', 'old B'])
      await Generation.create({
        file_path: 'A',
        published_run: 'A-1',
        current_run: 'A-2',
        job_id: 'next',
      })
      assert.deepEqual(await search('books'), ['old B', 'published A'])
      assert.deepEqual(await search('books', 1), ['published A'])
      assert.deepEqual((await rag.getKnowledgeCollections()).sort(), ['books', 'videos'])
      assert.equal(await rag.hasDocuments(), true)
      assert.equal(await rag.hasPublishedSource('unknown'), false)

      await Generation.query()
        .where('file_path', 'A')
        .update({ published_run: 'A-2', current_run: null })
      assert.deepEqual(await search('drafts'), ['staged-6', 'staged-7'])
      assert.deepEqual(await search('books'), [
        'old B',
        ...staged.slice(0, 6).map((p) => p.payload.text),
      ])
      await rag.finishReplacement('A', 'A-2', 'A-1')
      const raw = await qdrant.scroll(name, { limit: 32, with_payload: true })
      assert.equal(raw.points.length, 11)
      assert.ok(
        raw.points.every((p) => p.payload.source !== 'A' || p.payload.kb_generation === 'A-2')
      )
    })
    console.log(
      'Passed Qdrant generation migration, search ranking, facets, publication, and retirement.'
    )
  } finally {
    db.primaryConnectionName = previous
    await db.manager.close(connection, true)
  }
} finally {
  await app.terminate()
}
