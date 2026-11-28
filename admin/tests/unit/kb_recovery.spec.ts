import { test } from '@japa/runner'
import db from '@adonisjs/lucid/services/db'
import { mock } from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import RagController from '#controllers/rag_controller'
import { RagService } from '#services/rag_service'
import { QueueService } from '#services/queue_service'
import { EmbedFileJob } from '#jobs/embed_file_job'
import { DockerService } from '#services/docker_service'
import { OllamaService } from '#services/ollama_service'
import KbIngestState from '#models/kb_ingest_state'
import KVStore from '#models/kv_store'
import CollectionManifest from '#models/collection_manifest'
import InstalledResource from '#models/installed_resource'
import { DateTime } from 'luxon'
import Generations from '../../database/migrations/1795870000000_create_kb_index_generations.js'
import KbIndexGeneration from '#models/kb_index_generation'
import State from '../../database/migrations/1778700000010_create_kb_ingest_state_table.js'
import Collection from '../../database/migrations/1778700000012_add_collection_to_kb_ingest_state.js'
import Active from '../../database/migrations/1785712100000_add_active_to_kb_ingest_state.js'
import Kv from '../../database/migrations/1769400000002_create_kv_store_table.js'
import Installed from '../../database/migrations/1770849119787_create_create_installed_resources_table.js'
import Catalog from '../../database/migrations/1770849108030_create_create_collection_manifests_table.js'

function setup(files: string[] = []) {
  const calls: string[] = []
  const jobs: any[] = []
  const references = new Map<string, string>()
  const queue = {
    active: 0,
    isPaused: async () => false,
    getJobCounts: async () => ({ active: queue.active }),
    toKey: (key: string) => key,
    client: Promise.resolve({
      get: async (key: string) => references.get(key),
      set: async (key: string, value: string) => references.set(key, value),
      del: async (key: string) => references.delete(key),
    }),
    getJob: async (id: string) => jobs.find((job) => job.id === id),
    getJobs: async () => jobs,
    add: async (_name: string, data: any, options: any) => {
      calls.push('queue ' + basename(data.filePath))
      const job = { id: options.jobId, data, getState: async () => 'waiting' }
      jobs.push(job)
      return job
    },
  }
  mock.method(QueueService.getInstance(), 'getQueue', () => queue)
  const rag = new RagService({} as never, {} as never)
  const vectors = {
    facet: async () => ({ hits: files.map((value) => ({ value })) }),
    deleteCollection: async () => {
      calls.push('clear')
      return true
    },
    delete: async (_name: string, _filter: unknown) => {
      calls.push('retire')
    },
  }
  ;(rag as any).qdrant = vectors
  ;(rag as any)._ensureCollection = async () => {
    calls.push('ensure')
  }
  return { rag, vectors, queue, calls, jobs, references }
}

async function input(name: string, dir = 'storage/kb_uploads') {
  const file = join(process.cwd(), dir, name)
  await writeFile(file, name)
  return file
}

