import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateOutcome, parseCliStdout } from '../src/cli-output.js';
import { buildCliSpec, runCli } from '../src/cli-runner.js';
import {
  type ActionInputs,
  EXIT_AUTH,
  EXIT_BUG,
  EXIT_PASS,
  EXIT_USAGE,
  STATE_CHILD_PID,
  STATE_SESSION_ID,
  STATE_TEMP_DIR,
} from '../src/types.js';
import { createFakeCore } from './helpers.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const baseInputs: ActionInputs = {
  apiKey: 'ttk_live_testkey1234',
  targetUrl: 'http://localhost:3000',
  brief: 'Verify checkout flow',
  briefFile: '',
  ports: [8080, 5432],
  headerEnvs: [{ headerName: 'x-vercel-protection-bypass', envVar: 'VERCEL_BYPASS' }],
  envFile: '.env.ci',
  effort: 'high',
  failOn: 'P1',
  timeout: '15m',
  comment: true,
  commentKey: '',
  junitPath: 'reports/junit.xml',
  channel: 'prod',
  cliVersion: '1.1.37',
  cliBin: '',
  apiUrl: 'https://stg.api.talotrace.ai',
  githubToken: 'ghs_should_not_enter_cli',
};

function outcomeWithBug(severity: string, status = 'findings') {
  const bugs = [{ finding_id: 'fnd_1', name: 'Broken', severity, category: 'functional' }];
  return parseCliStdout(JSON.stringify({ ok: false, data: { status, passed: false, bugs } }), 1);
}

