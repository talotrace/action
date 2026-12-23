import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  MAX_COMMENT_LENGTH,
  clampCommentLength,
  escapeTableCell,
  fenceBlock,
  redactSecrets,
  sanitizeInline,
  sanitizeMultilineText,
  sanitizeUrl,
} from './sanitize.js';
import {
  CHANNEL_PACKAGES,
  type ChannelName,
  DEFAULT_CHANNEL,
  type EvaluatedRun,
  type FetchLike,
  type FindingItem,
} from './types.js';

export const COMMENT_MARKER_PREFIX = '<!-- talotrace:pr-report:v1';

const MAX_TABLE_ROWS = 50;
const MAX_AGENT_BUGS = 25;
const MAX_SECONDARY_ITEMS = 20;
const MAX_COMMENT_PAGES = 10;
const MAX_HEADING_LABEL_CHARS = 80;

const TRUSTED_BOT_LOGINS = new Set(['github-actions[bot]', 'talotrace[bot]']);

export function buildCommentMarker(commentKey = 'default'): string {
  const raw = commentKey.trim() || 'default';
  let slug = raw.replace(/[^A-Za-z0-9._/-]+/g, '-');
  while (slug.includes('--')) {
    slug = slug.replace(/--+/g, '-');
  }
  slug = slug.replace(/^-+|-+$/g, '') || 'key';
  if (slug === raw) {
    return `${COMMENT_MARKER_PREFIX}:${slug} -->`;
  }
  return `${COMMENT_MARKER_PREFIX}:${slug}-${sha256(raw).slice(0, 8)} -->`;
}

function formatHeadingLabel(commentKey: string): string {
  const trimmed = commentKey.trim();
  if (!trimmed || trimmed === 'default') {
    return '';
  }
  const clamped =
    trimmed.length > MAX_HEADING_LABEL_CHARS
      ? `${trimmed.slice(0, MAX_HEADING_LABEL_CHARS)}…`
      : trimmed;
  return sanitizeInline(clamped);
}

interface GitHubIssueComment {
  readonly id?: number;
  readonly body?: string;
  readonly html_url?: string;
  readonly user?: {
    readonly login?: string;
    readonly type?: string;
  } | null;
}

export interface UpsertCommentParams {
  readonly apiUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly pullRequestNumber: number;
  readonly githubToken: string;
  readonly marker: string;
  readonly body: string;
  readonly fetchFn: FetchLike;
  readonly warn: (message: string) => void;
}

export interface UpsertCommentResult {
  readonly action: 'created' | 'updated' | 'unchanged' | 'failed';
  readonly commentUrl: string;
}

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function buildBugDeepLink(safeWebUrl: string, bugId: string): string {
  if (!safeWebUrl || !bugId) {
    return '';
  }
  try {
    const u = new URL(safeWebUrl);
    u.searchParams.set('bug', bugId);
    return sanitizeUrl(u.toString());
  } catch {
    return '';
  }
}

function buildAgentBlockContent(
  run: EvaluatedRun,
  targetUrl: string,
  bugs: readonly FindingItem[],
  channel: ChannelName,
): string {
  const pkg = CHANNEL_PACKAGES[channel];
  const lines: string[] = [];
  const safeTarget = sanitizeUrl(targetUrl) || sanitizeInline(targetUrl);
  lines.push(`TaloTrace QA Report (${run.verdict.toUpperCase()})`);
  if (run.outcome.sessionId) {
    lines.push(`Session: ${sanitizeInline(run.outcome.sessionId)}`);
  }
  lines.push(`Target: ${safeTarget}`);
  lines.push(`Confirmed bugs: ${bugs.length}`);
  lines.push('');

  const shown = bugs.slice(0, MAX_AGENT_BUGS);
  for (let i = 0; i < shown.length; i++) {
    const bug = shown[i];
    if (!bug) {
      continue;
    }
    const num = i + 1;
    const title = sanitizeMultilineText(bug.name).replace(/\r?\n/g, ' ').trim();
    const severity = sanitizeInline(bug.severity);
    const category = sanitizeInline(bug.category);
    lines.push(`${num}. [${severity}] ${title} (${category})`);
    if (bug.id) {
      lines.push(`   ID: ${sanitizeInline(bug.id)}`);
    }
    if (bug.route) {
      lines.push(`   Route: ${sanitizeMultilineText(bug.route).replace(/\r?\n/g, ' ').trim()}`);
    }
    if (bug.repro) {
      lines.push(`   Repro: ${sanitizeMultilineText(bug.repro).replace(/\r?\n/g, ' ').trim()}`);
    }
    if (run.outcome.sessionId && bug.id) {
      lines.push(
        `   Inspect: npx -y ${pkg} report ${sanitizeInline(run.outcome.sessionId)} --bug ${sanitizeInline(bug.id)}`,
      );
    }
  }

  if (bugs.length > MAX_AGENT_BUGS) {
    lines.push('');
    lines.push(`...and ${bugs.length - MAX_AGENT_BUGS} more bugs. Open the TaloTrace session for the full list.`);
  }

  return lines.join('\n');
}

