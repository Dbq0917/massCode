import type { Dirent } from 'node:fs'
import type { NotesRuntimeCache } from './types'
import { lstat, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { log } from '../../../../../utils'
import { parseNotesAssetName } from './assets'
import {
  discoverNotesAssetReferences,
  isNotesAssetReferenceSnapshotCurrent,
} from './assetsMigration'

export interface NotesAssetsCleanupOptions {
  dryRun?: boolean
  isCancelled?: () => boolean
}

export interface NotesAssetsCleanupSummary {
  candidates: number
  complete: boolean
  deferred: boolean
  deleted: number
  errors: number
  referenced: number
  retained: number
  scanned: number
}

function emptySummary(
  complete: boolean,
  deferred: boolean,
  referenced = 0,
): NotesAssetsCleanupSummary {
  return {
    candidates: 0,
    complete,
    deferred,
    deleted: 0,
    errors: 0,
    referenced,
    retained: 0,
    scanned: 0,
  }
}

/**
 * Удаляет управляемые Notes assets, на которые не ссылается ни одна заметка.
 *
 * Это mark-and-sweep с жёстким условием: удаление начинается только после
 * полного сбора ссылок по всем заметкам (включая trash). Если хотя бы одна
 * заметка недоступна локально, снимок неполный и sweep ничего не трогает.
 * Перед удалением дополнительно проверяется, что заметки не изменились после
 * сбора ссылок.
 */
export async function runNotesAssetsCleanup(
  cache: NotesRuntimeCache,
  options: NotesAssetsCleanupOptions = {},
): Promise<NotesAssetsCleanupSummary> {
  if (cache.state.provisional || options.isCancelled?.()) {
    return emptySummary(false, true)
  }

  const discovery = discoverNotesAssetReferences(cache)
  const summary = emptySummary(
    discovery.complete,
    !discovery.complete,
    discovery.fileNames.size,
  )
  if (!discovery.complete) {
    return summary
  }

  let entries: Dirent[]
  try {
    entries = await readdir(cache.paths.assetsPath, { withFileTypes: true })
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return summary
    }

    summary.errors += 1
    summary.deferred = true
    log('storage:notes:assets-cleanup-list', error)
    return summary
  }

  if (!isNotesAssetReferenceSnapshotCurrent(cache, discovery)) {
    summary.complete = false
    summary.deferred = true
    return summary
  }

  for (const entry of entries) {
    if (options.isCancelled?.()) {
      summary.deferred = true
      break
    }

    if (!entry.isFile()) {
      continue
    }

    const parsedName = parseNotesAssetName(entry.name)
    if (!parsedName) {
      continue
    }

    summary.scanned += 1
    if (discovery.fileNames.has(parsedName.fileName)) {
      summary.retained += 1
      continue
    }

    const absolutePath = path.join(cache.paths.assetsPath, parsedName.fileName)

    try {
      const stats = await lstat(absolutePath)
      if (stats.isSymbolicLink() || !stats.isFile()) {
        summary.retained += 1
        continue
      }

      summary.candidates += 1
      if (options.dryRun) {
        continue
      }
      if (options.isCancelled?.()) {
        summary.deferred = true
        break
      }

      await unlink(absolutePath)
      summary.deleted += 1
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue
      }

      summary.errors += 1
      log('storage:notes:assets-cleanup-item', error)
    }
  }

  return summary
}
