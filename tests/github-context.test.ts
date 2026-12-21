import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectForkPr, resolveGitHubContext } from '../src/github-context.js';
import type { FetchLike } from '../src/types.js';

const tempDirs: string[] = [];

function writeEventFile(payload: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-action-ghctx-'));
  tempDirs.push(dir);
  const filePath = path.join(dir, 'event.json');
  fs.writeFileSync(filePath, JSON.stringify(payload), 'utf8');
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('github-context fork detection and PR resolution', () => {
  it('detects fork PRs via repo id, full_name mismatch, or deleted head repo', () => {
    expect(
      detectForkPr(
        {
          pull_request: {
            number: 12,
            head: { repo: { id: 999, full_name: 'outsider/app', fork: true } },
            base: { repo: { id: 100, full_name: 'acme/app', fork: false } },
          },
        },
        'acme/app',
      ),
    ).toBe(true);

    expect(
      detectForkPr(
        {
          pull_request: {
            number: 13,
            head: { repo: { full_name: 'outsider/app' } },
            base: { repo: { full_name: 'acme/app' } },
          },
        },
        'acme/app',
      ),
    ).toBe(true);

    expect(
      detectForkPr(
        {
          pull_request: {
            number: 14,
            head: { repo: null },
            base: { repo: { id: 100, full_name: 'acme/app' } },
          },
        },
        'acme/app',
      ),
    ).toBe(true);

    // Same-repo PR (even when the base repo itself is a fork) is NOT a cross-fork PR.
    expect(
      detectForkPr(
        {
          pull_request: {
            number: 15,
            head: { repo: { id: 100, full_name: 'acme/app', fork: true } },
            base: { repo: { id: 100, full_name: 'acme/app', fork: true } },
          },
        },
        'acme/app',
      ),
    ).toBe(false);
  });

  it('resolves PR number for pull_request and issue_comment on PRs', async () => {
    const prEventPath = writeEventFile({
      pull_request: {
        number: 42,
        head: { sha: 'abcdef1234567', repo: { id: 1, full_name: 'acme/web' } },
        base: { sha: '1234567abcdef', repo: { id: 1, full_name: 'acme/web' } },
      },
    });
    const fetchMock = vi.fn() as unknown as FetchLike;
    const warnings: string[] = [];

    const prCtx = await resolveGitHubContext(
      {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: 'acme/web',
        GITHUB_EVENT_PATH: prEventPath,
      },
      'ghs_token',
      fetchMock,
      (m) => warnings.push(m),
    );
    expect(prCtx.pullRequestNumber).toBe(42);
    expect(prCtx.isForkPr).toBe(false);

    const commentOnPrPath = writeEventFile({
      issue: { number: 88, pull_request: { url: 'https://api.github.com/repos/acme/web/pulls/88' } },
    });
    const commentCtx = await resolveGitHubContext(
      {
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_REPOSITORY: 'acme/web',
        GITHUB_EVENT_PATH: commentOnPrPath,
      },
      'ghs_token',
      fetchMock,
      (m) => warnings.push(m),
    );
    expect(commentCtx.pullRequestNumber).toBe(88);

    const commentOnIssuePath = writeEventFile({
      issue: { number: 89 },
    });
    const issueCtx = await resolveGitHubContext(
      {
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_REPOSITORY: 'acme/web',
        GITHUB_EVENT_PATH: commentOnIssuePath,
      },
      'ghs_token',
      fetchMock,
      (m) => warnings.push(m),
    );
    expect(issueCtx.pullRequestNumber).toBeNull();
  });

  it('resolves open PR number from commit SHA on deployment_status via GitHub REST API', async () => {
    const deploySha = '0123456789abcdef0123456789abcdef01234567';
    const eventPath = writeEventFile({
      deployment: { sha: deploySha },
      deployment_status: { state: 'success' },
    });

    const requestedUrls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      requestedUrls.push(String(input));
      return new Response(
        JSON.stringify([
          { number: 10, state: 'closed', head: { sha: deploySha } },
          { number: 55, state: 'open', head: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } },
          { number: 57, state: 'open', head: { sha: deploySha } },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const warnings: string[] = [];
    const ctx = await resolveGitHubContext(
      {
        GITHUB_EVENT_NAME: 'deployment_status',
        GITHUB_REPOSITORY: 'acme/web',
        GITHUB_API_URL: 'https://api.github.com',
        GITHUB_EVENT_PATH: eventPath,
      },
      'ghs_deploy_token',
      fetchFn,
      (m) => warnings.push(m),
    );

    expect(requestedUrls).toEqual([
      `https://api.github.com/repos/acme/web/commits/${deploySha}/pulls`,
    ]);
    expect(ctx.pullRequestNumber).toBe(57);
    expect(warnings).toEqual([]);
  });
});
