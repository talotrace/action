import fs from 'node:fs';
import {
  type ActionInputs,
  type ChannelName,
  type CoreAdapter,
  DEFAULT_CHANNEL,
  DEFAULT_CLI_VERSION,
  DEFAULT_EFFORT,
  DEFAULT_FAIL_ON,
  DEFAULT_JUNIT_PATH,
  EXIT_USAGE,
  type EffortLevel,
  type FailOnLevel,
  type HeaderEnvEntry,
  SEVERITIES,
} from './types.js';

const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SEMVER_EXACT_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DURATION_RE = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const SECRET_ENV_NAME_RE =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE|CREDENTIAL|COOKIE|DSN|SIGNING|WEBHOOK|^(?:AUTH|SESSION)_|_(?:AUTH|SESSION)(?:_|$))/i;

const FORBIDDEN_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
]);

const VALID_EFFORTS: ReadonlySet<string> = new Set<EffortLevel>(['low', 'medium', 'high']);
const VALID_CHANNELS: ReadonlySet<string> = new Set<ChannelName>(['prod', 'stg', 'dev']);
const VALID_FAIL_ON: readonly FailOnLevel[] = [...SEVERITIES, 'none'];

export class InputValidationError extends Error {
  readonly exitCode = EXIT_USAGE;

  constructor(message: string) {
    super(message);
    this.name = 'InputValidationError';
  }
}

function registerSecret(core: CoreAdapter, value: string, secrets: Set<string>): void {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return;
  }
  core.setSecret(trimmed);
  if (trimmed.length >= 6) {
    secrets.add(trimmed);
  }
}

function parseEnvFileValues(filePath: string): readonly string[] {
  const raw = fs.readFileSync(filePath, 'utf8');
  const values: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (val.length > 0) {
      values.push(val);
    }
  }
  return values;
}

export function maskEarlySecrets(
  core: CoreAdapter,
  env: NodeJS.ProcessEnv,
): { readonly apiKey: string; readonly githubToken: string; readonly runtimeSecrets: Set<string> } {
  const runtimeSecrets = new Set<string>();

  const apiKey = core.getInput('api-key').trim();
  if (apiKey) {
    registerSecret(core, apiKey, runtimeSecrets);
  }

  const githubToken = core.getInput('github-token').trim();
  if (githubToken) {
    registerSecret(core, githubToken, runtimeSecrets);
  }

  const rawHeaderEnv = core.getInput('header-env').trim();
  if (rawHeaderEnv) {
    for (const part of rawHeaderEnv.split(/[\r\n,]+/)) {
      const entry = part.trim();
      const eq = entry.indexOf('=');
      if (eq <= 0) {
        continue;
      }
      const envVar = entry.slice(eq + 1).trim();
      const envVal = env[envVar];
      if (envVal) {
        registerSecret(core, envVal, runtimeSecrets);
      }
    }
  }

  const envFile = core.getInput('env-file').trim();
  if (envFile && fs.existsSync(envFile)) {
    try {
      for (const val of parseEnvFileValues(envFile)) {
        registerSecret(core, val, runtimeSecrets);
      }
    } catch {
      // File errors are reported cleanly during strict validation.
    }
  }

  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 8 && SECRET_ENV_NAME_RE.test(name)) {
      runtimeSecrets.add(value);
    }
  }

  return { apiKey, githubToken, runtimeSecrets };
}

function isLoopbackHttpUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'http:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function validateUrl(raw: string, fieldName: string, allowPath: boolean): URL {
  if (!raw || CONTROL_CHAR_RE.test(raw)) {
    throw new InputValidationError(`Invalid ${fieldName}: must be a valid http(s) URL.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new InputValidationError(`Invalid ${fieldName}: "${raw}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new InputValidationError(`Invalid ${fieldName}: protocol must be http or https.`);
  }
  if (!parsed.hostname) {
    throw new InputValidationError(`Invalid ${fieldName}: hostname is required.`);
  }
  if (!allowPath && (parsed.username !== '' || parsed.password !== '')) {
    throw new InputValidationError(`Invalid ${fieldName}: credentials in URL are not allowed.`);
  }
  return parsed;
}

