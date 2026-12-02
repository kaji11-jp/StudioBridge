import readline from 'node:readline';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BridgeEngine, ContextManager } from '@studiobridge/core';
import { runDoctor } from './doctor.js';

export interface McpServerOptions {
  projectRoot: string;
  port?: number;
  autostart?: boolean;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

const TOOLS: McpToolDefinition[] = [
  {
    name: 'studiobridge_status',
    description:
      'Diagnose StudioBridge sync server reachability, Roblox Studio connection status, watched directories, and sourcemap.json integrity.',
    inputSchema: {
      type: 'object',
      properties: {
        port: {
          type: 'number',
          description: 'Optional port to probe (defaults to session.json port or 34872).'
        }
      }
    }
  },
  {
    name: 'studiobridge_start_sync',
    description:
      'Start the local StudioBridge HTTP/SSE sync server and file watcher for the current project root if not already running.',
    inputSchema: {
      type: 'object',
      properties: {
        port: {
          type: 'number',
          description: 'Preferred port for the HTTP server (default: 34872, auto-probes 34872..34882).'
        }
      }
    }
  },
  {
    name: 'studiobridge_stop_sync',
    description:
      'Stop the StudioBridge sync server if it was started by this MCP server process.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'studiobridge_get_logs',
    description:
      'Read recent Roblox Studio console logs (.studiobridge/output.log) with optional tail line limit and level filter.',
    inputSchema: {
      type: 'object',
      properties: {
        tail: {
          type: 'number',
          description: 'Maximum number of recent log lines to return (default: 100).'
        },
        level: {
          type: 'string',
          enum: ['INFO', 'WARN', 'ERROR'],
          description: 'Optional log level filter.'
        }
      }
    }
  },
  {
    name: 'studiobridge_clear_logs',
    description: 'Clear the Roblox Studio output log (.studiobridge/output.log).',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'studiobridge_get_tree',
    description:
      'Read the Roblox Studio DataModel hierarchy (.studiobridge/tree.txt) with optional depth/line limits or summary mode.',
    inputSchema: {
      type: 'object',
      properties: {
        maxDepth: {
          type: 'number',
          description: 'Maximum indentation depth to include.'
        },
        maxLines: {
          type: 'number',
          description: 'Maximum number of lines to return.'
        },
        summary: {
          type: 'boolean',
          description: 'Return a compact top-level service summary instead of the full tree.'
        }
      }
    }
  },
  {
    name: 'studiobridge_get_sourcemap',
    description: 'Read the Rojo-compatible .studiobridge/sourcemap.json file.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

function sendJsonRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id: string | number | null, result: unknown): void {
  sendJsonRpc({ jsonrpc: '2.0', id, result });
}

function sendError(id: string | number | null, code: number, message: string): void {
  sendJsonRpc({ jsonrpc: '2.0', id, error: { code, message } });
}

function textResult(text: string, isError = false): Record<string, unknown> {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {})
  };
}

