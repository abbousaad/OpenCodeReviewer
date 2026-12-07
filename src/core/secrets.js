/**
 * Mask secrets in text before it is sent to the model. Each value becomes a
 * typed marker on the same line, so line numbers in the reply stay right and
 * the reviewer can still report a hardcoded credential without seeing it.
 */

// Names that hold a secret in an assignment, in code, .env, properties or YAML.
const SECRET_NAME = /secret|password|passwd|pwd|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?/i;

// A name run starts only after a non-name character, and the secret word is
// checked afterwards, so a long run of name characters is scanned once
// (a secret word between two open-ended runs backtracks with the run's cube).
const NAME = String.raw`(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]+`;

// A value assigned to a secret-like name is masked only when it looks like a
// secret, so column names and labels such as 'password_hash' stay readable,
// and references such as $API_KEY, ${{ secrets.X }} or <token> are not values.
const looksSecret = (value) => !/^(?:\$|%|<.*>$)/.test(value) && (/\d/.test(value) || value.length >= 16);
const secretAssignment = (name, value) => SECRET_NAME.test(name) && looksSecret(value);

// Each rule's groups cover the whole match; `value` is the group to mask, and
// `name` the group `when` reads it with. Specific formats run first, so a known
// key inside an assignment keeps its type.
const RULES = [
  // A private key spans lines of base64 and PEM headers only, so markers in
  // string literals never swallow the code between them.
  {
    type: 'private-key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[A-Za-z0-9+/=:,\\ \t-]|\r?\n)*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  { type: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { type: 'slack-token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g },
  { type: 'stripe-key', pattern: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { type: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'api-key', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g },
  { type: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // scheme://user:password@host keeps the scheme, user and host. The scheme
  // starts after a non-scheme character, so a long dotted run is scanned once.
  { type: 'url-password', pattern: /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]+:)([^\s@/'"`]{3,})(@)/gi, value: 2 },
  // password = "value", apiKey: 'value', "client_secret": "value"
  {
    type: 'secret',
    pattern: new RegExp(String.raw`(${NAME}['"]?\s*(?:=|:|=>)\s*)(['"\`])([^'"\`\s]{4,})(\2)`, 'g'),
    name: 1,
    value: 3,
    when: secretAssignment,
  },
  // An unquoted value to the end of the line: DB_PASSWORD=value in .env (after
  // an optional diff marker or export), a.b.password=value, YAML password: value.
  // A trailing " # comment" stays; code such as a call or `x,` never matches.
  {
    type: 'secret',
    pattern: /^([+\- ]?[ \t]*(?:export[ \t]+)?[A-Za-z0-9_.-]+[ \t]*[=:][ \t]*)([^\s'"`,;(){}[\]$%<][^\s'"`,;(){}]*)([ \t]+#.*)?$/gm,
    name: 1,
    value: 2,
    when: secretAssignment,
  },
];

const marker = (type) => `[REDACTED ${type}]`;

/** Returns { text, count } with every secret replaced by a marker. */
export function maskSecrets(text) {
  let count = 0;
  for (const { type, pattern, name, value, when } of RULES) {
    text = text.replace(pattern, (match, ...args) => {
      const at = args.findIndex((arg) => typeof arg === 'number');
      if (!value) {
        count += 1;
        // Later lines keep a diff marker when the first one has one, so the hunk stays valid.
        const lineStart = args[at + 1].lastIndexOf('\n', args[at] - 1) + 1;
        const diff = /^[+\- ]$/.test(args[at + 1].slice(lineStart, args[at]));
        return match.split('\n').map((line, i) => (i === 0 ? marker(type) : diff ? line[0] : '')).join('\n');
      }
      const groups = args.slice(0, at);
      if (when && !when(groups[name - 1], groups[value - 1])) return match;
      count += 1;
      groups[value - 1] = marker(type);
      return groups.join('');
    });
  }
  return { text, count };
}
