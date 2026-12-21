import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runPost } from '../src/post.js';
import { STATE_CHILD_PGID, STATE_CHILD_PID, STATE_TEMP_DIR } from '../src/types.js';
import { createFakeCore } from './helpers.js';

function errno(code: string, message: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message);
  err.code = code;
  return err;
}

describe('post cleanup hook (AC-13)', () => {
  it('terminates lingering process group via SIGTERM and escalates to SIGKILL when needed', async () => {
    const signals: Array<{ target: number; signal: NodeJS.Signals | 0 }> = [];
    const rec = createFakeCore(
      {},
      {
        [STATE_CHILD_PID]: '4242',
        [STATE_CHILD_PGID]: '4242',
      },
    );

    await runPost({
      core: rec.core,
      graceMs: 40,
      killFn: (target, signal) => {
        signals.push({ target, signal });
      },
    });

    const expectedTarget = process.platform === 'win32' ? 4242 : -4242;
    expect(signals[0]).toEqual({ target: expectedTarget, signal: 'SIGTERM' });
    expect(signals.at(-1)).toEqual({ target: expectedTarget, signal: 'SIGKILL' });
    expect(rec.failed).toEqual([]);
    expect(rec.warnings).toEqual([]);
  });

  it('treats ESRCH (already exited) cleanly with zero warnings or failures', async () => {
    const rec = createFakeCore({}, { [STATE_CHILD_PID]: '99999', [STATE_CHILD_PGID]: '99999' });

    await runPost({
      core: rec.core,
      graceMs: 10,
      killFn: () => {
        throw errno('ESRCH', 'No such process');
      },
    });

    expect(rec.warnings).toEqual([]);
    expect(rec.failed).toEqual([]);
  });

  it('warns only on kill/rm errors and NEVER calls core.setFailed', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'talotrace-artifacts-'));
    const rec = createFakeCore(
      {},
      {
        [STATE_CHILD_PID]: '5555',
        [STATE_CHILD_PGID]: '5555',
        [STATE_TEMP_DIR]: tempDir,
      },
    );

    await runPost({
      core: rec.core,
      env: { RUNNER_TEMP: os.tmpdir() },
      graceMs: 10,
      killFn: () => {
        throw errno('EPERM', 'Operation not permitted');
      },
      rmFn: () => {
        throw errno('EACCES', 'Permission denied');
      },
    });

    fs.rmSync(tempDir, { recursive: true, force: true });

    expect(rec.failed).toEqual([]);
    expect(rec.warnings.length).toBe(2);
    expect(rec.warnings[0]).toContain('Operation not permitted');
    expect(rec.warnings[1]).toContain('Permission denied');
  });

  it('refuses to remove paths outside temp base directory', async () => {
    const removed: string[] = [];
    const rec = createFakeCore({}, { [STATE_TEMP_DIR]: '/etc/passwd' });

    await runPost({
      core: rec.core,
      env: { RUNNER_TEMP: os.tmpdir() },
      rmFn: (target) => removed.push(target),
    });

    expect(removed).toEqual([]);
    expect(rec.failed).toEqual([]);
  });
});
