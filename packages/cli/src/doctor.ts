import fs from 'node:fs/promises';
import path from 'node:path';
import pc from 'picocolors';
import type { RojoSourcemapNode } from '@studiobridge/core';

export interface SessionInfo {
  port: number;
  host: string;
  token: string;
  pid: number;
  startedAt: string;
}

export interface DoctorReport {
  projectRoot: string;
  healthy: boolean;
  watchedDirs: {
    present: string[];
    missing: string[];
  };
  session: {
    found: boolean;
    stale: boolean;
    info?: SessionInfo;
  };
  server: {
    reachable: boolean;
    port: number;
    version?: string;
    lastStudioConnectedAt?: number;
    error?: string;
  };
  sourcemap: {
    exists: boolean;
    valid: boolean;
    nodeCount: number;
    scriptCount: number;
    missingFiles: string[];
    errors: string[];
  };
}

const WATCHED_DIRS = [
  'ReplicatedStorage',
  'ServerScriptService',
  'StarterPlayer/StarterPlayerScripts',
  'StarterPlayer/StarterCharacterScripts'
];

const SCRIPT_CLASSES = new Set(['Script', 'LocalScript', 'ModuleScript']);

export async function runDoctor(projectRoot: string, explicitPort?: number): Promise<DoctorReport> {
  const watchedDirs = await checkWatchedDirs(projectRoot);
  const session = await readSessionFile(projectRoot);
  const targetPort = explicitPort ?? session.info?.port ?? 34872;
  const server = await probeServer(targetPort);

  if (session.found && !server.reachable) {
    session.stale = true;
  }

  const sourcemap = await validateSourcemap(projectRoot);
  const healthy = sourcemap.exists && sourcemap.valid;

  return {
    projectRoot,
    healthy,
    watchedDirs,
    session,
    server,
    sourcemap
  };
}

async function checkWatchedDirs(projectRoot: string): Promise<DoctorReport['watchedDirs']> {
  const present: string[] = [];
  const missing: string[] = [];

  for (const dir of WATCHED_DIRS) {
    try {
      const stat = await fs.stat(path.join(projectRoot, dir));
      if (stat.isDirectory()) {
        present.push(dir);
      } else {
        missing.push(dir);
      }
    } catch {
      missing.push(dir);
    }
  }

  return { present, missing };
}

async function readSessionFile(projectRoot: string): Promise<DoctorReport['session']> {
  const sessionPath = path.join(projectRoot, '.studiobridge', 'session.json');
  try {
    const raw = await fs.readFile(sessionPath, 'utf8');
    const info = JSON.parse(raw) as SessionInfo;
    if (typeof info.port === 'number') {
      return { found: true, stale: false, info };
    }
  } catch {
    // Missing or unreadable
  }
  return { found: false, stale: false };
}

async function probeServer(port: number): Promise<DoctorReport['server']> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2000)
    });
    if (!res.ok) {
      return {
        reachable: false,
        port,
        error: `HTTP ${res.status} ${res.statusText}`
      };
    }
    const data = (await res.json()) as {
      status?: string;
      version?: string;
      port?: number;
      lastStudioConnectedAt?: number;
    };
    return {
      reachable: data.status === 'ok',
      port: data.port ?? port,
      version: data.version,
      lastStudioConnectedAt: data.lastStudioConnectedAt
    };
  } catch (err: any) {
    return {
      reachable: false,
      port,
      error: err?.message || 'Connection refused'
    };
  }
}

