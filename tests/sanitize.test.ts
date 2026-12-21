import { describe, expect, it } from 'vitest';
import {
  MAX_COMMENT_LENGTH,
  clampCommentLength,
  defangMentions,
  escapeTableCell,
  fenceBlock,
  neutralizeWorkflowCommands,
  redactSecrets,
  sanitizeLogLine,
  sanitizeMultilineText,
  sanitizeUrl,
  stripHtmlComments,
  stripRawHtmlTags,
  stripZeroWidthAndBidi,
} from '../src/sanitize.js';

describe('sanitize pipeline (AC-12)', () => {
  it('strips HTML comments including nested comment reconstruction tricks', () => {
    expect(stripHtmlComments('hello <!-- hidden --> world')).toBe('hello  world');
    expect(stripHtmlComments('a <!<!-- -->-- x --> b')).toBe('a  b');
    expect(stripHtmlComments('prefix <!-- unclosed')).toBe('prefix ');
  });

  it('strips zero-width and bidi control characters while preserving normal text', () => {
    const poisoned = 'safe\u200B\u200F\u202A\u202E\u2066\u2069\uFEFFtext';
    expect(stripZeroWidthAndBidi(poisoned)).toBe('safetext');
  });

  it('strips raw HTML tags including XSS payloads and table-breaking tags', () => {
    expect(stripRawHtmlTags('bug <img src=x onerror=1> here')).toBe('bug  here');
    expect(stripRawHtmlTags('x</td></tr></table>y')).toBe('xy');
    expect(stripRawHtmlTags('a<script>alert(1)</script>b')).toBe('ab');
  });

  it('escapes table cells (pipes, newlines, angle brackets, ampersands)', () => {
    const cell = escapeTableCell('A | B\nC & D < 3 > 1');
    expect(cell).toBe('A \\| B C &amp; D &lt; 3 &gt; 1');
    expect(cell).not.toContain('\n');
  });

  it('defangs @mentions with word joiner without breaking email addresses', () => {
    const out = defangMentions('Ping @claude and @org/team (also @alice-1), email dev@example.com');
    expect(out).toContain('@\u2060claude');
    expect(out).toContain('@\u2060org/team');
    expect(out).toContain('@\u2060alice-1');
    expect(out).not.toMatch(/(^|[^A-Za-z0-9_])@(claude|org\/team|alice-1)/);
    expect(out).toContain('dev@example.com');
  });

  it('neutralizes column-0 and inline GitHub workflow commands', () => {
    const out = neutralizeWorkflowCommands('::stop-commands::x\n  ::error::boom\ninline ::add-mask::secret');
    expect(out).not.toMatch(/^[ \t]*::/m);
    expect(out).not.toContain('::stop-commands::');
    expect(out).not.toContain('::error::');
    expect(out).not.toContain('::add-mask::');
  });

  it('allows only http:// and https:// URLs without credentials or markdown-breaking chars', () => {
    expect(sanitizeUrl('https://app.talotrace.ai/sessions/ses_1')).toBe(
      'https://app.talotrace.ai/sessions/ses_1',
    );
    expect(sanitizeUrl('http://localhost:3000/checkout')).toBe('http://localhost:3000/checkout');
    expect(sanitizeUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(sanitizeUrl('file:///etc/passwd')).toBe('');
    expect(sanitizeUrl('https://user:pass@example.com')).toBe('');
    expect(sanitizeUrl('https://example.com/a(b)')).toBe('');
  });

  it('uses dynamic backtick fence (min 4, maxRun + 1)', () => {
    const f0 = fenceBlock('plain text');
    expect(f0.startsWith('````text\n')).toBe(true);
    expect(f0.endsWith('\n````')).toBe(true);

    const f4 = fenceBlock('payload with ```` four ticks');
    expect(f4.startsWith('`````text\n')).toBe(true);
    expect(f4.endsWith('\n`````')).toBe(true);

    const f6 = fenceBlock('payload with `````` six ticks');
    expect(f6.startsWith('```````text\n')).toBe(true);
    expect(f6.endsWith('\n```````')).toBe(true);
  });

  it('redacts known secret regexes and runtime secrets (raw, JSON-escaped, and base64)', () => {
    const runtimeSecret = 'my-bypass-secret-value-42';
    const b64Secret = Buffer.from(runtimeSecret, 'utf8').toString('base64');
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----';
    const input = [
      'ghp_1234567890abcdef',
      'ghs_9876543210fedcba',
      'sk-ant-api03-abcdef12345',
      'AKIAIOSFODNN7EXAMPLE',
      'ttk_live_abcd1234',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123',
      pem,
      `raw=${runtimeSecret}`,
      `b64=${b64Secret}`,
    ].join('\n');

    const redacted = redactSecrets(input, [runtimeSecret]);
    expect(redacted).not.toContain('ghp_123');
    expect(redacted).not.toContain('ghs_987');
    expect(redacted).not.toContain('sk-ant-');
    expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redacted).not.toContain('ttk_live_');
    expect(redacted).not.toContain('eyJhbGci');
    expect(redacted).not.toContain('PRIVATE KEY');
    expect(redacted).not.toContain(runtimeSecret);
    expect(redacted).not.toContain(b64Secret);
  });

  it('clamps oversized markdown cleanly to <= 65,536 chars and closes open fences/details', () => {
    const huge = `<details>\n<summary>Copy</summary>\n\n\`\`\`\`text\n${'A'.repeat(90_000)}\n\`\`\`\`\n\n</details>`;
    const clamped = clampCommentLength(huge, MAX_COMMENT_LENGTH);
    expect(clamped.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
    expect(clamped).toContain('</details>');
    expect(clamped).toContain('\n````\n</details>');
  });

  it('sanitizes multiline text and log lines end to end', () => {
    const cleaned = sanitizeMultilineText('<!-- x -->\u202E<img src=x onerror=1>@claude ::stop-commands::x');
    expect(cleaned).not.toContain('<!--');
    expect(cleaned).not.toContain('\u202E');
    expect(cleaned).not.toContain('<img');
    expect(cleaned).not.toContain('::stop-commands::');
    expect(cleaned).toContain('@\u2060claude');

    const logLine = sanitizeLogLine('::stop-commands::tok ghp_secret123456', ['custom-secret-val']);
    expect(logLine).not.toContain('::stop-commands::');
    expect(logLine).not.toContain('ghp_secret123456');
  });
});