function parsePorts(raw: string, targetUrl: URL): readonly number[] {
  if (!raw) {
    return [];
  }
  if (!isLoopbackHttpUrl(targetUrl)) {
    throw new InputValidationError(
      'Invalid ports: extra localhost ports are only allowed when target-url is a loopback http:// URL.',
    );
  }
  const seen = new Set<number>();
  const ports: number[] = [];
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) {
      continue;
    }
    if (!/^\d+$/.test(trimmed)) {
      throw new InputValidationError(`Invalid ports entry "${trimmed}": expected an integer between 1 and 65535.`);
    }
    const port = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new InputValidationError(`Invalid ports entry "${trimmed}": port must be between 1 and 65535.`);
    }
    if (!seen.has(port)) {
      seen.add(port);
      ports.push(port);
    }
  }
  return ports;
}

function parseHeaderEnvs(
  raw: string,
  env: NodeJS.ProcessEnv,
  core: CoreAdapter,
  runtimeSecrets: Set<string>,
): readonly HeaderEnvEntry[] {
  if (!raw) {
    return [];
  }
  const entries: HeaderEnvEntry[] = [];
  const seenHeaders = new Set<string>();
  for (const part of raw.split(/[\r\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0 || eqIndex === trimmed.length - 1) {
      throw new InputValidationError(
        `Invalid header-env entry "${trimmed}": expected Header-Name=ENV_VAR.`,
      );
    }
    const headerName = trimmed.slice(0, eqIndex).trim();
    const envVar = trimmed.slice(eqIndex + 1).trim();

    if (!HEADER_NAME_RE.test(headerName) || headerName.length > 128) {
      throw new InputValidationError(
        `Invalid header name "${headerName}" in header-env: only ASCII letters, digits, and hyphens are allowed.`,
      );
    }
    const lower = headerName.toLowerCase();
    if (FORBIDDEN_HEADER_NAMES.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-')) {
      throw new InputValidationError(`Forbidden header "${headerName}" in header-env.`);
    }
    if (seenHeaders.has(lower)) {
      throw new InputValidationError(`Duplicate header "${headerName}" in header-env.`);
    }
    if (!ENV_VAR_NAME_RE.test(envVar)) {
      throw new InputValidationError(`Invalid environment variable name "${envVar}" in header-env.`);
    }
    const secretVal = env[envVar];
    if (!secretVal || secretVal.trim().length === 0) {
      throw new InputValidationError(
        `Environment variable "${envVar}" referenced by header-env "${headerName}" is unset or empty.`,
      );
    }
    registerSecret(core, secretVal, runtimeSecrets);
    seenHeaders.add(lower);
    entries.push({ headerName, envVar });
  }
  if (entries.length > 10) {
    throw new InputValidationError('Too many header-env entries: maximum is 10.');
  }
  return entries;
}

function parseBooleanInput(raw: string, defaultValue: boolean, name: string): boolean {
  if (!raw) {
    return defaultValue;
  }
  const normalized = raw.toLowerCase();
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  throw new InputValidationError(`Invalid ${name}: "${raw}". Expected "true" or "false".`);
}

function parsePositiveDuration(raw: string): string {
  if (!raw) {
    return '';
  }
  if (!DURATION_RE.test(raw)) {
    throw new InputValidationError(
      `Invalid timeout "${raw}": expected a Go-style duration such as "15m", "90s", or "1h30m".`,
    );
  }
  const numericTotal = [...raw.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)].reduce((acc, m) => {
    const amount = Number.parseFloat(m[1] ?? '0');
    return acc + amount;
  }, 0);
  if (numericTotal <= 0) {
    throw new InputValidationError(`Invalid timeout "${raw}": duration must be positive.`);
  }
  return raw;
}

