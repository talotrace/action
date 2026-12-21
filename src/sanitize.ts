export const MAX_COMMENT_LENGTH = 65_536;

export const REDACTED_PLACEHOLDER = '[REDACTED]';

const ZERO_WIDTH_AND_BIDI_RE =
  /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u061C\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const SCRIPT_OR_STYLE_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const RAW_HTML_TAG_RE = /<\/?[A-Za-z!][^>]*>/g;

const MENTION_RE = /(^|[^A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9_-]*(?:\/[A-Za-z0-9._-]+)?)/g;
const WORKFLOW_CMD_COL0_RE = /^([ \t]*)::/gm;
const WORKFLOW_CMD_INLINE_RE = /::([A-Za-z0-9_-]+(?:\s[^:\r\n]*)?)::/g;

const SECRET_REGEXES: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:ghp|ghs|gho|ghu|ghr)_[A-Za-z0-9_]{3,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{4,}\b/g,
  /\bAKIA[0-9A-Z]{8,}\b/g,
  /\bttk_[A-Za-z0-9_-]{3,}\b/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?\b/g,
];

const UNSAFE_URL_CHARS_RE = /[\s()<>"'`\u0000-\u001F\u007F]/;

export function stripHtmlComments(input: string): string {
  let current = input;
  let previous = '';
  while (current !== previous) {
    previous = current;
    current = current.replace(/<!--[\s\S]*?-->/g, '');
  }
  return current.replace(/<!--[\s\S]*$/g, '');
}

export function stripZeroWidthAndBidi(input: string): string {
  return input.replace(ZERO_WIDTH_AND_BIDI_RE, '');
}

export function stripRawHtmlTags(input: string): string {
  let current = input;
  let previous = '';
  while (current !== previous) {
    previous = current;
    current = current.replace(SCRIPT_OR_STYLE_RE, '');
    current = current.replace(RAW_HTML_TAG_RE, '');
  }
  return current;
}

export function defangMentions(input: string): string {
  return input.replace(MENTION_RE, '$1@\u2060$2');
}

export function neutralizeWorkflowCommands(input: string): string {
  return input
    .replace(WORKFLOW_CMD_INLINE_RE, ':\u2060:$1:\u2060:')
    .replace(WORKFLOW_CMD_COL0_RE, '$1:\u2060:');
}

export function sanitizeMultilineText(input: string): string {
  const withoutComments = stripHtmlComments(input);
  const withoutBidi = stripZeroWidthAndBidi(withoutComments);
  const withoutTags = stripRawHtmlTags(withoutBidi);
  const withoutCommands = neutralizeWorkflowCommands(withoutTags);
  return defangMentions(withoutCommands);
}

export function escapeTableCell(input: string): string {
  const cleaned = sanitizeMultilineText(input)
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|');
}

export function sanitizeInline(input: string): string {
  return escapeTableCell(input);
}

export function sanitizeUrl(raw: string): string {
  const cleaned = stripZeroWidthAndBidi(raw).trim();
  if (!cleaned || UNSAFE_URL_CHARS_RE.test(cleaned)) {
    return '';
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return '';
  }
  if (!parsed.hostname || parsed.username !== '' || parsed.password !== '') {
    return '';
  }
  return parsed.toString();
}

export function fenceBlock(content: string, info = 'text'): string {
  let maxRun = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  const fence = '`'.repeat(Math.max(4, maxRun + 1));
  return `${fence}${info}\n${content}\n${fence}`;
}

export function redactSecrets(input: string, runtimeSecrets: readonly string[] = []): string {
  const variants = new Set<string>();
  for (const secret of runtimeSecrets) {
    if (secret.length < 6) {
      continue;
    }
    variants.add(secret);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped.length >= 6) {
      variants.add(jsonEscaped);
    }
    const base64 = Buffer.from(secret, 'utf8').toString('base64');
    if (base64.length >= 8) {
      variants.add(base64);
    }
  }

  let output = input;
  const sorted = [...variants].sort((a, b) => b.length - a.length);
  for (const variant of sorted) {
    if (output.includes(variant)) {
      output = output.split(variant).join(REDACTED_PLACEHOLDER);
    }
  }

  for (const pattern of SECRET_REGEXES) {
    output = output.replace(pattern, REDACTED_PLACEHOLDER);
  }
  return output;
}

export function sanitizeLogLine(line: string, runtimeSecrets: readonly string[] = []): string {
  const cleaned = neutralizeWorkflowCommands(stripZeroWidthAndBidi(line));
  return redactSecrets(cleaned, runtimeSecrets);
}

const TRUNCATION_NOTICE =
  "\n\n_(Truncated to fit GitHub's 65,536-character limit. Open the TaloTrace session for the full report.)_";

export function clampCommentLength(markdown: string, maxLength = MAX_COMMENT_LENGTH): string {
  if (markdown.length <= maxLength) {
    return markdown;
  }
  const detailsClose = '\n</details>';
  const initialBudget = Math.max(0, maxLength - TRUNCATION_NOTICE.length - detailsClose.length - 16);
  let sliced = markdown.slice(0, initialBudget);

  // Close any open backtick fence cleanly so truncated Markdown stays valid.
  const fenceMatches = [...sliced.matchAll(/^(`{4,})/gm)];
  let openFence = '';
  for (const m of fenceMatches) {
    const ticks = m[1] ?? '';
    if (openFence === '') {
      openFence = ticks;
    } else if (ticks.length >= openFence.length) {
      openFence = '';
    }
  }

  const needsDetailsClose = sliced.includes('<details>') && !sliced.includes('</details>');
  const closingPart =
    (openFence !== '' ? `\n${openFence}` : '') +
    (needsDetailsClose ? detailsClose : '') +
    TRUNCATION_NOTICE;

  const finalBudget = Math.max(0, maxLength - closingPart.length);
  if (sliced.length > finalBudget) {
    sliced = sliced.slice(0, finalBudget);
  }
  const combined = `${sliced}${closingPart}`;
  return combined.length <= maxLength ? combined : combined.slice(0, maxLength);
}
