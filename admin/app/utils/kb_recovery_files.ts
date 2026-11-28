import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { determineFileType } from './fs.js'
import { decideOrphans, filterOrphanCandidates } from './kb_orphan_decision.js'
import type { KbIngestStateValue } from '../../types/kb_ingest_state.js'

export class KbRecoveryStorageError extends Error {}

/** Read original files only. A symlink is not an indexable file or directory. */
async function walk(root: string, files: string[]): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) await walk(path, files)
    else if (entry.isFile() && determineFileType(path) !== 'unknown') files.push(path)
  }
}

export async function discoverRecoveryFiles(
  roots: string[],
  readme: string,
  knownSources: string[],
  reset: boolean
): Promise<string[]> {
  const files: string[] = []
  const scannedRoots: string[] = []
  for (const root of roots) {
    const info = await lstat(root).catch((error) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!info) {
      if (reset && filterOrphanCandidates(knownSources, [root]).length) {
        throw new KbRecoveryStorageError(
          'A library folder with indexed files is unavailable. Reconnect it and try again.'
        )
      }
      continue
    }
    if (!info.isDirectory())
      throw new KbRecoveryStorageError(
        'A knowledge base folder is unavailable. Check its storage and try again.'
      )
    await walk(root, files)
    scannedRoots.push(root)
  }
  if (
    reset &&
    decideOrphans({
      sourcesInQdrant: knownSources,
      filesOnDisk: files,
      embeddableFiles: files,
      scannedRoots,
    }).withheld.length
  ) {
    throw new KbRecoveryStorageError(
      'A library folder is empty or missing many indexed files. Check its storage before resetting the index.'
    )
  }
  const readmeInfo = await lstat(readme).catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (readmeInfo?.isFile()) files.push(readme)
  return files.sort()
}

export function shouldRecoverFile(
  state: KbIngestStateValue | undefined,
  indexed: boolean,
  manual: boolean,
  builtin: boolean
): boolean {
  if (state === 'browse_only') return false
  if (state === 'pending_decision') return !manual
  return !!state || indexed || builtin || !manual
}
