import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as actionsCore from '@actions/core';
import { runCli } from './cli-runner.js';
import {
  buildCommentMarker,
  renderReportMarkdown,
  upsertPullRequestComment,
  writeStepSummary,
} from './comment.js';
import { createDefaultCoreAdapter } from './core-adapter.js';
import { resolveGitHubContext } from './github-context.js';
import { InputValidationError, maskEarlySecrets, parseInputs } from './inputs.js';
import { redactSecrets, sanitizeLogLine, sanitizeUrl } from './sanitize.js';
import {
  type CoreAdapter,
  EXIT_AUTH,
  EXIT_PASS,
  type EvaluatedRun,
  type FetchLike,
  type ResolvedGitHubContext,
  type VerdictStatus,
} from './types.js';

export function resolveCommentKey(inputKey: string, ghContext: ResolvedGitHubContext): string {
  const explicit = inputKey.trim();
  if (explicit) {
    return explicit;
  }
  const base = ghContext.jobName || 'default';
  if (ghContext.actionId && ghContext.actionId !== '__talotrace_action') {
    return `${base}/${ghContext.actionId}`;
  }
  return base;
}

export interface MainDependencies {
  readonly core?: CoreAdapter;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchFn?: FetchLike;
  readonly cwd?: string;
  readonly runCliFn?: typeof runCli;
}

function setAllOutputs(
  core: CoreAdapter,
  fields: {
    readonly sessionId: string;
    readonly webUrl: string;
    readonly verdict: VerdictStatus;
    readonly bugCount: number;
    readonly junitPath: string;
    readonly exitCode: number;
  },
): void {
  core.setOutput('session-id', fields.sessionId);
  core.setOutput('web-url', fields.webUrl);
  core.setOutput('verdict', fields.verdict);
  core.setOutput('bug-count', String(fields.bugCount));
  core.setOutput('junit-path', fields.junitPath);
  core.setOutput('exit-code', String(fields.exitCode));
}

export async function run(deps: MainDependencies = {}): Promise<number> {
  const core = deps.core ?? createDefaultCoreAdapter();
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const cwd = deps.cwd ?? process.cwd();
  const executeCli = deps.runCliFn ?? runCli;

  // Mask api-key, github-token, header-env values, and env-file values before anything else logs.
  const { apiKey, githubToken, runtimeSecrets } = maskEarlySecrets(core, env);
  const secretsList = (): readonly string[] => [...runtimeSecrets];
  const warn = (message: string): void => core.warning(sanitizeLogLine(message, secretsList()));

  const ghContext = await resolveGitHubContext(env, githubToken, fetchFn, warn);

  if (!apiKey) {
    if (ghContext.isForkPr) {
      const skipMsg =
        'Skipping TaloTrace on fork pull request because api-key is not available (GitHub does not expose repository secrets to fork PRs).';
      core.notice(skipMsg);
      setAllOutputs(core, {
        sessionId: '',
        webUrl: '',
        verdict: 'skipped',
        bugCount: 0,
        junitPath: '',
        exitCode: EXIT_PASS,
      });
      writeStepSummary(
        env.GITHUB_STEP_SUMMARY,
        `### TaloTrace: Skipped\n\n${skipMsg}`,
        warn,
      );
      return EXIT_PASS;
    }

    const authMsg =
      'Missing required input "api-key" on same-repository run. Configure secrets.TALOTRACE_API_KEY and pass it via `with: api-key`.';
    setAllOutputs(core, {
      sessionId: '',
      webUrl: '',
      verdict: 'error',
      bugCount: 0,
      junitPath: '',
      exitCode: EXIT_AUTH,
    });
    writeStepSummary(
      env.GITHUB_STEP_SUMMARY,
      `### TaloTrace: Error\n\n${authMsg}`,
      warn,
    );
    core.setFailed(authMsg);
    return EXIT_AUTH;
  }

  let inputs;
  try {
    inputs = parseInputs(core, env, apiKey, githubToken, runtimeSecrets);
  } catch (err) {
    const exitCode = err instanceof InputValidationError ? err.exitCode : 2;
    const message = redactSecrets(
      err instanceof Error ? err.message : String(err),
      secretsList(),
    );
    setAllOutputs(core, {
      sessionId: '',
      webUrl: '',
      verdict: 'error',
      bugCount: 0,
      junitPath: '',
      exitCode,
    });
    writeStepSummary(
      env.GITHUB_STEP_SUMMARY,
      `### TaloTrace: Error\n\n${sanitizeLogLine(message, secretsList())}`,
      warn,
    );
    core.setFailed(sanitizeLogLine(message, secretsList()));
    return exitCode;
  }

  const resolvedCommentKey = resolveCommentKey(inputs.commentKey, ghContext);
  const effectiveInputs = { ...inputs, commentKey: resolvedCommentKey };

  let evaluated: EvaluatedRun;
  try {
    evaluated = await executeCli(effectiveInputs, core, env, secretsList(), cwd);
  } catch (err) {
    const message = redactSecrets(
      err instanceof Error ? err.message : String(err),
      secretsList(),
    );
    setAllOutputs(core, {
      sessionId: '',
      webUrl: '',
      verdict: 'error',
      bugCount: 0,
      junitPath: '',
      exitCode: 1,
    });
    writeStepSummary(
      env.GITHUB_STEP_SUMMARY,
      `### TaloTrace: Error\n\n${sanitizeLogLine(message, secretsList())}`,
      warn,
    );
    core.setFailed(sanitizeLogLine(message, secretsList()));
    return 1;
  }

  const secretValues = secretsList();
  const summaryMarkdown = renderReportMarkdown(
    evaluated,
    effectiveInputs.targetUrl,
    secretValues,
    false,
    effectiveInputs.channel,
    resolvedCommentKey,
  );
  writeStepSummary(env.GITHUB_STEP_SUMMARY, summaryMarkdown, warn);

  if (
    effectiveInputs.comment &&
    ghContext.pullRequestNumber !== null &&
    ghContext.owner &&
    ghContext.repo &&
    effectiveInputs.githubToken
  ) {
    const commentMarker = buildCommentMarker(resolvedCommentKey);
    const commentMarkdown = renderReportMarkdown(
      evaluated,
      effectiveInputs.targetUrl,
      secretValues,
      true,
      effectiveInputs.channel,
      resolvedCommentKey,
    );
    const commentResult = await upsertPullRequestComment({
      apiUrl: ghContext.apiUrl,
      owner: ghContext.owner,
      repo: ghContext.repo,
      pullRequestNumber: ghContext.pullRequestNumber,
      githubToken: effectiveInputs.githubToken,
      marker: commentMarker,
      body: commentMarkdown,
      fetchFn,
      warn,
    });
    if (commentResult.commentUrl) {
      core.info(`PR comment ${commentResult.action}: ${commentResult.commentUrl}`);
    }
  }

  setAllOutputs(core, {
    sessionId: evaluated.outcome.sessionId,
    webUrl: sanitizeUrl(evaluated.outcome.webUrl),
    verdict: evaluated.verdict,
    bugCount: evaluated.outcome.bugs.length,
    junitPath: evaluated.outcome.junitPath,
    exitCode: evaluated.exitCode,
  });

  if (evaluated.exitCode !== EXIT_PASS) {
    core.setFailed(sanitizeLogLine(evaluated.summaryReason, secretValues));
  }

  return evaluated.exitCode;
}

function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(entry);
}

if (isMainModule(import.meta.url)) {
  run()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      actionsCore.setFailed(sanitizeLogLine(msg));
      process.exitCode = 1;
    });
}
