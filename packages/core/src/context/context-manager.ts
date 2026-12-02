import fs from 'node:fs/promises';
import path from 'node:path';
import type { StudioLogEntry } from '../types.js';

export interface ContextManagerOptions {
  maxLogLines?: number;
  logFlushDelayMs?: number;
}

export interface TreeViewOptions {
  maxDepth?: number;
  maxLines?: number;
  summary?: boolean;
}

export interface TreeDiffPatch {
  upserts?: Record<string, string>;
  deletes?: string[];
}

class RingBuffer<T> {
  private buffer: Array<T | undefined>;
  private head = 0;
  private count = 0;
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(1, capacity);
    this.buffer = new Array<T | undefined>(this.capacity);
  }

  push(item: T): void {
    const index = (this.head + this.count) % this.capacity;
    if (this.count < this.capacity) {
      this.buffer[index] = item;
      this.count++;
    } else {
      this.buffer[this.head] = item;
      this.head = (this.head + 1) % this.capacity;
    }
  }

  pushMany(items: readonly T[]): void {
    for (const item of items) {
      this.push(item);
    }
  }

  clear(): void {
    this.buffer.fill(undefined);
    this.head = 0;
    this.count = 0;
  }

  toArray(): T[] {
    const result: T[] = new Array(this.count);
    for (let i = 0; i < this.count; i++) {
      result[i] = this.buffer[(this.head + i) % this.capacity] as T;
    }
    return result;
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(tmpPath, content, 'utf8');
  await fs.rename(tmpPath, filePath);
}

function getLineIndentDepth(line: string): number {
  const match = line.match(/^(\s*)/);
  const spaces = match ? match[1].length : 0;
  return Math.floor(spaces / 2);
}

function parseTreeSections(treeText: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  const lines = treeText.replace(/\r\n/g, '\n').split('\n');
  let currentRoot: string | null = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    const depth = getLineIndentDepth(line);
    if (depth === 0) {
      currentRoot = line.trim();
      if (!sections.has(currentRoot)) {
        sections.set(currentRoot, []);
      }
      sections.get(currentRoot)!.push(line);
    } else if (currentRoot !== null) {
      sections.get(currentRoot)!.push(line);
    }
  }

  return sections;
}

function formatTreeWithDepthLimit(treeText: string, maxDepth: number): string {
  const lines = treeText.replace(/\r\n/g, '\n').split('\n').filter(l => l.trim().length > 0);
  const output: string[] = [];
  let hiddenCount = 0;
  let hiddenIndent = '';

  const flushHidden = () => {
    if (hiddenCount > 0) {
      output.push(`${hiddenIndent}... (${hiddenCount} more descendants)`);
      hiddenCount = 0;
    }
  };

  for (const line of lines) {
    const depth = getLineIndentDepth(line);
    if (depth <= maxDepth) {
      flushHidden();
      output.push(line);
      if (depth === maxDepth) {
        const leadingSpaces = line.match(/^(\s*)/)?.[1] ?? '';
        hiddenIndent = `${leadingSpaces}  `;
      }
    } else {
      hiddenCount++;
    }
  }

  flushHidden();
  return output.join('\n');
}

function summarizeTree(treeText: string): string {
  const lines = treeText.replace(/\r\n/g, '\n').split('\n').filter(l => l.trim().length > 0);
  if (lines.length === 0) {
    return 'Empty tree (0 instances)';
  }

  const rootCounts = new Map<string, number>();
  const classCounts = new Map<string, number>();
  let currentRoot = 'Root';

  for (const line of lines) {
    const depth = getLineIndentDepth(line);
    const trimmed = line.trim();
    if (depth === 0) {
      currentRoot = trimmed;
      rootCounts.set(currentRoot, (rootCounts.get(currentRoot) ?? 0) + 1);
    } else {
      rootCounts.set(currentRoot, (rootCounts.get(currentRoot) ?? 0) + 1);
    }

    const classMatch = trimmed.match(/\[([^\]]+)\]\s*$/);
    const className = classMatch ? classMatch[1] : 'Service';
    classCounts.set(className, (classCounts.get(className) ?? 0) + 1);
  }

  const summaryLines: string[] = [`Tree Summary (${lines.length} instances):`];
  for (const [root, count] of rootCounts.entries()) {
    summaryLines.push(`  ${root}: ${count} instances`);
  }

  const topClasses = [...classCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([cls, count]) => `${cls}=${count}`)
    .join(', ');
  if (topClasses) {
    summaryLines.push(`Top classes: ${topClasses}`);
  }

  return summaryLines.join('\n');
}

export class ContextManager {
  private dotDir: string;
  private logPath: string;
  private treePath: string;
  private logRing: RingBuffer<string>;
  private logFlushDelayMs: number;
  private logFlushTimer: NodeJS.Timeout | null = null;
  private logDirty = false;
  private logWriteQueue: Promise<void> = Promise.resolve();

  private treeText = '';
  private lastWrittenTree: string | null = null;
  private treeSections: Map<string, string[]> = new Map();
  private treeWriteQueue: Promise<void> = Promise.resolve();

  constructor(projectRoot: string, options: ContextManagerOptions = {}) {
    this.dotDir = path.join(projectRoot, '.studiobridge');
    this.logPath = path.join(this.dotDir, 'output.log');
    this.treePath = path.join(this.dotDir, 'tree.txt');
    this.logRing = new RingBuffer<string>(options.maxLogLines ?? 1000);
    this.logFlushDelayMs = options.logFlushDelayMs ?? 25;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.dotDir, { recursive: true });

