import fs from 'node:fs/promises';
import path from 'node:path';
import type { StateMap, FileState, ScriptClassName } from '../types.js';
import { computeHash, normalizeContent } from '../utils/hash.js';
import { normalizeRelPath } from '../utils/script-classifier.js';

export class StateManager {
  private projectRoot: string;
  private dotDir: string;
  private stateFilePath: string;
  private cacheDir: string;
  private state: StateMap = { version: '2.0.0', files: {} };
  private writeQueue: Promise<void> = Promise.resolve();
  private tempCounter = 0;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.dotDir = path.join(projectRoot, '.studiobridge');
    this.stateFilePath = path.join(this.dotDir, 'state.json');
    this.cacheDir = path.join(this.dotDir, 'cache');
  }

  private enqueueWrite<T>(op: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(op, op);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async atomicWriteFile(targetPath: string, content: string): Promise<void> {
    const tempPath = `${targetPath}.${process.pid}.${++this.tempCounter}.tmp`;
    try {
      await fs.writeFile(tempPath, content, 'utf8');
      await this.renameWithRetry(tempPath, targetPath);
    } catch (err) {
      await fs.unlink(tempPath).catch(() => {});
      throw err;
    }
  }

  private async renameWithRetry(src: string, dest: string, maxAttempts = 5): Promise<void> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await fs.rename(src, dest);
        return;
      } catch (err: any) {
        const retryable = err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY';
        if (!retryable || attempt === maxAttempts) {
          throw err;
        }
        await new Promise(resolve => setTimeout(resolve, attempt * 15));
      }
    }
  }

  private async cleanupStaleTempFiles(dir: string): Promise<void> {
    try {
      const entries = await fs.readdir(dir);
      await Promise.all(
        entries
          .filter(name => name.endsWith('.tmp'))
          .map(name => fs.unlink(path.join(dir, name)).catch(() => {}))
      );
    } catch {
      // Ignore cleanup errors
    }
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dotDir, { recursive: true });
    await fs.mkdir(this.cacheDir, { recursive: true });
    await this.cleanupStaleTempFiles(this.dotDir);
    await this.cleanupStaleTempFiles(this.cacheDir);

    try {
      const data = await fs.readFile(this.stateFilePath, 'utf8');
      const loaded = JSON.parse(data) as StateMap;
      if (loaded && typeof loaded === 'object' && loaded.files && typeof loaded.files === 'object') {
        this.state = loaded;
      } else {
        await this.saveState();
      }
    } catch {
      // File does not exist yet or is invalid, will save fresh state
      await this.saveState();
    }
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  private async writeStateNow(): Promise<void> {
    try {
      await this.atomicWriteFile(
        this.stateFilePath,
        JSON.stringify(this.state, null, 2)
      );
    } catch (err) {
      console.error('Failed to save state.json:', err);
    }
  }

  async saveState(): Promise<void> {
    return this.enqueueWrite(() => this.writeStateNow());
  }

  getFileState(relPath: string): FileState | undefined {
    return this.state.files[normalizeRelPath(relPath)];
  }

  /**
   * Checks if the content matches the last known hash (echo suppression)
   */
  isEcho(relPath: string, content: string): boolean {
    const currentHash = computeHash(content);
    const existing = this.getFileState(relPath);
    return existing?.hash === currentHash;
  }

  /**
   * Checks if a precomputed hash matches the last known hash
   */
  isEchoHash(relPath: string, hash: string): boolean {
    const existing = this.getFileState(relPath);
    return existing?.hash === hash;
  }

  /**
   * Updates state and caches the base content atomically
   */
  async updateFile(
    relPath: string,
    content: string,
    className: ScriptClassName
  ): Promise<FileState> {
    const normPath = normalizeRelPath(relPath);
    const hash = computeHash(content);

    return this.enqueueWrite(async () => {
      const fileState: FileState = {
        path: normPath,
        className,
        hash,
        lastSyncedAt: Date.now()
      };

      this.state.files[normPath] = fileState;
      await this.writeStateNow();
      await this.writeBaseCacheNow(normPath, content);
      return fileState;
    });
  }

  async removeFile(relPath: string): Promise<void> {
    const normPath = normalizeRelPath(relPath);
    return this.enqueueWrite(async () => {
      delete this.state.files[normPath];
      await this.writeStateNow();
      await this.deleteBaseCacheNow(normPath);
    });
  }

  getCachePath(relPath: string): string {
    const normPath = normalizeRelPath(relPath);
    // Replace slashes with double underscore or mirror structure
    return path.join(this.cacheDir, normPath.replace(/\//g, '___'));
  }

  private async writeBaseCacheNow(relPath: string, content: string): Promise<void> {
    try {
      const cacheFile = this.getCachePath(relPath);
      await this.atomicWriteFile(cacheFile, normalizeContent(content));
    } catch (err) {
      console.error(`Failed to cache base content for ${relPath}:`, err);
    }
  }

  async saveBaseCache(relPath: string, content: string): Promise<void> {
    return this.enqueueWrite(() => this.writeBaseCacheNow(relPath, content));
  }

  async getBaseCache(relPath: string): Promise<string | null> {
    try {
      const cacheFile = this.getCachePath(relPath);
      return await fs.readFile(cacheFile, 'utf8');
    } catch {
      return null;
    }
  }

  private async deleteBaseCacheNow(relPath: string): Promise<void> {
    try {
      const cacheFile = this.getCachePath(relPath);
      await fs.unlink(cacheFile);
    } catch {
      // Ignore if cache file didn't exist
    }
  }

  async deleteBaseCache(relPath: string): Promise<void> {
    return this.enqueueWrite(() => this.deleteBaseCacheNow(relPath));
  }

  getAllFiles(): Record<string, FileState> {
    return { ...this.state.files };
  }
}