async function validateSourcemap(projectRoot: string): Promise<DoctorReport['sourcemap']> {
  const sourcemapPath = path.join(projectRoot, '.studiobridge', 'sourcemap.json');
  const errors: string[] = [];
  const missingFiles: string[] = [];
  let nodeCount = 0;
  let scriptCount = 0;

  let raw: string;
  try {
    raw = await fs.readFile(sourcemapPath, 'utf8');
  } catch {
    return {
      exists: false,
      valid: false,
      nodeCount: 0,
      scriptCount: 0,
      missingFiles: [],
      errors: ['sourcemap.json not found. Run `studiobridge sourcemap` or `studiobridge start` to generate it.']
    };
  }

  let root: RojoSourcemapNode;
  try {
    root = JSON.parse(raw) as RojoSourcemapNode;
  } catch (err: any) {
    return {
      exists: true,
      valid: false,
      nodeCount: 0,
      scriptCount: 0,
      missingFiles: [],
      errors: [`Invalid JSON in sourcemap.json: ${err?.message || 'parse error'}`]
    };
  }

  if (!root || typeof root !== 'object') {
    return {
      exists: true,
      valid: false,
      nodeCount: 0,
      scriptCount: 0,
      missingFiles: [],
      errors: ['sourcemap.json root must be an object']
    };
  }

  if (root.name !== 'DataModel' || root.className !== 'DataModel') {
    errors.push(`Root node must have name="DataModel" and className="DataModel" (got name="${root.name}", className="${root.className}")`);
  }

  if (!Array.isArray(root.children)) {
    errors.push('Root node must have a "children" array');
  }

  const resolvedRoot = path.resolve(projectRoot);

  const visit = async (node: RojoSourcemapNode, breadcrumb: string): Promise<void> => {
    nodeCount++;
    if (!node.name || typeof node.name !== 'string') {
      errors.push(`Node at ${breadcrumb} is missing a valid string "name"`);
    }
    if (!node.className || typeof node.className !== 'string') {
      errors.push(`Node at ${breadcrumb} is missing a valid string "className"`);
    } else if (SCRIPT_CLASSES.has(node.className)) {
      scriptCount++;
    }

    if (node.filePaths !== undefined) {
      if (!Array.isArray(node.filePaths)) {
        errors.push(`Node "${node.name}" has non-array filePaths`);
      } else {
        for (const fp of node.filePaths) {
          if (typeof fp !== 'string' || fp.length === 0) {
            errors.push(`Node "${node.name}" contains invalid filePath entry`);
            continue;
          }
          const abs = path.resolve(resolvedRoot, fp);
          if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + path.sep)) {
            errors.push(`Node "${node.name}" has filePath escaping projectRoot: ${fp}`);
            continue;
          }
          try {
            await fs.access(abs);
          } catch {
            missingFiles.push(fp);
          }
        }
      }
    }

    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) {
        errors.push(`Node "${node.name}" has non-array children`);
      } else {
        for (const child of node.children) {
          await visit(child, `${breadcrumb}/${child?.name || '?'}`);
        }
      }
    }
  };

  await visit(root, 'DataModel');

  if (missingFiles.length > 0) {
    errors.push(`${missingFiles.length} filePath(s) in sourcemap.json do not exist on disk`);
  }

  return {
    exists: true,
    valid: errors.length === 0,
    nodeCount,
    scriptCount,
    missingFiles,
    errors
  };
}

export function printDoctorReport(report: DoctorReport): void {
  console.log(pc.cyan(pc.bold('\n🩺 StudioBridge Doctor')));
  console.log(pc.gray(`Project root: ${report.projectRoot}`));
  console.log(pc.gray('--------------------------------------------------'));

  // 1. Server connection
  if (report.server.reachable) {
    console.log(pc.green(`✔ Bridge server reachable on http://127.0.0.1:${report.server.port} (v${report.server.version ?? 'unknown'})`));
    if (report.server.lastStudioConnectedAt && report.server.lastStudioConnectedAt > 0) {
      const agoSec = Math.round((Date.now() - report.server.lastStudioConnectedAt) / 1000);
      console.log(pc.green(`✔ Roblox Studio connected (${agoSec}s ago)`));
    } else {
      console.log(pc.yellow(`⚠ Roblox Studio has not polled/connected yet in this session`));
    }
  } else {
    console.log(pc.yellow(`⚠ Bridge server is not running on port ${report.server.port} (${report.server.error ?? 'unreachable'})`));
    if (report.session.stale) {
      console.log(pc.yellow(`⚠ Found stale .studiobridge/session.json (PID ${report.session.info?.pid}); run \`studiobridge start\` to start a new session`));
    }
  }

  // 2. Watched directories
  if (report.watchedDirs.present.length > 0) {
    console.log(pc.green(`✔ Watched directories present: ${report.watchedDirs.present.join(', ')}`));
  }
  if (report.watchedDirs.missing.length > 0) {
    console.log(pc.yellow(`⚠ Missing watched directories: ${report.watchedDirs.missing.join(', ')}`));
  }

  // 3. Sourcemap integrity
  if (!report.sourcemap.exists) {
    console.log(pc.red(`✖ .studiobridge/sourcemap.json is missing`));
  } else if (report.sourcemap.valid) {
    console.log(
      pc.green(
        `✔ sourcemap.json is valid (${report.sourcemap.nodeCount} nodes, ${report.sourcemap.scriptCount} scripts)`
      )
    );
  } else {
    console.log(pc.red(`✖ sourcemap.json integrity check failed:`));
    for (const err of report.sourcemap.errors) {
      console.log(pc.red(`  - ${err}`));
    }
    for (const missing of report.sourcemap.missingFiles.slice(0, 10)) {
      console.log(pc.red(`  - Missing file: ${missing}`));
    }
    if (report.sourcemap.missingFiles.length > 10) {
      console.log(pc.red(`  - ...and ${report.sourcemap.missingFiles.length - 10} more`));
    }
  }

  console.log('');
}
