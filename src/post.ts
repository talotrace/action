import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as actionsCore from '@actions/core';
import { createDefaultCoreAdapter } from './core-adapter.js';
import { sanitizeLogLine } from './sanitize.js';
import {
  type CoreAdapter,
  STATE_CHILD_PGID,
  STATE_CHILD_PID,
  STATE_TEMP_DIR,
} from './types.js';

export interface PostDependencies {
  readonly core?: CoreAdapter;
  readonly env?: NodeJS.ProcessEnv;
  readonly killFn?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly rmFn?: (targetPath: string) => void;
  readonly graceMs?: number;
}

function isErrnoWithCode(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const n = Number.parseInt(trimmed, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function isPathInsideBase(candidate: string, base: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedBase = path.resolve(base);
  const relative = path.relative(resolvedBase, resolvedCandidate);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function waitForExit(
  target: number,
  killFn: (pid: number, signal: NodeJS.Signals | 0) => void,
  graceMs: number,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    try {
      killFn(target, 0);
    } catch (err) {
      if (isErrnoWithCode(err, 'ESRCH')) {
        return true;
      }
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  try {
    killFn(target, 0);
    return false;
  } catch (err) {
    if (isErrnoWithCode(err, 'ESRCH')) {
      return true;
    }
    throw err;
  }
}

export async function runPost(deps: PostDependencies = {}): Promise<void> {
  const core: CoreAdapter = deps.core ?? createDefaultCoreAdapter();
  const env = deps.env ?? process.env;
  const killFn = deps.killFn ?? ((pid, signal) => process.kill(pid, signal));
  const rmFn = deps.rmFn ?? ((target) => fs.rmSync(target, { recursive: true, force: true }));
  const graceMs = deps.graceMs ?? 1500;

  const pgid = parsePositiveInt(core.getState(STATE_CHILD_PGID));
  const pid = parsePositiveInt(core.getState(STATE_CHILD_PID));
  const target = pgid !== null && process.platform !== 'win32' ? -pgid : pid;

  if (target !== null) {
    try {
      killFn(target, 'SIGTERM');
      const exited = await waitForExit(target, killFn, graceMs);
      if (!exited) {
        try {
          killFn(target, 'SIGKILL');
        } catch (killErr) {
          if (!isErrnoWithCode(killErr, 'ESRCH')) {
            const detail = killErr instanceof Error ? killErr.message : String(killErr);
            core.warning(sanitizeLogLine(`Post cleanup SIGKILL failed: ${detail}`));
          }
        }
      }
    } catch (err) {
      if (!isErrnoWithCode(err, 'ESRCH')) {
        const detail = err instanceof Error ? err.message : String(err);
        core.warning(sanitizeLogLine(`Post cleanup could not stop lingering process: ${detail}`));
      }
    }
  }

  const tempDir = core.getState(STATE_TEMP_DIR).trim();
  if (tempDir) {
    const allowedBases = [env.RUNNER_TEMP, os.tmpdir()].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );
    const isSafeTempPath =
      path.basename(tempDir).startsWith('talotrace-artifacts-') &&
      allowedBases.some((base) => isPathInsideBase(tempDir, base));

    if (isSafeTempPath) {
      try {
        rmFn(tempDir);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        core.warning(sanitizeLogLine(`Post cleanup could not remove temp artifacts: ${detail}`));
      }
    }
  }
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(entry);
}

if (isMainModule(import.meta.url)) {
  runPost().catch((err: unknown) => {
    const detail = err instanceof Error ? err.message : String(err);
    actionsCore.warning(sanitizeLogLine(`Post cleanup warning: ${detail}`));
  });
}