export function renderReportMarkdown(
  run: EvaluatedRun,
  targetUrl: string,
  runtimeSecrets: readonly string[] = [],
  includeMarker = true,
  channel: ChannelName = DEFAULT_CHANNEL,
  commentKey = 'default',
): string {
  const sections: string[] = [];
  if (includeMarker) {
    sections.push(buildCommentMarker(commentKey));
  }

  const headingByVerdict: Readonly<Record<EvaluatedRun['verdict'], string>> = {
    passed: '### TaloTrace: Passed',
    failed: '### TaloTrace: Failed',
    skipped: '### TaloTrace: Skipped',
    error: '### TaloTrace: Error',
  };
  const label = formatHeadingLabel(commentKey);
  sections.push(label ? `${headingByVerdict[run.verdict]} (${label})` : headingByVerdict[run.verdict]);

  const reason = sanitizeInline(run.summaryReason || run.outcome.reason || 'Run completed.');
  sections.push(reason);

  const safeWebUrl = sanitizeUrl(run.outcome.webUrl);
  if (safeWebUrl) {
    sections.push(`[View session in TaloTrace](${safeWebUrl})`);
  }

  const bugs = run.outcome.bugs;
  if (bugs.length > 0) {
    const tableLines: string[] = [
      '#### Confirmed bugs',
      '',
      '| Bug | Severity | Category | Repro |',
      '| --- | --- | --- | --- |',
    ];
    for (const bug of bugs.slice(0, MAX_TABLE_ROWS)) {
      const escapedName = escapeTableCell(bug.name);
      const deepLink = buildBugDeepLink(safeWebUrl, bug.id);
      const bugCell = deepLink ? `[${escapedName}](${deepLink})` : escapedName;
      const severityCell = escapeTableCell(bug.severity);
      const categoryCell = escapeTableCell(bug.category);
      const reproCell = escapeTableCell(bug.repro ?? bug.summary ?? '-');
      tableLines.push(`| ${bugCell} | ${severityCell} | ${categoryCell} | ${reproCell} |`);
    }
    if (bugs.length > MAX_TABLE_ROWS) {
      tableLines.push('');
      tableLines.push(`_...and ${bugs.length - MAX_TABLE_ROWS} more bugs in the TaloTrace session._`);
    }
    sections.push(tableLines.join('\n'));

    const agentContent = buildAgentBlockContent(run, targetUrl, bugs, channel);
    const fenced = fenceBlock(agentContent, 'text');
    sections.push(
      `<details>\n<summary>Copy for your coding agent</summary>\n\n${fenced}\n\n</details>`,
    );
  }

  if (run.outcome.flags.length > 0) {
    const flagLines = ['#### Flags', ''];
    for (const flag of run.outcome.flags.slice(0, MAX_SECONDARY_ITEMS)) {
      flagLines.push(`- ${escapeTableCell(flag.name)} (${escapeTableCell(flag.severity)})`);
    }
    if (run.outcome.flags.length > MAX_SECONDARY_ITEMS) {
      flagLines.push(`- _...and ${run.outcome.flags.length - MAX_SECONDARY_ITEMS} more flags._`);
    }
    sections.push(flagLines.join('\n'));
  }

  if (run.outcome.notCovered.length > 0) {
    const gapLines = ['#### Not covered', ''];
    for (const gap of run.outcome.notCovered.slice(0, MAX_SECONDARY_ITEMS)) {
      gapLines.push(`- ${escapeTableCell(gap.area)}: ${escapeTableCell(gap.reason)}`);
    }
    if (run.outcome.notCovered.length > MAX_SECONDARY_ITEMS) {
      gapLines.push(`- _...and ${run.outcome.notCovered.length - MAX_SECONDARY_ITEMS} more areas._`);
    }
    sections.push(gapLines.join('\n'));
  }

  const rawMarkdown = sections.join('\n\n');
  const redacted = redactSecrets(rawMarkdown, runtimeSecrets);
  return clampCommentLength(redacted, MAX_COMMENT_LENGTH);
}

