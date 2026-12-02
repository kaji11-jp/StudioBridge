import path from 'node:path';
import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { watch, type FSWatcher } from 'chokidar';
import type { SyncEvent } from '../types.js';
import type { StateManager } from '../state/state-manager.js';
import {
  WATCHED_DIRECTORIES,
  determineClassName,
  isSyncableScript,
  isWatchedPath,
  normalizeRelPath
} from '../utils/script-classifier.js';
import { computeHash } from '../utils/hash.js';

export interface FileWatcherOptions {
  projectRoot: string;
  debounceMs?: number;
}

interface PendingChange {
  type: 'upsert' | 'delete';
  timer: NodeJS.Timeout;
  seq: number;
}

interface SuppressionEntry {
  expiresAt: number;
  expectedHash?: string;
}

export class FileWatcher extends EventEmitter {
  private projectRoot: string;
  private debounceMs: number;
  private stateManager: StateManager;
  private watcher: FSWatcher | null = null;
  private pendingChanges = new Map<string, PendingChange>();
  private suppressed = new Map<string, SuppressionEntry>();
  private queue: SyncEvent[] = [];
  private processingQueue: Promise<void> = Promise.resolve();
  private eventSeq = 0;
  private stopped = false;

  constructor(options: FileWatcherOptions, stateManager: StateManager) {
    super();
    this.projectRoot = options.projectRoot;
    this.debounceMs = options.debounceMs ?? 150;
    this.stateManager = stateManager;
  }

  async start(): Promise<void> {
    this.stopped = false;
    const watchPaths = WATCHED_DIRECTORIES.map(dir => path.join(this.projectRoot, dir));

    this.watcher = watch(watchPaths, {
      ignored: /(^|[/\\])\../, // ignore dotfiles
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: 100,
        pollInterval: 50
      }
    });

    this.watcher.on('add', (filePath: string) => this.onFileChange('upsert', filePath));
    this.watcher.on('change', (filePath: string) => this.onFileChange('upsert', filePath));
    this.watcher.on('unlink', (filePath: string) => this.onFileChange('delete', filePath));
    this.watcher.on('unlinkDir', (dirPath: string) => this.onDirDelete(dirPath));

    await new Promise<void>(resolve => {
      if (!this.watcher) {
        resolve();
        return;
      }
      const onReady = () => {
        this.watcher?.off('error', onReady);
        resolve();
      };
      this.watcher.once('ready', onReady);
      this.watcher.once('error', onReady);
    });

