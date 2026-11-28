import assert from 'node:assert/strict'
import { kbFileGroups } from '../../inertia/lib/kb_file_groups.ts'
import type { StoredFileInfo } from '../../types/rag.ts'

function file(source: string, collection: string | null, isUserUpload = true): StoredFileInfo {
  return {
    source,
    fileName: source.split('/').at(-1)!,
    collection,
    isUserUpload,
    isBuiltinDoc: source.startsWith('/app/docs/'),
    active: false,
    state: 'indexed',
    chunksEmbedded: 1,
    size: 2,
    uploadedAt: null,
  }
}

const files = [
  file('/app/docs/guide.md', null, false),
  file('/app/docs/faq.md', null, false),
  file('/storage/zim/atlas.zim', null, false),
  file('/uploads/guide.pdf', 'Uncategorized'),
  file('/uploads/plain.pdf', null),
  file('/uploads/scope.txt', 'All'),
]
const grouped = kbFileGroups(files, null, new Set())
const headers = grouped.filter((row) => row.kind === 'group')
assert.equal(headers.length, 4)
assert.equal(new Set(headers.map((row) => row.id)).size, 4)
assert.equal(grouped.filter((row) => row.kind === 'file').length, 1)
const expanded = kbFileGroups(files, null, new Set(headers.map((row) => row.id)))
assert.deepEqual(
  expanded.flatMap((row) => (row.kind === 'file' ? [row.file.source] : [])).sort(),
  files.map((row) => row.source).sort()
)
assert.ok(expanded.filter((row) => row.kind === 'file').every((row) => !row.file.active))
assert.deepEqual(
  kbFileGroups(files, 'All', new Set()).flatMap((row) =>
    row.kind === 'file' ? [row.file.source] : []
  ),
  ['/uploads/scope.txt']
)
assert.deepEqual(kbFileGroups([], null, new Set()), [])
console.log('Knowledge Base grouping preserves source identities, switches, and named filters.')