export function writeStepSummary(
  summaryPath: string | undefined,
  markdown: string,
  warn: (message: string) => void,
): boolean {
  const target = (summaryPath ?? '').trim();
  if (!target) {
    return false;
  }
  try {
    fs.appendFileSync(target, `${markdown}\n`, 'utf8');
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warn(`Could not write GITHUB_STEP_SUMMARY: ${detail}`);
    return false;
  }
}

function isTrustedBotAuthor(comment: GitHubIssueComment): boolean {
  if (!comment.user) {
    return true;
  }
  const login = (comment.user.login ?? '').toLowerCase();
  if (TRUSTED_BOT_LOGINS.has(login)) {
    return true;
  }
  return comment.user.type === 'Bot';
}

function githubHeaders(token: string, withJsonBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'talotrace-action',
  };
  if (withJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

export async function upsertPullRequestComment(
  params: UpsertCommentParams,
): Promise<UpsertCommentResult> {
  const { apiUrl, owner, repo, pullRequestNumber, githubToken, marker, body, fetchFn, warn } = params;
  const repoBase = `${apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`;

  let existing: GitHubIssueComment | null = null;

  try {
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const listUrl = `${repoBase}/${pullRequestNumber}/comments?per_page=100&page=${page}`;
      const resp = await fetchFn(listUrl, {
        method: 'GET',
        headers: githubHeaders(githubToken, false),
      });
      if (!resp.ok) {
        warn(
          `Could not list pull request comments (HTTP ${resp.status}). ` +
            'Ensure pull-requests: write is granted; full report was still written to Job Summary.',
        );
        return { action: 'failed', commentUrl: '' };
      }
      const parsed: unknown = await resp.json();
      if (!Array.isArray(parsed)) {
        break;
      }
      const comments = parsed as GitHubIssueComment[];
      for (const item of comments) {
        if (
          typeof item.id === 'number' &&
          typeof item.body === 'string' &&
          item.body.includes(marker) &&
          isTrustedBotAuthor(item)
        ) {
          existing = item;
          break;
        }
      }
      if (existing || comments.length < 100) {
        break;
      }
    }

    if (existing && typeof existing.id === 'number') {
      const existingUrl = sanitizeUrl(existing.html_url ?? '');
      if (sha256((existing.body ?? '').trim()) === sha256(body.trim())) {
        return { action: 'unchanged', commentUrl: existingUrl };
      }
      const patchResp = await fetchFn(`${repoBase}/comments/${existing.id}`, {
        method: 'PATCH',
        headers: githubHeaders(githubToken, true),
        body: JSON.stringify({ body }),
      });
      if (!patchResp.ok) {
        warn(
          `Could not update pull request comment (HTTP ${patchResp.status}). ` +
            'Ensure pull-requests: write is granted; full report was still written to Job Summary.',
        );
        return { action: 'failed', commentUrl: '' };
      }
      const updated = (await patchResp.json()) as GitHubIssueComment;
      return { action: 'updated', commentUrl: sanitizeUrl(updated.html_url ?? existingUrl) };
    }

    const postResp = await fetchFn(`${repoBase}/${pullRequestNumber}/comments`, {
      method: 'POST',
      headers: githubHeaders(githubToken, true),
      body: JSON.stringify({ body }),
    });
    if (!postResp.ok) {
      warn(
        `Could not post pull request comment (HTTP ${postResp.status}). ` +
          'Ensure pull-requests: write is granted; full report was still written to Job Summary.',
      );
      return { action: 'failed', commentUrl: '' };
    }
    const created = (await postResp.json()) as GitHubIssueComment;
    return { action: 'created', commentUrl: sanitizeUrl(created.html_url ?? '') };
  } catch {
    warn(
      'Could not post pull request comment due to a network error; full report was still written to Job Summary.',
    );
    return { action: 'failed', commentUrl: '' };
  }
}
