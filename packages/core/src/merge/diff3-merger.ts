import path from 'node:path';
import { merge as diff3Merge } from 'node-diff3';

export interface MergeResult {
  hasConflict: boolean;
  mergedContent?: string;
  conflictBackupContent?: string;
}

export interface DeleteConflictResult {
  hasConflict: boolean;
  conflictBackupContent?: string;
}

export interface DeleteAwareMergeResult extends MergeResult {
  action: 'upsert' | 'delete' | 'conflict-backup';
}

/**
 * Normalizes CRLF and standalone CR line endings to LF.
 */
export function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Normalizes line endings and strips trailing newlines for conflict-free comparison.
 */
export function normalizeForMerge(content: string): string {
  return normalizeLineEndings(content).replace(/\n+$/, '');
}

function restoreTrailingNewline(body: string, preferTrailingNewline: boolean): string {
  if (body.length === 0) {
    return '';
  }
  return preferTrailingNewline ? `${body}\n` : body;
}

/**
 * Formats a `.conflict-<timestamp>.luau` backup path alongside the target file.
 */
export function formatConflictBackupPath(
  filePath: string,
  timestamp: Date = new Date()
): string {
  const safeTimestamp = timestamp.toISOString().replace(/[:.]/g, '-');
  const ext = path.extname(filePath);
  if (!ext) {
    return `${filePath}.conflict-${safeTimestamp}.luau`;
  }
  const baseFile = filePath.slice(0, -ext.length);
  return `${baseFile}.conflict-${safeTimestamp}${ext}`;
}

/**
 * Performs a 3-way merge between Base, Local, and Remote sources.
 * Normalizes CRLF/LF and trailing newlines to avoid false conflicts.
 *
 * @param base The base content when last synchronized
 * @param local The current local file content
 * @param remote The incoming remote content from Roblox Studio
 */
export function perform3WayMerge(
  base: string,
  local: string,
  remote: string
): MergeResult {
  const normBaseRaw = normalizeLineEndings(base);
  const normLocalRaw = normalizeLineEndings(local);
  const normRemoteRaw = normalizeLineEndings(remote);

  const cmpBase = normalizeForMerge(normBaseRaw);
  const cmpLocal = normalizeForMerge(normLocalRaw);
  const cmpRemote = normalizeForMerge(normRemoteRaw);

  const preferTrailingNewline =
    normRemoteRaw.endsWith('\n') || normLocalRaw.endsWith('\n');

  // If local and remote are identical after normalization, no conflict is possible
  if (cmpLocal === cmpRemote) {
    return {
      hasConflict: false,
      mergedContent: restoreTrailingNewline(cmpRemote, preferTrailingNewline)
    };
  }

  // If local did not change (only line endings/trailing newline differed), take remote
  if (cmpLocal === cmpBase) {
    return {
      hasConflict: false,
      mergedContent: restoreTrailingNewline(cmpRemote, normRemoteRaw.endsWith('\n'))
    };
  }

  // If remote did not change (only line endings/trailing newline differed), keep local
  if (cmpRemote === cmpBase) {
    return {
      hasConflict: false,
      mergedContent: restoreTrailingNewline(cmpLocal, normLocalRaw.endsWith('\n'))
    };
  }

  const baseLines = cmpBase.split('\n');
  const localLines = cmpLocal.split('\n');
  const remoteLines = cmpRemote.split('\n');

  // diff3Merge(a, o, b): a = local, o = base (original), b = remote
  const mergeResult = diff3Merge(localLines, baseLines, remoteLines);

  if (!mergeResult.conflict) {
    const mergedBody = mergeResult.result.join('\n');
    return {
      hasConflict: false,
      mergedContent: restoreTrailingNewline(mergedBody, preferTrailingNewline)
    };
  }

  // Conflict occurred:
  // Accept remote to normalize sync, save local to .conflict-<timestamp>.luau
  return {
    hasConflict: true,
    mergedContent: normRemoteRaw,
    conflictBackupContent: normLocalRaw
  };
}

/**
 * Checks whether a remote deletion conflicts with uncommitted local edits.
 * If local has edits relative to base (ignoring CRLF/LF and trailing newline differences),
 * returns `hasConflict: true` with `conflictBackupContent` so the caller can back up
 * the local file to `.conflict-<timestamp>.luau` without data loss.
 */
export function resolveDeleteVsEditConflict(
  base: string | null,
  local: string | null
): DeleteConflictResult {
  if (local === null) {
    return { hasConflict: false };
  }

  const normLocal = normalizeLineEndings(local);

  if (base === null) {
    // Untracked local content would be lost by remote deletion
    return {
      hasConflict: true,
      conflictBackupContent: normLocal
    };
  }

  if (normalizeForMerge(normLocal) === normalizeForMerge(base)) {
    return { hasConflict: false };
  }

  return {
    hasConflict: true,
    conflictBackupContent: normLocal
  };
}

/**
 * Unified 3-way merge supporting both upsert and delete operations.
 */
export function performDeleteAwareMerge(
  base: string | null,
  local: string | null,
  remote: string | null
): DeleteAwareMergeResult {
  if (remote === null) {
    const deleteCheck = resolveDeleteVsEditConflict(base, local);
    if (deleteCheck.hasConflict) {
      return {
        action: 'conflict-backup',
        hasConflict: true,
        conflictBackupContent: deleteCheck.conflictBackupContent
      };
    }
    return {
      action: 'delete',
      hasConflict: false
    };
  }

  const normRemote = normalizeLineEndings(remote);

  if (local === null) {
    return {
      action: 'upsert',
      hasConflict: false,
      mergedContent: normRemote
    };
  }

  if (base === null) {
    if (normalizeForMerge(local) === normalizeForMerge(normRemote)) {
      return {
        action: 'upsert',
        hasConflict: false,
        mergedContent: normRemote
      };
    }
    return {
      action: 'conflict-backup',
      hasConflict: true,
      mergedContent: normRemote,
      conflictBackupContent: normalizeLineEndings(local)
    };
  }

  const mergeResult = perform3WayMerge(base, local, normRemote);
  return {
    action: mergeResult.hasConflict ? 'conflict-backup' : 'upsert',
    ...mergeResult
  };
}
