import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import type { SyncEvent, StudioLogEntry, ServerEventPayload, ScriptClassName } from '../types.js';
import type { StateManager } from '../state/state-manager.js';
import type { ContextManager } from '../context/context-manager.js';
import type { SourcemapGenerator } from '../sourcemap/sourcemap-generator.js';
import type { FileWatcher } from '../watcher/file-watcher.js';
import {
  perform3WayMerge,
  resolveDeleteVsEditConflict,
  formatConflictBackupPath,
  normalizeForMerge
} from '../merge/diff3-merger.js';
import { determineClassName, isWatchedPath, normalizeRelPath } from '../utils/script-classifier.js';
import { computeHash } from '../utils/hash.js';

export interface HttpServerOptions {
  port?: number;
  host?: string;
  projectRoot: string;
  autoPort?: boolean;
  maxPortAttempts?: number;
  authToken?: string;
  requireAuth?: boolean;
  heartbeatIntervalMs?: number;
  maxEventHistory?: number;
  shutdownTimeoutMs?: number;
}

interface SseClient {
  res: http.ServerResponse;
  cleanup: () => void;
}

interface BufferedSseEvent {
  id: number;
  payload: ServerEventPayload;
}

interface PollClientState {
  queue: SyncEvent[];
  lastSeenAt: number;
  batchSeq: number;
  emptyEtag: string;
}

const POLL_CLIENT_TTL_MS = 60_000;

export class BridgeServer extends EventEmitter {
  private server: http.Server | null = null;
  private port: number;
  private readonly initialPort: number;
  private readonly host: string;
  private readonly projectRoot: string;
  private readonly autoPort: boolean;
  private readonly maxPortAttempts: number;
  private readonly authToken: string;
  private readonly requireAuth: boolean;
  private readonly heartbeatIntervalMs: number;
  private readonly maxEventHistory: number;
  private readonly shutdownTimeoutMs: number;

  private stateManager: StateManager;
  private contextManager: ContextManager;
  private sourcemapGenerator: SourcemapGenerator;
  private fileWatcher: FileWatcher;

  private sseClients: Set<SseClient> = new Set();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private eventHistory: BufferedSseEvent[] = [];
  private nextEventId: number = 1;

  private inFlightRequests: Set<Promise<void>> = new Set();
  private isStopping: boolean = false;
  private lastStudioConnectedAt: number = 0;

  private pollBatchSeq: number = 0;
  private emptyPollEtag: string = '"poll-0-empty"';
  private pollClients: Map<string, PollClientState> = new Map();
  private readonly onFileWatcherChange: (event: SyncEvent) => void;

  constructor(
    options: HttpServerOptions,
    stateManager: StateManager,
    contextManager: ContextManager,
    sourcemapGenerator: SourcemapGenerator,
    fileWatcher: FileWatcher
  ) {
    super();
    this.initialPort = options.port ?? 34872;
    this.port = this.initialPort;
    this.host = options.host ?? '127.0.0.1';
    this.projectRoot = options.projectRoot;
    this.autoPort = options.autoPort ?? true;
    this.maxPortAttempts = Math.max(1, options.maxPortAttempts ?? 11);
    this.authToken = options.authToken ?? crypto.randomBytes(32).toString('hex');
    this.requireAuth = options.requireAuth ?? true;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15000;
    this.maxEventHistory = options.maxEventHistory ?? 100;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5000;

    this.stateManager = stateManager;
    this.contextManager = contextManager;
    this.sourcemapGenerator = sourcemapGenerator;
    this.fileWatcher = fileWatcher;

    this.onFileWatcherChange = (event: SyncEvent) => {
      this.fanOutEventToPollClients(event);
    };
    this.fileWatcher.on('change', this.onFileWatcherChange);
  }

  getPort(): number {
    return this.port;
  }

  getToken(): string {
    return this.authToken;
  }

  getActiveRequestCount(): number {
    return this.inFlightRequests.size;
  }

