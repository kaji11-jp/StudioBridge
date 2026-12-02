import fs from 'node:fs/promises';
import path from 'node:path';
import type { RojoSourcemapNode, ScriptClassName } from '../types.js';
import {
  WATCHED_DIRECTORIES,
  determineClassName,
  isSyncableScript,
  normalizeRelPath
} from '../utils/script-classifier.js';

const STARTER_PLAYER_CONTAINERS = new Set([
  'StarterPlayerScripts',
  'StarterCharacterScripts'
]);

const MAGIC_COMMENT_MAP: Record<string, ScriptClassName> = {
  '--!server': 'Script',
  '--!client': 'LocalScript',
  '--!module': 'ModuleScript'
};

export class SourcemapGenerator {
  private projectRoot: string;
  private dotDir: string;
  private sourcemapPath: string;
  private lastWrittenJson: string | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.dotDir = path.join(projectRoot, '.studiobridge');
    this.sourcemapPath = path.join(this.dotDir, 'sourcemap.json');
  }

  async generate(
    existingFilesState?: Record<string, { className: ScriptClassName }>
  ): Promise<RojoSourcemapNode> {
    const rootNode: RojoSourcemapNode = {
      name: 'DataModel',
      className: 'DataModel',
      children: []
    };

    for (const service of WATCHED_DIRECTORIES) {
      const serviceFullPath = path.join(this.projectRoot, service);
      try {
        const stat = await fs.stat(serviceFullPath);
        if (stat.isDirectory()) {
          const children: RojoSourcemapNode[] = [];
          const serviceNode: RojoSourcemapNode = {
            name: service,
            className: service,
            filePaths: [service],
            children
          };
          await this.buildDirectoryTree(
            serviceFullPath,
            service,
            service,
            children,
            existingFilesState
          );
          if (children.length === 0) {
            delete serviceNode.children;
          }
          rootNode.children!.push(serviceNode);
        }
      } catch {
        // Service directory does not exist on disk, skip
      }
    }

    const jsonContent = JSON.stringify(rootNode, null, 2);
    await this.writeSourcemapAtomically(jsonContent);

    return rootNode;
  }

  private async writeSourcemapAtomically(jsonContent: string): Promise<void> {
    const run = async () => {
      if (this.lastWrittenJson === jsonContent) {
        try {
          await fs.access(this.sourcemapPath);
          return;
        } catch {
          // File missing on disk, proceed with write
        }
      }

      const tmpPath = `${this.sourcemapPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await fs.mkdir(this.dotDir, { recursive: true });
        await fs.writeFile(tmpPath, jsonContent, 'utf8');
        await fs.rename(tmpPath, this.sourcemapPath);
        this.lastWrittenJson = jsonContent;
      } catch (err) {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        console.error('Failed to write sourcemap.json:', err);
      }
    };

    this.writeQueue = this.writeQueue.then(run, run);
    await this.writeQueue;
  }

  private async readFirstLine(filePath: string): Promise<string | undefined> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(filePath, 'r');
      const buffer = Buffer.alloc(256);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === 0) return undefined;
      const chunk = buffer.toString('utf8', 0, bytesRead);
      return chunk.split(/\r?\n/, 1)[0]?.trim();
    } catch {
      return undefined;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private async resolveScriptClassName(
    scriptFullPath: string,
    scriptRelPath: string,
    existingClassName?: ScriptClassName
  ): Promise<ScriptClassName> {
    const firstLine = await this.readFirstLine(scriptFullPath);
    if (firstLine && MAGIC_COMMENT_MAP[firstLine]) {
      return MAGIC_COMMENT_MAP[firstLine];
    }

    if (scriptRelPath.endsWith('.server.luau')) {
      return 'Script';
    }
    if (scriptRelPath.endsWith('.client.luau')) {
      return 'LocalScript';
    }

    return determineClassName(scriptRelPath, firstLine, existingClassName);
  }

  private getScriptBaseName(fileName: string): string {
    if (fileName.endsWith('.server.luau')) {
      return fileName.slice(0, -'.server.luau'.length);
    }
    if (fileName.endsWith('.client.luau')) {
      return fileName.slice(0, -'.client.luau'.length);
    }
    return path.basename(fileName, '.luau');
  }

  private async findInitScript(dirFullPath: string): Promise<string | null> {
    for (const candidate of ['init.luau', 'init.server.luau', 'init.client.luau']) {
      try {
        const stat = await fs.stat(path.join(dirFullPath, candidate));
        if (stat.isFile()) {
          return candidate;
        }
      } catch {
        // Not found
      }
    }
    return null;
  }

  private async buildDirectoryTree(
    dirFullPath: string,
    dirRelPath: string,
    serviceName: string,
    parentChildren: RojoSourcemapNode[],
    existingFilesState?: Record<string, { className: ScriptClassName }>,
    skipFileName?: string
  ): Promise<void> {
    const entries = await fs.readdir(dirFullPath, { withFileTypes: true });

    const filesByName = new Map<string, string>();
    const subDirsByName = new Map<string, string>();

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (skipFileName && entry.name === skipFileName) continue;

      if (entry.isFile() && entry.name.endsWith('.luau')) {
        const relPath = normalizeRelPath(path.join(dirRelPath, entry.name));
        if (!isSyncableScript(relPath)) continue;

        const baseName = this.getScriptBaseName(entry.name);
        filesByName.set(baseName, entry.name);
      } else if (entry.isDirectory()) {
        subDirsByName.set(entry.name, entry.name);
      }
    }

    const nodes: RojoSourcemapNode[] = [];
    const processedDirNames = new Set<string>();

    // Process script files (and any companion directory with matching name)
    for (const [baseName, fileName] of filesByName.entries()) {
      const scriptFullPath = path.join(dirFullPath, fileName);
      const scriptRelPath = normalizeRelPath(path.join(dirRelPath, fileName));
      const existing = existingFilesState?.[scriptRelPath];
      const className = await this.resolveScriptClassName(
        scriptFullPath,
        scriptRelPath,
        existing?.className
      );

      const children: RojoSourcemapNode[] = [];
      const scriptNode: RojoSourcemapNode = {
        name: baseName,
        className,
        filePaths: [scriptRelPath]
      };

      if (subDirsByName.has(baseName)) {
        processedDirNames.add(baseName);
        const childDirFullPath = path.join(dirFullPath, baseName);
        const childDirRelPath = normalizeRelPath(path.join(dirRelPath, baseName));
        await this.buildDirectoryTree(
          childDirFullPath,
          childDirRelPath,
          serviceName,
          children,
          existingFilesState
        );
      }

      if (children.length > 0) {
        scriptNode.children = children;
      }
      nodes.push(scriptNode);
    }

    // Process remaining directories (Folder, StarterPlayerScripts, or Rojo init.* container)
    for (const [dirName] of subDirsByName.entries()) {
      if (processedDirNames.has(dirName)) continue;

      const childDirFullPath = path.join(dirFullPath, dirName);
      const folderRelPath = normalizeRelPath(path.join(dirRelPath, dirName));
      const initFile = await this.findInitScript(childDirFullPath);

      const children: RojoSourcemapNode[] = [];

      if (initFile) {
        const initFullPath = path.join(childDirFullPath, initFile);
        const initRelPath = normalizeRelPath(path.join(folderRelPath, initFile));
        const existing = existingFilesState?.[initRelPath];
        const className = await this.resolveScriptClassName(
          initFullPath,
          initRelPath,
          existing?.className
        );

        await this.buildDirectoryTree(
          childDirFullPath,
          folderRelPath,
          serviceName,
          children,
          existingFilesState,
          initFile
        );

        const initNode: RojoSourcemapNode = {
          name: dirName,
          className,
          filePaths: [initRelPath]
        };
        if (children.length > 0) {
          initNode.children = children;
        }
        nodes.push(initNode);
      } else {
        const folderClassName =
          serviceName === 'StarterPlayer' &&
          dirRelPath === 'StarterPlayer' &&
          STARTER_PLAYER_CONTAINERS.has(dirName)
            ? dirName
            : 'Folder';

        await this.buildDirectoryTree(
          childDirFullPath,
          folderRelPath,
          serviceName,
          children,
          existingFilesState
        );

        const folderNode: RojoSourcemapNode = {
          name: dirName,
          className: folderClassName,
          filePaths: [folderRelPath]
        };
        if (children.length > 0) {
          folderNode.children = children;
        }
        nodes.push(folderNode);
      }
    }

    nodes.sort((a, b) => a.name.localeCompare(b.name));
    parentChildren.push(...nodes);
  }
}
