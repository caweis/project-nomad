import type { StoredFileInfo } from '../../types/rag'

type FileRow = { kind: 'file'; id: string; file: StoredFileInfo }
type HeaderRow = {
  kind: 'group'
  id: string
  label: string
  collection: string | null
  count: number
  activeCount: number
}
export type KbFileRow = FileRow | HeaderRow

function fileRow(file: StoredFileInfo): FileRow {
  return { kind: 'file', id: JSON.stringify(['file', file.source]), file }
}

export function kbFileGroups(
  files: StoredFileInfo[],
  selectedCollection: string | null,
  expanded: ReadonlySet<string>
): KbFileRow[] {
  const sorted = [...files].sort(
    (a, b) => a.fileName.localeCompare(b.fileName) || a.source.localeCompare(b.source)
  )
  if (selectedCollection !== null)
    return sorted.filter((file) => file.collection === selectedCollection).map(fileRow)

  const groups = new Map<string, { header: HeaderRow; files: StoredFileInfo[] }>()
  const individual: FileRow[] = []
  for (const file of sorted) {
    const key =
      file.collection !== null
        ? JSON.stringify(['collection', file.collection])
        : file.isBuiltinDoc
          ? 'help'
          : file.isUserUpload
            ? 'uncategorized'
            : null
    if (key === null) {
      individual.push(fileRow(file))
      continue
    }
    const label = file.collection ?? (file.isBuiltinDoc ? 'NOMAD help' : 'Uncategorized')
    const group = groups.get(key) ?? {
      header: {
        kind: 'group' as const,
        id: key,
        label,
        collection: file.collection,
        count: 0,
        activeCount: 0,
      },
      files: [],
    }
    group.header.count++
    if (file.active) group.header.activeCount++
    group.files.push(file)
    groups.set(key, group)
  }
  const rows: KbFileRow[] = []
  for (const { header, files: members } of [...groups.values()].sort((a, b) =>
    a.header.label.localeCompare(b.header.label)
  )) {
    rows.push(header)
    if (expanded.has(header.id)) rows.push(...members.map(fileRow))
  }
  return [...rows, ...individual]
}
