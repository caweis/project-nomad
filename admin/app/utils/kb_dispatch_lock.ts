import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { lock } from 'proper-lockfile'

/** The admin and queue workers share this storage mount. Only admissions and recovery take the lock. */
export async function withKbDispatchLock<T>(
  run: (ownership: AbortSignal) => Promise<T>
): Promise<T> {
  const storage = join(process.cwd(), 'storage')
  await mkdir(storage, { recursive: true })
  const ownership = new AbortController()
  const release = await lock(storage, {
    lockfilePath: join(storage, '.kb-dispatch.lock'),
    stale: 30_000,
    update: 10_000,
    retries: { forever: true, minTimeout: 30, maxTimeout: 500, randomize: true },
    onCompromised: (error) => ownership.abort(error),
  })
  try {
    return await run(ownership.signal)
  } finally {
    if (!ownership.signal.aborted) await release()
  }
}
