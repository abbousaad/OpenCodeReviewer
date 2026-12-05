/**
 * Mask secrets in text before it is sent to the model. Each value becomes a
 * typed marker on the same line, so line numbers in the reply stay right and
 * the reviewer can still report a hardcoded credential without seeing it.
 */

// Names that hold a secret in an assignment, and in an UPPER_SNAKE .env line.
const SECRET_WORD = 'secret|password|passwd|pwd|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?';
const SECRET_NAME = String.raw`[A-Za-z0-9_.-]*(?:${SECRET_WORD})[A-Za-z0-9_.-]*`;
const ENV_NAME = String.raw`[A-Z0-9_]*(?:${SECRET_WORD.toUpperCase().replaceAll('[_-]', '_')})[A-Z0-9_]*`;

// A value assigned to a secret-like name is masked only when it looks like a
// secret, so column names and labels such as 'password_hash' stay readable,
// and references such as $API_KEY, ${{ secrets.X }} or <token> are not values.
const looksSecret = (value) => !/^(?:\$|%|<.*>$)/.test(value) && (/\d/.test(value) || value.length >= 16);

// Each rule's groups cover the whole match; `value` is the group to mask.
// Specific formats run first, so a known key inside an assignment keeps its type.
const RULES = [
  // A private key spans lines: one marker, then empty lines, to keep the line count.
  { type: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { type: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { type: 'slack-token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { type: 'stripe-key', pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'api-key', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g },
  { type: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // scheme://user:password@host keeps the scheme, user and host.
  { type: 'url-password', pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]+:)([^\s@/'"`]{3,})(@)/gi, value: 2 },
  // password = "value", apiKey: 'value', "client_secret": "value"
  {
    type: 'secret',
    pattern: new RegExp(String.raw`(\b${SECRET_NAME}['"]?\s*(?:=|:|=>)\s*)(['"\`])([^'"\`\s]{8,})(\2)`, 'gi'),
    value: 3,
    when: looksSecret,
  },
  // .env style: DB_PASSWORD=value or export API_KEY=value, after an optional diff marker.
  {
    type: 'secret',
    pattern: new RegExp(String.raw`^([+\- ]?[ \t]*(?:export[ \t]+)?${ENV_NAME}[ \t]*=[ \t]*)([^\s'"\`#[][^\s#]{7,})`, 'gm'),
    value: 2,
    when: looksSecret,
  },
];

const marker = (type) => `[REDACTED ${type}]`;

/** Returns { text, count } with every secret replaced by a marker. */
export function maskSecrets(text) {
  let count = 0;
  for (const { type, pattern, value, when } of RULES) {
    text = text.replace(pattern, (match, ...args) => {
      if (!value) {
        count += 1;
        return match.split('\n').map((_, i) => (i === 0 ? marker(type) : '')).join('\n');
      }
      const groups = args.slice(0, args.findIndex((arg) => typeof arg === 'number'));
      if (when && !when(groups[value - 1])) return match;
      count += 1;
      groups[value - 1] = marker(type);
      return groups.join('');
    });
  }
  return { text, count };
}
