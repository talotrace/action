import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InputValidationError, maskEarlySecrets, parseInputs } from '../src/inputs.js';
import { EXIT_USAGE } from '../src/types.js';
import { createFakeCore } from './helpers.js';

const tempPaths: string[] = [];

function makeTempFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-action-inputs-'));
  tempPaths.push(dir);
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

afterEach(() => {
  while (tempPaths.length > 0) {
    const p = tempPaths.pop();
    if (p) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }
});

describe('inputs parsing and masking', () => {
  it('masks api-key, github-token, header-env values, and env-file values via core.setSecret immediately', () => {
    const envFile = makeTempFile('.env.ci', 'APP_SECRET="super-env-file-secret"\n# comment\nPLAIN=123456\n');
    const rec = createFakeCore({
      'api-key': 'ttk_live_mysecretkey',
      'github-token': 'ghs_tokentomask123',
      'target-url': 'https://preview.example.com',
      'header-env': 'x-vercel-protection-bypass=VERCEL_BYPASS\nX-Custom-Token=CUSTOM_TOK',
      'env-file': envFile,
    });
    const env: NodeJS.ProcessEnv = {
      VERCEL_BYPASS: 'bypass-secret-value-99',
      CUSTOM_TOK: 'custom-header-value-88',
    };

    const early = maskEarlySecrets(rec.core, env);
    expect(rec.secrets).toContain('ttk_live_mysecretkey');
    expect(rec.secrets).toContain('ghs_tokentomask123');
    expect(rec.secrets).toContain('bypass-secret-value-99');
    expect(rec.secrets).toContain('custom-header-value-88');
    expect(rec.secrets).toContain('super-env-file-secret');

    const parsed = parseInputs(rec.core, env, early.apiKey, early.githubToken, early.runtimeSecrets);
    expect(parsed.headerEnvs).toEqual([
      { headerName: 'x-vercel-protection-bypass', envVar: 'VERCEL_BYPASS' },
      { headerName: 'X-Custom-Token', envVar: 'CUSTOM_TOK' },
    ]);
    expect(parsed.effort).toBe('medium');
    expect(parsed.failOn).toBe('P1');
    expect(parsed.comment).toBe(true);
    expect(parsed.channel).toBe('prod');
    expect(parsed.cliVersion).toBe('latest');
    expect(parsed.junitPath).toBe('talotrace-junit.xml');
  });

  it('accepts prod, stg, and dev channels and rejects invalid channels with exit 2', () => {
    for (const ch of ['prod', 'stg', 'dev'] as const) {
      const rec = createFakeCore({
        'api-key': 'ttk_key_123456',
        'target-url': 'https://preview.example.com',
        channel: ch,
      });
      const early = maskEarlySecrets(rec.core, {});
      const parsed = parseInputs(rec.core, {}, early.apiKey, early.githubToken, early.runtimeSecrets);
      expect(parsed.channel).toBe(ch);
    }

    const badRec = createFakeCore({
      'api-key': 'ttk_key_123456',
      'target-url': 'https://preview.example.com',
      channel: 'canary',
    });
    const badEarly = maskEarlySecrets(badRec.core, {});
    expect(() =>
      parseInputs(badRec.core, {}, badEarly.apiKey, badEarly.githubToken, badEarly.runtimeSecrets),
    ).toThrowError(InputValidationError);
  });

  it('rejects unset header-env variable with exit 2 without exposing secrets', () => {
    const rec = createFakeCore({
      'api-key': 'ttk_key_123456',
      'target-url': 'https://preview.example.com',
      'header-env': 'x-vercel-protection-bypass=MISSING_VAR',
    });
    const early = maskEarlySecrets(rec.core, {});

    expect(() =>
      parseInputs(rec.core, {}, early.apiKey, early.githubToken, early.runtimeSecrets),
    ).toThrowError(InputValidationError);
    try {
      parseInputs(rec.core, {}, early.apiKey, early.githubToken, early.runtimeSecrets);
    } catch (err) {
      expect(err).toBeInstanceOf(InputValidationError);
      expect((err as InputValidationError).exitCode).toBe(EXIT_USAGE);
      expect((err as Error).message).toContain('MISSING_VAR');
    }
  });

  it('rejects forbidden or duplicate headers in header-env', () => {
    for (const bad of ['Host=FOO', 'Content-Length=FOO', 'Proxy-Auth=FOO', 'Sec-Fetch-Mode=FOO', 'X-A=FOO,x-a=FOO']) {
      const rec = createFakeCore({
        'api-key': 'ttk_key_123456',
        'target-url': 'https://preview.example.com',
        'header-env': bad,
      });
      const env = { FOO: 'secret-value-1234' };
      const early = maskEarlySecrets(rec.core, env);
      expect(() =>
        parseInputs(rec.core, env, early.apiKey, early.githubToken, early.runtimeSecrets),
      ).toThrowError(InputValidationError);
    }
  });

  it('rejects ports on non-localhost URLs and accepts ports on loopback HTTP', () => {
    const badRec = createFakeCore({
      'api-key': 'ttk_key_123456',
      'target-url': 'https://staging.example.com',
      ports: '8080',
    });
    const badEarly = maskEarlySecrets(badRec.core, {});
    expect(() =>
      parseInputs(badRec.core, {}, badEarly.apiKey, badEarly.githubToken, badEarly.runtimeSecrets),
    ).toThrowError(InputValidationError);

    const goodRec = createFakeCore({
      'api-key': 'ttk_key_123456',
      'target-url': 'http://localhost:3000',
      ports: '8080, 5432, 8080',
    });
    const goodEarly = maskEarlySecrets(goodRec.core, {});
    const parsed = parseInputs(
      goodRec.core,
      {},
      goodEarly.apiKey,
      goodEarly.githubToken,
      goodEarly.runtimeSecrets,
    );
    expect(parsed.ports).toEqual([8080, 5432]);
  });

  it('enforces brief vs brief-file exclusivity, cli-version, and valid enum/duration fields', () => {
    const briefFile = makeTempFile('brief.md', 'Test checkout flow');
    const bothRec = createFakeCore({
      'api-key': 'ttk_key_123456',
      'target-url': 'https://staging.example.com',
      brief: 'Inline brief',
      'brief-file': briefFile,
    });
    const bothEarly = maskEarlySecrets(bothRec.core, {});
    expect(() =>
      parseInputs(bothRec.core, {}, bothEarly.apiKey, bothEarly.githubToken, bothEarly.runtimeSecrets),
    ).toThrowError(/mutually exclusive/i);

    for (const badVersion of ['stg', '^1.1.35', '1.1.35; rm -rf /']) {
      const verRec = createFakeCore({
        'api-key': 'ttk_key_123456',
        'target-url': 'https://staging.example.com',
        'cli-version': badVersion,
      });
      const verEarly = maskEarlySecrets(verRec.core, {});
      expect(() =>
        parseInputs(verRec.core, {}, verEarly.apiKey, verEarly.githubToken, verEarly.runtimeSecrets),
      ).toThrowError(InputValidationError);
    }

    const badTimeout = createFakeCore({
      'api-key': 'ttk_key_123456',
      'target-url': 'https://staging.example.com',
      timeout: '0s',
    });
    const timeoutEarly = maskEarlySecrets(badTimeout.core, {});
    expect(() =>
      parseInputs(badTimeout.core, {}, timeoutEarly.apiKey, timeoutEarly.githubToken, timeoutEarly.runtimeSecrets),
    ).toThrowError(InputValidationError);

    const goodKeyRec = createFakeCore({
      'api-key': 'ttk_key_123456',
      'target-url': 'https://staging.example.com',
      'comment-key': 'qa-p4',
    });
    const goodKeyEarly = maskEarlySecrets(goodKeyRec.core, {});
    expect(
      parseInputs(goodKeyRec.core, {}, goodKeyEarly.apiKey, goodKeyEarly.githubToken, goodKeyEarly.runtimeSecrets)
        .commentKey,
    ).toBe('qa-p4');

    const badKeyRec = createFakeCore({
      'api-key': 'ttk_key_123456',
      'target-url': 'https://staging.example.com',
      'comment-key': 'qa\nbad',
    });
    const badKeyEarly = maskEarlySecrets(badKeyRec.core, {});
    expect(() =>
      parseInputs(badKeyRec.core, {}, badKeyEarly.apiKey, badKeyEarly.githubToken, badKeyEarly.runtimeSecrets),
    ).toThrowError(InputValidationError);
  });
});