  async start(): Promise<void> {
    this.isStopping = false;
    const maxAttempts = this.autoPort ? this.maxPortAttempts : 1;
    let lastError: NodeJS.ErrnoException | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const candidatePort = this.initialPort + attempt;
      try {
        const boundServer = await this.listenOnPort(candidatePort);
        this.server = boundServer;
        const addr = boundServer.address() as AddressInfo | null;
        this.port = addr?.port ?? candidatePort;

        // Forward runtime server errors after startup
        this.server.on('error', err => {
          this.emit('error', err);
        });

        await this.writeSessionFile();
        return;
      } catch (err: any) {
        lastError = err;
        if (err?.code === 'EADDRINUSE' && attempt < maxAttempts - 1) {
          continue;
        }
        break;
      }
    }

    const endPort = this.initialPort + maxAttempts - 1;
    if (lastError?.code === 'EADDRINUSE') {
      const msg = this.autoPort
        ? `Port ${this.initialPort} (and fallback range ${this.initialPort}-${endPort}) are all in use. Close other StudioBridge instances or specify --port <port>.`
        : `Port ${this.initialPort} is already in use. Close the process using it or specify --port <port>.`;
      const wrapped = new Error(msg);
      (wrapped as any).code = 'EADDRINUSE';
      throw wrapped;
    }

    if (lastError?.code === 'EACCES') {
      const wrapped = new Error(
        `Permission denied binding to ${this.host}:${this.initialPort}. Try a port above 1024 with --port <port>.`
      );
      (wrapped as any).code = 'EACCES';
      throw wrapped;
    }

