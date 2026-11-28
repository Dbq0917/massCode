import type { MarkdownNote, NotesPaths, NotesRuntimeCache } from '../types'
import os from 'node:os'
import path from 'node:path'
import fs from 'fs-extra'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runNotesAssetsCleanup } from '../assetsCleanup'
import {
  discoverNotesAssetReferences,
  isNotesAssetReferenceSnapshotCurrent,
} from '../assetsMigration'
import {
  buildNoteFromIndexMetadata,
  buildNoteIndexMetadata,
} from '../notes'

const { enqueueCloudDownload } = vi.hoisted(() => ({
  enqueueCloudDownload: vi.fn(),
  prioritizeCloudDownload: vi.fn(),
}))

vi.mock('../../../cloudDownloads', () => ({
  enqueueCloudDownload,
  prioritizeCloudDownload: vi.fn(),
}))

vi.mock('../../../../../../utils', () => ({
  log: vi.fn(),
}))

const tempDirs: string[] = []

function createPaths(): NotesPaths {
  const notesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-cleanup-'))
  tempDirs.push(notesRoot)
  const metaDirPath = path.join(notesRoot, '.masscode')

  return {
    assetsPath: path.join(metaDirPath, 'assets'),
    inboxDirPath: path.join(metaDirPath, 'inbox'),
    legacyAssetsPath: path.join(notesRoot, 'assets'),
    metaDirPath,
    notesRoot,
    statePath: path.join(metaDirPath, 'state.json'),
    trashDirPath: path.join(metaDirPath, 'trash'),
  }
}

function assetUrl(fileName: string): string {
  return `![asset](masscode://notes-asset/${fileName})`
}

function writeAsset(paths: NotesPaths, fileName: string, data = 'asset'): void {
  fs.ensureDirSync(paths.assetsPath)
  fs.writeFileSync(path.join(paths.assetsPath, fileName), data)
}

function createNote(
  paths: NotesPaths,
  input: {
    content: string
    id: number
    indexedAssetNames?: string[]
    isDeleted?: boolean
    pendingCloudDownload?: boolean
  },
): MarkdownNote {
  const fileName = `Note ${input.id}.md`
  const filePath = input.isDeleted
    ? `.masscode/trash/${fileName}`
    : fileName
  const absolutePath = path.join(paths.notesRoot, filePath)
  fs.ensureDirSync(path.dirname(absolutePath))
  fs.writeFileSync(
    absolutePath,
    [
      '---',
      `id: ${input.id}`,
      `name: Note ${input.id}`,
      input.isDeleted ? 'isDeleted: 1' : null,
      '---',
      '',
      input.content,
    ]
      .filter(line => line !== null)
      .join('\n'),
  )
  const stats = fs.statSync(absolutePath)

  return {
    content: input.content,
    createdAt: 1,
    description: null,
    filePath,
    folderId: null,
    id: input.id,
    isDeleted: input.isDeleted ? 1 : 0,
    isFavorites: 0,
    ...(input.indexedAssetNames
      ? {
          indexedAssetNames: input.indexedAssetNames,
          indexedAssetSignature: {
            mtimeMs: stats.mtimeMs,
            size: stats.size,
          },
        }
      : {}),
    name: `Note ${input.id}`,
    ...(input.pendingCloudDownload ? { pendingCloudDownload: true } : {}),
    properties: {},
    tags: [],
    updatedAt: 1,
  }
}

function createCache(
  paths: NotesPaths,
  notes: MarkdownNote[],
  stateNotes = notes.map(note => ({
    filePath: note.filePath,
    id: note.id,
  })),
): NotesRuntimeCache {
  return {
    folderById: new Map(),
    noteById: new Map(notes.map(note => [note.id, note])),
    notes,
    paths,
    searchIndex: {} as NotesRuntimeCache['searchIndex'],
    state: {
      counters: { folderId: 0, noteId: notes.length, tagId: 0 },
      folderUi: {},
      folders: [],
      notes: stateNotes,
      tags: [],
      version: 2,
    },
  }
}