    await this.scanDiffs();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const item of this.pendingChanges.values()) {
      clearTimeout(item.timer);
    }
    this.pendingChanges.clear();

    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }

    await this.processingQueue;
    this.suppressed.clear();
  }

  /**
   * Suppresses echo-back for a path written/deleted by Studio sync.
   * Cancels any pending local debounce and removes stale queued events for the path.
   */
  suppress(relPath: string, expectedHash?: string, windowMs = 1500): void {
    const normPath = normalizeRelPath(relPath);

    const pending = this.pendingChanges.get(normPath);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingChanges.delete(normPath);
    }

    this.queue = this.queue.filter(e => e.path !== normPath);
    this.suppressed.set(normPath, {
      expiresAt: Date.now() + windowMs,
      expectedHash
    });
  }

  private isSuppressed(normPath: string, type: 'upsert' | 'delete', contentHash?: string): boolean {
    const entry = this.suppressed.get(normPath);
    if (!entry) return false;

    if (Date.now() > entry.expiresAt) {
      this.suppressed.delete(normPath);
      return false;
    }

    if (type === 'delete') {
      return entry.expectedHash === undefined;
    }

    if (entry.expectedHash !== undefined && contentHash !== undefined) {
      return entry.expectedHash === contentHash;
    }

    return false;
  }

  private enqueueProcessing(task: () => Promise<void>): Promise<void> {
    const run = this.processingQueue.then(task, task);
    this.processingQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private onDirDelete(dirPath: string): void {
    if (this.stopped) return;
    const dirRelPath = normalizeRelPath(path.relative(this.projectRoot, dirPath));
    if (!isWatchedPath(dirRelPath)) return;

    const prefix = `${dirRelPath}/`;
    const affectedPaths = new Set<string>();

    for (const filePath of Object.keys(this.stateManager.getAllFiles())) {
      if (filePath.startsWith(prefix)) {
        affectedPaths.add(filePath);
      }
    }

    for (const pendingPath of this.pendingChanges.keys()) {
      if (pendingPath.startsWith(prefix)) {
        affectedPaths.add(pendingPath);
      }
    }

    for (const queued of this.queue) {
      if (queued.path.startsWith(prefix)) {
        affectedPaths.add(queued.path);
      }
    }

    for (const relPath of affectedPaths) {
      this.onFileChange('delete', path.join(this.projectRoot, relPath));
    }
  }

  private onFileChange(type: 'upsert' | 'delete', fullPath: string): void {
    if (this.stopped) return;
    const relPath = normalizeRelPath(path.relative(this.projectRoot, fullPath));
    if (!isSyncableScript(relPath)) return;

    const existingPending = this.pendingChanges.get(relPath);
    if (existingPending) {
      clearTimeout(existingPending.timer);
    }

    const seq = ++this.eventSeq;
    const timer = setTimeout(() => {
      const current = this.pendingChanges.get(relPath);
      if (!current || current.seq !== seq) return;
      this.pendingChanges.delete(relPath);

      void this.enqueueProcessing(() => this.processFileChange(type, relPath, fullPath, seq));
    }, this.debounceMs);

    this.pendingChanges.set(relPath, { type, timer, seq });
  }

  private async processFileChange(
    type: 'upsert' | 'delete',
    relPath: string,
    fullPath: string,
    seq: number
  ): Promise<void> {
    if (this.stopped) return;

    // Skip if a newer event for this path has already been scheduled
    const newerPending = this.pendingChanges.get(relPath);
    if (newerPending && newerPending.seq > seq) {
      return;
    }

    if (type === 'delete') {
      if (this.isSuppressed(relPath, 'delete')) {
        return;
      }

      const existing = this.stateManager.getFileState(relPath);
      if (!existing) return; // Already deleted or unknown

      await this.stateManager.removeFile(relPath);
      const event: SyncEvent = { type: 'delete', path: relPath };
      this.enqueue(event);
      this.emit('change', event);
      return;
    }

    // Upsert
    try {
      const content = await fs.readFile(fullPath, 'utf8');
      if (this.stopped) return;

      const hash = computeHash(content);

      // Block echo-back from Studio writes
      if (this.isSuppressed(relPath, 'upsert', hash) || this.stateManager.isEchoHash(relPath, hash)) {
        return;
      }

      const existingState = this.stateManager.getFileState(relPath);
      const className = determineClassName(relPath, content, existingState?.className);

      // Update state and base cache
      await this.stateManager.updateFile(relPath, content, className);

      const event: SyncEvent = {
        type: 'upsert',
        path: relPath,
        className,
        hash,
        source: content
      };

      this.enqueue(event);
      this.emit('change', event);
    } catch (err: any) {
      if (err.code !== 'ENOENT') {
        console.error(`Error processing file change for ${relPath}:`, err);
      }
    }
  }

  /**
   * Differential sync scan: compares watched local files against StateManager hashes
   * and enqueues only added, modified, or deleted diffs.
   */
  async scanDiffs(): Promise<SyncEvent[]> {
    const emitted: SyncEvent[] = [];

    await this.enqueueProcessing(async () => {
      if (this.stopped) return;

      const trackedFiles = this.stateManager.getAllFiles();
      const seenPaths = new Set<string>();

      for (const dir of WATCHED_DIRECTORIES) {
        const dirFullPath = path.join(this.projectRoot, dir);
        const files = await this.collectLuauFiles(dirFullPath);

        for (const fullPath of files) {
          if (this.stopped) return;
          const relPath = normalizeRelPath(path.relative(this.projectRoot, fullPath));
          if (!isSyncableScript(relPath)) continue;

          seenPaths.add(relPath);

          try {
            const content = await fs.readFile(fullPath, 'utf8');
            const hash = computeHash(content);
            const existing = trackedFiles[relPath];

            if (existing && existing.hash === hash) {
              continue; // Unchanged — skip
            }

            if (this.isSuppressed(relPath, 'upsert', hash)) {
              continue;
            }

            const className = determineClassName(relPath, content, existing?.className);
            await this.stateManager.updateFile(relPath, content, className);

            const event: SyncEvent = {
              type: 'upsert',
              path: relPath,
              className,
              hash,
              source: content
            };
            this.enqueue(event);
            this.emit('change', event);
            emitted.push(event);
          } catch (err: any) {
            if (err.code !== 'ENOENT') {
              console.error(`Error scanning ${relPath}:`, err);
            }
          }
        }
      }

      // Detect files present in state.json that were deleted while offline
      for (const relPath of Object.keys(trackedFiles)) {
        if (this.stopped) return;
        if (seenPaths.has(relPath)) continue;
        if (this.isSuppressed(relPath, 'delete')) continue;

        await this.stateManager.removeFile(relPath);
        const event: SyncEvent = { type: 'delete', path: relPath };
        this.enqueue(event);
        this.emit('change', event);
        emitted.push(event);
      }
    });

    return emitted;
  }

  private async collectLuauFiles(dirPath: string): Promise<string[]> {
    const results: string[] = [];
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          results.push(...(await this.collectLuauFiles(full)));
        } else if (entry.isFile() && entry.name.endsWith('.luau')) {
          results.push(full);
        }
      }
    } catch (err: any) {
      if (err.code !== 'ENOENT') {
        console.error(`Error reading directory ${dirPath}:`, err);
      }
    }
    return results;
  }

  private enqueue(event: SyncEvent): void {
    // Remove existing event for same path if pending in queue
    this.queue = this.queue.filter(e => e.path !== event.path);
    this.queue.push(event);
  }

  /**
   * Sorts queue in order:
   * 1. Delete events (deepest first)
   * 2. Upsert events (shallowest first)
   */
  drainQueue(): SyncEvent[] {
    if (this.queue.length === 0) return [];

    const deletes = this.queue
      .filter(e => e.type === 'delete')
      .sort((a, b) => b.path.split('/').length - a.path.split('/').length);

    const upserts = this.queue
      .filter(e => e.type === 'upsert')
      .sort((a, b) => a.path.split('/').length - b.path.split('/').length);

    const result = [...deletes, ...upserts];
    this.queue = [];
    return result;
  }

  hasPending(): boolean {
    return this.queue.length > 0;
  }
}