test.group('knowledge base recovery', (group) => {
  group.each.setup(async () => {
    const original = process.cwd()
    const primary = db.primaryConnectionName
    const root = await mkdtemp(join(tmpdir(), 'nomad-kb-recovery-'))
    const name = 'kb_recovery_test'
    db.manager.add(name, {
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    })
    db.primaryConnectionName = name
    const cleanup = async () => {
      mock.restoreAll()
      process.chdir(original)
      db.primaryConnectionName = primary
      await db.manager.close(name, true)
      await rm(root, { recursive: true, force: true })
    }
    try {
      for (const Migration of [State, Collection, Active, Kv, Installed, Catalog, Generations]) {
        await new Migration(db.connection(), Migration.name).execUp()
      }
      process.chdir(root)
      for (const path of ['storage/kb_uploads', 'storage/zim', 'docs'])
        await mkdir(path, { recursive: true })
      return cleanup
    } catch (error) {
      await cleanup()
      throw error
    }
  })

  test('stages all eligible sources before reset, preserves disabled flags, original files and manual choices', async ({
    assert,
  }) => {
    const indexed = await input('notes.md')
    const pending = await input('new.pdf')
    const browsed = await input('video.zim', 'storage/zim')
    const doc = await input('guide.md', 'docs')
    const external = await input('private.txt', '.')
    await symlink(external, join(process.cwd(), 'storage/kb_uploads', 'outside.txt'))
    await KbIngestState.markIndexed(indexed, 5, 'Books')
    await KbIngestState.query().where('file_path', indexed).update({ active: false })
    await KbIngestState.markBrowseOnly(browsed)
    await KbIngestState.getOrCreate(pending)
    await KVStore.setValue('rag.defaultIngestPolicy', 'Manual')
    const { rag, calls, jobs } = setup([indexed])
    const result = await rag.recoverIndex('reset', new AbortController().signal)
    assert.equal(result.status, 'queued')
    assert.sameMembers(
      jobs.map((job) => job.data.filePath),
      [indexed, doc]
    )
    assert.isTrue(jobs.every((job) => job.data.replaceExisting && !job.data.isFinalBatch))
    assert.isAbove(calls.indexOf('clear'), calls.lastIndexOf('queue notes.md'))
    const saved = await KbIngestState.findByOrFail('file_path', indexed)
    assert.isFalse(saved.active)
    assert.equal(saved.collection, 'Books')
    const browseRow = await KbIngestState.findByOrFail('file_path', browsed)
    assert.equal(browseRow.state, 'browse_only')
    const pendingRow = await KbIngestState.findByOrFail('file_path', pending)
    assert.equal(pendingRow.state, 'pending_decision')
    for (const file of [indexed, pending, browsed, doc, external])
      assert.equal(await readFile(file, 'utf8'), basename(file))
  })

  test('preserves the original index when any admission fails and reports the actual queue count', async ({
    assert,
  }) => {
    await input('a.txt')
    const b = await input('b.txt')
    const { rag, queue, calls } = setup()
    const add = queue.add
    queue.add = async (name, data, opts) => {
      if (data.filePath === b) throw new Error('Redis write refused')
      return add(name, data, opts)
    }
    const result = await rag.recoverIndex('reset', new AbortController().signal)
    assert.equal(result.status, 'failed')
    assert.equal(result.filesQueued, 1)
    assert.notInclude(calls, 'clear')
    assert.equal(await readFile(b, 'utf8'), 'b.txt')
  })

  test('retains a catalog browse-only choice that has no ingest state yet', async ({ assert }) => {
    const path = await input('videos.zim', 'storage/zim')
    await CollectionManifest.create({
      type: 'zim_categories',
      spec_version: '1',
      spec_data: {
        categories: [{ tiers: [{ resources: [{ id: 'videos', skip_embedding: true }] }] }],
      },
      fetched_at: DateTime.now(),
    })
    await InstalledResource.create({
      resource_id: 'videos',
      resource_type: 'zim',
      version: '1',
      url: 'https://example.org/videos.zim',
      file_path: path,
      installed_at: DateTime.now(),
    })
    const { rag, jobs } = setup()
    const result = await rag.recoverIndex('reembed', new AbortController().signal)
    assert.equal(result.status, 'queued')
    assert.lengthOf(jobs, 0)
  })

  test('cancel, an active queue, and an unavailable storage mount each leave the index intact', async ({
    assert,
  }) => {
    const path = join(process.cwd(), 'storage/zim/external.zim')
    await KbIngestState.markIndexed(path, 5)
    const { rag, queue, calls } = setup([path])
    const cancel = new AbortController()
    cancel.abort()
    const cancelled = await rag.recoverIndex('reset', cancel.signal)
    assert.equal(cancelled.status, 'cancelled')
    queue.active = 1
    const busy = await rag.recoverIndex('reset', new AbortController().signal)
    assert.equal(busy.status, 'busy')
    queue.active = 0
    await rm(join(process.cwd(), 'storage/zim'), { recursive: true })
    const failed = await rag.recoverIndex('reset', new AbortController().signal)
    assert.equal(failed.status, 'failed')
    assert.notInclude(calls, 'clear')
  })

  test('closing the request during staging suppresses reset and reports any already queued work', async ({
    assert,
  }) => {
    await input('a.txt')
    await input('b.txt')
    const cancel = new AbortController()
    const { rag, queue, calls } = setup()
    const add = queue.add
    queue.add = async (...args) => {
      cancel.abort()
      return add(...args)
    }
    const result = await rag.recoverIndex('reset', cancel.signal)
    assert.equal(result.status, 'cancelled')
    assert.equal(result.filesQueued, 1)
    assert.notInclude(calls, 'clear')
  })

  test('rejects missing, wrong, and untyped confirmations on the server before invoking recovery', async ({
    assert,
  }) => {
    const { rag } = setup()
    let invoked = 0
    mock.method(rag, 'recoverIndex', async () => {
      invoked++
      return { status: 'queued', filesQueued: 1 }
    })
    const ctrl = new RagController(rag)
    const socket = new EventEmitter()
    let code = 0
    let body: Record<string, unknown> = {}
    const ctx: any = {
      request: { body: () => body },
      response: {
        response: socket,
        status(value: number) {
          code = value
          return this
        },
        json(data: unknown) {
          return data
        },
      },
    }
    for (const confirmation of [undefined, true, 'reset', 'RESET ']) {
      body = { confirmation }
      await ctrl.resetAndRebuild(ctx)
      assert.equal(code, 422)
    }
    await ctrl.reembedAll(ctx)
    assert.equal(code, 422)
    assert.equal(invoked, 0)
    body = { confirmation: 'RESET' }
    await ctrl.resetAndRebuild(ctx)
    assert.equal(code, 202)
    assert.equal(invoked, 1)
  })

  test('reports recreation failure after the index was cleared and keeps the queued originals', async ({
    assert,
  }) => {
    const path = await input('a.txt')
    const { rag, calls } = setup()
    ;(rag as any)._ensureCollection = async () => {
      if (calls.includes('clear')) throw new Error('Qdrant unavailable')
    }
    const result = await rag.recoverIndex('reset', new AbortController().signal)
    assert.equal(result.status, 'failed')
    assert.include(result.message, 'was cleared')
    assert.equal(result.filesQueued, 1)
    assert.equal(await readFile(path, 'utf8'), 'a.txt')
  })

  test('a continuation retains ownership after its completed root was evicted', async ({
    assert,
  }) => {
    const path = await input('large.zim', 'storage/zim')
    const { jobs } = setup()
    const stored = await EmbedFileJob.dispatch({
      filePath: path,
      fileName: 'large.zim',
      replaceExisting: true,
    })
    const runId = stored.job.data.runId
    const next = await EmbedFileJob.dispatch({
      filePath: path,
      fileName: 'large.zim',
      batchOffset: 50,
      runId,
      replaceExisting: true,
    })
    jobs.splice(0, 1)
    const duplicate = await EmbedFileJob.dispatch({ filePath: path, fileName: 'large.zim' })
    assert.isFalse(duplicate.created)
    assert.equal(duplicate.jobId, next.jobId)
    const owner = await KbIndexGeneration.findOrFail(path)
    assert.equal(owner.job_id, next.jobId)
  })

  test('single-file recovery also recognizes an older-format continuation after root eviction', async ({
    assert,
  }) => {
    const path = await input('legacy.zim', 'storage/zim')
    const { jobs } = setup()
    const continuation = await EmbedFileJob.dispatch({
      filePath: path,
      fileName: 'legacy.zim',
      batchOffset: 50,
      runId: 'original',
    })
    const ordinary = await EmbedFileJob.dispatch({ filePath: path, fileName: 'legacy.zim' })
    assert.isFalse(ordinary.created)
    assert.equal(ordinary.jobId, continuation.jobId)
    const duplicate = await EmbedFileJob.dispatch({
      filePath: path,
      fileName: 'legacy.zim',
      replaceExisting: true,
    })
    assert.isFalse(duplicate.created)
    assert.equal(duplicate.jobId, continuation.jobId)
    assert.lengthOf(jobs, 1)
  })

  test('worker failures keep older vectors until a complete replacement succeeds', async ({
    assert,
  }) => {
    const path = await input('a.txt')
    const { jobs, calls, rag, vectors } = setup()
    mock.method(DockerService.prototype, 'getServiceURL', async () => 'local')
    mock.method(OllamaService.prototype, 'getModels', async () => [])
    mock.method(RagService.prototype, 'processAndEmbedFile', async () => ({
      success: false,
      message: 'embedding failed',
    }))
    mock.method(RagService.prototype, 'finishReplacement', async () => {
      calls.push('retire')
    })
    await rag.recoverIndex('reembed', new AbortController().signal)
    await assert.rejects(() =>
      new EmbedFileJob().handle({
        ...jobs[0],
        updateProgress: async () => {},
        updateData: async () => {},
      } as never)
    )
    assert.notInclude(calls, 'clear')
    assert.notInclude(calls, 'retire')
    const failed = await KbIngestState.findByOrFail('file_path', path)
    assert.equal(failed.state, 'failed')
    assert.equal(await readFile(path, 'utf8'), 'a.txt')
    mock.restoreAll()
    let deletion: unknown
    vectors.delete = async (_name, payload) => {
      deletion = payload
    }
    await rag.finishReplacement(path, 'new-run')
    assert.deepEqual(deletion, {
      wait: true,
      filter: {
        must: [{ key: 'source', match: { value: path } }],
        should: [{ is_empty: { key: 'kb_generation' } }],
      },
    })
  })

  test('a recovery worker waits for reset publication, preserves the original, and retires only after success', async ({
    assert,
  }) => {
    const file = await input('a.txt')
    const { rag, queue, calls } = setup()
    mock.method(OllamaService.prototype, 'getModels', async () => [])
    mock.method(DockerService.prototype, 'getServiceURL', async () => 'local')
    mock.method(
      RagService.prototype,
      'processAndEmbedFile',
      async (...args: Parameters<RagService['processAndEmbedFile']>) => {
        const [path, allowDelete, , , , , run] = args
        assert.equal(path, file)
        assert.isFalse(allowDelete)
        assert.isString(run)
        calls.push('write')
        return { success: true, chunks: 3 }
      }
    )
    mock.method(RagService.prototype, 'finishReplacement', async () => {
      calls.push('retire')
    })
    const add = queue.add
    let worker: Promise<unknown> | undefined
    queue.add = async (...args) => {
      const job = await add(...args)
      worker = new EmbedFileJob().handle({
        ...job,
        updateProgress: async () => {},
        updateData: async () => {},
      } as any)
      return job
    }
    const result = await rag.recoverIndex('reset', new AbortController().signal)
    assert.equal(result.status, 'queued')
    await worker
    assert.deepEqual(
      calls.filter((x) => ['clear', 'write', 'retire'].includes(x)),
      ['clear', 'write', 'retire']
    )
    assert.equal(await readFile(file, 'utf8'), 'a.txt')
  })

  test('a cold search collection has both facet indexes before a read uses them', async ({
    assert,
  }) => {
    const ready = new Set<string>()
    const rag = new RagService({} as never, {} as never)
    ;(rag as any).qdrant = {
      getCollections: async () => ({ collections: [] }),
      createCollection: async () => {},
      createPayloadIndex: async (_name: string, field: { field_name: string; wait?: boolean }) => {
        if (field.wait) ready.add(field.field_name)
      },
      setPayload: async () => {},
      facet: async (_name: string, { key }: { key: string }) => {
        if (!ready.has(key)) throw new Error('No appropriate index for faceting')
        return { hits: [] }
      },
    }
    assert.deepEqual(await rag.getKnowledgeCollections(), [])
    assert.includeMembers([...ready], ['source', 'collection'])
  })

  function matchesFilter(filter: any, payload: Record<string, unknown>): boolean {
    if (!filter) return true
    if (filter.key)
      return (
        filter.match.any?.includes(payload[filter.key]) ??
        Object.is(filter.match.value, payload[filter.key])
      )
    if (filter.is_empty) {
      const value = payload[filter.is_empty.key]
      return value === null || value === undefined
    }
    return (
      (filter.must ?? []).every((c: any) => matchesFilter(c, payload)) &&
      !(filter.must_not ?? []).some((c: any) => matchesFilter(c, payload)) &&
      (!filter.should || filter.should.some((c: any) => matchesFilter(c, payload)))
    )
  }

  for (const mode of ['existing ordinary', 'existing forced', 'first index'] as const) {
    test(`${mode} ZIM indexing handles a failed second article without replacing a healthy source`, async ({
      assert,
    }) => {
      const filePath = await input('book.zim', 'storage/zim')
      setup()
      const { ZIMExtractionService } = await import('#services/zim_extraction_service')
      let failSecond = false
      mock.method(ZIMExtractionService.prototype, 'extractZIMContent', async () => ({
        chunks: (failSecond
          ? ['New passage one', 'Unavailable passage']
          : ['Original passage one', 'Original passage two']
        ).map((text, i) => ({
          text,
          articlePath: 'article-' + i,
          articleTitle: 'Passage ' + i,
          documentId: 'article-' + i,
          archiveMetadata: {},
        })),
        articlesProcessed: 2,
      }))
      mock.method(DockerService.prototype, 'getServiceURL', async () => 'local')
      mock.method(OllamaService.prototype, 'getModels', async () => [
        { name: RagService.EMBEDDING_MODEL },
      ])
      mock.method(OllamaService.prototype, 'getClient', async () => ({
        embed: async ({ input: texts }: { input: string[] }) => {
          if (texts.some((text) => text.includes('Unavailable passage')))
            throw new Error('second article unavailable')
          return { embeddings: texts.map(() => [1, 0]) }
        },
      }))
      const records = new Map<string, { id: string; payload: Record<string, unknown> }>()
      const matching = (filter: unknown) =>
        [...records.values()].filter((point) => matchesFilter(filter, point.payload))
      const vectors = {
        getCollection: async () => ({ points_count: records.size }),
        scroll: async (_name: string, { filter }: any) => ({ points: matching(filter) }),
        search: async (_name: string, { filter }: any) =>
          matching(filter).map((point) => ({ ...point, score: 1 })),
        upsert: async (_name: string, { points }: any) => {
          for (const point of points) records.set(point.id, point)
        },
        delete: async (_name: string, { filter }: any) => {
          for (const point of matching(filter)) records.delete(point.id)
        },
      }
      mock.method(RagService.prototype as any, '_ensureCollection', async function (this: any) {
        this.qdrant = vectors
      })
      const rag = new RagService(new DockerService(), new OllamaService())
      const visible = async () => {
        const matches = await rag.searchSimilarDocuments('passages', 5, 0)
        return matches.map((point) => point.text)
      }
      const existing = mode !== 'first index'
      if (existing) {
        const original = await rag.processAndEmbedFile(filePath, false)
        assert.isTrue(original.success)
      }
      const before = await visible()
      failSecond = true
      const { job } = await EmbedFileJob.dispatch({
        filePath,
        fileName: 'book.zim',
        replaceExisting: mode === 'existing forced',
      })
      const handle = () =>
        new EmbedFileJob().handle({
          ...job,
          updateProgress: async () => {},
          updateData: async () => {},
        } as never)
      if (existing) {
        await assert.rejects(handle)
        assert.deepEqual(before, ['Original passage one', 'Original passage two'])
        assert.deepEqual(await visible(), before)
        const failedOwner = await KbIndexGeneration.findOrFail(filePath)
        assert.isNull(failedOwner.published_run)
      } else {
        const completed = await handle()
        assert.isTrue(completed.success)
        assert.deepEqual(await visible(), ['New passage one'])
      }
      assert.equal(await readFile(filePath, 'utf8'), 'book.zim')
    })
  }

  test('a completed successor survives an expired worker and its late terminal listener', async ({
    assert,
  }) => {
    const path = await input('book.txt')
    const { rag, jobs } = setup()
    const admitted = await EmbedFileJob.dispatch({
      filePath: path,
      fileName: 'book.txt',
      replaceExisting: true,
    })
    const old = admitted.job as any
    const oldRun = old.data.runId
    old.getState = async () => 'active'
    old.remove = async () => {
      jobs.splice(jobs.indexOf(old), 1)
    }
    const records = new Map<string, string>()
    const finalizations: string[] = []
    const finish = RagService.prototype.finishReplacement
    mock.method(
      RagService.prototype,
      'finishReplacement',
      async function (this: RagService, ...args: Parameters<RagService['finishReplacement']>) {
        finalizations.push(args[1])
        return await finish.apply(this, args)
      }
    )
    let signalOld!: () => void
    let releaseOld!: () => void
    const started = new Promise<void>((resolve) => {
      signalOld = resolve
    })
    const gate = new Promise<void>((resolve) => {
      releaseOld = resolve
    })
    const oracle = {
      delete: async (_name: string, { filter }: any) => {
        for (const [id, run] of records)
          if (matchesFilter(filter, { source: path, kb_generation: run })) records.delete(id)
      },
    }
    mock.method(DockerService.prototype, 'getServiceURL', async () => 'local')
    mock.method(OllamaService.prototype, 'getModels', async () => [])
    mock.method(RagService.prototype as any, '_ensureCollection', async function (this: any) {
      this.qdrant = oracle
    })
    mock.method(RagService.prototype, 'processAndEmbedFile', async (...a: any[]) => {
      const id = a[6]
      records.set('shared-ordinal', id)
      if (id === oldRun) {
        signalOld()
        await gate
      }
      return { success: true, chunks: id === oldRun ? 1 : 2 }
    })
    const handle = (j: any) =>
      new EmbedFileJob().handle({
        ...j,
        updateProgress: async () => {},
        updateData: async (data: any) => {
          const live = jobs.find((x) => x.id === j.id)
          if (live) live.data = data
        },
      } as any)
    const oldTask = handle(old)
    await started
    // The queue has reported a terminal stall while the processor awaits a service.
    old.getState = async () => 'failed'
    const recovery = await rag.recoverIndex('reembed', new AbortController().signal)
    assert.equal(recovery.filesQueued, 1)
    const next = jobs.find((job) => job.data.runId !== oldRun)!
    const nextRun = next.data.runId

    assert.notEqual(nextRun, oldRun)
    await handle(next)
    assert.deepEqual([...records.values()], [nextRun])
    releaseOld()
    await oldTask
    const { default: QueueWork } = await import('../../commands/queue/work.js')
    const command = Object.create(QueueWork.prototype) as any
    Object.defineProperty(command, 'logger', { value: { error: () => {} } })
    const worker = new EventEmitter()
    command.registerFailureHandler(worker, EmbedFileJob.queue)
    const delayFailure = {
      ...old,
      name: EmbedFileJob.key,
      finishedOn: Date.now(),
      updateData: async (data: any) => {
        const live = jobs.find((j) => j.id === old.id)
        if (live) live.data = data
      },
    }
    for (const listener of worker.listeners('failed'))
      await listener(delayFailure, new Error('late terminal stall'))
    const row = await KbIngestState.findByOrFail('file_path', path)

    assert.deepEqual(finalizations, [nextRun])
    assert.deepEqual([...records.values()], [nextRun])
    assert.equal(row.chunks_embedded, 2)
    assert.equal(row.state, 'indexed')
    assert.equal(next.data.runId, nextRun)
  })

  test('reset admission preserves the collection chosen on a concurrent upload', async ({
    assert,
  }) => {
    const { rag, jobs } = setup()
    const { default: app } = await import('@adonisjs/core/services/app')
    mock.method(app, 'makePath', (...parts: string[]) => join(process.cwd(), ...parts))
    const incoming = {
      extname: 'txt',
      clientName: 'handbook',
      move: async (dir: string, { name }: any) => {
        await writeFile(join(dir, name), 'User original')
        const recovery = await rag.recoverIndex('reset', new AbortController().signal)
        assert.equal(recovery.filesQueued, 1)
      },
    }
    let returned: any
    const response = {
      status() {
        return this
      },
      json(value: any) {
        returned = value
        return this
      },
    }
    await new RagController(rag).upload({
      request: { file: () => incoming, input: () => 'library' },
      response,
    } as any)
    const queued = jobs[0]
    const row = await KbIngestState.findBy('file_path', queued.data.filePath)

    assert.equal(returned.collection, 'library')
    assert.isTrue(returned.alreadyProcessing)
    assert.equal(row?.collection ?? queued.data.collection, 'library')
    assert.equal(await readFile(queued.data.filePath, 'utf8'), 'User original')
  })

  test('filters staged and retired points before the search limit, and retries a read racing publication', async ({
    assert,
  }) => {
    const source = await input('index.txt')
    const row = await KbIndexGeneration.create({
      file_path: source,
      current_run: 'next',
      published_run: 'current',
      job_id: 'root',
    })
    const points = [
      ...Array.from({ length: 20 }, () => ({
        source,
        kb_generation: 'next',
        collection: 'books',
        text: 'staged match',
      })),
      { source, collection: 'books', text: 'retired legacy' },
      { source, kb_generation: 'current', collection: 'books', text: 'published match' },
      {
        source,
        kb_generation: 'current',
        collection: 'books',
        active: false,
        text: 'switched off',
      },
      { source, kb_generation: 'current', collection: 'other', text: 'outside collection' },
      { source: '/legacy', collection: 'books', text: 'untagged source' },
    ]
    const rag = new RagService(
      {} as never,
      { getClient: async () => ({ embed: async () => ({ embeddings: [[1, 0]] }) }) } as any
    )
    ;(rag as any).embeddingModelVerified = true
    ;(rag as any)._ensureCollection = async () => {}
    ;(rag as any).qdrant = {
      getCollection: async () => ({ points_count: points.length }),
      search: async (_name: string, { filter, limit }: any) =>
        points
          .filter((p) => matchesFilter(filter, p))
          .slice(0, limit)
          .map((payload) => ({ score: 1, payload })),
    }
    const found = await rag.searchSimilarDocuments('guide', 4, 0, 'books')
    assert.sameMembers(
      found.map((p) => p.text),
      ['published match', 'untagged source']
    )
    let reads = 0
    const after = await KbIndexGeneration.readVisible(async (filter) => {
      reads++
      if (reads === 1) {
        row.published_run = 'next'
        await row.save()
      }
      return points.filter((p) => matchesFilter(filter, p)).map((p) => p.text)
    })
    assert.equal(reads, 2)
    assert.include(after, 'staged match')
    assert.notInclude(after, 'published match')
  })

  test('failed durable completion keeps the old published generation and the original file', async ({
    assert,
  }) => {
    const source = await input('book.txt')
    await KbIngestState.markIndexed(source, 4, 'books')
    await KbIndexGeneration.create({
      file_path: source,
      current_run: null,
      published_run: 'prior',
      job_id: 'prior-job',
    })
    setup()
    const { job } = await EmbedFileJob.dispatch({
      filePath: source,
      fileName: 'book.txt',
      replaceExisting: true,
    })
    mock.method(DockerService.prototype, 'getServiceURL', async () => 'local')
    mock.method(OllamaService.prototype, 'getModels', async () => [])
    mock.method(RagService.prototype, 'processAndEmbedFile', async () => ({
      success: true,
      chunks: 2,
    }))
    mock.method(KbIngestState, 'markIndexed', async () => {
      throw new Error('database write failed')
    })
    const discarded: string[] = []
    mock.method(RagService.prototype, 'discardGeneration', async (_file: string, id: string) => {
      discarded.push(id)
    })
    const retired: string[] = []
    mock.method(RagService.prototype, 'finishReplacement', async (_file: string, id: string) => {
      retired.push(id)
    })
    await assert.rejects(() =>
      new EmbedFileJob().handle({
        ...job,
        updateProgress: async () => {},
        updateData: async () => {},
      } as never)
    )
    assert.deepEqual(discarded, [job.data.runId])
    assert.isEmpty(retired)
    const owner = await KbIndexGeneration.findOrFail(source)
    assert.equal(owner.published_run, 'prior')
    assert.isNull(owner.current_run)
    const row = await KbIngestState.findByOrFail('file_path', source)
    assert.equal(row.chunks_embedded, 4)
    assert.equal(row.collection, 'books')
    assert.equal(await readFile(source, 'utf8'), 'book.txt')
  })

  test('an older parent cannot rewind a later continuation or its publication', async ({
    assert,
  }) => {
    const path = await input('long.zim', 'storage/zim')
    setup()
    const root = await EmbedFileJob.dispatch({
      filePath: path,
      fileName: 'long.zim',
      replaceExisting: true,
    })
    const params = {
      filePath: path,
      fileName: 'long.zim',
      runId: root.job.data.runId,
      replaceExisting: true,
      trackedRun: true,
    }
    const first = await EmbedFileJob.dispatch({ ...params, batchOffset: 50 }, root.jobId)
    const second = await EmbedFileJob.dispatch({ ...params, batchOffset: 100 }, first.jobId)
    await assert.rejects(() => EmbedFileJob.dispatch({ ...params, batchOffset: 50 }, root.jobId))
    const owner = await KbIndexGeneration.findOrFail(path)
    assert.equal(owner.job_id, second.jobId)
  })
})
