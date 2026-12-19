/** The text that replaces a secret-like value. */
export const REDACTED = '[redacted]';

/** Marks a value dropped because it was too large or too deep to keep. */
export const TRUNCATED = '[truncated]';

/** Key names that hold secrets, matched anywhere in the name and ignoring case (`apiKey`, `x-auth-token`). */
const SECRET_KEY = /secret|token|password|passwd|passphrase|authorization|cookie|credential|api[-_]?key|private[-_]?key|session[-_]?id|(?:recovery|auth|oauth|login|verification|access|reset|invite|otp|csrf|pkce)[-_ ]?code|verifier|\bcode\b|\bkey\b/i;

/**
 * Text that looks like a credential whatever key holds it: a bearer value of any length, or a basic
 * value of four or more characters (base64 of `u:p` is four, and a shorter word after "basic" is prose).
 */
const SECRET_TEXT = /\b(?:bearer\s+[A-Za-z0-9._~+/=-]+|basic\s+[A-Za-z0-9._~+/=-]{4,})/gi;

const MAX_DEPTH = 6;
const MAX_STRING = 1000;
/** The most array items or object entries kept; `details` schemas bound their lists by this so what is validated is what is stored. */
export const MAX_DETAILS_ENTRIES = 50;

/**
 * Redacts one string: credential-looking text is replaced and long text is cut.
 * @param text - The string.
 * @returns The safe string.
 */
function redactString(text: string): string {
  const cleaned = text.replace(SECRET_TEXT, REDACTED);
  return cleaned.length > MAX_STRING ? `${cleaned.slice(0, MAX_STRING)}${TRUNCATED}` : cleaned;
}

/**
 * Redacts one value: secret-named keys lose their value, credential-looking strings are replaced,
 * and anything deeper or longer than the limits is cut, so a payload cannot smuggle a secret in
 * nesting or bulk. Never throws and never mutates its input.
 * @param value - Any JSON-like value.
 * @param depth - How deep this value sits.
 * @returns A copy that is safe to store.
 */
function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return REDACTED; // a function, symbol, bigint or undefined has no honest JSON form
  if (depth >= MAX_DEPTH) return TRUNCATED;
  return Array.isArray(value)
    ? (value as unknown[]).slice(0, MAX_DETAILS_ENTRIES).map((item) => redactValue(item, depth + 1))
    : redactObject(value as Record<string, unknown>, depth);
}

/**
 * Redacts the entries of an object.
 * @param record - The object.
 * @param depth - How deep this object sits.
 * @returns A new object.
 */
function redactObject(record: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record).slice(0, MAX_DETAILS_ENTRIES)) {
    if (value === undefined) continue; // JSON has no undefined: an absent optional field stays absent, so what is stored still matches its schema
    out[key] = SECRET_KEY.test(key) ? REDACTED : redactValue(value, depth + 1);
  }
  return out;
}

/**
 * Makes an event's `details` safe to store (spec 18: secrets never appear in events).
 * @param details - The details a recorder supplied.
 * @returns A redacted copy.
 */
export function redactDetails(details: Record<string, unknown>): Record<string, unknown> {
  return redactObject(details, 0);
}
