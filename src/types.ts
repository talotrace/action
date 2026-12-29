export type EffortLevel = 'low' | 'medium' | 'high';

/** TaloTrace bug severities, worst first. */
export const SEVERITIES = ['P0', 'P1', 'P2', 'P3', 'P4'] as const;

export type Severity = (typeof SEVERITIES)[number];

export type FailOnLevel = Severity | 'none';

export type ChannelName = 'prod' | 'stg' | 'dev';

export const CHANNEL_PACKAGES: Readonly<Record<ChannelName, string>> = {
  prod: '@talotrace/connect',
  stg: '@talotrace/connect-stg',
  dev: '@talotrace/connect-dev',
};

export type VerdictStatus = 'passed' | 'failed' | 'skipped' | 'error';

export interface HeaderEnvEntry {
  readonly headerName: string;
  readonly envVar: string;
}

export interface ActionInputs {
  readonly apiKey: string;
  readonly targetUrl: string;
  readonly brief: string;
  readonly briefFile: string;
  readonly ports: readonly number[];
  readonly headerEnvs: readonly HeaderEnvEntry[];
  readonly envFile: string;
  readonly effort: EffortLevel;
  readonly failOn: FailOnLevel;
  readonly timeout: string;
  readonly comment: boolean;
  readonly commentKey: string;
  readonly junitPath: string;
  readonly channel: ChannelName;
  readonly cliVersion: string;
  readonly cliBin: string;
  readonly apiUrl: string;
  readonly githubToken: string;
}

export interface ResolvedGitHubContext {
  readonly eventName: string;
  readonly repository: string;
  readonly owner: string;
  readonly repo: string;
  readonly apiUrl: string;
  readonly jobName: string;
  readonly actionId: string;
  readonly isForkPr: boolean;
  readonly pullRequestNumber: number | null;
  readonly sha: string;
}

export interface FindingItem {
  readonly id: string;
  readonly name: string;
  readonly severity: string;
  readonly category: string;
  readonly repro?: string;
  readonly route?: string;
  readonly summary?: string;
}

export interface CoverageGapItem {
  readonly area: string;
  readonly reason: string;
  readonly note?: string;
}

export interface EarlierBugItem {
  readonly id: string;
  readonly name: string;
}

export interface CliOutcome {
  readonly sessionId: string;
  readonly status: string;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly reason: string;
  readonly nothingToTest: boolean;
  readonly bugs: readonly FindingItem[];
  readonly flags: readonly FindingItem[];
  readonly earlierBugs: readonly EarlierBugItem[];
  readonly notCovered: readonly CoverageGapItem[];
  readonly webUrl: string;
  readonly reportDirectory: string;
  readonly junitPath: string;
  readonly commentUrl: string;
}

export interface EvaluatedRun {
  readonly outcome: CliOutcome;
  readonly verdict: VerdictStatus;
  readonly exitCode: number;
  readonly summaryReason: string;
}

export interface CoreAdapter {
  getInput(name: string): string;
  setOutput(name: string, value: string): void;
  setSecret(secret: string): void;
  saveState(name: string, value: string): void;
  getState(name: string): string;
  info(message: string): void;
  notice(message: string): void;
  warning(message: string): void;
  error(message: string): void;
  setFailed(message: string): void;
}

export type FetchLike = typeof fetch;

export const EXIT_PASS = 0;
export const EXIT_BUG = 1;
export const EXIT_USAGE = 2;
export const EXIT_AUTH = 3;

export const STATE_CHILD_PID = 'talotrace_child_pid';
export const STATE_CHILD_PGID = 'talotrace_child_pgid';
export const STATE_TEMP_DIR = 'talotrace_temp_dir';
export const STATE_SESSION_ID = 'talotrace_session_id';

export const DEFAULT_CHANNEL: ChannelName = 'prod';
/** The npm tag each channel's release moves, so the action always runs a version its API accepts. */
export const DEFAULT_CLI_VERSION = 'latest';
export const DEFAULT_EFFORT: EffortLevel = 'medium';
export const DEFAULT_FAIL_ON: FailOnLevel = 'P1';
export const DEFAULT_JUNIT_PATH = 'talotrace-junit.xml';
