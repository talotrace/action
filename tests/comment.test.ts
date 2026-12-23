import { describe, expect, it } from 'vitest';
import {
  buildCommentMarker,
  renderReportMarkdown,
  upsertPullRequestComment,
} from '../src/comment.js';
import { MAX_COMMENT_LENGTH } from '../src/sanitize.js';
import type { EvaluatedRun, FetchLike, FindingItem } from '../src/types.js';

function makeRun(bugs: readonly FindingItem[], webUrl = 'https://app.talotrace.ai/s/ses_1'): EvaluatedRun {
  return {
    verdict: bugs.length > 0 ? 'failed' : 'passed',
    exitCode: bugs.length > 0 ? 1 : 0,
    summaryReason: bugs.length > 0 ? `${bugs.length} bug(s) confirmed` : 'No bugs confirmed',
    outcome: {
      sessionId: 'ses_01J0000000000000000000000A',
      status: bugs.length > 0 ? 'findings' : 'ready',
      passed: bugs.length === 0,
      exitCode: bugs.length > 0 ? 1 : 0,
      reason: bugs.length > 0 ? `${bugs.length} bug(s) confirmed` : 'No bugs confirmed',
      nothingToTest: false,
      bugs,
      flags: [],
      earlierBugs: [],
      notCovered: [],
      webUrl,
      reportDirectory: '',
      junitPath: 'talotrace-junit.xml',
      commentUrl: '',
    },
  };
}

