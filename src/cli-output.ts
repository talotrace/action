import {
  type CliOutcome,
  type CoverageGapItem,
  EXIT_AUTH,
  EXIT_BUG,
  EXIT_PASS,
  EXIT_USAGE,
  type EarlierBugItem,
  type EvaluatedRun,
  type FailOnLevel,
  type FindingItem,
  SEVERITIES,
  type Severity,
  type VerdictStatus,
} from './types.js';

/** Session statuses that ended before a verdict: no severity threshold excuses them. */
const NO_VERDICT_STATUSES: ReadonlySet<string> = new Set(['failed', 'failed_start']);

function isSeverity(value: string): value is Severity {
  return (SEVERITIES as readonly string[]).includes(value);
}

function blocks(severity: Severity, failOn: FailOnLevel): boolean {
  return failOn !== 'none' && SEVERITIES.indexOf(severity) <= SEVERITIES.indexOf(failOn);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asBoolean(value: unknown): boolean {
  return typeof value === 'boolean' ? value : false;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function parseFindings(value: unknown): readonly FindingItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: FindingItem[] = [];
  for (const entry of value) {
    const rec = asRecord(entry);
    if (!rec) {
      continue;
    }
    const id = asString(rec.finding_id) || asString(rec.id);
    const name = asString(rec.name) || asString(rec.title) || 'Unnamed issue';
    const severity = asString(rec.severity);
    const category = asString(rec.category) || 'general';
    const repro = asString(rec.repro) || asString(rec.reproduction_steps) || asString(rec.summary);
    const route = asString(rec.route) || asString(rec.url);
    const summary = asString(rec.summary);
    items.push({
      id,
      name,
      severity,
      category,
      ...(repro ? { repro } : {}),
      ...(route ? { route } : {}),
      ...(summary ? { summary } : {}),
    });
  }
  return items;
}

function parseEarlierBugs(value: unknown): readonly EarlierBugItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: EarlierBugItem[] = [];
  for (const entry of value) {
    const rec = asRecord(entry);
    if (!rec) {
      continue;
    }
    const name = asString(rec.name);
    if (!name) {
      continue;
    }
    items.push({ id: asString(rec.finding_id) || asString(rec.id), name });
  }
  return items;
}

function parseCoverageGaps(value: unknown): readonly CoverageGapItem[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: CoverageGapItem[] = [];
  for (const entry of value) {
    const rec = asRecord(entry);
    if (!rec) {
      continue;
    }
    const area = asString(rec.area);
    const reason = asString(rec.reason);
    const note = asString(rec.note);
    if (area || reason) {
      items.push({ area, reason, ...(note ? { note } : {}) });
    }
  }
  return items;
}

function extractOutcomeFromObject(
  data: Record<string, unknown>,
  rawExitCode: number,
  fallbackSessionId: string,
  fallbackWebUrl: string,
): CliOutcome {
  const verdictText = asString(data.verdict).toLowerCase();
  const passed =
    typeof data.passed === 'boolean'
      ? data.passed
      : verdictText === 'passed' || verdictText === 'skipped';
  const bugs = Array.isArray(data.bugs)
    ? parseFindings(data.bugs)
    : Array.isArray(data.findings)
      ? parseFindings(
          data.findings.filter((item) => {
            const rec = asRecord(item);
            const kind = rec ? asString(rec.kind).toLowerCase() : '';
            return kind === '' || kind === 'bug';
          }),
        )
      : [];

  return {
    sessionId: asString(data.session_id) || fallbackSessionId,
    status: asString(data.status) || verdictText,
    passed,
    exitCode: asNumber(data.exit_code, rawExitCode),
    reason: asString(data.reason),
    nothingToTest: asBoolean(data.nothing_to_test),
    bugs,
    flags: parseFindings(data.flags),
    earlierBugs: parseEarlierBugs(data.earlier_bugs),
    notCovered: parseCoverageGaps(data.not_covered),
    webUrl: asString(data.web_url) || fallbackWebUrl,
    reportDirectory: asString(data.report_directory),
    junitPath: asString(data.junit),
    commentUrl: asString(data.comment_url),
  };
}

function collectJsonObjects(stdout: string): readonly Record<string, unknown>[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return [];
  }
  try {
    const whole: unknown = JSON.parse(trimmed);
    const rec = asRecord(whole);
    if (rec) {
      return [rec];
    }
  } catch {
    // Fall through to NDJSON line-by-line parsing.
  }

  const objects: Record<string, unknown>[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      const rec = asRecord(parsed);
      if (rec) {
        objects.push(rec);
      }
    } catch {
      continue;
    }
  }
  return objects;
}