export async function startMcpServer(options: McpServerOptions): Promise<void> {
  const projectRoot = path.resolve(options.projectRoot);
  const defaultPort = options.port ?? 34872;
  let managedEngine: BridgeEngine | null = null;

  async function ensureEngineStarted(requestedPort?: number): Promise<{
    alreadyRunning: boolean;
    port: number;
    startedByMcp: boolean;
  }> {
    if (managedEngine?.running) {
      return {
        alreadyRunning: true,
        port: managedEngine.server.getPort(),
        startedByMcp: true
      };
    }

    const report = await runDoctor(projectRoot, requestedPort ?? defaultPort);
    if (report.server.reachable) {
      return {
        alreadyRunning: true,
        port: report.server.port,
        startedByMcp: false
      };
    }

    const defaultDirs = [
      'ReplicatedStorage',
      'ServerScriptService',
      'StarterPlayer/StarterPlayerScripts',
      'StarterPlayer/StarterCharacterScripts'
    ];
    for (const d of defaultDirs) {
      await fs.mkdir(path.join(projectRoot, d), { recursive: true });
    }

    const engine = new BridgeEngine({
      projectRoot,
      port: requestedPort ?? defaultPort
    });

    engine.server.on('error', err => {
      console.error(`[StudioBridge MCP] Server error: ${err.message}`);
    });

    await engine.start();
    managedEngine = engine;
    return {
      alreadyRunning: false,
      port: engine.server.getPort(),
      startedByMcp: true
    };
  }

  async function readSessionAuth(): Promise<{ port: number; token: string } | null> {
    try {
      const raw = await fs.readFile(path.join(projectRoot, '.studiobridge', 'session.json'), 'utf8');
      const parsed = JSON.parse(raw) as { port?: number; token?: string };
      if (typeof parsed.port === 'number' && typeof parsed.token === 'string') {
        return { port: parsed.port, token: parsed.token };
      }
    } catch {
      // Ignore missing session
    }
    return null;
  }

  async function fetchFromRunningServer(pathname: string): Promise<string | null> {
    if (managedEngine?.running) {
      const port = managedEngine.server.getPort();
      const token = managedEngine.server.getToken();
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        headers: { 'X-StudioBridge-Token': token },
        signal: AbortSignal.timeout(2000)
      });
      if (res.ok) return await res.text();
    }

    const session = await readSessionAuth();
    if (!session) return null;
    try {
      const res = await fetch(`http://127.0.0.1:${session.port}${pathname}`, {
        headers: { 'X-StudioBridge-Token': session.token },
        signal: AbortSignal.timeout(2000)
      });
      if (res.ok) return await res.text();
    } catch {
      return null;
    }
    return null;
  }

  async function handleToolCall(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (name) {
      case 'studiobridge_status': {
        const port = typeof args.port === 'number' ? args.port : undefined;
        const report = await runDoctor(projectRoot, port);
        return textResult(JSON.stringify(report, null, 2));
      }

      case 'studiobridge_start_sync': {
        const port = typeof args.port === 'number' ? args.port : undefined;
        const info = await ensureEngineStarted(port);
        return textResult(
          JSON.stringify(
            {
              status: 'running',
              projectRoot,
              port: info.port,
              alreadyRunning: info.alreadyRunning,
              startedByMcp: info.startedByMcp
            },
            null,
            2
          )
        );
      }

      case 'studiobridge_stop_sync': {
        if (!managedEngine?.running) {
          return textResult('No StudioBridge server is currently managed by this MCP process.');
        }
        await managedEngine.stop();
        managedEngine = null;
        return textResult('StudioBridge sync server stopped cleanly.');
      }

      case 'studiobridge_get_logs': {
        const tail = typeof args.tail === 'number' && args.tail > 0 ? Math.floor(args.tail) : 100;
        const level = typeof args.level === 'string' ? args.level.toUpperCase() : undefined;

        let raw = await fetchFromRunningServer('/logs');
        if (raw === null) {
          try {
            raw = await fs.readFile(path.join(projectRoot, '.studiobridge', 'output.log'), 'utf8');
          } catch {
            raw = '';
          }
        }

        let lines = raw.replace(/\r\n/g, '\n').split('\n').filter(Boolean);
        if (level) {
          lines = lines.filter(line => line.includes(`[${level}]`));
        }
        if (lines.length > tail) {
          lines = lines.slice(-tail);
        }

        return textResult(lines.length > 0 ? lines.join('\n') : '(No logs recorded yet)');
      }

      case 'studiobridge_clear_logs': {
        if (managedEngine?.running) {
          await managedEngine.contextManager.clearLogs();
        } else {
          const ctx = new ContextManager(projectRoot);
          await ctx.clearLogs();
        }
        return textResult('Cleared .studiobridge/output.log');
      }

      case 'studiobridge_get_tree': {
        const maxDepth = typeof args.maxDepth === 'number' ? args.maxDepth : undefined;
        const maxLines = typeof args.maxLines === 'number' ? args.maxLines : undefined;
        const summary = typeof args.summary === 'boolean' ? args.summary : undefined;

        if (managedEngine?.running) {
          const tree = await managedEngine.contextManager.getTree({ maxDepth, maxLines, summary });
          return textResult(tree || '(No tree exported yet. Connect Roblox Studio plugin first.)');
        }

        const ctx = new ContextManager(projectRoot);
        const tree = await ctx.getTree({ maxDepth, maxLines, summary });
        return textResult(tree || '(No tree exported yet. Connect Roblox Studio plugin first.)');
      }

      case 'studiobridge_get_sourcemap': {
        try {
          const raw = await fs.readFile(path.join(projectRoot, '.studiobridge', 'sourcemap.json'), 'utf8');
          return textResult(raw);
        } catch {
          return textResult('sourcemap.json not found. Run studiobridge_start_sync or `studiobridge sourcemap`.', true);
        }
      }

      default:
        return textResult(`Unknown tool: ${name}`, true);
    }
  }

  if (options.autostart) {
    try {
      const info = await ensureEngineStarted(defaultPort);
      console.error(`[StudioBridge MCP] Auto-started sync server on port ${info.port}`);
    } catch (err: any) {
      console.error(`[StudioBridge MCP] Failed to autostart sync server: ${err?.message || err}`);
    }
  }

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  let pendingWork = Promise.resolve();
  let shuttingDown = false;

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    const id = msg.id ?? null;

    // Notifications (no id) do not expect a response
    if (msg.id === undefined) {
      return;
    }

    try {
      if (msg.method === 'initialize') {
        const clientVersion =
          typeof msg.params?.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : '2024-11-05';
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: 'studiobridge',
            version: '2.0.0'
          }
        });
        return;
      }

      if (msg.method === 'ping') {
        sendResult(id, {});
        return;
      }

      if (msg.method === 'tools/list') {
        sendResult(id, { tools: TOOLS });
        return;
      }

      if (msg.method === 'tools/call') {
        const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
        const toolArgs =
          msg.params?.arguments && typeof msg.params.arguments === 'object'
            ? (msg.params.arguments as Record<string, unknown>)
            : {};
        const result = await handleToolCall(toolName, toolArgs);
        sendResult(id, result);
        return;
      }

      sendError(id, -32601, `Method not found: ${msg.method}`);
    } catch (err: any) {
      sendError(id, -32603, err?.message || 'Internal error');
    }
  };

  rl.on('line', line => {
    pendingWork = pendingWork.then(() => handleLine(line));
  });

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    rl.close();
    await pendingWork.catch(() => {});
    if (managedEngine?.running) {
      await managedEngine.stop();
      managedEngine = null;
    }
    process.exit(0);
  };

  rl.on('close', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