describe('cli-runner spec, JSON parsing, exit-code evaluation, and subprocess execution', () => {
  it('builds safe argv array with pinned npx package, --secrets-file, no shell string, and strips GITHUB_TOKEN / GITHUB_STEP_SUMMARY', () => {
    const spec = buildCliSpec(
      baseInputs,
      {
        PATH: '/usr/bin',
        GITHUB_TOKEN: 'ghs_secret_parent',
        GITHUB_STEP_SUMMARY: '/tmp/summary.md',
        VERCEL_BYPASS: 'bypass123',
      },
      '/tmp/tt-out',
    );
    expect(spec.command).toMatch(/^npx(?:\.cmd)?$/);
    expect(spec.args).toEqual([
      '-y',
      '@talotrace/connect@1.1.37',
      '--json',
      '--no-interactive',
      'ci',
      '--target-url',
      'http://localhost:3000',
      '--effort',
      'high',
      '--comment',
      'never',
      '--out',
      '/tmp/tt-out',
      '--junit',
      'reports/junit.xml',
      '--brief',
      'Verify checkout flow',
      '--ports',
      '8080,5432',
      '--header-env',
      'x-vercel-protection-bypass=VERCEL_BYPASS',
      '--secrets-file',
      '.env.ci',
      '--timeout',
      '15m',
    ]);
    expect(spec.args).not.toContain('--env-file');
    expect(spec.args).not.toContain('--test');
    expect(spec.args).not.toContain('--max-credits');
    expect(spec.env.TALOTRACE_API_KEY).toBe('ttk_live_testkey1234');
    expect(spec.env.TALOTRACE_API_URL).toBe('https://stg.api.talotrace.ai');
    expect(spec.env.TALOTRACE_URL).toBe('https://stg.api.talotrace.ai');
    expect(spec.env.GITHUB_TOKEN).toBeUndefined();
    expect(spec.env.GITHUB_STEP_SUMMARY).toBeUndefined();
  });

  it('selects @talotrace/connect-dev and @talotrace/connect-stg launchers for dev and stg channels', () => {
    const devSpec = buildCliSpec({ ...baseInputs, channel: 'dev', apiUrl: '' }, {}, '/tmp/tt-dev');
    expect(devSpec.args.slice(0, 2)).toEqual(['-y', '@talotrace/connect-dev@1.1.37']);
    expect(devSpec.env.TALOTRACE_API_URL).toBeUndefined();

    const stgSpec = buildCliSpec({ ...baseInputs, channel: 'stg', apiUrl: '' }, {}, '/tmp/tt-stg');
    expect(stgSpec.args.slice(0, 2)).toEqual(['-y', '@talotrace/connect-stg@1.1.37']);
    expect(stgSpec.env.TALOTRACE_API_URL).toBeUndefined();
  });

  it('passes distinct deterministic --key values across matrix legs, steps, attempts, and args in GitHub Actions', () => {
    const ghEnv: NodeJS.ProcessEnv = {
      GITHUB_RUN_ID: '12345678',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'qa',
      GITHUB_ACTION: '__talotrace_action',
    };
    const keyOf = (inputs: ActionInputs, env: NodeJS.ProcessEnv): string => {
      const spec = buildCliSpec(inputs, env, '/tmp/tt-out');
      const idx = spec.args.indexOf('--key');
      expect(idx).toBeGreaterThan(-1);
      return spec.args[idx + 1] ?? '';
    };

    const leg0 = keyOf({ ...baseInputs, commentKey: 'qa-0' }, ghEnv);
    const leg0Retry = keyOf({ ...baseInputs, commentKey: 'qa-0', apiKey: 'ttk_different_secret' }, ghEnv);
    expect(leg0).toMatch(/^ci-gh-[0-9a-f]{32}$/);
    expect(leg0Retry).toBe(leg0);

    // Identical CLI args on a second matrix leg (commentKey differs) -> distinct --key.
    const leg1 = keyOf({ ...baseInputs, commentKey: 'qa-1' }, ghEnv);
    expect(leg1).not.toBe(leg0);

    // Different ports (Run A) -> distinct --key even if commentKey were the same.
    const noPorts = keyOf({ ...baseInputs, commentKey: 'qa-0', ports: [] }, ghEnv);
    expect(noPorts).not.toBe(leg0);

    // Second step in same job -> distinct --key.
    const step2 = keyOf({ ...baseInputs, commentKey: 'qa-0' }, { ...ghEnv, GITHUB_ACTION: '__talotrace_action_2' });
    expect(step2).not.toBe(leg0);

    // Re-run attempt -> distinct --key.
    const attempt2 = keyOf({ ...baseInputs, commentKey: 'qa-0' }, { ...ghEnv, GITHUB_RUN_ATTEMPT: '2' });
    expect(attempt2).not.toBe(leg0);
  });

  it('classifies pre-session REQUEST_REFUSED problem JSON (exit 1, no session) as verdict=error', () => {
    const refusalJson = JSON.stringify({
      schema_version: 2,
      ok: false,
      problem: {
        code: 'REQUEST_REFUSED',
        detail: 'TT_IDEMPOTENCY_CONFLICT: That idempotency key was already used with different arguments.',
      },
    });
    const parsed = parseCliStdout(refusalJson, 1);
    const evaluated = evaluateOutcome(parsed, 1, 'P4');
    expect(evaluated.verdict).toBe('error');
    expect(evaluated.exitCode).toBe(EXIT_BUG);
    expect(evaluated.summaryReason).toContain('TT_IDEMPOTENCY_CONFLICT');
  });

  it('parses @talotrace/connect NDJSON output cleanly on exit 0 and exit 1', () => {
    const stdout = [
      JSON.stringify({
        schema_version: 2,
        event: 'started',
        data: { session_id: 'ses_01J0000000000000000000000A', web_url: 'https://app.talotrace.ai/s/1' },
      }),
      JSON.stringify({
        schema_version: 2,
        ok: false,
        data: {
          session_id: 'ses_01J0000000000000000000000A',
          status: 'findings',
          passed: false,
          exit_code: 1,
          reason: '1 bug confirmed in this change',
          nothing_to_test: false,
          bugs: [
            {
              finding_id: 'fnd_1',
              name: 'Coupon not applied',
              severity: 'P2',
              category: 'functional',
            },
          ],
          flags: [],
          earlier_bugs: [],
          not_covered: [],
          web_url: 'https://app.talotrace.ai/s/1',
          junit: 'talotrace-junit.xml',
        },
      }),
    ].join('\n');

    const parsed = parseCliStdout(stdout, 1);
    expect(parsed.sessionId).toBe('ses_01J0000000000000000000000A');
    expect(parsed.bugs).toHaveLength(1);
    expect(parsed.bugs[0]?.severity).toBe('P2');

    // P2 bug with fail-on=P1 passes (exit 0); with fail-on=P2 fails (exit 1).
    expect(evaluateOutcome(parsed, 1, 'P1').exitCode).toBe(EXIT_PASS);
    expect(evaluateOutcome(parsed, 1, 'P2').exitCode).toBe(EXIT_BUG);
    expect(evaluateOutcome(parsed, 1, 'none').exitCode).toBe(EXIT_PASS);
  });

  it('parses single pretty-printed JSON envelope with findings/verdict and nothing_to_test cleanly', () => {
    const prettyNothingToTest = JSON.stringify(
      {
        schema_version: 2,
        ok: true,
        data: {
          status: '',
          passed: true,
          exit_code: 0,
          reason: 'nothing to test: no user-facing files changed',
          nothing_to_test: true,
          bugs: null,
          flags: null,
          earlier_bugs: null,
          not_covered: null,
        },
      },
      null,
      2,
    );
    const parsedSkip = parseCliStdout(prettyNothingToTest, 0);
    expect(parsedSkip.nothingToTest).toBe(true);
    expect(parsedSkip.bugs).toEqual([]);
    const evalSkip = evaluateOutcome(parsedSkip, 0, 'P1');
    expect(evalSkip.verdict).toBe('skipped');
    expect(evalSkip.exitCode).toBe(EXIT_PASS);

    const withFindings = JSON.stringify({
      schema_version: 2,
      ok: false,
      data: {
        session_id: 'ses_01FINDINGS0000000000000001',
        verdict: 'failed',
        findings: [
          { finding_id: 'fnd_bug1', kind: 'bug', name: 'Crash on save', severity: 'P0', category: 'functional' },
          { finding_id: 'fnd_flag1', kind: 'flag', name: 'Minor copy note', severity: 'P3', category: 'content' },
        ],
      },
    });
    const parsedFindings = parseCliStdout(withFindings, 1);
    expect(parsedFindings.bugs).toHaveLength(1);
    expect(parsedFindings.bugs[0]?.id).toBe('fnd_bug1');
  });

  it.each([
    ['P0', 'P1', EXIT_BUG],
    ['P1', 'P1', EXIT_BUG],
    ['P2', 'P1', EXIT_PASS],
    ['P4', 'P4', EXIT_BUG],
    ['P0', 'none', EXIT_PASS],
  ] as const)('a %s bug under fail-on=%s exits %i', (severity, failOn, exitCode) => {
    expect(evaluateOutcome(outcomeWithBug(severity), 1, failOn).exitCode).toBe(exitCode);
  });

  it.each(['high', 'P9', ''])('fails on a severity it does not know: "%s"', (severity) => {
    const evaluated = evaluateOutcome(outcomeWithBug(severity), 1, 'none');
    expect(evaluated.verdict).toBe('error');
    expect(evaluated.exitCode).toBe(EXIT_BUG);
    expect(evaluated.summaryReason).toContain('Update talotrace/action');
  });

  it('never excuses a session that failed before a verdict', () => {
    expect(evaluateOutcome(outcomeWithBug('P4', 'failed'), 1, 'P1').exitCode).toBe(EXIT_BUG);
  });

  it('maps auth (10 / 3) to exit 3 and usage (2) to exit 2', () => {
    const problemJson = JSON.stringify({
      schema_version: 2,
      ok: false,
      problem: { code: 'LOGIN_REQUIRED', detail: 'invalid api key' },
    });
    const parsedAuth = parseCliStdout(problemJson, 10);
    const evalAuth = evaluateOutcome(parsedAuth, 10, 'P1');
    expect(evalAuth.exitCode).toBe(EXIT_AUTH);
    expect(evalAuth.verdict).toBe('error');

    const evalUsage = evaluateOutcome(parseCliStdout('', 2), 2, 'P1');
    expect(evalUsage.exitCode).toBe(EXIT_USAGE);
  });

  it('spawns a real local cli-bin executable, passes TALOTRACE_API_URL, redacts stderr, and clears PID state on exit', async () => {
    const dir = makeTempDir('tt-cli-bin-');
    const stubPath = path.join(dir, 'fake-talotrace');
    const junitFile = path.join(dir, 'out.xml');

    const script = `#!/usr/bin/env node
const fs = require('node:fs');
process.stderr.write('::stop-commands::evil token=ttk_live_testkey1234 api=' + process.env.TALOTRACE_API_URL + '\\n');
const junitIdx = process.argv.indexOf('--junit');
if (junitIdx !== -1 && process.argv[junitIdx + 1]) {
  fs.writeFileSync(process.argv[junitIdx + 1], '<testsuites/>', 'utf8');
}
console.log(JSON.stringify({
  schema_version: 2,
  ok: true,
  data: {
    session_id: 'ses_01TESTSESSION0000000000001',
    status: 'ready',
    passed: true,
    exit_code: 0,
    reason: 'no bug confirmed in this change',
    nothing_to_test: false,
    bugs: [],
    flags: [],
    earlier_bugs: [],
    not_covered: [],
    web_url: 'https://app.talotrace.ai/prj_1/sessions/ses_01TESTSESSION0000000000001',
    junit: process.argv[junitIdx + 1] || '',
  },
}));
`;
    fs.writeFileSync(stubPath, script, { mode: 0o755 });

    const rec = createFakeCore();
    const evaluated = await runCli(
      {
        ...baseInputs,
        brief: '',
        ports: [],
        headerEnvs: [],
        envFile: '',
        cliBin: stubPath,
        junitPath: junitFile,
      },
      rec.core,
      { PATH: process.env.PATH, RUNNER_TEMP: dir },
      [baseInputs.apiKey],
      dir,
    );

    expect(evaluated.exitCode).toBe(EXIT_PASS);
    expect(evaluated.verdict).toBe('passed');
    expect(evaluated.outcome.sessionId).toBe('ses_01TESTSESSION0000000000001');
    expect(evaluated.outcome.junitPath).toBe(junitFile);
    expect(fs.existsSync(junitFile)).toBe(true);
    expect(rec.states[STATE_SESSION_ID]).toBe('ses_01TESTSESSION0000000000001');
    expect(rec.states[STATE_CHILD_PID]).toBe('');
    expect(rec.states[STATE_TEMP_DIR]).toContain('talotrace-artifacts-');

    const logged = rec.infos.join('\n');
    expect(logged).toContain('https://stg.api.talotrace.ai');
    expect(logged).not.toContain('::stop-commands::');
    expect(logged).not.toContain('ttk_live_testkey1234');
  });
});
