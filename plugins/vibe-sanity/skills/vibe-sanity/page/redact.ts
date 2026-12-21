/**
 * Scrubs secrets from text before it is saved as evidence.
 *
 * Evidence ends up in reports, PR comments and screenshots of the page, so
 * command output, HTTP exchanges and notes go through this first. It catches
 * the common shapes (auth headers, cookies, bearer tokens, well-known token
 * prefixes, private keys, password-like fields), not every possible secret:
 * the skill still tells agents to use test accounts and test data.
 * Recordings can't be scrubbed.
 */
export const REDACTED = "[redacted]";

const PATTERNS: [RegExp, string][] = [
  // Header lines: keep the header name, drop the value.
  [/^(\s*(?:[<>]\s*)?(?:proxy-)?authorization\s*:\s*).+$/gim, `$1${REDACTED}`],
  [/^(\s*(?:[<>]\s*)?(?:set-)?cookie\s*:\s*).+$/gim, `$1${REDACTED}`],
  [/^(\s*(?:[<>]\s*)?x-(?:api-key|auth-token|access-token|csrf-token)\s*:\s*).+$/gim, `$1${REDACTED}`],
  // Headers passed on a command line: -H 'Authorization: Bearer x'.
  [/((?:authorization|cookie|x-api-key)\s*:\s*)[^'"\n]+/gi, `$1${REDACTED}`],
  [/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Private keys.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, `-----PRIVATE KEY ${REDACTED}-----`],
  // Well-known token formats.
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, REDACTED], // Stripe
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g, REDACTED], // Anthropic, OpenAI
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g, REDACTED], // GitHub
  [/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, REDACTED], // GitLab
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, REDACTED], // Slack
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED], // AWS access key id
  [/\bAIza[A-Za-z0-9_-]{35}\b/g, REDACTED], // Google API key
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED], // JWT
  // Credentials in URLs: scheme://user:password@host.
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${REDACTED}@`],
  // key=value and "key": "value" for secret-sounding keys.
  [
    /((?:^|[\s?&,{"'])(?:password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key)["']?\s*[:=]\s*["']?)[^"'&\s,}]+/gim,
    `$1${REDACTED}`,
  ],
];

export function redact(text: string): string {
  return PATTERNS.reduce((t, [re, to]) => t.replace(re, to), text);
}