afterEach(() => {
  vi.clearAllMocks()
  for (const dirPath of tempDirs.splice(0)) {
    fs.removeSync(dirPath)
  }
})

describe('runNotesAssetsCleanup', () => {
  it('keeps asset references in the note index metadata', () => {
    const paths = createPaths()
    const name = 'abcdefghijklmnop.png'
    const note = createNote(paths, {
      content: assetUrl(name),
      id: 1,
    })
    const stats = fs.statSync(path.join(paths.notesRoot, note.filePath))
    const meta = buildNoteIndexMetadata(note, stats)

    expect(meta.assetNames).toEqual([name])
    expect(
      buildNoteFromIndexMetadata(
        { filePath: note.filePath, id: note.id },
        JSON.parse(JSON.stringify(meta)),
        {
          indexedAssetNames: meta.assetNames,
          indexedAssetSignature: {
            mtimeMs: meta.mtimeMs,
            size: meta.size,
          },
        },
      ).indexedAssetNames,
    ).toEqual([name])
  })

  it('deletes only unreferenced managed assets when all notes are available', async () => {
    const paths = createPaths()
    const usedName = 'abcdefghijklmnop.png'
    const unusedName = 'ponmlkjihgfedcba.jpg'
    const sharedName = 'qrstuvwxyzabcdef.png'
    writeAsset(paths, usedName)
    writeAsset(paths, unusedName)
    writeAsset(paths, sharedName)

    const cache = createCache(paths, [
      createNote(paths, {
        content: `${assetUrl(usedName)} ${assetUrl(sharedName)}`,
        id: 1,
      }),
      createNote(paths, {
        content: assetUrl(sharedName),
        id: 2,
      }),
    ])

    const summary = await runNotesAssetsCleanup(cache)

    expect(summary.complete).toBe(true)
    expect(summary.referenced).toBe(2)
    expect(summary.deleted).toBe(1)
    expect(summary.scanned).toBe(3)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, usedName))).toBe(true)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, sharedName))).toBe(true)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, unusedName))).toBe(
      false,
    )
  })

  it('keeps assets referenced only by trashed notes', async () => {
    const paths = createPaths()
    const trashOnlyName = 'abcdefghijklmnop.png'
    const unusedName = 'ponmlkjihgfedcba.jpg'
    writeAsset(paths, trashOnlyName)
    writeAsset(paths, unusedName)

    const cache = createCache(paths, [
      createNote(paths, {
        content: assetUrl(trashOnlyName),
        id: 1,
        isDeleted: true,
      }),
    ])

    const summary = await runNotesAssetsCleanup(cache)

    expect(summary.deleted).toBe(1)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, trashOnlyName))).toBe(
      true,
    )
    expect(fs.pathExistsSync(path.join(paths.assetsPath, unusedName))).toBe(
      false,
    )
  })

  it('does not delete anything while any note is still a cloud placeholder', async () => {
    const paths = createPaths()
    const name = 'abcdefghijklmnop.png'
    writeAsset(paths, name)

    const cache = createCache(paths, [
      createNote(paths, {
        content: '',
        id: 1,
        pendingCloudDownload: true,
      }),
    ])

    const summary = await runNotesAssetsCleanup(cache)

    expect(summary.complete).toBe(false)
    expect(summary.deferred).toBe(true)
    expect(summary.deleted).toBe(0)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, name))).toBe(true)
    expect(enqueueCloudDownload).toHaveBeenCalledWith(
      path.join(paths.notesRoot, 'Note 1.md'),
    )
  })

  it('uses fresh indexed references for an unchanged cloud note', async () => {
    const paths = createPaths()
    const indexedName = 'abcdefghijklmnop.png'
    const unusedName = 'ponmlkjihgfedcba.jpg'
    writeAsset(paths, indexedName)
    writeAsset(paths, unusedName)

    const cache = createCache(paths, [
      createNote(paths, {
        content: '',
        id: 1,
        indexedAssetNames: [indexedName],
        pendingCloudDownload: true,
      }),
    ])

    const summary = await runNotesAssetsCleanup(cache)

    expect(summary.complete).toBe(true)
    expect(summary.deleted).toBe(1)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, indexedName))).toBe(
      true,
    )
    expect(fs.pathExistsSync(path.join(paths.assetsPath, unusedName))).toBe(
      false,
    )
  })

  it('does not trust indexed references after the cloud file changed', async () => {
    const paths = createPaths()
    const indexedName = 'abcdefghijklmnop.png'
    writeAsset(paths, indexedName)
    const note = createNote(paths, {
      content: '',
      id: 1,
      indexedAssetNames: [indexedName],
      pendingCloudDownload: true,
    })
    fs.appendFileSync(path.join(paths.notesRoot, note.filePath), '\nnew')

    const summary = await runNotesAssetsCleanup(createCache(paths, [note]))

    expect(summary.complete).toBe(false)
    expect(summary.deleted).toBe(0)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, indexedName))).toBe(
      true,
    )
  })

  it('does not trust a cache that is missing an indexed note', async () => {
    const paths = createPaths()
    const name = 'abcdefghijklmnop.png'
    writeAsset(paths, name)
    const missingNote = createNote(paths, { content: '', id: 1 })
    const cache = createCache(paths, [], [
      { filePath: missingNote.filePath, id: missingNote.id },
    ])

    const summary = await runNotesAssetsCleanup(cache)

    expect(summary.complete).toBe(false)
    expect(summary.deferred).toBe(true)
    expect(summary.deleted).toBe(0)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, name))).toBe(true)
  })

  it('reports candidates without deleting them in dry-run mode', async () => {
    const paths = createPaths()
    const usedName = 'abcdefghijklmnop.png'
    const unusedName = 'ponmlkjihgfedcba.jpg'
    writeAsset(paths, usedName)
    writeAsset(paths, unusedName)

    const cache = createCache(paths, [
      createNote(paths, { content: assetUrl(usedName), id: 1 }),
    ])

    const summary = await runNotesAssetsCleanup(cache, { dryRun: true })

    expect(summary.candidates).toBe(1)
    expect(summary.deleted).toBe(0)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, unusedName))).toBe(
      true,
    )
  })

  it('invalidates the reference snapshot when a note changes before deletion', () => {
    const paths = createPaths()
    const name = 'abcdefghijklmnop.png'
    writeAsset(paths, name)
    const note = createNote(paths, {
      content: `long enough body ${assetUrl(name)}`,
      id: 1,
    })
    const cache = createCache(paths, [note])
    const discovery = discoverNotesAssetReferences(cache)

    fs.writeFileSync(
      path.join(paths.notesRoot, note.filePath),
      '---\nid: 1\n---\nchanged',
    )

    expect(discovery.complete).toBe(true)
    expect(isNotesAssetReferenceSnapshotCurrent(cache, discovery)).toBe(false)
  })

  it('ignores temp names, non-files, and the legacy assets folder', async () => {
    const paths = createPaths()
    const validName = 'abcdefghijklmnop.png'
    const validDirectoryName = 'ponmlkjihgfedcba.jpg'
    writeAsset(paths, validName)
    fs.ensureDirSync(path.join(paths.assetsPath, validDirectoryName))
    fs.writeFileSync(
      path.join(paths.assetsPath, `.${validName}.tmp`),
      'temp',
    )
    fs.ensureDirSync(paths.legacyAssetsPath)
    fs.writeFileSync(
      path.join(paths.legacyAssetsPath, validName),
      'legacy',
    )

    const summary = await runNotesAssetsCleanup(
      createCache(paths, [createNote(paths, { content: '', id: 1 })]),
    )

    expect(summary.deleted).toBe(1)
    expect(fs.pathExistsSync(path.join(paths.assetsPath, validName))).toBe(
      false,
    )
    expect(
      fs.pathExistsSync(path.join(paths.assetsPath, validDirectoryName)),
    ).toBe(true)
    expect(
      fs.pathExistsSync(path.join(paths.legacyAssetsPath, validName)),
    ).toBe(true)
  })
})
