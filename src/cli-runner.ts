import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateOutcome, parseCliStdout } from './cli-output.js';
import { sanitizeLogLine } from './sanitize.js';
import {
  type ActionInputs,
  CHANNEL_PACKAGES,
  type CliOutcome,
  type CoreAdapter,
  type EvaluatedRun,
  STATE_CHILD_PGID,
  STATE_CHILD_PID,
  STATE_SESSION_ID,
  STATE_TEMP_DIR,
} from './types.js';

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

export interface SpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly tempDir: string;
  readonly junitPath: string;
}

export function buildCliSpec(
  inputs: ActionInputs,
  parentEnv: NodeJS.ProcessEnv,
  tempDir: string,
): SpawnSpec {
  const command = inputs.cliBin || (process.platform === 'win32' ? 'npx.cmd' : 'npx');
  const pkg = CHANNEL_PACKAGES[inputs.channel];
  const baseArgs = inputs.cliBin ? [] : ['-y', `${pkg}@${inputs.cliVersion}`];

  const args: string[] = [
    ...baseArgs,
    '--json',
    '--no-interactive',
    'ci',
    '--target-url',
    inputs.targetUrl,
    '--effort',
    inputs.effort,
    '--comment',
    'never',
    '--out',
    tempDir,
    '--junit',
    inputs.junitPath,
  ];

  if (inputs.brief) {
    args.push('--brief', inputs.brief);
  }
  if (inputs.briefFile) {
    args.push('--brief-file', inputs.briefFile);
  }
  if (inputs.ports.length > 0) {
    args.push('--ports', inputs.ports.join(','));
  }
  for (const entry of inputs.headerEnvs) {
    args.push('--header-env', `${entry.headerName}=${entry.envVar}`);
  }
  if (inputs.envFile) {
    args.push('--secrets-file', inputs.envFile);
  }
  if (inputs.timeout) {
    args.push('--timeout', inputs.timeout);
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...parentEnv,
    CI: 'true',
    TALOTRACE_API_KEY: inputs.apiKey,
  };
  delete childEnv.GITHUB_TOKEN;
  delete childEnv.GITHUB_STEP_SUMMARY;

  if (inputs.apiUrl) {
    childEnv.TALOTRACE_API_URL = inputs.apiUrl;
    childEnv.TALOTRACE_URL = inputs.apiUrl;
  }

  return { command, args, env: childEnv, tempDir, junitPath: inputs.junitPath };
}

export async function runCli(
  inputs: ActionInputs,
  core: CoreAdapter,
  parentEnv: NodeJS.ProcessEnv,
  runtimeSecrets: readonly string[],
  cwd = process.cwd(),
): Promise<EvaluatedRun> {
  const baseTemp = parentEnv.RUNNER_TEMP || os.tmpdir();
  const tempDir = fs.mkdtempSync(path.join(baseTemp, 'talotrace-artifacts-'));
  core.saveState(STATE_TEMP_DIR, tempDir);

  const spec = buildCliSpec(inputs, parentEnv, tempDir);
  const detachGroup = process.platform !== 'win32';

  const child = spawn(spec.command, [...spec.args], {
    cwd,
    env: spec.env,
    shell: false,
    detached: detachGroup,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (typeof child.pid === 'number' && child.pid > 0) {
    core.saveState(STATE_CHILD_PID, String(child.pid));
    if (detachGroup) {
      core.saveState(STATE_CHILD_PGID, String(child.pid));
    }
  }

  const forwardSignal = (signal: NodeJS.Signals): void => {
    if (typeof child.pid !== 'number' || child.pid <= 0) {
      return;
    }
    try {
      if (detachGroup) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    } catch {
      // Child already exited.
    }
  };
  const onSigInt = (): void => forwardSignal('SIGINT');
  const onSigTerm = (): void => forwardSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrRemainder = '';

  child.stdout?.on('data', (chunk: Buffer) => {
    if (stdoutBytes < MAX_STDOUT_BYTES) {
      const remaining = MAX_STDOUT_BYTES - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrRemainder += chunk.toString('utf8');
    const parts = stderrRemainder.split(/\r?\n/);
    stderrRemainder = parts.pop() ?? '';
    for (const line of parts) {
      const startedMatch = /\bstarted\s+(ses_[A-Za-z0-9]+)/.exec(line);
      if (startedMatch?.[1]) {
        core.saveState(STATE_SESSION_ID, startedMatch[1]);
      }
      if (line.trim().length > 0) {
        core.info(sanitizeLogLine(line, runtimeSecrets));
      }
    }
  });

  let rawExitCode: number;
  try {
    rawExitCode = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (typeof code === 'number') {
          resolve(code);
        } else if (signal === 'SIGINT') {
          resolve(130);
        } else if (signal === 'SIGTERM') {
          resolve(143);
        } else {
          resolve(1);
        }
      });
    });
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    core.saveState(STATE_CHILD_PID, '');
    core.saveState(STATE_CHILD_PGID, '');
  }

  if (stderrRemainder.trim().length > 0) {
    core.info(sanitizeLogLine(stderrRemainder, runtimeSecrets));
  }

  const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
  const parsed = parseCliStdout(stdoutText, rawExitCode);

  const resolvedJunit =
    parsed.junitPath || (fs.existsSync(spec.junitPath) ? spec.junitPath : '');

  const normalizedOutcome: CliOutcome = {
    ...parsed,
    junitPath: resolvedJunit,
  };

  if (normalizedOutcome.sessionId) {
    core.saveState(STATE_SESSION_ID, normalizedOutcome.sessionId);
  }

  return evaluateOutcome(normalizedOutcome, rawExitCode, inputs.failOn);
}
