import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import {
  BridgeEngine,
  BridgeServer,
  StateManager,
  ContextManager,
  SourcemapGenerator,
  FileWatcher,
  computeHash
} from '../dist/index.js';
import type { RojoSourcemapNode, SyncEvent } from '../dist/index.js';

let nextPort = 34910;
function allocatePort(): number {
  return nextPort++;
}

async function createTempProject(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `studiobridge-${prefix}-`));
  await fs.mkdir(path.join(dir, 'ServerScriptService'), { recursive: true });
  await fs.mkdir(path.join(dir, 'ReplicatedStorage'), { recursive: true });
  await fs.mkdir(path.join(dir, 'StarterPlayer', 'StarterPlayerScripts'), { recursive: true });
  await fs.mkdir(path.join(dir, 'StarterPlayer', 'StarterCharacterScripts'), { recursive: true });
  return dir;
}

async function cleanupDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function pollUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
  intervalMs = 50
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

class TestClient {
  public readonly baseUrl: string;
  public token: string = '';

  constructor(port: number) {
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  async initAuth(): Promise<{
    status: string;
    version: string;
    name: string;
    port: number;
    token: string;
    lastStudioConnectedAt: number;
  }> {
    const res = await fetch(`${this.baseUrl}/health`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as any;
    assert.equal(data.status, 'ok');
    assert.ok(typeof data.token === 'string' && data.token.length > 0);
    this.token = data.token;
    return data;
  }

  async request(
    pathname: string,
    init: RequestInit = {}
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.token && !headers.has('X-StudioBridge-Token') && !headers.has('Authorization')) {
      headers.set('X-StudioBridge-Token', this.token);
    }
    return fetch(`${this.baseUrl}${pathname}`, {
      ...init,
      headers
    });
  }

  async postJson(pathname: string, body: unknown): Promise<{ status: number; data: any }> {
    const res = await this.request(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  async getJson(pathname: string, headers?: Record<string, string>): Promise<{ status: number; headers: Headers; data: any }> {
    const res = await this.request(pathname, {
      method: 'GET',
      headers
    });
    const data = res.status === 304 ? null : await res.json();
    return { status: res.status, headers: res.headers, data };
  }

  async pollAll(timeoutMs = 3000): Promise<SyncEvent[]> {
    const collected: SyncEvent[] = [];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { status, data } = await this.getJson('/poll');
      assert.equal(status, 200);
      if (Array.isArray(data.events) && data.events.length > 0) {
        collected.push(...data.events);
      } else if (collected.length > 0) {
        // Give a tiny window for trailing coalesced events
        await sleep(80);
        const followUp = await this.getJson('/poll');
        if (Array.isArray(followUp.data?.events) && followUp.data.events.length > 0) {
          collected.push(...followUp.data.events);
          continue;
        }
        break;
      }
      await sleep(50);
    }
    return collected;
  }
}

interface SseStreamHandle {
  chunks: string[];
  events: Array<{ id?: string; payload: any }>;
  comments: string[];
  close: () => Promise<void>;
}

async function connectSse(
  url: string,
  headers: Record<string, string> = {}
): Promise<SseStreamHandle> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: {
      Accept: 'text/event-stream',
      ...headers
    },
    signal: controller.signal
  });
  assert.equal(res.status, 200);
  assert.ok(res.body, 'SSE response must have a readable body');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  const events: Array<{ id?: string; payload: any }> = [];
  const comments: string[] = [];
  let buffer = '';

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        chunks.push(text);
        buffer += text;

        let sepIndex: number;
        while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
          const rawFrame = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          if (!rawFrame.trim()) continue;

          const lines = rawFrame.split('\n');
          let id: string | undefined;
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith(':')) {
              comments.push(line);
            } else if (line.startsWith('id:')) {
              id = line.slice(3).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length > 0) {
            events.push({
              id,
              payload: JSON.parse(dataLines.join('\n'))
            });
          }
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        throw err;
      }
    }
  })();

  return {
    chunks,
    events,
    comments,
    close: async () => {
      controller.abort();
      await reader.cancel().catch(() => {});
      await pump.catch(() => {});
    }
  };
}