    try {
      const content = await fs.readFile(this.logPath, 'utf8');
      const lines = content.split(/\r?\n/).filter(Boolean);
      this.logRing.clear();
      this.logRing.pushMany(lines);
    } catch {
      this.logRing.clear();
    }

    try {
      const treeContent = await fs.readFile(this.treePath, 'utf8');
      this.treeText = treeContent.replace(/\r\n/g, '\n');
      this.lastWrittenTree = this.treeText;
      this.treeSections = parseTreeSections(this.treeText);
    } catch {
      this.treeText = '';
      this.lastWrittenTree = null;
      this.treeSections = new Map();
    }
  }

  async appendLogs(entries: StudioLogEntry[]): Promise<void> {
    if (entries.length === 0) return;

    const formatted = entries.map(
      e => `[${e.timestamp}] [${e.level}] ${e.message}`
    );
    this.logRing.pushMany(formatted);
    this.logDirty = true;
    this.scheduleLogFlush();
  }

  private scheduleLogFlush(): void {
    if (this.logFlushTimer) return;

    this.logFlushTimer = setTimeout(() => {
      this.logFlushTimer = null;
      void this.flushLogs();
    }, this.logFlushDelayMs);
    this.logFlushTimer.unref?.();
  }

  private flushLogs(): Promise<void> {
    if (!this.logDirty) {
      return this.logWriteQueue;
    }

    const run = async () => {
      if (!this.logDirty) return;
      this.logDirty = false;
      const lines = this.logRing.toArray();
      const payload = lines.length > 0 ? `${lines.join('\n')}\n` : '';
      try {
        await atomicWriteFile(this.logPath, payload);
      } catch (err) {
        console.error('Failed to write output.log:', err);
      }
    };

    this.logWriteQueue = this.logWriteQueue.then(run, run);
    return this.logWriteQueue;
  }

  async getLogs(): Promise<string> {
    return this.logRing.toArray().join('\n');
  }

  async clearLogs(): Promise<void> {
    if (this.logFlushTimer) {
      clearTimeout(this.logFlushTimer);
      this.logFlushTimer = null;
    }
    this.logRing.clear();
    this.logDirty = false;

    const run = async () => {
      try {
        await atomicWriteFile(this.logPath, '');
      } catch (err) {
        console.error('Failed to clear output.log:', err);
      }
    };

    this.logWriteQueue = this.logWriteQueue.then(run, run);
    await this.logWriteQueue;
  }

  async setTree(treeText: string): Promise<void> {
    const normalized = treeText.replace(/\r\n/g, '\n');
    this.treeText = normalized;
    this.treeSections = parseTreeSections(normalized);
    await this.enqueueTreeWrite(normalized);
  }

  /**
   * Incrementally updates or removes top-level tree sections (e.g., per service)
   * without requiring a full tree payload.
   */
  async applyTreeDiff(patch: TreeDiffPatch): Promise<void> {
    if (patch.deletes) {
      for (const rootName of patch.deletes) {
        this.treeSections.delete(rootName);
      }
    }

    if (patch.upserts) {
      for (const [rootName, sectionText] of Object.entries(patch.upserts)) {
        const lines = sectionText
          .replace(/\r\n/g, '\n')
          .split('\n')
          .filter(l => l.trim().length > 0);
        if (lines.length === 0) {
          this.treeSections.delete(rootName);
        } else {
          this.treeSections.set(rootName, lines);
        }
      }
    }

    const rebuilt = [...this.treeSections.values()]
      .map(sectionLines => sectionLines.join('\n'))
      .join('\n');

    this.treeText = rebuilt;
    await this.enqueueTreeWrite(rebuilt);
  }

  private enqueueTreeWrite(content: string): Promise<void> {
    if (this.lastWrittenTree === content) {
      return this.treeWriteQueue;
    }

    const run = async () => {
      if (this.lastWrittenTree === content) return;
      try {
        await atomicWriteFile(this.treePath, content);
        this.lastWrittenTree = content;
      } catch (err) {
        console.error('Failed to write tree.txt:', err);
      }
    };

    this.treeWriteQueue = this.treeWriteQueue.then(run, run);
    return this.treeWriteQueue;
  }

  async getTree(options?: TreeViewOptions): Promise<string> {
    let text = this.treeText;
    if (!text) {
      try {
        text = (await fs.readFile(this.treePath, 'utf8')).replace(/\r\n/g, '\n');
        this.treeText = text;
        this.lastWrittenTree = text;
        this.treeSections = parseTreeSections(text);
      } catch {
        return '';
      }
    }

    if (!options) {
      return text;
    }

    let result = text;
    if (options.summary) {
      result = summarizeTree(result);
    } else if (options.maxDepth !== undefined) {
      result = formatTreeWithDepthLimit(result, Math.max(0, options.maxDepth));
    }

    if (options.maxLines !== undefined && options.maxLines > 0) {
      const lines = result.split('\n');
      if (lines.length > options.maxLines) {
        const omitted = lines.length - options.maxLines;
        result = `${lines.slice(0, options.maxLines).join('\n')}\n... (${omitted} more lines)`;
      }
    }

    return result;
  }

  /**
   * Flushes all pending asynchronous log and tree writes to disk.
   */
  async flush(): Promise<void> {
    if (this.logFlushTimer) {
      clearTimeout(this.logFlushTimer);
      this.logFlushTimer = null;
    }
    await Promise.all([this.flushLogs(), this.treeWriteQueue]);
  }
}
