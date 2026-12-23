import fs from 'node:fs';
import type { FetchLike, ResolvedGitHubContext } from './types.js';

const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PULL_REF_RE = /^refs\/pull\/(\d+)\//;
const SHA_RE = /^[0-9a-fA-F]{7,64}$/;

interface RepoDescriptor {
  readonly id?: number;
  readonly full_name?: string;
  readonly fork?: boolean;
}

interface GitHubEventPayload {
  readonly repository?: RepoDescriptor;
  readonly pull_request?: {
    readonly number?: number;
    readonly head?: {
      readonly sha?: string;
      readonly repo?: RepoDescriptor | null;
    };
    readonly base?: {
      readonly sha?: string;
      readonly repo?: RepoDescriptor | null;
    };
  };
  readonly issue?: {
    readonly number?: number;
    readonly pull_request?: Record<string, unknown>;
  };
  readonly deployment?: {
    readonly sha?: string;
  };
  readonly deployment_status?: {
    readonly sha?: string;
  };
}

interface CommitPullItem {
  readonly number?: number;
  readonly state?: string;
  readonly head?: {
    readonly sha?: string;
  };
}

export function normalizeGitHubApiUrl(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    return DEFAULT_GITHUB_API_URL;
  }
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1');
    if (isHttps || isLoopbackHttp) {
      return trimmed;
    }
  } catch {
    // Fall back to default API URL.
  }
  return DEFAULT_GITHUB_API_URL;
}

function readEventPayload(eventPath: string | undefined, warn: (msg: string) => void): GitHubEventPayload {
  if (!eventPath) {
    return {};
  }
  try {
    const raw = fs.readFileSync(eventPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as GitHubEventPayload;
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warn(`Could not read GITHUB_EVENT_PATH: ${detail}`);
  }
  return {};
}

export function detectForkPr(event: GitHubEventPayload, repository: string): boolean {
  const pr = event.pull_request;
  if (!pr) {
    return false;
  }
  const headRepo = pr.head?.repo;
  const baseRepo = pr.base?.repo;

  // A deleted fork head repo is represented as null on pull_request payloads.
  if (headRepo === null) {
    return true;
  }
  if (!headRepo) {
    return false;
  }

  if (typeof headRepo.id === 'number' && typeof baseRepo?.id === 'number') {
    return headRepo.id !== baseRepo.id;
  }

  const baseFullName = baseRepo?.full_name || repository || event.repository?.full_name || '';
  if (headRepo.full_name && baseFullName) {
    return headRepo.full_name.toLowerCase() !== baseFullName.toLowerCase();
  }

  if (headRepo.fork === true) {
    return true;
  }
  return false;
}

export async function lookupOpenPrBySha(
  apiUrl: string,
  owner: string,
  repo: string,
  sha: string,
  githubToken: string,
  fetchFn: FetchLike,
  warn: (msg: string) => void,
): Promise<number | null> {
  if (!owner || !repo || !SHA_RE.test(sha) || !githubToken) {
    return null;
  }
  const url = `${apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/pulls`;
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'talotrace-action',
      },
    });
    if (!response.ok) {
      warn(
        `Could not resolve pull request for deployment commit ${sha.slice(0, 7)} (HTTP ${response.status}).`,
      );
      return null;
    }
    const parsed: unknown = await response.json();
    if (!Array.isArray(parsed)) {
      return null;
    }
    const pulls = parsed as CommitPullItem[];
    const openPulls = pulls.filter(
      (item) => item.state === 'open' && typeof item.number === 'number' && item.number > 0,
    );
    const exactHead = openPulls.find((item) => item.head?.sha?.toLowerCase() === sha.toLowerCase());
    const chosen = exactHead ?? openPulls[0];
    return chosen?.number ?? null;
  } catch {
    warn(`Could not resolve pull request for deployment commit ${sha.slice(0, 7)}: network error.`);
    return null;
  }
}

export async function resolveGitHubContext(
  env: NodeJS.ProcessEnv,
  githubToken: string,
  fetchFn: FetchLike,
  warn: (msg: string) => void,
): Promise<ResolvedGitHubContext> {
  const eventName = (env.GITHUB_EVENT_NAME ?? '').trim();
  const event = readEventPayload(env.GITHUB_EVENT_PATH, warn);
  const rawRepo = (env.GITHUB_REPOSITORY ?? event.repository?.full_name ?? '').trim();
  const repository = REPO_NAME_RE.test(rawRepo) ? rawRepo : '';
  const [owner = '', repo = ''] = repository ? repository.split('/') : ['', ''];
  const apiUrl = normalizeGitHubApiUrl(env.GITHUB_API_URL);
  const jobName = (env.GITHUB_JOB ?? '').trim();
  const actionId = (env.GITHUB_ACTION ?? '').trim();
  const isForkPr = detectForkPr(event, repository);

  const sha =
    event.deployment?.sha ||
    event.deployment_status?.sha ||
    event.pull_request?.head?.sha ||
    (env.GITHUB_SHA ?? '').trim();

  let pullRequestNumber: number | null = null;

  if (typeof event.pull_request?.number === 'number' && event.pull_request.number > 0) {
    pullRequestNumber = event.pull_request.number;
  } else if (
    eventName === 'issue_comment' &&
    event.issue?.pull_request &&
    typeof event.issue.number === 'number' &&
    event.issue.number > 0
  ) {
    pullRequestNumber = event.issue.number;
  } else if (eventName === 'deployment_status') {
    pullRequestNumber = await lookupOpenPrBySha(apiUrl, owner, repo, sha, githubToken, fetchFn, warn);
  } else {
    const refMatch = PULL_REF_RE.exec((env.GITHUB_REF ?? '').trim());
    if (refMatch?.[1]) {
      const parsedNumber = Number.parseInt(refMatch[1], 10);
      if (Number.isInteger(parsedNumber) && parsedNumber > 0) {
        pullRequestNumber = parsedNumber;
      }
    }
  }

  return {
    eventName,
    repository,
    owner,
    repo,
    apiUrl,
    jobName,
    actionId,
    isForkPr,
    pullRequestNumber,
    sha,
  };
}