export function parseInputs(
  core: CoreAdapter,
  env: NodeJS.ProcessEnv,
  apiKey: string,
  githubToken: string,
  runtimeSecrets: Set<string>,
): ActionInputs {
  const targetUrlRaw = core.getInput('target-url').trim();
  const parsedTargetUrl = validateUrl(targetUrlRaw, 'target-url', true);

  const brief = core.getInput('brief').trim();
  const briefFile = core.getInput('brief-file').trim();
  if (brief && briefFile) {
    throw new InputValidationError('Inputs "brief" and "brief-file" are mutually exclusive.');
  }
  if (briefFile) {
    if (CONTROL_CHAR_RE.test(briefFile)) {
      throw new InputValidationError('Invalid brief-file path: contains control characters.');
    }
    if (!fs.existsSync(briefFile)) {
      throw new InputValidationError(`brief-file not found: "${briefFile}".`);
    }
  }

  const ports = parsePorts(core.getInput('ports').trim(), parsedTargetUrl);
  const headerEnvs = parseHeaderEnvs(core.getInput('header-env').trim(), env, core, runtimeSecrets);

  const envFile = core.getInput('env-file').trim();
  if (envFile) {
    if (CONTROL_CHAR_RE.test(envFile)) {
      throw new InputValidationError('Invalid env-file path: contains control characters.');
    }
    if (!fs.existsSync(envFile)) {
      throw new InputValidationError(`env-file not found: "${envFile}".`);
    }
    for (const val of parseEnvFileValues(envFile)) {
      registerSecret(core, val, runtimeSecrets);
    }
  }

  const effortRaw = (core.getInput('effort').trim() || DEFAULT_EFFORT).toLowerCase();
  if (!VALID_EFFORTS.has(effortRaw)) {
    throw new InputValidationError(`Invalid effort "${effortRaw}": expected low, medium, or high.`);
  }

  const failOnRaw = core.getInput('fail-on').trim() || DEFAULT_FAIL_ON;
  const failOn = VALID_FAIL_ON.find((level) => level.toLowerCase() === failOnRaw.toLowerCase());
  if (failOn === undefined) {
    throw new InputValidationError(
      `Invalid fail-on "${failOnRaw}": expected ${VALID_FAIL_ON.join(', ')}. P0 is the most severe.`,
    );
  }

  const timeout = parsePositiveDuration(core.getInput('timeout').trim());
  const comment = parseBooleanInput(core.getInput('comment').trim(), true, 'comment');
  const commentKey = core.getInput('comment-key').trim();
  if (commentKey && CONTROL_CHAR_RE.test(commentKey)) {
    throw new InputValidationError('Invalid comment-key: contains control characters.');
  }

  const junitPath = core.getInput('junit').trim() || DEFAULT_JUNIT_PATH;
  if (CONTROL_CHAR_RE.test(junitPath)) {
    throw new InputValidationError('Invalid junit path: contains control characters.');
  }

  const channelRaw = (core.getInput('channel').trim() || DEFAULT_CHANNEL).toLowerCase();
  if (!VALID_CHANNELS.has(channelRaw)) {
    throw new InputValidationError(`Invalid channel "${channelRaw}": expected prod, stg, or dev.`);
  }

  const cliVersion = core.getInput('cli-version').trim() || DEFAULT_CLI_VERSION;
  if (cliVersion !== DEFAULT_CLI_VERSION && !SEMVER_EXACT_RE.test(cliVersion)) {
    throw new InputValidationError(
      `Invalid cli-version "${cliVersion}": must be "${DEFAULT_CLI_VERSION}" or one exact version such as "1.2.3", never a range.`,
    );
  }

  const cliBin = core.getInput('cli-bin').trim();
  if (cliBin && CONTROL_CHAR_RE.test(cliBin)) {
    throw new InputValidationError('Invalid cli-bin path: contains control characters.');
  }

  const apiUrl = core.getInput('api-url').trim();
  if (apiUrl) {
    validateUrl(apiUrl, 'api-url', false);
  }

  return {
    apiKey,
    targetUrl: targetUrlRaw,
    brief,
    briefFile,
    ports,
    headerEnvs,
    envFile,
    effort: effortRaw as EffortLevel,
    failOn,
    timeout,
    comment,
    commentKey,
    junitPath,
    channel: channelRaw as ChannelName,
    cliVersion,
    cliBin,
    apiUrl,
    githubToken,
  };
}
