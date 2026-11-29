import { test } from '@japa/runner'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import EvalRetrieval from '../../commands/eval/retrieval.js'
import { RagService } from '#services/rag_service'
import KVStore from '#models/kv_store'
import { invalidateMinRelevanceCache } from '../../app/utils/rag_relevance_setting.js'
import { stampsMatch } from '../../app/utils/eval/retrieval_run.js'

async function fixture(overrides: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'nomad-eval-parity-'))
  const goldenPath = join(dir, 'goldens.jsonl')
  await writeFile(
    goldenPath,
    JSON.stringify({ id: 'example', query: 'test question', relevantDocIds: ['low'] }) + '\n'
  )
  const calls: unknown[][] = []
  const messages: string[] = []
  const chunks = [{ text: 'low score', score: 0.5, metadata: { source: 'low.md' } }]
  const judge = {
    judge: async (_question: string, rows: typeof chunks) => ({
      kept: rows,
      judged: true,
      rejected: 0,
    }),
  }
  const rag = {
    searchSimilarDocuments: async (...args: unknown[]) => {
      calls.push(args)
      return chunks.filter((chunk) => chunk.score >= Number(args[4] ?? 0))
    },
  }
  const command = Object.create(EvalRetrieval.prototype)
  Object.defineProperties(command, {
    app: {
      value: { container: { make: async (type: unknown) => (type === RagService ? rag : judge) } },
    },
    logger: {
      value: Object.fromEntries(
        ['info', 'success', 'warning', 'error'].map((name) => [
          name,
          (message: string) => messages.push(message),
        ])
      ),
    },
  })
  Object.assign(command, { goldens: goldenPath, out: join(dir, 'report.json'), ...overrides })
  return {
    command,
    calls,
    messages,
    judge,
    readReport: async () => JSON.parse(await readFile(command.out, 'utf8')),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

test.group('retrieval evaluation parity', (group) => {
  const original = KVStore.getValue
  group.each.setup(() => {
    KVStore.getValue = (async () => '0.62') as typeof original
    invalidateMinRelevanceCache()
  })
  group.each.teardown(() => {
    KVStore.getValue = original
    invalidateMinRelevanceCache()
  })

  test('uses the live chat floor and stamps it in the report', async ({ assert }) => {
    const f = await fixture()
    try {
      await f.command.run()
      assert.equal(f.calls[0][4], 0.62)
      const report = await f.readReport()
      assert.equal(report.stamp.minFinalScore, 0.62)
      assert.equal(report.totals.emptyRateOnAnswerable, 1)
    } finally {
      await f.cleanup()
    }
  })
  test('explicit zero preserves an unfiltered evaluation and differs from the chat baseline', async ({
    assert,
  }) => {
    const f = await fixture({ minFinalScore: 0 })
    try {
      await f.command.run()
      const report = await f.readReport()
      assert.equal(report.stamp.minFinalScore, 0)
      assert.equal(report.totals.emptyRateOnAnswerable, 0)
      assert.isFalse(stampsMatch(report.stamp, { ...report.stamp, minFinalScore: 0.62 }))
    } finally {
      await f.cleanup()
    }
  })
  test('a failed judge is not scored as a valid retrieval', async ({ assert }) => {
    const f = await fixture({ minFinalScore: 0, judgeModel: 'judge:test' })
    try {
      f.judge.judge = async (_question, rows) => ({ kept: rows, judged: false, rejected: 0 })
      await f.command.run()
      assert.equal(f.command.exitCode, 1)
      assert.isTrue(f.messages.some((message) => message.includes('Every question failed')))
    } finally {
      await f.cleanup()
    }
  })
  test('a selected judge filters retrieval and is recorded in the report', async ({ assert }) => {
    const f = await fixture({ minFinalScore: 0, judgeModel: 'judge:test' })
    try {
      let seenQuestion = ''
      f.judge.judge = async (question, rows) => {
        seenQuestion = question
        return { kept: [], judged: true, rejected: rows.length }
      }
      await f.command.run()
      const report = await f.readReport()
      assert.equal(seenQuestion, 'test question')
      assert.equal(report.stamp.judgeModel, 'judge:test')
      assert.equal(report.totals.emptyRateOnAnswerable, 1)
      assert.equal(report.excludedQuestions, 0)
    } finally {
      await f.cleanup()
    }
  })
  test('different judge models cannot be compared as equivalent runs', ({ assert }) => {
    const stamp = {
      collection: '(all)',
      embeddingModel: 'test',
      topK: 10,
      scoreThreshold: 0.3,
      minFinalScore: 0.62,
      judgeModel: null,
    }
    assert.isFalse(stampsMatch(stamp, { ...stamp, judgeModel: 'judge:test' } as never))
  })
  for (const minFinalScore of [Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.1]) {
    test(`rejects invalid final floor ${minFinalScore} before retrieval`, async ({ assert }) => {
      const f = await fixture({ minFinalScore })
      try {
        await f.command.run()
        assert.equal(f.command.exitCode, 1)
        assert.lengthOf(f.calls, 0)
      } finally {
        await f.cleanup()
      }
    })
  }
})