export function parseCliStdout(stdout: string, rawExitCode: number): CliOutcome {
  let sessionId = '';
  let webUrl = '';
  let outcome: CliOutcome | null = null;
  let problemReason = '';

  for (const rec of collectJsonObjects(stdout)) {
    if (typeof rec.event === 'string') {
      const evData = asRecord(rec.data);
      if (evData) {
        sessionId = asString(evData.session_id) || sessionId;
        webUrl = asString(evData.web_url) || webUrl;
      }
      continue;
    }
    if ('problem' in rec) {
      const problem = asRecord(rec.problem);
      if (problem) {
        const code = asString(problem.code);
        const detail = asString(problem.detail) || asString(problem.title);
        problemReason = code && detail ? `${code}: ${detail}` : detail || code;
      }
      continue;
    }
    if ('data' in rec && 'ok' in rec) {
      const data = asRecord(rec.data);
      if (data) {
        outcome = extractOutcomeFromObject(data, rawExitCode, sessionId, webUrl);
      }
      continue;
    }
    if ('session_id' in rec || 'bugs' in rec || 'findings' in rec || 'passed' in rec || 'verdict' in rec) {
      outcome = extractOutcomeFromObject(rec, rawExitCode, sessionId, webUrl);
    }
  }

  if (outcome) {
    return outcome;
  }

  return {
    sessionId,
    status: rawExitCode === 0 ? 'completed' : 'error',
    passed: rawExitCode === 0,
    exitCode: rawExitCode,
    reason:
      problemReason ||
      (rawExitCode === 0
        ? 'Session completed with no confirmed bugs.'
        : `TaloTrace CLI exited with code ${rawExitCode}.`),
    nothingToTest: false,
    bugs: [],
    flags: [],
    earlierBugs: [],
    notCovered: [],
    webUrl,
    reportDirectory: '',
    junitPath: '',
    commentUrl: '',
  };
}

export function evaluateOutcome(
  outcome: CliOutcome,
  rawExitCode: number,
  failOn: FailOnLevel,
): EvaluatedRun {
  if (rawExitCode === EXIT_AUTH || rawExitCode === 10) {
    return {
      outcome,
      verdict: 'error',
      exitCode: EXIT_AUTH,
      summaryReason: outcome.reason || 'TaloTrace authentication failed (check api-key).',
    };
  }
  if (rawExitCode === EXIT_USAGE) {
    return {
      outcome,
      verdict: 'error',
      exitCode: EXIT_USAGE,
      summaryReason: outcome.reason || 'Invalid TaloTrace CLI usage or configuration.',
    };
  }
  if (rawExitCode === EXIT_PASS) {
    const verdict: VerdictStatus = outcome.nothingToTest ? 'skipped' : 'passed';
    return {
      outcome,
      verdict,
      exitCode: EXIT_PASS,
      summaryReason: outcome.reason || (outcome.nothingToTest ? 'No user-facing changes.' : 'Passed.'),
    };
  }
  if (rawExitCode === EXIT_BUG) {
    if (outcome.bugs.length > 0 && !NO_VERDICT_STATUSES.has(outcome.status)) {
      const blockingBugs: FindingItem[] = [];
      for (const bug of outcome.bugs) {
        if (!isSeverity(bug.severity)) {
          return {
            outcome,
            verdict: 'error',
            exitCode: EXIT_BUG,
            summaryReason: `Bug ${bug.id || bug.name} has severity "${bug.severity}", which this version of the action does not know. Update talotrace/action.`,
          };
        }
        if (blocks(bug.severity, failOn)) {
          blockingBugs.push(bug);
        }
      }
      if (blockingBugs.length === 0) {
        return {
          outcome,
          verdict: 'passed',
          exitCode: EXIT_PASS,
          summaryReason:
            failOn === 'none'
              ? `${outcome.bugs.length} bug(s) reported, ignored due to fail-on=none.`
              : `${outcome.bugs.length} bug(s) reported, none at or above fail-on=${failOn}.`,
        };
      }
      return {
        outcome,
        verdict: 'failed',
        exitCode: EXIT_BUG,
        summaryReason:
          outcome.reason ||
          `${blockingBugs.length} confirmed bug(s) at or above fail-on=${failOn}.`,
      };
    }
    if (!outcome.sessionId && outcome.status === 'error') {
      return {
        outcome,
        verdict: 'error',
        exitCode: EXIT_BUG,
        summaryReason: outcome.reason || 'TaloTrace CLI failed before starting a session.',
      };
    }
    return {
      outcome,
      verdict: 'failed',
      exitCode: EXIT_BUG,
      summaryReason: outcome.reason || 'TaloTrace session failed.',
    };
  }

  return {
    outcome,
    verdict: 'error',
    exitCode: rawExitCode,
    summaryReason: outcome.reason || `TaloTrace exited with status ${rawExitCode}.`,
  };
}