describe('StudioBridge E2E Integration Suite', () => {
  it('baseline: /health, /export, /logs, /tree, clean merge, conflict backup, and /poll', async () => {
    const testDir = await createTempProject('baseline');
    const port = allocatePort();
    const engine = new BridgeEngine({ projectRoot: testDir, port, debounceMs: 50 });

    try {
      await engine.start();
      const client = new TestClient(engine.server.getPort());
      const health = await client.initAuth();
      assert.equal(health.name, 'StudioBridge');
      assert.equal(health.port, port);

      // /export
      const exportRes = await client.postJson('/export', {
        scripts: [
          {
            path: 'ServerScriptService/Main.luau',
            className: 'Script',
            source: 'print("Hello from Studio initial export")\n'
          },
          {
            path: 'ReplicatedStorage/Config.luau',
            className: 'ModuleScript',
            source: 'return { version = "1.0" }\n'
          }
        ]
      });
      assert.equal(exportRes.status, 200);
      assert.equal(exportRes.data.success, true);
      assert.equal(exportRes.data.count, 2);

      const mainContent = await fs.readFile(path.join(testDir, 'ServerScriptService/Main.luau'), 'utf8');
      assert.equal(mainContent, 'print("Hello from Studio initial export")\n');

      // /logs & /tree
      const logPost = await client.postJson('/logs', {
        logs: [{ timestamp: '21:00:00', level: 'INFO', message: 'Test log from Studio' }]
      });
      assert.equal(logPost.status, 200);
      assert.equal(logPost.data.count, 1);

      const logsGet = await client.request('/logs');
      assert.equal(logsGet.status, 200);
      const logsText = await logsGet.text();
      assert.match(logsText, /\[21:00:00\] \[INFO\] Test log from Studio/);

      const treePost = await client.postJson('/tree', { tree: 'Workspace\n  Model [Model]' });
      assert.equal(treePost.status, 200);
      const treeGet = await client.request('/tree');
      assert.equal(treeGet.status, 200);
      assert.match(await treeGet.text(), /Workspace/);

      // Clean 3-way merge
      const mergeTarget = path.join(testDir, 'ServerScriptService/MergeTest.luau');
      const baseContent = 'line1\nline2\nline3\n';
      await fs.writeFile(mergeTarget, baseContent, 'utf8');
      await engine.stateManager.updateFile('ServerScriptService/MergeTest.luau', baseContent, 'Script');
      await fs.writeFile(mergeTarget, 'line1_local\nline2\nline3\n', 'utf8');

      const pushRes = await client.postJson('/push', {
        events: [
          {
            type: 'upsert',
            path: 'ServerScriptService/MergeTest.luau',
            source: 'line1\nline2\nline3_remote\n'
          }
        ]
      });
      assert.equal(pushRes.status, 200);
      assert.equal(pushRes.data.results[0].status, 'merged');
      const mergedFile = await fs.readFile(mergeTarget, 'utf8');
      assert.equal(mergedFile, 'line1_local\nline2\nline3_remote\n');

      // Overlapping conflict + backup
      await fs.writeFile(mergeTarget, 'line1_local\nline2_local_conflict\nline3_remote\n', 'utf8');
      const conflictRes = await client.postJson('/push', {
        events: [
          {
            type: 'upsert',
            path: 'ServerScriptService/MergeTest.luau',
            source: 'line1\nline2_remote_conflict\nline3_remote\n'
          }
        ]
      });
      assert.equal(conflictRes.status, 200);
      assert.equal(conflictRes.data.results[0].status, 'conflict');
      assert.match(conflictRes.data.results[0].conflictFile, /^ServerScriptService\/MergeTest\.conflict-.*\.luau$/);

      const entries = await fs.readdir(path.join(testDir, 'ServerScriptService'));
      assert.ok(entries.some(f => f.startsWith('MergeTest.conflict-') && f.endsWith('.luau')));

      // Drain any prior watcher events, then test /poll after local write
      await sleep(250);
      await client.getJson('/poll');

      await fs.writeFile(path.join(testDir, 'ReplicatedStorage/NewLocal.luau'), '--!module\nreturn {}\n', 'utf8');
      const events = await client.pollAll(3000);
      const created = events.find(e => e.path === 'ReplicatedStorage/NewLocal.luau');
      assert.ok(created, 'Expected /poll to receive NewLocal.luau upsert');
      assert.equal(created.type, 'upsert');
      assert.equal(created.className, 'ModuleScript');
      assert.equal(created.source, '--!module\nreturn {}\n');
    } finally {
      await engine.stop();
      await cleanupDir(testDir);
    }
  });

  it('(a) concurrent Studio + local edits: CRLF/LF normalization, 3-way merge, delete-vs-edit & .conflict backup', async () => {
    const testDir = await createTempProject('merge');
    const port = allocatePort();
    const engine = new BridgeEngine({ projectRoot: testDir, port, debounceMs: 50 });

    try {
      await engine.start();
      const client = new TestClient(engine.server.getPort());
      await client.initAuth();

      const sse = await connectSse(`${client.baseUrl}/events?token=${client.token}`);
      try {
        // 1. CRLF vs LF and trailing newline normalization should NOT cause false conflicts
        const crlfPath = 'ReplicatedStorage/LineEndings.luau';
        const base = 'local a = 1\nlocal b = 2\nlocal c = 3\n';
        await client.postJson('/export', {
          scripts: [{ path: crlfPath, className: 'ModuleScript', source: base }]
        });

        // Local edits line 1 using CRLF without trailing newline
        const fullCrlfPath = path.join(testDir, crlfPath);
        await fs.writeFile(fullCrlfPath, 'local a = 10\r\nlocal b = 2\r\nlocal c = 3', 'utf8');

        // Studio edits line 3 using LF with extra trailing newlines
        const normPush = await client.postJson('/push', {
          events: [
            {
              type: 'upsert',
              path: crlfPath,
              source: 'local a = 1\nlocal b = 2\nlocal c = 30\n\n'
            }
          ]
        });
        assert.equal(normPush.status, 200);
        assert.equal(normPush.data.results[0].status, 'merged');
        const mergedNorm = await fs.readFile(fullCrlfPath, 'utf8');
        assert.equal(mergedNorm.replace(/\r\n/g, '\n').trimEnd(), 'local a = 10\nlocal b = 2\nlocal c = 30');

        const sssFilesAfterNorm = await fs.readdir(path.join(testDir, 'ReplicatedStorage'));
        assert.equal(
          sssFilesAfterNorm.some(f => f.includes('.conflict-')),
          false,
          'CRLF/LF difference must not create a conflict backup'
        );

        // 2. Delete-vs-edit conflict: Studio deletes a file that has uncommitted local edits
        const delPath = 'ServerScriptService/DeleteVsEdit.luau';
        const fullDelPath = path.join(testDir, delPath);
        await client.postJson('/export', {
          scripts: [{ path: delPath, className: 'Script', source: 'print("base")\n' }]
        });

        // Local edits the file
        const localEditedSource = 'print("important local work")\n';
        await fs.writeFile(fullDelPath, localEditedSource, 'utf8');

        // Studio pushes delete
        const delConflictPush = await client.postJson('/push', {
          events: [{ type: 'delete', path: delPath }]
        });
        assert.equal(delConflictPush.status, 200);
        assert.equal(delConflictPush.data.results[0].status, 'conflict');
        const conflictFileRel = delConflictPush.data.results[0].conflictFile as string;
        assert.match(conflictFileRel, /^ServerScriptService\/DeleteVsEdit\.conflict-.*\.luau$/);

        // Original path removed, but local edits are safely preserved in .conflict-<timestamp>.luau
        await assert.rejects(fs.access(fullDelPath));
        const backupContent = await fs.readFile(path.join(testDir, conflictFileRel), 'utf8');
        assert.equal(backupContent, localEditedSource);

        // Verify SSE conflict event was emitted
        await pollUntil(() =>
          sse.events.some(
            e => e.payload?.type === 'conflict' && e.payload?.data?.path === delPath
          )
        );

        // Verify .conflict-*.luau is ignored by FileWatcher (not echoed to /poll) and excluded from sourcemap.json
        await sleep(250);
        const pollAfterConflict = await client.getJson('/poll');
        assert.equal(
          pollAfterConflict.data.events.some((e: SyncEvent) => e.path.includes('.conflict-')),
          false
        );

        const sourcemapRaw = await fs.readFile(path.join(testDir, '.studiobridge', 'sourcemap.json'), 'utf8');
        assert.equal(sourcemapRaw.includes('.conflict-'), false);
      } finally {
        await sse.close();
      }
    } finally {
      await engine.stop();
      await cleanupDir(testDir);
    }
  });

  it('(b) rapid saves, renames, directory deletions: zero echo-back & data integrity', async () => {
    const testDir = await createTempProject('rapid');
    const port = allocatePort();
    const engine = new BridgeEngine({ projectRoot: testDir, port, debounceMs: 60 });

    try {
      await engine.start();
      const client = new TestClient(engine.server.getPort());
      await client.initAuth();

      // 1. Studio -> Local /export and /push must produce ZERO echo-back on /poll
      await client.postJson('/export', {
        scripts: [
          { path: 'ServerScriptService/EchoCheck.luau', className: 'Script', source: 'print("v1")\n' },
          { path: 'ReplicatedStorage/FolderA/Nested1.luau', className: 'ModuleScript', source: 'return 1\n' },
          { path: 'ReplicatedStorage/FolderA/Sub/Nested2.luau', className: 'ModuleScript', source: 'return 2\n' }
        ]
      });
      await client.postJson('/push', {
        events: [
          { type: 'upsert', path: 'ServerScriptService/EchoCheck.luau', source: 'print("v2")\n' }
        ]
      });

      await sleep(300);
      const echoPoll = await client.getJson('/poll');
      assert.equal(echoPoll.status, 200);
      assert.equal(echoPoll.data.events.length, 0, `Expected zero echo-back, got: ${JSON.stringify(echoPoll.data.events)}`);

      // 2. Rapid saves to the same file coalesce cleanly with final content & valid state.json
      const rapidPath = path.join(testDir, 'ServerScriptService/EchoCheck.luau');
      for (let i = 1; i <= 15; i++) {
        await fs.writeFile(rapidPath, `print("rapid-${i}")\n`, 'utf8');
      }

      const rapidEvents = await client.pollAll(4000);
      const rapidForFile = rapidEvents.filter(e => e.path === 'ServerScriptService/EchoCheck.luau');
      assert.ok(rapidForFile.length >= 1, 'Expected at least 1 coalesced event for rapid saves');
      const lastRapid = rapidForFile[rapidForFile.length - 1];
      assert.equal(lastRapid.type, 'upsert');
      assert.equal(lastRapid.source, 'print("rapid-15")\n');
      assert.equal(lastRapid.hash, computeHash('print("rapid-15")\n'));

      // 3. File rename / move across directories
      const oldMovePath = path.join(testDir, 'ServerScriptService/EchoCheck.luau');
      const newMoveDir = path.join(testDir, 'ServerScriptService/Moved');
      const newMovePath = path.join(newMoveDir, 'Renamed.luau');
      await fs.mkdir(newMoveDir, { recursive: true });
      await fs.rename(oldMovePath, newMovePath);

      const moveEvents = await client.pollAll(4000);
      const delEventIdx = moveEvents.findIndex(
        e => e.type === 'delete' && e.path === 'ServerScriptService/EchoCheck.luau'
      );
      const upsertEventIdx = moveEvents.findIndex(
        e => e.type === 'upsert' && e.path === 'ServerScriptService/Moved/Renamed.luau'
      );
      assert.ok(delEventIdx !== -1, 'Expected delete event for old path after rename');
      assert.ok(upsertEventIdx !== -1, 'Expected upsert event for new path after rename');
      assert.ok(delEventIdx < upsertEventIdx, 'Deletes must be drained before upserts');

      // 4. Directory deletion removes all nested scripts and cleans state/cache
      await fs.rm(path.join(testDir, 'ReplicatedStorage/FolderA'), { recursive: true, force: true });
      const dirDeleteEvents = await client.pollAll(4000);
      const deletedPaths = dirDeleteEvents.filter(e => e.type === 'delete').map(e => e.path);
      assert.ok(deletedPaths.includes('ReplicatedStorage/FolderA/Nested1.luau'));
      assert.ok(deletedPaths.includes('ReplicatedStorage/FolderA/Sub/Nested2.luau'));

      // Verify state.json is valid JSON and matches current files
      await engine.stateManager.flush();
      const stateJsonRaw = await fs.readFile(path.join(testDir, '.studiobridge', 'state.json'), 'utf8');
      const stateJson = JSON.parse(stateJsonRaw);
      assert.equal(stateJson.files['ReplicatedStorage/FolderA/Nested1.luau'], undefined);
      assert.equal(stateJson.files['ReplicatedStorage/FolderA/Sub/Nested2.luau'], undefined);
      assert.equal(stateJson.files['ServerScriptService/EchoCheck.luau'], undefined);
      assert.ok(stateJson.files['ServerScriptService/Moved/Renamed.luau']);
    } finally {
      await engine.stop();
      await cleanupDir(testDir);
    }
  });

  it('(c) bulk pull/push (120+ files) & strict sourcemap.json structure validation', async () => {
    const testDir = await createTempProject('bulk');
    const port = allocatePort();
    const engine = new BridgeEngine({ projectRoot: testDir, port, debounceMs: 50 });

    try {
      await engine.start();
      const client = new TestClient(engine.server.getPort());
      await client.initAuth();

      // Build 120 scripts across services, nested folders, companion script+folder, and magic comments
      const scripts: Array<{ path: string; className: 'Script' | 'LocalScript' | 'ModuleScript'; source: string }> = [];

      // Companion script + folder pair
      scripts.push({
        path: 'ReplicatedStorage/Companion.luau',
        className: 'ModuleScript',
        source: '--!module\nreturn { root = true }\n'
      });
      scripts.push({
        path: 'ReplicatedStorage/Companion/Helper.luau',
        className: 'ModuleScript',
        source: '--!module\nreturn { helper = true }\n'
      });

      // Magic comment overrides
      scripts.push({
        path: 'ReplicatedStorage/ForcedServer.luau',
        className: 'Script',
        source: '--!server\nprint("forced server")\n'
      });
      scripts.push({
        path: 'ServerScriptService/ForcedClient.luau',
        className: 'LocalScript',
        source: '--!client\nprint("forced client")\n'
      });
      scripts.push({
        path: 'StarterPlayer/StarterPlayerScripts/ClientMain.luau',
        className: 'LocalScript',
        source: '--!client\nprint("player scripts")\n'
      });
      scripts.push({
        path: 'StarterPlayer/StarterCharacterScripts/CharMain.luau',
        className: 'LocalScript',
        source: '--!client\nprint("char scripts")\n'
      });

      // Fill up to 120 scripts total
      for (let i = scripts.length; i < 120; i++) {
        const bucket = i % 3;
        const folder = `Batch${Math.floor(i / 20)}`;
        if (bucket === 0) {
          scripts.push({
            path: `ServerScriptService/${folder}/ServerMod${i}.luau`,
            className: 'Script',
            source: `--!server\nprint("server ${i}")\n`
          });
        } else if (bucket === 1) {
          scripts.push({
            path: `ReplicatedStorage/${folder}/SharedMod${i}.luau`,
            className: 'ModuleScript',
            source: `--!module\nreturn ${i}\n`
          });
        } else {
          scripts.push({
            path: `StarterPlayer/StarterPlayerScripts/${folder}/ClientMod${i}.luau`,
            className: 'LocalScript',
            source: `--!client\nprint("client ${i}")\n`
          });
        }
      }

      // 1. Bulk /export (120 files)
      const exportRes = await client.postJson('/export', { scripts });
      assert.equal(exportRes.status, 200);
      assert.equal(exportRes.data.count, 120);

      // Verify all 120 files exist on disk
      for (const s of scripts) {
        const content = await fs.readFile(path.join(testDir, s.path), 'utf8');
        assert.equal(content, s.source);
      }

      // Zero echo-back after bulk export
      await sleep(300);
      const pollAfterBulkExport = await client.getJson('/poll');
      assert.equal(pollAfterBulkExport.data.events.length, 0);

      // 2. Bulk /push (105 updated files)
      const pushEvents = scripts.slice(0, 105).map((s, idx) => ({
        type: 'upsert' as const,
        path: s.path,
        className: s.className,
        source: `${s.source}-- updated ${idx}\n`
      }));
      const bulkPushRes = await client.postJson('/push', { events: pushEvents });
      assert.equal(bulkPushRes.status, 200);
      assert.equal(bulkPushRes.data.results.length, 105);
      for (const r of bulkPushRes.data.results) {
        assert.equal(r.status, 'synced');
      }

      // Zero echo-back after bulk push
      await sleep(300);
      const pollAfterBulkPush = await client.getJson('/poll');
      assert.equal(pollAfterBulkPush.data.events.length, 0);

      // 3. Strict sourcemap.json validation
      const sourcemapPath = path.join(testDir, '.studiobridge', 'sourcemap.json');
      const sourcemap = JSON.parse(await fs.readFile(sourcemapPath, 'utf8')) as RojoSourcemapNode;

      assert.equal(sourcemap.name, 'DataModel');
      assert.equal(sourcemap.className, 'DataModel');
      assert.ok(Array.isArray(sourcemap.children));

      const findChild = (node: RojoSourcemapNode, name: string): RojoSourcemapNode | undefined =>
        node.children?.find(c => c.name === name);

      const repStorage = findChild(sourcemap, 'ReplicatedStorage');
      const sss = findChild(sourcemap, 'ServerScriptService');
      const starterPlayer = findChild(sourcemap, 'StarterPlayer');
      assert.ok(repStorage && repStorage.className === 'ReplicatedStorage');
      assert.ok(sss && sss.className === 'ServerScriptService');
      assert.ok(starterPlayer && starterPlayer.className === 'StarterPlayer');

      // Validate StarterPlayerScripts & StarterCharacterScripts
      const sps = findChild(starterPlayer, 'StarterPlayerScripts');
      const scs = findChild(starterPlayer, 'StarterCharacterScripts');
      assert.ok(sps && sps.className === 'StarterPlayerScripts');
      assert.ok(scs && scs.className === 'StarterCharacterScripts');

      // Validate magic comment classifications
      const forcedServer = findChild(repStorage, 'ForcedServer');
      assert.ok(forcedServer);
      assert.equal(forcedServer.className, 'Script');

      const forcedClient = findChild(sss, 'ForcedClient');
      assert.ok(forcedClient);
      assert.equal(forcedClient.className, 'LocalScript');

      // Validate companion script + folder pair
      const companion = findChild(repStorage, 'Companion');
      assert.ok(companion);
      assert.equal(companion.className, 'ModuleScript');
      assert.deepEqual(companion.filePaths, ['ReplicatedStorage/Companion.luau']);
      const companionHelper = findChild(companion, 'Helper');
      assert.ok(companionHelper);
      assert.equal(companionHelper.className, 'ModuleScript');

      // Walk entire sourcemap to verify all filePaths use forward slashes, exist on disk, and count all 120 scripts
      let scriptNodeCount = 0;
      const visitedPaths: string[] = [];
      async function validateNode(node: RojoSourcemapNode): Promise<void> {
        if (node.filePaths) {
          for (const fp of node.filePaths) {
            assert.equal(fp.includes('\\'), false, `Backslash found in sourcemap filePath: ${fp}`);
            await fs.access(path.join(testDir, fp));
            visitedPaths.push(fp);
          }
        }
        if (node.className === 'Script' || node.className === 'LocalScript' || node.className === 'ModuleScript') {
          scriptNodeCount++;
        }
        if (node.children) {
          for (const child of node.children) {
            await validateNode(child);
          }
        }
      }
      await validateNode(sourcemap);
      assert.equal(scriptNodeCount, 120, `Expected 120 script nodes in sourcemap, got ${scriptNodeCount}`);
    } finally {
      await engine.stop();
      await cleanupDir(testDir);
    }
  });

  it('(d) security, ETag /poll, auto-port, SSE /events + heartbeat, and server restart recovery', async () => {
    const testDir = await createTempProject('recovery');
    const port = allocatePort();
    const engine1 = new BridgeEngine({ projectRoot: testDir, port, debounceMs: 50 });

    try {
      await engine1.start();
      const client = new TestClient(engine1.server.getPort());
      await client.initAuth();

      // 1. Security checks: missing/invalid token -> 401; untrusted Origin / cross-site -> 403
      const unauthRes = await fetch(`${client.baseUrl}/poll`);
      assert.equal(unauthRes.status, 401);

      const bearerRes = await fetch(`${client.baseUrl}/poll`, {
        headers: { Authorization: `Bearer ${client.token}` }
      });
      assert.equal(bearerRes.status, 200);

      const evilOriginRes = await fetch(`${client.baseUrl}/health`, {
        headers: { Origin: 'https://evil.example' }
      });
      assert.equal(evilOriginRes.status, 403);

      const nullOriginRes = await fetch(`${client.baseUrl}/health`, {
        headers: { Origin: 'null' }
      });
      assert.equal(nullOriginRes.status, 403);

      const crossSiteRes = await fetch(`${client.baseUrl}/health`, {
        headers: { 'Sec-Fetch-Site': 'cross-site' }
      });
      assert.equal(crossSiteRes.status, 403);

      // 2. Lightweight /poll with ETag -> 304 Not Modified
      const poll1 = await client.getJson('/poll');
      assert.equal(poll1.status, 200);
      const etag = poll1.headers.get('etag');
      assert.ok(etag, 'Expected ETag header on /poll');

      const poll304 = await client.getJson('/poll', { 'If-None-Match': etag });
      assert.equal(poll304.status, 304);

      // 3. Auto-port discovery when port is already in use
      const testDir2 = await createTempProject('autoport');
      const engine2 = new BridgeEngine({ projectRoot: testDir2, port, debounceMs: 50 });
      try {
        await engine2.start();
        assert.equal(engine2.server.getPort(), port + 1);
        const sessionRaw = await fs.readFile(path.join(testDir2, '.studiobridge', 'session.json'), 'utf8');
        const session = JSON.parse(sessionRaw);
        assert.equal(session.port, port + 1);
        assert.equal(session.token, engine2.server.getToken());
      } finally {
        await engine2.stop();
        await cleanupDir(testDir2);
      }

      // 4. SSE /events delivery, Last-Event-ID replay, and clean disconnect
      const sse1 = await connectSse(`${client.baseUrl}/events?token=${client.token}`);
      await pollUntil(() => sse1.events.some(e => e.payload?.type === 'status'));
      assert.ok(sse1.comments.some(c => c.includes(': connected')));

      await client.postJson('/export', {
        scripts: [
          { path: 'ServerScriptService/Persist.luau', className: 'Script', source: 'print("persisted")\n' },
          { path: 'ReplicatedStorage/Unchanged.luau', className: 'ModuleScript', source: 'return true\n' }
        ]
      });

      await pollUntil(() =>
        sse1.events.some(e => e.payload?.type === 'sync' && e.payload?.data?.action === 'export')
      );
      const lastSeenId = sse1.events.filter(e => e.id).at(-1)?.id;
      assert.ok(lastSeenId, 'Expected SSE event id on broadcast');

      // Disconnect first SSE client and broadcast another event (must not crash)
      await sse1.close();
      await client.postJson('/logs', {
        logs: [{ timestamp: '12:00:00', level: 'INFO', message: 'While SSE disconnected' }]
      });

      // Reconnect with Last-Event-ID and verify missed log event is replayed
      const sse2 = await connectSse(`${client.baseUrl}/events?token=${client.token}`, {
        'Last-Event-ID': lastSeenId
      });
      try {
        await pollUntil(() =>
          sse2.events.some(e => e.payload?.type === 'log') &&
          sse2.events.some(e => e.payload?.type === 'status' && e.payload?.data?.reconnect === true)
        );
      } finally {
        await sse2.close();
      }

      // 5. Server restart recovery: stop engine1, edit local file offline, start engine3 on same projectRoot
      await engine1.stop();

      await fs.writeFile(
        path.join(testDir, 'ServerScriptService/Persist.luau'),
        'print("edited while server stopped")\n',
        'utf8'
      );

      const restartPort = allocatePort();
      const engine3 = new BridgeEngine({ projectRoot: testDir, port: restartPort, debounceMs: 50 });
      try {
        await engine3.start();
        const client3 = new TestClient(engine3.server.getPort());
        await client3.initAuth();

        // scanDiffs() on start should detect only the offline-modified file, not Unchanged.luau
        const offlineEvents = await client3.pollAll(2000);
        const persistEv = offlineEvents.find(e => e.path === 'ServerScriptService/Persist.luau');
        const unchangedEv = offlineEvents.find(e => e.path === 'ReplicatedStorage/Unchanged.luau');
        assert.ok(persistEv, 'Expected offline edit to be detected on restart');
        assert.equal(persistEv.source, 'print("edited while server stopped")\n');
        assert.equal(unchangedEv, undefined, 'Unchanged file must not be re-emitted on restart');
      } finally {
        await engine3.stop();
      }

      // 6. SSE heartbeat keep-alive verification (using BridgeServer with short 50ms heartbeatIntervalMs)
      const hbDir = await createTempProject('heartbeat');
      const hbPort = allocatePort();
      const sm = new StateManager(hbDir);
      const cm = new ContextManager(hbDir);
      const sg = new SourcemapGenerator(hbDir);
      const fw = new FileWatcher({ projectRoot: hbDir, debounceMs: 50 }, sm);
      await sm.init();
      await cm.init();
      const hbServer = new BridgeServer(
        { port: hbPort, host: '127.0.0.1', projectRoot: hbDir, heartbeatIntervalMs: 50 },
        sm,
        cm,
        sg,
        fw
      );
      try {
        await hbServer.start();
        const sseHb = await connectSse(
          `http://127.0.0.1:${hbServer.getPort()}/events?token=${hbServer.getToken()}`
        );
        try {
          await pollUntil(() => sseHb.comments.filter(c => c.startsWith(': heartbeat')).length >= 2, 2000);
        } finally {
          await sseHb.close();
        }
      } finally {
        await hbServer.stop();
        await cleanupDir(hbDir);
      }
    } finally {
      await engine1.stop().catch(() => {});
      await cleanupDir(testDir);
    }
  });

  it('(e) multi-Studio concurrent servers & multi-client fan-out without echo', async () => {
    const dirA = await createTempProject('multi-a');
    const dirB = await createTempProject('multi-b');
    const basePort = allocatePort();

    const engineA = new BridgeEngine({ projectRoot: dirA, port: basePort, debounceMs: 50 });
    const engineB = new BridgeEngine({ projectRoot: dirB, port: basePort, debounceMs: 50 });

    try {
      await engineA.start();
      await engineB.start();

      // Different projects get distinct ports and expose projectName/projectRoot on /health
      const portA = engineA.server.getPort();
      const portB = engineB.server.getPort();
      assert.notEqual(portA, portB);

      const healthA = await (await fetch(`http://127.0.0.1:${portA}/health`)).json() as any;
      const healthB = await (await fetch(`http://127.0.0.1:${portB}/health`)).json() as any;
      assert.equal(healthA.projectName, path.basename(dirA));
      assert.equal(healthB.projectName, path.basename(dirB));

      // Two Studio clients connected to the same BridgeEngine (engineA)
      const studio1Headers = {
        'X-StudioBridge-Token': healthA.token,
        'X-StudioBridge-Client-Id': 'studio-win-1'
      };
      const studio2Headers = {
        'X-StudioBridge-Token': healthA.token,
        'X-StudioBridge-Client-Id': 'studio-win-2'
      };

      // Register both poll clients
      const init1 = await fetch(`http://127.0.0.1:${portA}/poll`, { headers: studio1Headers });
      const init2 = await fetch(`http://127.0.0.1:${portA}/poll`, { headers: studio2Headers });
      assert.equal(init1.status, 200);
      assert.equal(init2.status, 200);

      // Local edit on disk should be delivered to BOTH Studio clients
      await fs.writeFile(path.join(dirA, 'ServerScriptService/Shared.luau'), 'print("from local")\n', 'utf8');
      await sleep(250);

      const poll1 = await (await fetch(`http://127.0.0.1:${portA}/poll`, { headers: studio1Headers })).json() as any;
      const poll2 = await (await fetch(`http://127.0.0.1:${portA}/poll`, { headers: studio2Headers })).json() as any;
      assert.equal(poll1.events.length, 1);
      assert.equal(poll2.events.length, 1);
      assert.equal(poll1.events[0].path, 'ServerScriptService/Shared.luau');
      assert.equal(poll2.events[0].path, 'ServerScriptService/Shared.luau');

      // Studio 1 pushes an edit -> Studio 2 receives it, Studio 1 does NOT receive echo
      const pushRes = await fetch(`http://127.0.0.1:${portA}/push`, {
        method: 'POST',
        headers: { ...studio1Headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          events: [
            {
              type: 'upsert',
              path: 'ServerScriptService/Shared.luau',
              className: 'Script',
              source: 'print("from studio 1")\n'
            }
          ]
        })
      });
      assert.equal(pushRes.status, 200);

      await sleep(200);
      const afterPush1 = await (await fetch(`http://127.0.0.1:${portA}/poll`, { headers: studio1Headers })).json() as any;
      const afterPush2 = await (await fetch(`http://127.0.0.1:${portA}/poll`, { headers: studio2Headers })).json() as any;
      assert.equal(afterPush1.events.length, 0, 'Sender Studio 1 must not receive its own push as echo');
      assert.equal(afterPush2.events.length, 1, 'Peer Studio 2 must receive Studio 1 push');
      assert.equal(afterPush2.events[0].source, 'print("from studio 1")\n');
    } finally {
      await engineA.stop().catch(() => {});
      await engineB.stop().catch(() => {});
      await cleanupDir(dirA);
      await cleanupDir(dirB);
    }
  });
});
