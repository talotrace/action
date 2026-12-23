import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCommentMarker } from '../src/comment.js';
import { run } from '../src/main.js';
import { EXIT_AUTH, EXIT_BUG, EXIT_PASS, type EvaluatedRun, type FetchLike } from '../src/types.js';
import { createFakeCore } from './helpers.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-action-main-'));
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

describe('main action orchestration (AC-13)', () => {
  it('fork PR with missing api-key exits 0 with notice and Step Summary (even if header-env secret is also absent)', async () => {
    const dir = makeTempDir();
    const eventPath = path.join(dir, 'event.json');
    const summaryPath = path.join(dir, 'summary.md');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          number: 21,
          head: { repo: { id: 999, full_name: 'fork-user/repo', fork: true } },
          base: { repo: { id: 100, full_name: 'acme/repo', fork: false } },
        },
      }),
      'utf8',
    );

    const rec = createFakeCore({
      'api-key': '',
      'target-url': 'https://preview.example.com',
      'header-env': 'x-vercel-protection-bypass=VERCEL_BYPASS',
    });
    const runCliSpy = vi.fn();

    const code = await run({
      core: rec.core,
      env: {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: 'acme/repo',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      runCliFn: runCliSpy,
    });

    expect(code).toBe(EXIT_PASS);
    expect(runCliSpy).not.toHaveBeenCalled();
    expect(rec.notices.length).toBeGreaterThan(0);
    expect(rec.failed).toEqual([]);
    expect(rec.outputs.verdict).toBe('skipped');
    expect(rec.outputs['exit-code']).toBe('0');
    expect(fs.readFileSync(summaryPath, 'utf8')).toContain('Skipped');
  });

  it('same-repo PR with missing api-key fails with exit 3', async () => {
    const dir = makeTempDir();
    const eventPath = path.join(dir, 'event.json');
    const summaryPath = path.join(dir, 'summary.md');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          number: 22,
          head: { repo: { id: 100, full_name: 'acme/repo', fork: false } },
          base: { repo: { id: 100, full_name: 'acme/repo', fork: false } },
        },
      }),
      'utf8',
    );

    const rec = createFakeCore({
      'api-key': '',
      'target-url': 'https://preview.example.com',
    });

    const code = await run({
      core: rec.core,
      env: {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: 'acme/repo',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_STEP_SUMMARY: summaryPath,
      },
    });

    expect(code).toBe(EXIT_AUTH);
    expect(rec.failed.length).toBe(1);
    expect(rec.outputs.verdict).toBe('error');
    expect(rec.outputs['exit-code']).toBe('3');
    expect(fs.readFileSync(summaryPath, 'utf8')).toContain('Missing required input "api-key"');
  });

  it('downgrades 403 PR comment error to warning, writes GITHUB_STEP_SUMMARY, and keeps exit 0', async () => {
    const dir = makeTempDir();
    const eventPath = path.join(dir, 'event.json');
    const summaryPath = path.join(dir, 'summary.md');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          number: 30,
          head: { repo: { id: 100, full_name: 'acme/repo' } },
          base: { repo: { id: 100, full_name: 'acme/repo' } },
        },
      }),
      'utf8',
    );

    const rec = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'https://preview.example.com',
      'github-token': 'ghs_readonly_token',
      comment: 'true',
    });

    const fakeEvaluated: EvaluatedRun = {
      verdict: 'passed',
      exitCode: EXIT_PASS,
      summaryReason: 'no bug confirmed in this change',
      outcome: {
        sessionId: 'ses_01PASSING00000000000000001',
        status: 'ready',
        passed: true,
        exitCode: 0,
        reason: 'no bug confirmed in this change',
        nothingToTest: false,
        bugs: [],
        flags: [],
        earlierBugs: [],
        notCovered: [],
        webUrl: 'https://app.talotrace.ai/s/ses_01PASSING00000000000000001',
        reportDirectory: '',
        junitPath: 'talotrace-junit.xml',
        commentUrl: '',
      },
    };

    const fetchFn: FetchLike = async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 });
    };

    const code = await run({
      core: rec.core,
      env: {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: 'acme/repo',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      fetchFn,
      runCliFn: async () => fakeEvaluated,
    });

    expect(code).toBe(EXIT_PASS);
    expect(rec.failed).toEqual([]);
    expect(rec.warnings.some((w) => w.includes('HTTP 403'))).toBe(true);
    expect(fs.readFileSync(summaryPath, 'utf8')).toContain('### TaloTrace: Passed');
    expect(rec.outputs['session-id']).toBe('ses_01PASSING00000000000000001');
    expect(rec.outputs.verdict).toBe('passed');
    expect(rec.outputs['bug-count']).toBe('0');
    expect(rec.outputs['exit-code']).toBe('0');
  });

  it('resolves PR on deployment_status and posts sticky comment with bug report and exit 1', async () => {
    const dir = makeTempDir();
    const sha = '1234567890abcdef1234567890abcdef12345678';
    const eventPath = path.join(dir, 'event.json');
    const summaryPath = path.join(dir, 'summary.md');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        deployment: { sha },
        deployment_status: { state: 'success', environment_url: 'https://pr-77.preview.example.com' },
      }),
      'utf8',
    );

    const postedBodies: string[] = [];
    const fetchFn: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes(`/commits/${sha}/pulls`)) {
        return new Response(JSON.stringify([{ number: 77, state: 'open', head: { sha } }]), {
          status: 200,
        });
      }
      if (method === 'GET' && url.includes('/issues/77/comments')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === 'POST' && url.includes('/issues/77/comments')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { body: string };
        postedBodies.push(parsed.body);
        return new Response(
          JSON.stringify({
            id: 501,
            body: parsed.body,
            html_url: 'https://github.com/acme/repo/pull/77#issuecomment-501',
          }),
          { status: 201 },
        );
      }
      return new Response('unexpected', { status: 500 });
    };

    const rec = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'https://pr-77.preview.example.com',
      'github-token': 'ghs_write_token',
      'fail-on': 'P1',
    });

    const bugRun: EvaluatedRun = {
      verdict: 'failed',
      exitCode: EXIT_BUG,
      summaryReason: '1 bug confirmed in this change',
      outcome: {
        sessionId: 'ses_01BUGGY0000000000000000001',
        status: 'findings',
        passed: false,
        exitCode: 1,
        reason: '1 bug confirmed in this change',
        nothingToTest: false,
        bugs: [
          {
            id: 'fnd_checkout',
            name: 'Checkout button unresponsive',
            severity: 'P1',
            category: 'functional',
            repro: 'Click Checkout on /cart',
          },
        ],
        flags: [],
        earlierBugs: [],
        notCovered: [],
        webUrl: 'https://app.talotrace.ai/s/ses_01BUGGY0000000000000000001',
        reportDirectory: '',
        junitPath: 'talotrace-junit.xml',
        commentUrl: '',
      },
    };

    const code = await run({
      core: rec.core,
      env: {
        GITHUB_EVENT_NAME: 'deployment_status',
        GITHUB_REPOSITORY: 'acme/repo',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      fetchFn,
      runCliFn: async () => bugRun,
    });

    expect(code).toBe(EXIT_BUG);
    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]).toContain(buildCommentMarker('default'));
    expect(postedBodies[0]).toContain('Checkout button unresponsive');
    expect(postedBodies[0]).toContain('Copy for your coding agent');
    expect(fs.readFileSync(summaryPath, 'utf8')).toContain('Checkout button unresponsive');
    expect(rec.outputs['bug-count']).toBe('1');
    expect(rec.outputs.verdict).toBe('failed');
    expect(rec.outputs['exit-code']).toBe('1');
    expect(rec.failed).toHaveLength(1);
  });

  it('produces exactly 1 sticky PR comment across 2 identical reruns and skips redundant PATCH', async () => {
    const dir = makeTempDir();
    const eventPath = path.join(dir, 'event.json');
    const summaryPath = path.join(dir, 'summary.md');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          number: 88,
          head: { repo: { id: 100, full_name: 'acme/repo' } },
          base: { repo: { id: 100, full_name: 'acme/repo' } },
        },
      }),
      'utf8',
    );

    const storedComments: Array<{
      id: number;
      body: string;
      html_url: string;
      user: { login: string; type: string };
    }> = [];
    let postCount = 0;
    let patchCount = 0;

    const fetchFn: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/issues/88/comments')) {
        return new Response(JSON.stringify(storedComments), { status: 200 });
      }
      if (method === 'POST' && url.includes('/issues/88/comments')) {
        postCount += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { body: string };
        const created = {
          id: 900 + postCount,
          body: parsed.body,
          html_url: `https://github.com/acme/repo/pull/88#issuecomment-${900 + postCount}`,
          user: { login: 'github-actions[bot]', type: 'Bot' },
        };
        storedComments.push(created);
        return new Response(JSON.stringify(created), { status: 201 });
      }
      if (method === 'PATCH' && url.includes('/issues/comments/')) {
        patchCount += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { body: string };
        const existing = storedComments[0];
        if (existing) {
          existing.body = parsed.body;
          return new Response(JSON.stringify(existing), { status: 200 });
        }
      }
      return new Response('unexpected', { status: 500 });
    };

    const passingRun: EvaluatedRun = {
      verdict: 'passed',
      exitCode: EXIT_PASS,
      summaryReason: 'no bug confirmed in this change',
      outcome: {
        sessionId: 'ses_01RERUN0000000000000000001',
        status: 'ready',
        passed: true,
        exitCode: 0,
        reason: 'no bug confirmed in this change',
        nothingToTest: false,
        bugs: [],
        flags: [],
        earlierBugs: [],
        notCovered: [],
        webUrl: 'https://app.talotrace.ai/s/ses_01RERUN0000000000000000001',
        reportDirectory: '',
        junitPath: 'talotrace-junit.xml',
        commentUrl: '',
      },
    };

    const baseEnv = {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: 'acme/repo',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_STEP_SUMMARY: summaryPath,
    };

    const rec1 = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'https://preview.example.com',
      'github-token': 'ghs_write_token',
    });
    const rec2 = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'https://preview.example.com',
      'github-token': 'ghs_write_token',
    });

    expect(
      await run({ core: rec1.core, env: baseEnv, fetchFn, runCliFn: async () => passingRun }),
    ).toBe(EXIT_PASS);
    expect(
      await run({ core: rec2.core, env: baseEnv, fetchFn, runCliFn: async () => passingRun }),
    ).toBe(EXIT_PASS);

    expect(storedComments).toHaveLength(1);
    expect(postCount).toBe(1);
    expect(patchCount).toBe(0);
  });

  it('keeps separate sticky PR comments for two named jobs (Run B) and two matrix legs (Run A)', async () => {
    const dir = makeTempDir();
    const eventPath = path.join(dir, 'event.json');
    const summaryPath = path.join(dir, 'summary.md');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          number: 91,
          head: { repo: { id: 100, full_name: 'acme/repo' } },
          base: { repo: { id: 100, full_name: 'acme/repo' } },
        },
      }),
      'utf8',
    );

    const storedComments: Array<{
      id: number;
      body: string;
      html_url: string;
      user: { login: string; type: string };
    }> = [];

    const fetchFn: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.includes('/issues/91/comments')) {
        return new Response(JSON.stringify(storedComments), { status: 200 });
      }
      if (method === 'POST' && url.includes('/issues/91/comments')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { body: string };
        const id = 1000 + storedComments.length;
        const created = {
          id,
          body: parsed.body,
          html_url: `https://github.com/acme/repo/pull/91#issuecomment-${id}`,
          user: { login: 'github-actions[bot]', type: 'Bot' },
        };
        storedComments.push(created);
        return new Response(JSON.stringify(created), { status: 201 });
      }
      if (method === 'PATCH' && url.includes('/issues/comments/')) {
        const id = Number(url.split('/').pop());
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { body: string };
        const existing = storedComments.find((c) => c.id === id);
        if (existing) {
          existing.body = parsed.body;
          return new Response(JSON.stringify(existing), { status: 200 });
        }
      }
      return new Response('unexpected', { status: 500 });
    };

    const redRun: EvaluatedRun = {
      verdict: 'failed',
      exitCode: EXIT_BUG,
      summaryReason: '2 bugs confirmed in this change',
      outcome: {
        sessionId: 'ses_QK027Z96EGEW752VM7CHY2X0QP',
        status: 'findings',
        passed: false,
        exitCode: 1,
        reason: '2 bugs confirmed in this change',
        nothingToTest: false,
        bugs: [{ id: 'fnd_p2', name: 'Checkout total wrong', severity: 'P2', category: 'functional' }],
        flags: [],
        earlierBugs: [],
        notCovered: [],
        webUrl: 'https://app.talotrace.ai/s/ses_QK027Z96EGEW752VM7CHY2X0QP',
        reportDirectory: '',
        junitPath: 'talotrace-junit.xml',
        commentUrl: '',
      },
    };

    const greenRun: EvaluatedRun = {
      verdict: 'passed',
      exitCode: EXIT_PASS,
      summaryReason: '9 bug(s) reported, none at or above fail-on=P0.',
      outcome: {
        sessionId: 'ses_0QE9Z4N8ZJQMC7WERYZRTXN9P4',
        status: 'findings',
        passed: true,
        exitCode: 0,
        reason: '9 bug(s) reported, none at or above fail-on=P0.',
        nothingToTest: false,
        bugs: [],
        flags: [],
        earlierBugs: [],
        notCovered: [],
        webUrl: 'https://app.talotrace.ai/s/ses_0QE9Z4N8ZJQMC7WERYZRTXN9P4',
        reportDirectory: '',
        junitPath: 'talotrace-junit.xml',
        commentUrl: '',
      },
    };

    const baseEnv = {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: 'acme/repo',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_STEP_SUMMARY: summaryPath,
    };

    // Run B: two separately named jobs (qa-p4 fails red, then qa-p0 passes green) — neither overwrites the other.
    const recP4 = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'http://localhost:3000',
      'github-token': 'ghs_write_token',
      'fail-on': 'P4',
    });
    const recP0 = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'http://localhost:3000',
      'github-token': 'ghs_write_token',
      'fail-on': 'P0',
    });

    expect(
      await run({
        core: recP4.core,
        env: { ...baseEnv, GITHUB_JOB: 'qa-p4' },
        fetchFn,
        runCliFn: async () => redRun,
      }),
    ).toBe(EXIT_BUG);
    expect(
      await run({
        core: recP0.core,
        env: { ...baseEnv, GITHUB_JOB: 'qa-p0' },
        fetchFn,
        runCliFn: async () => greenRun,
      }),
    ).toBe(EXIT_PASS);

    expect(storedComments).toHaveLength(2);
    expect(storedComments[0]?.body).toContain(buildCommentMarker('qa-p4'));
    expect(storedComments[0]?.body).toContain('### TaloTrace: Failed (qa-p4)');
    expect(storedComments[0]?.body).toContain('Checkout total wrong');
    expect(storedComments[1]?.body).toContain(buildCommentMarker('qa-p0'));
    expect(storedComments[1]?.body).toContain('### TaloTrace: Passed (qa-p0)');

    // Run A: two matrix legs on job "qa" (comment-key evaluated by action.yml to "qa-0" / "qa-1").
    // Re-running leg 1 updates only leg 1's comment and preserves leg 0's P2 bug.
    const recLeg0 = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'http://localhost:3000',
      'github-token': 'ghs_write_token',
      'comment-key': 'qa-0',
    });
    const recLeg1First = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'http://localhost:3000',
      'github-token': 'ghs_write_token',
      'comment-key': 'qa-1',
    });
    const recLeg1Rerun = createFakeCore({
      'api-key': 'ttk_live_validkey123',
      'target-url': 'http://localhost:3000',
      'github-token': 'ghs_write_token',
      'comment-key': 'qa-1',
    });

    await run({ core: recLeg0.core, env: { ...baseEnv, GITHUB_JOB: 'qa' }, fetchFn, runCliFn: async () => redRun });
    await run({ core: recLeg1First.core, env: { ...baseEnv, GITHUB_JOB: 'qa' }, fetchFn, runCliFn: async () => redRun });
    await run({ core: recLeg1Rerun.core, env: { ...baseEnv, GITHUB_JOB: 'qa' }, fetchFn, runCliFn: async () => greenRun });

    expect(storedComments).toHaveLength(4);
    const leg0Comment = storedComments.find((c) => c.body.includes(buildCommentMarker('qa-0')));
    const leg1Comment = storedComments.find((c) => c.body.includes(buildCommentMarker('qa-1')));
    expect(leg0Comment?.body).toContain('Checkout total wrong');
    expect(leg1Comment?.body).toContain('### TaloTrace: Passed (qa-1)');
  });
});