    throw lastError ?? new Error('Failed to start BridgeServer');
  }

  private listenOnPort(port: number): Promise<http.Server> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handleHttpRequest(req, res);
      });

      const onError = (err: NodeJS.ErrnoException) => {
        srv.removeListener('listening', onListening);
        srv.close(() => reject(err));
      };

      const onListening = () => {
        srv.removeListener('error', onError);
        resolve(srv);
      };

      srv.once('error', onError);
      srv.once('listening', onListening);
      srv.listen(port, this.host);
    });
  }

  async stop(): Promise<void> {
    this.isStopping = true;

    this.stopHeartbeat();
    for (const client of Array.from(this.sseClients)) {
      try {
        client.res.end();
      } catch {
        // Ignore write errors on shutdown
      }
      client.cleanup();
    }
    this.sseClients.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>(resolve => {
        srv.close(() => resolve());
      });
    }

    // Wait for in-flight file writes / request handlers before returning
    if (this.inFlightRequests.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.inFlightRequests)),
        new Promise<void>(resolve => setTimeout(resolve, this.shutdownTimeoutMs))
      ]);
    }

    await this.removeSessionFile();
    this.fileWatcher.off('change', this.onFileWatcherChange);
    this.pollClients.clear();
  }

  private pruneExpiredPollClients(now = Date.now()): void {
    for (const [id, client] of this.pollClients.entries()) {
      if (now - client.lastSeenAt > POLL_CLIENT_TTL_MS) {
        this.pollClients.delete(id);
      }
    }
  }

  private getOrCreatePollClient(clientId: string): PollClientState {
    const now = Date.now();
    this.pruneExpiredPollClients(now);
    let client = this.pollClients.get(clientId);
    if (!client) {
      client = {
        queue: [],
        lastSeenAt: now,
        batchSeq: 0,
        emptyEtag: `"poll-${clientId}-0-empty"`
      };
      this.pollClients.set(clientId, client);
    } else {
      client.lastSeenAt = now;
    }
    return client;
  }

  private enqueueEventForClient(client: PollClientState, event: SyncEvent): void {
    client.queue = client.queue.filter(e => e.path !== event.path);
    client.queue.push(event);
  }

  private fanOutEventToPollClients(event: SyncEvent, excludeClientId?: string): void {
    this.pruneExpiredPollClients();
    for (const [id, client] of this.pollClients.entries()) {
      if (excludeClientId && id === excludeClientId) continue;
      this.enqueueEventForClient(client, event);
    }
  }

  private extractClientId(req: http.IncomingMessage, url: URL): string | undefined {
    const headerVal = req.headers['x-studiobridge-client-id'];
    if (typeof headerVal === 'string' && headerVal.trim().length > 0) {
      return headerVal.trim();
    }
    const queryVal = url.searchParams.get('clientId');
    if (queryVal && queryVal.trim().length > 0) {
      return queryVal.trim();
    }
    return undefined;
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    // Validate Host header against DNS rebinding
    if (!this.isValidHost(req.headers.host)) {
      this.sendJson(res, 403, { error: 'Forbidden: invalid Host header' });
      return;
    }

    // Block cross-site browser requests (Fetch Metadata)
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      this.sendJson(res, 403, { error: 'Forbidden: cross-site request blocked' });
      return;
    }

    // Validate Origin header against browser CSRF
    const origin = req.headers.origin;
    if (!this.isAllowedOrigin(origin)) {
      this.sendJson(res, 403, { error: 'Forbidden: untrusted Origin' });
      return;
    }

    // Set strict CORS headers only for allowed localhost origins
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, X-StudioBridge-Token, X-StudioBridge-Client-Id, Authorization, Last-Event-ID, If-None-Match'
      );
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${this.host}:${this.port}`);
    } catch {
      this.sendJson(res, 400, { error: 'Invalid request URL' });
      return;
    }

    const pathname = url.pathname;

    // /health is unauthenticated so Studio plugin & doctor can discover the token
    if (pathname !== '/health' && this.requireAuth && !this.authenticateRequest(req, url)) {
      this.sendJson(res, 401, {
        error: 'Unauthorized: missing or invalid X-StudioBridge-Token'
      });
      return;
    }

    // SSE endpoint is long-lived and should not be tracked as a short in-flight write
    if (pathname === '/events' && req.method === 'GET') {
      this.handleSseConnection(url, req, res);
      return;
    }

    if (this.isStopping) {
      this.sendJson(res, 503, { error: 'Server is shutting down' });
      return;
    }

    const task = (async () => {
      try {
        await this.handleRoute(pathname, req, res, url);
      } catch (err: any) {
        console.error(`Error handling ${req.method} ${pathname}:`, err);
        if (!res.headersSent) {
          this.sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();

    this.inFlightRequests.add(task);
    task.finally(() => {
      this.inFlightRequests.delete(task);
    });
  }

  private isValidHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    const trimmed = hostHeader.trim().toLowerCase();

    // IPv6 loopback: [::1] or [::1]:port
    if (trimmed.startsWith('[')) {
      return /^\[::1\](:\d+)?$/.test(trimmed);
    }

    const colonIdx = trimmed.indexOf(':');
    const hostname = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
    const portPart = colonIdx === -1 ? '' : trimmed.slice(colonIdx + 1);
    if (portPart && !/^\d+$/.test(portPart)) {
      return false;
    }

    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === this.host.toLowerCase();
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) return true;
    if (origin === 'null') return false;

    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      const hostname = parsed.hostname.toLowerCase();
      return (
        hostname === '127.0.0.1' ||
        hostname === 'localhost' ||
        hostname === '[::1]' ||
        hostname === '::1'
      );
    } catch {
      return false;
    }
  }

  private authenticateRequest(req: http.IncomingMessage, url: URL): boolean {
    let provided: string | undefined;

    const headerToken = req.headers['x-studiobridge-token'];
    if (typeof headerToken === 'string' && headerToken.length > 0) {
      provided = headerToken.trim();
    } else if (typeof req.headers.authorization === 'string') {
      const match = req.headers.authorization.match(/^Bearer\s+(.+)$/i);
      if (match) {
        provided = match[1].trim();
      }
    } else {
      const queryToken = url.searchParams.get('token');
      if (queryToken) {
        provided = queryToken.trim();
      }
    }

    if (!provided) return false;

    const expectedBuf = Buffer.from(this.authToken, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    if (expectedBuf.length !== providedBuf.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuf, providedBuf);
  }

  /**
   * Broadcasts Server-Sent Event to connected UI clients
   */
  broadcastEvent(event: ServerEventPayload): void {
    const id = this.nextEventId++;
    this.eventHistory.push({ id, payload: event });
    if (this.eventHistory.length > this.maxEventHistory) {
      this.eventHistory.shift();
    }

    const frame = `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      this.writeSseFrame(client, frame);
    }
  }

  private handleSseConnection(url: URL, req: http.IncomingMessage, res: http.ServerResponse): void {
    res.setTimeout(0);
    req.socket?.setKeepAlive?.(true);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(': connected\n\n');

    let cleaned = false;
    const client: SseClient = {
      res,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        req.off('close', onDisconnect);
        req.off('error', onDisconnect);
        res.off('close', onDisconnect);
        res.off('error', onDisconnect);
        this.sseClients.delete(client);
        if (this.sseClients.size === 0) {
          this.stopHeartbeat();
        }
      }
    };

    const onDisconnect = () => {
      client.cleanup();
    };

    req.on('close', onDisconnect);
    req.on('error', onDisconnect);
    res.on('close', onDisconnect);
    res.on('error', onDisconnect);

    this.sseClients.add(client);
    this.ensureHeartbeat();

    // Replay missed events or send state sync on reconnect
    const rawLastId = req.headers['last-event-id'] ?? url.searchParams.get('lastEventId');
    const lastEventId = typeof rawLastId === 'string' && /^\d+$/.test(rawLastId.trim())
      ? parseInt(rawLastId.trim(), 10)
      : null;

    if (lastEventId !== null) {
      const oldestBufferedId = this.eventHistory[0]?.id ?? this.nextEventId;
      if (this.eventHistory.length > 0 && lastEventId < oldestBufferedId - 1) {
        // History gap: tell client to resync full state
        const resyncPayload: ServerEventPayload = {
          type: 'sync',
          data: {
            action: 'resync',
            files: this.stateManager.getAllFiles()
          },
          timestamp: new Date().toISOString()
        };
        this.writeSseFrame(client, `data: ${JSON.stringify(resyncPayload)}\n\n`);
      } else {
        for (const item of this.eventHistory) {
          if (item.id > lastEventId) {
            this.writeSseFrame(client, `id: ${item.id}\ndata: ${JSON.stringify(item.payload)}\n\n`);
          }
        }
      }
    }

    // Send initial/reconnect status sync event
    const statusPayload: ServerEventPayload = {
      type: 'status',
      data: {
        connected: true,
        reconnect: lastEventId !== null,
        port: this.port,
        fileCount: Object.keys(this.stateManager.getAllFiles()).length,
        lastStudioConnectedAt: this.lastStudioConnectedAt
      },
      timestamp: new Date().toISOString()
    };
    this.writeSseFrame(client, `data: ${JSON.stringify(statusPayload)}\n\n`);
  }

  private writeSseFrame(client: SseClient, frame: string): void {
    if (client.res.writableEnded || client.res.destroyed) {
      client.cleanup();
      return;
    }
    try {
      client.res.write(frame);
    } catch {
      client.cleanup();
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer || this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      const frame = `: heartbeat ${Date.now()}\n\n`;
      for (const client of Array.from(this.sseClients)) {
        this.writeSseFrame(client, frame);
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async handleRoute(
    pathname: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): Promise<void> {
    // 1. GET /health
    if (pathname === '/health' && req.method === 'GET') {
      this.lastStudioConnectedAt = Date.now();
      this.pruneExpiredPollClients();
      this.sendJson(res, 200, {
        status: 'ok',
        version: '2.0.0',
        name: 'StudioBridge',
        port: this.port,
        token: this.authToken,
        projectRoot: this.projectRoot,
        projectName: path.basename(this.projectRoot),
        connectedClients: this.pollClients.size,
        lastStudioConnectedAt: this.lastStudioConnectedAt
      });
      return;
    }

    // 2. POST /export (Initial Studio -> Local pull)
    if (pathname === '/export' && req.method === 'POST') {
      this.lastStudioConnectedAt = Date.now();
      const body = await this.readJsonBody(req);
      const scripts = (body.scripts || []) as Array<{
        path: string;
        className: ScriptClassName;
        source: string;
      }>;

      let writtenCount = 0;
      for (const item of scripts) {
        const relPath = normalizeRelPath(item.path);
        if (!isWatchedPath(relPath)) continue;

        const fullPath = this.resolveSafePath(relPath);
        if (!fullPath) continue;

        this.fileWatcher.suppress(relPath, computeHash(item.source));
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, item.source, 'utf8');

        await this.stateManager.updateFile(relPath, item.source, item.className);
        writtenCount++;
      }

      await this.sourcemapGenerator.generate(this.stateManager.getAllFiles());

      this.broadcastEvent({
        type: 'sync',
        data: { action: 'export', count: writtenCount },
        timestamp: new Date().toISOString()
      });

      this.sendJson(res, 200, { success: true, count: writtenCount });
      return;
    }

    // 3. POST /push (Studio -> Local diffs)
    if (pathname === '/push' && req.method === 'POST') {
      this.lastStudioConnectedAt = Date.now();
      const senderClientId = this.extractClientId(req, url);
      if (senderClientId) {
        this.getOrCreatePollClient(senderClientId);
      }
      const body = await this.readJsonBody(req);
      const events = (body.events || []) as SyncEvent[];
      const results: any[] = [];

      for (const ev of events) {
        const relPath = normalizeRelPath(ev.path);
        if (!isWatchedPath(relPath)) continue;

        const fullPath = this.resolveSafePath(relPath);
        if (!fullPath) continue;

        if (ev.type === 'delete') {
          let localSource: string | null = null;
          try {
            localSource = await fs.readFile(fullPath, 'utf8');
          } catch {
            localSource = null;
          }
          const baseSource = await this.stateManager.getBaseCache(relPath);
          const deleteCheck = resolveDeleteVsEditConflict(baseSource, localSource);

          if (deleteCheck.hasConflict && deleteCheck.conflictBackupContent !== undefined) {
            const conflictPath = formatConflictBackupPath(fullPath);
            const conflictRelPath = normalizeRelPath(path.relative(this.projectRoot, conflictPath));
            this.fileWatcher.suppress(conflictRelPath, computeHash(deleteCheck.conflictBackupContent));
            await fs.mkdir(path.dirname(conflictPath), { recursive: true });
            await fs.writeFile(conflictPath, deleteCheck.conflictBackupContent, 'utf8');

            this.fileWatcher.suppress(relPath);
            try {
              await fs.unlink(fullPath);
            } catch {
              // Already removed
            }
            await this.stateManager.removeFile(relPath);

            this.broadcastEvent({
              type: 'conflict',
              data: {
                path: relPath,
                conflictFile: conflictRelPath
              },
              timestamp: new Date().toISOString()
            });

            results.push({
              path: relPath,
              status: 'conflict',
              conflictFile: conflictRelPath
            });
            continue;
          }

          this.fileWatcher.suppress(relPath);
          try {
            await fs.unlink(fullPath);
          } catch {
            // Already removed
          }
          await this.stateManager.removeFile(relPath);
          this.fanOutEventToPollClients({ type: 'delete', path: relPath }, senderClientId);
          results.push({ path: relPath, status: 'deleted' });
          continue;
        }

        // Upsert
        const remoteSource = ev.source ?? '';
        void (ev.hash || computeHash(remoteSource));

        // Echo check
        if (this.stateManager.isEcho(relPath, remoteSource)) {
          results.push({ path: relPath, status: 'skipped_echo' });
          continue;
        }

        // Read local current content if exists
        let localSource: string | null = null;
        try {
          localSource = await fs.readFile(fullPath, 'utf8');
        } catch {
          localSource = null;
        }

        const baseSource = await this.stateManager.getBaseCache(relPath);
        const className = ev.className || determineClassName(relPath, remoteSource);

        if (localSource !== null && baseSource !== null && normalizeForMerge(localSource) !== normalizeForMerge(baseSource)) {
          // Local has uncommitted changes, 3-way merge is needed
          const merge = perform3WayMerge(baseSource, localSource, remoteSource);

          if (merge.hasConflict) {
            // Conflict occurred:
            // 1. Accept remote source into target file
            this.fileWatcher.suppress(relPath, computeHash(merge.mergedContent!));
            await fs.writeFile(fullPath, merge.mergedContent!, 'utf8');
            await this.stateManager.updateFile(relPath, merge.mergedContent!, className);

            // 2. Save local content to Target.conflict-<timestamp>.luau
            const conflictPath = formatConflictBackupPath(fullPath);
            const conflictRelPath = normalizeRelPath(path.relative(this.projectRoot, conflictPath));
            this.fileWatcher.suppress(conflictRelPath, computeHash(merge.conflictBackupContent!));
            await fs.writeFile(conflictPath, merge.conflictBackupContent!, 'utf8');

            this.broadcastEvent({
              type: 'conflict',
              data: {
                path: relPath,
                conflictFile: conflictRelPath
              },
              timestamp: new Date().toISOString()
            });

            results.push({
              path: relPath,
              status: 'conflict',
              conflictFile: conflictRelPath
            });
            continue;
          } else {
            // Clean 3-way merge
            this.fileWatcher.suppress(relPath, computeHash(merge.mergedContent!));
            await fs.writeFile(fullPath, merge.mergedContent!, 'utf8');
            await this.stateManager.updateFile(relPath, merge.mergedContent!, className);

            this.fanOutEventToPollClients(
              {
                type: 'upsert',
                path: relPath,
                className,
                hash: computeHash(merge.mergedContent!),
                source: merge.mergedContent!
              },
              senderClientId
            );
            results.push({ path: relPath, status: 'merged' });
            continue;
          }
        }

        // Standard update (no local conflict)
        const remoteHash = computeHash(remoteSource);
        this.fileWatcher.suppress(relPath, remoteHash);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, remoteSource, 'utf8');
        await this.stateManager.updateFile(relPath, remoteSource, className);
        this.fanOutEventToPollClients(
          {
            type: 'upsert',
            path: relPath,
            className,
            hash: remoteHash,
            source: remoteSource
          },
          senderClientId
        );
        results.push({ path: relPath, status: 'synced' });
      }

      await this.sourcemapGenerator.generate(this.stateManager.getAllFiles());

      this.broadcastEvent({
        type: 'sync',
        data: { action: 'push', results },
        timestamp: new Date().toISOString()
      });

      this.sendJson(res, 200, { success: true, results });
      return;
    }

    // 4. GET /poll (Studio polls local changes)
    if (pathname === '/poll' && req.method === 'GET') {
      this.lastStudioConnectedAt = Date.now();
      const clientId = this.extractClientId(req, url);

      if (clientId) {
        const isNewClient = !this.pollClients.has(clientId);
        const client = this.getOrCreatePollClient(clientId);

        if (isNewClient && this.fileWatcher.hasPending()) {
          const initialPending = this.fileWatcher.drainQueue();
          for (const ev of initialPending) {
            this.fanOutEventToPollClients(ev);
          }
        }

        const events = client.queue;
        client.queue = [];

        if (events.length === 0) {
          const ifNoneMatch = req.headers['if-none-match'];
          if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim() === client.emptyEtag) {
            res.writeHead(304, { ETag: client.emptyEtag });
            res.end();
            return;
          }
          res.setHeader('ETag', client.emptyEtag);
          this.sendJson(res, 200, { events: [], etag: client.emptyEtag });
          return;
        }

        client.batchSeq++;
        const batchEtag = `"poll-${clientId}-${client.batchSeq}"`;
        client.emptyEtag = `"poll-${clientId}-${client.batchSeq}-empty"`;
        res.setHeader('ETag', batchEtag);
        this.sendJson(res, 200, { events, etag: batchEtag });
        return;
      }

      const events = this.fileWatcher.drainQueue();

      if (events.length === 0) {
        const ifNoneMatch = req.headers['if-none-match'];
        if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim() === this.emptyPollEtag) {
          res.writeHead(304, { ETag: this.emptyPollEtag });
          res.end();
          return;
        }
        res.setHeader('ETag', this.emptyPollEtag);
        this.sendJson(res, 200, { events: [], etag: this.emptyPollEtag });
        return;
      }

      this.pollBatchSeq++;
      const batchEtag = `"poll-${this.pollBatchSeq}"`;
      this.emptyPollEtag = `"poll-${this.pollBatchSeq}-empty"`;
      res.setHeader('ETag', batchEtag);
      this.sendJson(res, 200, { events, etag: batchEtag });
      return;
    }

    // 5. POST /logs, GET /logs, DELETE /logs
    if (pathname === '/logs') {
      if (req.method === 'POST') {
        const body = await this.readJsonBody(req);
        const entries = (body.logs || []) as StudioLogEntry[];
        await this.contextManager.appendLogs(entries);

        this.broadcastEvent({
          type: 'log',
          data: entries,
          timestamp: new Date().toISOString()
        });

        this.sendJson(res, 200, { success: true, count: entries.length });
        return;
      }
      if (req.method === 'GET') {
        const logs = await this.contextManager.getLogs();
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(logs);
        return;
      }
      if (req.method === 'DELETE') {
        await this.contextManager.clearLogs();
        this.sendJson(res, 200, { success: true });
        return;
      }
    }

    // 6. POST /tree, GET /tree
    if (pathname === '/tree') {
      if (req.method === 'POST') {
        const body = await this.readJsonBody(req);
        const treeText = typeof body === 'string' ? body : (body.tree || '');
        await this.contextManager.setTree(treeText);

        this.broadcastEvent({
          type: 'tree',
          data: { size: treeText.length },
          timestamp: new Date().toISOString()
        });

        this.sendJson(res, 200, { success: true });
        return;
      }
      if (req.method === 'GET') {
        const tree = await this.contextManager.getTree();
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(tree);
        return;
      }
    }

    // Not found
    this.sendJson(res, 404, { error: 'Endpoint not found' });
  }

  private resolveSafePath(relPath: string): string | null {
    const resolvedRoot = path.resolve(this.projectRoot);
    const resolvedTarget = path.resolve(resolvedRoot, relPath);
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      return null;
    }
    return resolvedTarget;
  }

  private sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  private async writeSessionFile(): Promise<void> {
    const dotDir = path.join(this.projectRoot, '.studiobridge');
    const sessionPath = path.join(dotDir, 'session.json');
    const tmpPath = path.join(dotDir, `session.json.tmp-${process.pid}`);
    const data = {
      port: this.port,
      host: this.host,
      token: this.authToken,
      pid: process.pid,
      startedAt: new Date().toISOString()
    };
    try {
      await fs.mkdir(dotDir, { recursive: true });
      await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
      await fs.rename(tmpPath, sessionPath);
    } catch {
      // Non-fatal if session file cannot be written
    }
  }

  private async removeSessionFile(): Promise<void> {
    const sessionPath = path.join(this.projectRoot, '.studiobridge', 'session.json');
    try {
      await fs.unlink(sessionPath);
    } catch {
      // Ignore if already removed
    }
  }

  private readJsonBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', chunk => {
        data += chunk;
      });
      req.on('end', () => {
        if (!data) return resolve({});
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve(data);
        }
      });
      req.on('error', reject);
    });
  }
}