describe('PR comment rendering, sanitization, size clamping, and upsert (AC-12 & AC-13)', () => {
  it('neutralizes every AC-12 injection payload and secret inside PR comment and coding-agent block', () => {
    const poisonedBug: FindingItem = {
      id: 'fnd_evil',
      name: 'Bug <!-- x -->\u202E</td></tr></table> ```` @claude @org/team <img src=x onerror=1>',
      severity: 'P1',
      category: 'security',
      repro: '::stop-commands::x\nToken ghp_1234567890abcdef sk-proj-987654321 AKIAIOSFODNN7EXAMPLE ttk_secret999',
    };
    const run = makeRun([poisonedBug]);
    const body = renderReportMarkdown(run, 'https://preview.example.com', ['runtime-bypass-val-77'], true);

    const marker = buildCommentMarker('default');
    expect(body.startsWith(marker)).toBe(true);
    // Strip our own leading marker to verify zero injected HTML comments remain.
    const withoutOwnMarker = body.slice(marker.length);
    expect(withoutOwnMarker).not.toContain('<!--');
    expect(body).not.toContain('\u202E');
    expect(body).not.toContain('</td>');
    expect(body).not.toContain('<img');
    expect(body).not.toContain('onerror=');
    expect(body).not.toContain('::stop-commands::');
    expect(body).not.toMatch(/(^|[^A-Za-z0-9_])@(claude|org\/team)/);
    expect(body).toContain('@\u2060claude');
    expect(body).toContain('@\u2060org/team');
    expect(body).not.toContain('ghp_1234567890abcdef');
    expect(body).not.toContain('sk-proj-987654321');
    expect(body).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(body).not.toContain('ttk_secret999');
    // Because payload contains 4 backticks, dynamic fence MUST use 5 backticks.
    expect(body).toContain('`````text\n');
    expect(body).toContain('\n`````');
    expect(body).toContain('Copy for your coding agent');
    expect(body).toContain('https://app.talotrace.ai/s/ses_1?bug=fnd_evil');
  });

  it('drops unsafe non-http(s) webUrl links', () => {
    const body = renderReportMarkdown(makeRun([], 'javascript:alert(1)'), 'https://preview.example.com', [], true);
    expect(body).not.toContain('javascript:');
  });

  it('uses the matching channel launcher package in the coding-agent inspect hint', () => {
    const bug: FindingItem = { id: 'fnd_1', name: 'Broken button', severity: 'P1', category: 'functional' };
    const devBody = renderReportMarkdown(makeRun([bug]), 'https://preview.example.com', [], true, 'dev');
    expect(devBody).toContain('npx -y @talotrace/connect-dev report ses_01J0000000000000000000000A --bug fnd_1');

    const stgBody = renderReportMarkdown(makeRun([bug]), 'https://preview.example.com', [], true, 'stg');
    expect(stgBody).toContain('npx -y @talotrace/connect-stg report ses_01J0000000000000000000000A --bug fnd_1');
  });

  it('clamps 500 synthetic bugs strictly <= 65,536 characters', () => {
    const bugs: FindingItem[] = Array.from({ length: 500 }, (_, i) => ({
      id: `fnd_${i}`,
      name: `Synthetic regression bug #${i} on checkout screen ${'x'.repeat(180)}`,
      severity: i % 2 === 0 ? 'P1' : 'P0',
      category: 'functional',
      repro: `Step 1 click pay, step 2 observe crash ${'y'.repeat(300)}`,
    }));
    const body = renderReportMarkdown(makeRun(bugs), 'https://preview.example.com', [], true);
    expect(body.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
    expect(body).toContain('...and 450 more bugs in the TaloTrace session.');
    expect(body).toContain('<details>');
    expect(body).toContain('</details>');
  });

  it('builds safe injective comment markers and labels headings for non-default keys', () => {
    expect(buildCommentMarker('qa-p4')).toBe('<!-- talotrace:pr-report:v1:qa-p4 -->');
    expect(buildCommentMarker('qa-0')).toBe('<!-- talotrace:pr-report:v1:qa-0 -->');
    expect(buildCommentMarker('qa/checkout')).toBe('<!-- talotrace:pr-report:v1:qa/checkout -->');

    // Distinct keys differing only in punctuation or "--" never collide or break out of the HTML comment.
    expect(buildCommentMarker('a b')).not.toBe(buildCommentMarker('a-b'));
    for (const raw of ['qa --> <script>', 'qa--p0']) {
      const m = buildCommentMarker(raw);
      const inner = m.slice(4, -4);
      expect(inner).not.toContain('--');
      expect(m).not.toContain('<script>');
    }

    // Heading includes sanitized key for non-default keys, stays bare for default.
    const labeled = renderReportMarkdown(makeRun([]), 'https://preview.example.com', [], true, 'prod', 'qa-p4');
    expect(labeled).toContain('### TaloTrace: Passed (qa-p4)');

    const unlabeled = renderReportMarkdown(makeRun([]), 'https://preview.example.com', [], true, 'prod', 'default');
    expect(unlabeled).toContain('### TaloTrace: Passed\n');
    expect(unlabeled).not.toContain('(default)');

    const poisonedKey = 'qa --> @all <img src=x>';
    const poisoned = renderReportMarkdown(makeRun([]), 'https://preview.example.com', [], true, 'prod', poisonedKey);
    const poisonedMarker = buildCommentMarker(poisonedKey);
    const rest = poisoned.slice(poisonedMarker.length);
    expect(rest).not.toContain('<!--');
    expect(rest).not.toContain('-->');
    expect(rest).not.toContain('<img');
    expect(rest).toContain('@\u2060all');
  });

  it('upserts a single comment across 2 reruns and skips redundant PATCH when unchanged', async () => {
    const marker = buildCommentMarker('qa');
    const comments: Array<{
      id: number;
      body: string;
      html_url: string;
      user: { login: string; type: string };
    }> = [
      // Untrusted human commenter trying to spoof our marker MUST be ignored.
      {
        id: 1,
        body: `${marker}\nspoofed by attacker`,
        html_url: 'https://github.com/acme/web/pull/7#issuecomment-1',
        user: { login: 'evil-contributor', type: 'User' },
      },
      // Another job's comment with a prefix-overlapping key ("qa-p0") MUST NOT be matched by "qa".
      {
        id: 2,
        body: `${buildCommentMarker('qa-p0')}\n### TaloTrace: Passed (qa-p0)`,
        html_url: 'https://github.com/acme/web/pull/7#issuecomment-2',
        user: { login: 'github-actions[bot]', type: 'Bot' },
      },
    ];
    const methods: string[] = [];

    const fetchFn: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      methods.push(method);

      if (method === 'GET' && url.includes('/issues/7/comments')) {
        return new Response(JSON.stringify(comments), { status: 200 });
      }
      if (method === 'POST' && url.includes('/issues/7/comments')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { body: string };
        const created = {
          id: 100 + comments.length,
          body: parsed.body,
          html_url: `https://github.com/acme/web/pull/7#issuecomment-${100 + comments.length}`,
          user: { login: 'github-actions[bot]', type: 'Bot' },
        };
        comments.push(created);
        return new Response(JSON.stringify(created), { status: 201 });
      }
      if (method === 'PATCH' && url.includes('/issues/comments/')) {
        const id = Number(url.split('/').pop());
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { body: string };
        const found = comments.find((c) => c.id === id);
        if (found) {
          found.body = parsed.body;
          return new Response(JSON.stringify(found), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const warnings: string[] = [];
    const bodyV1 = `${marker}\n### TaloTrace: Failed (qa)\n\n1 bug`;
    const bodyV2 = `${marker}\n### TaloTrace: Passed (qa)\n\n0 bugs`;

    // First run -> POST (ignores attacker's spoofed comment and qa-p0's comment)
    const r1 = await upsertPullRequestComment({
      apiUrl: 'https://api.github.com',
      owner: 'acme',
      repo: 'web',
      pullRequestNumber: 7,
      githubToken: 'ghs_tok',
      marker,
      body: bodyV1,
      fetchFn,
      warn: (m) => warnings.push(m),
    });
    expect(r1.action).toBe('created');

    // Second run (identical body) -> skip_unchanged (NO PATCH!)
    const r2 = await upsertPullRequestComment({
      apiUrl: 'https://api.github.com',
      owner: 'acme',
      repo: 'web',
      pullRequestNumber: 7,
      githubToken: 'ghs_tok',
      marker,
      body: bodyV1,
      fetchFn,
      warn: (m) => warnings.push(m),
    });
    expect(r2.action).toBe('unchanged');
    expect(methods.filter((m) => m === 'PATCH')).toHaveLength(0);

    // Third run (changed body) -> PATCH existing qa bot comment (qa-p0 stays untouched)
    const r3 = await upsertPullRequestComment({
      apiUrl: 'https://api.github.com',
      owner: 'acme',
      repo: 'web',
      pullRequestNumber: 7,
      githubToken: 'ghs_tok',
      marker,
      body: bodyV2,
      fetchFn,
      warn: (m) => warnings.push(m),
    });
    expect(r3.action).toBe('updated');
    expect(methods.filter((m) => m === 'POST')).toHaveLength(1);
    expect(methods.filter((m) => m === 'PATCH')).toHaveLength(1);
    expect(comments.filter((c) => c.user.login === 'github-actions[bot]')).toHaveLength(2);
    expect(comments.find((c) => c.id === 2)?.body).toContain('qa-p0');
    expect(warnings).toEqual([]);
  });

  it('downgrades 403 comment failures to warning without throwing or leaking token', async () => {
    const fetchFn: FetchLike = async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
        status: 403,
      });
    };

    const warnings: string[] = [];
    const marker = buildCommentMarker('default');
    const result = await upsertPullRequestComment({
      apiUrl: 'https://api.github.com',
      owner: 'acme',
      repo: 'web',
      pullRequestNumber: 9,
      githubToken: 'ghs_super_secret_token_999',
      marker,
      body: `${marker}\n### TaloTrace: Passed`,
      fetchFn,
      warn: (m) => warnings.push(m),
    });

    expect(result.action).toBe('failed');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('HTTP 403');
    expect(warnings[0]).not.toContain('ghs_super_secret_token_999');
  });
});
