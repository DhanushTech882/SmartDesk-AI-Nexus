/**
 * SmartDesk AI - Centralized PII Redaction & Contact Extraction Service
 *
 * Detects and masks:
 *  - Email addresses
 *  - Phone numbers (US & international, avoiding dates/ticket IDs)
 *  - Social Security Numbers (SSN)
 *  - Credit/debit card numbers (Luhn-validated to reduce false positives)
 *  - Passwords (key/value, quoted, pwd=, pass:, passcode)
 *  - API keys (OpenAI sk-, Groq gsk_, GitHub ghp_/gho_/github_pat_, AWS AKIA, Google AIza)
 *  - Access / Bearer tokens & JWTs
 *  - Secret keys / private key blocks
 *
 * Exports:
 *  - redactText(text, options)
 *  - redactWordTimestamps(words, rawFullText, options)
 *  - redactDeep(value, options)
 *  - redactWithSummary(text, options)
 *  - extractContactInfo(rawText)   <-- call ONLY under explicit policy BEFORE masking
 *  - sanitizeForLog(value)
 *  - isValidLuhn(digits)
 */

const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SSN_REGEX = /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
const CREDIT_CARD_CANDIDATE_REGEX = /\b(?:\d[ -]?){12,18}\d\b/g;
const PHONE_REGEX = /(?:(?:\+|00)\d{1,3}[-.\s]*)?(?:\(\d{2,4}\)|\b\d{3})[-.\s]\d{3}[-.\s]\d{4}\b|\+\d{1,3}[-.\s]?\d{3}[-.\s]?\d{4}\b|\b\d{3}[-.\s]\d{4}\b/g;
const EMPLOYEE_ID_REGEX = /\b(?:EMP-?\d+|E-?\d{3,}|STAFF-?\d+)\b/gi;

// Spoken email normalization (handles Whisper transcripts such as:
// "alex at example.com", "alex dot kumar at example dot com",
// "alex underscore kumar at example dot com", "alex hyphen kumar at example dot com")
const KNOWN_SPOKEN_TLDS = 'com|org|net|edu|gov|io|co|ai|app|dev|corp|info|biz|uk|us|in|de|fr|ca|au|me|tech|cloud|local';
const SPOKEN_SEP_WORD = '(?:dot|underscore|hyphen|dash|plus)';
const SPOKEN_LOCAL_TOKEN = '[A-Za-z0-9._%+-]+';
const SPOKEN_DOMAIN_LABEL = '[A-Za-z0-9-]+';
const SPOKEN_EMAIL_REGEX = new RegExp(
  `\\b(${SPOKEN_LOCAL_TOKEN}(?:[ \\t]+${SPOKEN_SEP_WORD}[ \\t]+${SPOKEN_LOCAL_TOKEN}){0,4})[ \\t]+at[ \\t]+(` +
    `${SPOKEN_DOMAIN_LABEL}(?:\\.${SPOKEN_DOMAIN_LABEL})*\\.[A-Za-z]{2,24}` +
    `|${SPOKEN_DOMAIN_LABEL}(?:[ \\t]+dot[ \\t]+${SPOKEN_DOMAIN_LABEL}){0,3}[ \\t]+dot[ \\t]+(?:${KNOWN_SPOKEN_TLDS})` +
  `)\\b`,
  'gi'
);
const SPOKEN_EMAIL_LOCAL_STOPWORDS = new Set([
  'me', 'us', 'is', 'was', 'are', 'be', 'it', 'this', 'that', 'here', 'there',
  'at', 'to', 'for', 'from', 'and', 'or', 'the', 'a', 'an', 'in', 'on',
  'email', 'contact', 'reach', 'call', 'mail', 'login', 'access', 'error',
  'issue', 'ticket', 'vpn', 'dns', 'password', 'working', 'stuck', 'looking'
]);

// Passwords & passphrases:
// 1) Quoted values after password/passphrase trigger (single or multi-word)
const PASSWORD_QUOTED_REGEX = /\b((?:(?:my|our|the)\s+)?(?:(?:temporary|temp|new|old|current|login|wifi|wi-fi|vpn|email)\s+)?(?:password|passwd|pwd|passcode|passphrase|pass)\s*(?:is|=|:)\s*)(["'])([^"'\r\n]{1,120})\2/gi;
// 2) Unquoted key=value or key: value tokens
const PASSWORD_KV_REGEX = /\b((?:password|passwd|pwd|passcode|passphrase|pass)\s*(?:=|:)\s*)([^\s"',;]+)/gi;
// 3) Spoken / prose "((my|our|the) )?((temporary|temp|new|...) )?(password|passphrase|...) is <value>"
const PASSWORD_SPOKEN_PREFIX_REGEX = /\b((?:(?:my|our|the)\s+)?(?:(?:temporary|temp|new|old|current|login|wifi|wi-fi|vpn|email)\s+)?(?:password|passwd|pwd|passcode|passphrase|pass)\s+is\s+)/gi;
// Backward-compatible export
const PASSWORD_REGEX = /\b((?:password|passwd|pwd|passcode|passphrase|pass)\s*(?:is|=|:)\s*)(["']?)([^\s"',;]+)\2/gi;

const MAX_SPOKEN_PASSWORD_TOKENS = 6;
const PASSWORD_STATUS_WORDS = new Set([
  'expired', 'expiring', 'not', 'locked', 'unlocked', 'reset', 'wrong',
  'invalid', 'incorrect', 'missing', 'forgotten', 'forgot', 'changed',
  'changing', 'failing', 'failed', 'broken', 'blocked', 'working', 'too',
  'required', 'needed', 'empty', 'blank', 'rejected', 'denied', 'lost',
  'disabled', 'enabled', 'suspended', 'compromised', 'leaked', 'old',
  'stale', 'corrupt', 'unknown', 'unrecognized', 'being', 'still', 'also',
  'always', 'never', 'just', 'already', 'showing', 'saying', 'giving',
  'asking', 'prompting', 'getting', 'having', 'keeping', 'unable',
  'cannot', "can't", 'wont', "won't", 'doesnt', "doesn't", 'isnt', "isn't",
  'no', 'none', 'same', 'different', 'fine', 'good', 'bad', 'ok', 'okay',
  'out', 'down', 'up', 'set', 'pending', 'active', 'inactive', 'revoked',
  'short', 'weak', 'strong', 'a', 'an', 'the', 'my', 'your', 'our', 'their',
  'this', 'that', 'it', 'very', 'quite', 'really', 'now', 'currently', 'due'
]);
const PASSWORD_STOP_WORDS = new Set([
  'and', 'but', 'or', 'so', 'because', 'then', 'please', 'thanks', 'thank',
  'my', 'our', 'your', 'their', 'the', 'this', 'that', 'when', 'where', 'while',
  'after', 'before', 'since', 'until', 'if', 'on', 'in', 'at', 'for', 'to',
  'from', 'with', 'email', 'phone', 'mobile', 'number', 'vpn', 'dns', 'wifi',
  'wi-fi', 'laptop', 'system', 'server', 'account', 'ticket', 'error', 'issue',
  'call', 'reach', 'contact', 'also', 'however', 'now', 'today', 'i', 'we',
  'you', 'he', 'she', 'they', 'it', 'can', 'could', 'would', 'will', 'need',
  'want', 'help', 'cannot', "can't", 'keeps', 'keep', 'here', 'there', 'currently'
]);

// Bearer tokens & JWTs
const BEARER_REGEX = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

// API Keys & Secret Keys
const API_KEY_REGEX = /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const SECRET_KV_REGEX = /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|secret)\s*(?:is|=|:)\s*)(["']?)([^\s"',;]{6,})\2/gi;
const PRIVATE_KEY_BLOCK_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const HEX_SECRET_REGEX = /\b[0-9a-fA-F]{40,}\b/g;

// Sensitive object keys redacted unconditionally in deep/log sanitization
const SENSITIVE_KEY_NAMES = new Set([
  'password',
  'passwd',
  'pwd',
  'password_hash',
  'passwordhash',
  'secret',
  'secret_key',
  'secretkey',
  'api_key',
  'apikey',
  'groq_api_key',
  'openai_api_key',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'token',
  'token_hash',
  'authorization',
  'cookie',
  'set-cookie',
  'smtp_password',
  'database_url',
  'private_key',
  'card_number',
  'ssn'
]);

const NAME_PATTERNS = [
  /(?:my name is|this is|i am|i'm)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i,
  /(?:speaking with|contact)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i
];

/**
 * Validates a numeric string using the Luhn checksum algorithm.
 */
function isValidLuhn(raw) {
  const digits = String(raw || '').replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = parseInt(digits[i], 10);
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

/**
 * Checks whether a regex match looks like a date/timestamp/ticket number rather than a phone number.
 */
function isPhoneFalsePositive(candidate) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return true;
  if (/^\d{3}-\d{2}-\d{4}$/.test(candidate)) return true;
  // Avoid matching bare 7-digit IDs without separators unless prefixed with +
  const digitsOnly = candidate.replace(/\D/g, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) return true;
  return false;
}

function normalizeSpokenEmailParts(localRaw, domainRaw) {
  const local = String(localRaw || '')
    .replace(/\s+dot\s+/gi, '.')
    .replace(/\s+underscore\s+/gi, '_')
    .replace(/\s+(?:hyphen|dash)\s+/gi, '-')
    .replace(/\s+plus\s+/gi, '+')
    .trim();
  const domain = String(domainRaw || '')
    .replace(/\s+dot\s+/gi, '.')
    .trim();
  return `${local}@${domain}`;
}

function isLikelySpokenEmail(localRaw) {
  const trimmed = String(localRaw || '').trim();
  if (!trimmed) return false;
  // Single bare word without spoken separator: guard against common English prepositions/verbs
  if (!/\s+(?:dot|underscore|hyphen|dash|plus)\s+/i.test(trimmed)) {
    if (SPOKEN_EMAIL_LOCAL_STOPWORDS.has(trimmed.toLowerCase())) return false;
  }
  return true;
}

/**
 * Finds character spans of spoken email expressions (e.g. "alex dot kumar at example dot com")
 * in a string. Returns [{ start, end, normalized }].
 */
function findSpokenEmailSpans(text) {
  const spans = [];
  if (!text) return spans;
  const re = new RegExp(SPOKEN_EMAIL_REGEX.source, 'gi');
  let m;
  while ((m = re.exec(text)) !== null) {
    const localRaw = m[1];
    const domainRaw = m[2];
    const retryPos = Math.max(m.index + localRaw.length, m.index + 1);
    if (!isLikelySpokenEmail(localRaw)) {
      re.lastIndex = retryPos;
      continue;
    }
    const normalized = normalizeSpokenEmailParts(localRaw, domainRaw);
    if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}$/.test(normalized)) {
      re.lastIndex = retryPos;
      continue;
    }
    spans.push({
      start: m.index,
      end: m.index + m[0].length,
      normalized
    });
  }
  return spans;
}

/**
 * Safely normalizes spoken email phrases to standard user@domain format
 * before standard email redaction or contact extraction.
 */
function normalizeSpokenEmails(text) {
  if (!text || typeof text !== 'string') return '';
  const spans = findSpokenEmailSpans(text);
  if (spans.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const sp of spans) {
    out += text.slice(cursor, sp.start) + sp.normalized;
    cursor = sp.end;
  }
  out += text.slice(cursor);
  return out;
}

function cleanTokenForLookup(token) {
  return String(token || '').replace(/^["'([{]+|["')\]}.,;!?]+$/g, '').toLowerCase();
}

/**
 * Finds character spans of password/passphrase values in text:
 *  - Quoted single/multi-word values after trigger
 *  - Unquoted key=value / key: value tokens
 *  - Spoken multi-word passphrases after "... password/passphrase is ..."
 *    while skipping ordinary status sentences like "My password is expired".
 */
function findPasswordSpans(text) {
  const spans = [];
  if (!text) return spans;

  const overlapsExisting = (s, e) => spans.some((sp) => s < sp.end && e > sp.start);

  // 1. Quoted passwords/passphrases
  const qRe = new RegExp(PASSWORD_QUOTED_REGEX.source, 'gi');
  let m;
  while ((m = qRe.exec(text)) !== null) {
    const start = m.index + m[1].length + m[2].length;
    const end = start + m[3].length;
    if (end > start) {
      spans.push({ start, end });
    }
  }

  // 2. Unquoted key=value or key: value tokens
  const kvRe = new RegExp(PASSWORD_KV_REGEX.source, 'gi');
  while ((m = kvRe.exec(text)) !== null) {
    const rawVal = m[2];
    const start = m.index + m[1].length;
    if (overlapsExisting(start, start + rawVal.length)) continue;
    // Strip trailing sentence punctuation outside credentials (keep symbols like ! or # if inside/end-of-pass when no space? preserve existing behavior for single-word kv)
    const cleanVal = rawVal.replace(/[.,;]+$/, '');
    const end = start + (cleanVal.length || rawVal.length);
    if (end > start) {
      spans.push({ start, end });
    }
  }

  // 3. Spoken "... password/passphrase is <1..N tokens>"
  const spRe = new RegExp(PASSWORD_SPOKEN_PREFIX_REGEX.source, 'gi');
  while ((m = spRe.exec(text)) !== null) {
    const valueStart = m.index + m[1].length;
    if (overlapsExisting(valueStart, valueStart + 1)) continue;
    if (valueStart >= text.length) continue;
    const ch = text[valueStart];
    if (ch === '"' || ch === "'") continue; // already handled by quoted regex
    if (ch === '[') continue; // already redacted placeholder

    // Collect whitespace-delimited tokens up to newline or MAX_SPOKEN_PASSWORD_TOKENS
    const tail = text.slice(valueStart);
    const lineEnd = tail.search(/[\r\n]/);
    const slice = lineEnd === -1 ? tail : tail.slice(0, lineEnd);

    const tokenRe = /\S+/g;
    let tokMatch;
    let chosenStart = null;
    let chosenEnd = null;
    let count = 0;

    while ((tokMatch = tokenRe.exec(slice)) !== null && count < MAX_SPOKEN_PASSWORD_TOKENS) {
      const rawTok = tokMatch[0];
      const tokStart = valueStart + tokMatch.index;
      // Stop if token begins a fresh placeholder or sentence boundary
      if (rawTok.startsWith('[')) break;

      const lookup = cleanTokenForLookup(rawTok);
      if (!lookup) break;

      if (count === 0) {
        // Avoid masking ordinary status phrases like "My password is expired/not/locked"
        if (PASSWORD_STATUS_WORDS.has(lookup)) break;
        chosenStart = tokStart;
      } else {
        if (PASSWORD_STOP_WORDS.has(lookup)) break;
      }

      // Check trailing sentence punctuation so we don't consume ".", ",", ";", "?", "!"
      const trimmedTok = rawTok.replace(/[.,;!?]+$/, '');
      const hasHardBoundary = trimmedTok.length < rawTok.length;
      chosenEnd = tokStart + (trimmedTok.length > 0 ? trimmedTok.length : rawTok.length);
      count += 1;

      if (hasHardBoundary) break;
    }

    if (chosenStart !== null && chosenEnd !== null && chosenEnd > chosenStart && !overlapsExisting(chosenStart, chosenEnd)) {
      spans.push({ start: chosenStart, end: chosenEnd });
    }
  }

  spans.sort((a, b) => a.start - b.start);
  return spans;
}

function replaceSpans(text, spans, label) {
  if (!spans || spans.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const sp of spans) {
    if (sp.start < cursor) continue;
    out += text.slice(cursor, sp.start) + label;
    cursor = sp.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * Redacts PII & secrets from text and returns { text, counts, totalRedactions }.
 */
function redactWithSummary(text, options = {}) {
  const counts = {
    private_key: 0,
    password: 0,
    secret_key: 0,
    api_key: 0,
    access_token: 0,
    card: 0,
    ssn: 0,
    email: 0,
    phone: 0
  };

  if (text === null || text === undefined) {
    return { text: '', counts, totalRedactions: 0 };
  }
  let sanitized = String(text);
  if (!sanitized) {
    return { text: '', counts, totalRedactions: 0 };
  }

  const maskContacts = options.maskContacts !== false;

  // 1. Private key blocks
  sanitized = sanitized.replace(PRIVATE_KEY_BLOCK_REGEX, () => {
    counts.private_key += 1;
    return '[REDACTED_SECRET_KEY]';
  });

  // 2. Passwords & spoken multi-word passphrases
  const passwordSpans = findPasswordSpans(sanitized);
  if (passwordSpans.length > 0) {
    counts.password += passwordSpans.length;
    sanitized = replaceSpans(sanitized, passwordSpans, '[REDACTED_PASSWORD]');
  }

  // 3. Generic secret/API/token key-value phrases
  sanitized = sanitized.replace(SECRET_KV_REGEX, (_, prefix, quote) => {
    counts.secret_key += 1;
    return `${prefix}${quote}[REDACTED_SECRET_KEY]${quote}`;
  });

  // 4. Bearer tokens
  sanitized = sanitized.replace(BEARER_REGEX, (_, prefix) => {
    counts.access_token += 1;
    return `${prefix}[REDACTED_ACCESS_TOKEN]`;
  });

  // 5. JWTs
  sanitized = sanitized.replace(JWT_REGEX, () => {
    counts.access_token += 1;
    return '[REDACTED_ACCESS_TOKEN]';
  });

  // 6. Known API key formats
  sanitized = sanitized.replace(API_KEY_REGEX, () => {
    counts.api_key += 1;
    return '[REDACTED_API_KEY]';
  });

  // 7. Long hex secrets (40+ chars to avoid UUIDs/MD5-like ticket hashes)
  sanitized = sanitized.replace(HEX_SECRET_REGEX, () => {
    counts.secret_key += 1;
    return '[REDACTED_SECRET_KEY]';
  });

  // 8. Payment cards (Luhn-validated to reduce false positives on order/host IDs)
  sanitized = sanitized.replace(CREDIT_CARD_CANDIDATE_REGEX, (match) => {
    if (isValidLuhn(match)) {
      counts.card += 1;
      return '[REDACTED_CARD]';
    }
    return match;
  });

  // 9. Social Security Numbers
  sanitized = sanitized.replace(SSN_REGEX, () => {
    counts.ssn += 1;
    return '[REDACTED_SSN]';
  });

  // 10. Contact details (masked by default; normalize spoken emails first)
  if (maskContacts) {
    sanitized = normalizeSpokenEmails(sanitized);
    sanitized = sanitized.replace(EMAIL_REGEX, () => {
      counts.email += 1;
      return '[REDACTED_EMAIL]';
    });
    sanitized = sanitized.replace(PHONE_REGEX, (match) => {
      if (isPhoneFalsePositive(match)) return match;
      counts.phone += 1;
      return '[REDACTED_PHONE]';
    });
  }

  const totalRedactions = Object.values(counts).reduce((a, b) => a + b, 0);
  return { text: sanitized, counts, totalRedactions };
}

function redactText(text, options = {}) {
  return redactWithSummary(text, options).text;
}

// Backward-compatible alias
function redactPII(text, options = {}) {
  return redactText(text, options);
}

/**
 * Redacts PII inside Whisper word-level timestamp arrays while preserving
 * exact `start` and `end` timestamps.
 *
 * Handles BOTH single-token PII (emails, tokens, SSNs) AND multi-word spans
 * (e.g. "password", "is", "Secret123!", or spaced credit card digits, or
 * "555", "123", "4567") by matching against the joined text and mapping
 * character ranges back to overlapping word tokens.
 */
function redactWordTimestamps(words, options = {}) {
  if (!Array.isArray(words) || words.length === 0) return [];

  const tokens = words.map((w) => {
    const wordStr = typeof w?.word === 'string' ? w.word : String(w?.word ?? '');
    return {
      word: wordStr,
      start: typeof w?.start === 'number' ? w.start : 0,
      end: typeof w?.end === 'number' ? w.end : 0
    };
  });

  // Build character-offset map of joined text
  const offsets = [];
  let joined = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const cleanWord = tokens[i].word.trim();
    if (i > 0) joined += ' ';
    const startIdx = joined.length;
    joined += cleanWord;
    const endIdx = joined.length;
    offsets.push({ startIdx, endIdx });
  }

  // Find all sensitive character spans on the joined text
  const spans = [];
  const maskContacts = options.maskContacts !== false;

  const collect = (regex, label, validator = null, groupIdx = 0) => {
    const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    let m;
    while ((m = re.exec(joined)) !== null) {
      const fullMatch = m[0];
      let spanStart = m.index;
      let spanEnd = m.index + fullMatch.length;
      if (groupIdx > 0 && typeof m[groupIdx] === 'string') {
        const prefixLen = m[1] ? m[1].length : 0;
        const quoteLen = m[2] ? m[2].length : 0;
        spanStart = m.index + prefixLen + quoteLen;
        spanEnd = spanStart + m[groupIdx].length;
      }
      const targetStr = joined.slice(spanStart, spanEnd);
      if (validator && !validator(targetStr)) continue;
      spans.push({ start: spanStart, end: spanEnd, label });
    }
  };

  collect(PRIVATE_KEY_BLOCK_REGEX, '[REDACTED_SECRET_KEY]');
  for (const sp of findPasswordSpans(joined)) {
    spans.push({ start: sp.start, end: sp.end, label: '[REDACTED_PASSWORD]' });
  }
  collect(SECRET_KV_REGEX, '[REDACTED_SECRET_KEY]', null, 3);
  collect(BEARER_REGEX, '[REDACTED_ACCESS_TOKEN]', null, 2);
  collect(JWT_REGEX, '[REDACTED_ACCESS_TOKEN]');
  collect(API_KEY_REGEX, '[REDACTED_API_KEY]');
  collect(HEX_SECRET_REGEX, '[REDACTED_SECRET_KEY]');
  collect(CREDIT_CARD_CANDIDATE_REGEX, '[REDACTED_CARD]', isValidLuhn);
  collect(SSN_REGEX, '[REDACTED_SSN]');
  if (maskContacts) {
    for (const sp of findSpokenEmailSpans(joined)) {
      spans.push({ start: sp.start, end: sp.end, label: '[REDACTED_EMAIL]' });
    }
    collect(EMAIL_REGEX, '[REDACTED_EMAIL]');
    collect(PHONE_REGEX, '[REDACTED_PHONE]', (s) => !isPhoneFalsePositive(s));
  }

  // Apply span replacements back to tokens while keeping start/end intact
  return tokens.map((tok, i) => {
    const { startIdx, endIdx } = offsets[i];
    const overlapping = spans.find((sp) => startIdx < sp.end && endIdx > sp.start);
    if (overlapping) {
      return {
        word: overlapping.label,
        start: tok.start,
        end: tok.end
      };
    }
    // Single-token fallback sanitization (catches edge punctuation/attached tokens)
    const fallbackWord = redactText(tok.word, options);
    return {
      word: fallbackWord,
      start: tok.start,
      end: tok.end
    };
  });
}

/**
 * Recursively redacts strings and sensitive keys inside nested metadata/objects/arrays.
 */
function redactDeep(value, options = {}, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, options);
  if (typeof value !== 'object') return value;

  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[BUFFER:${value.length}B]`;

  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, options, seen));
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    const normKey = key.toLowerCase();
    if (SENSITIVE_KEY_NAMES.has(normKey) && val !== null && val !== undefined && val !== '') {
      out[key] = '[REDACTED_SECRET]';
    } else if (normKey === 'words' || normKey === 'wordtimestamps' || normKey === 'word_timestamps') {
      out[key] = Array.isArray(val) ? redactWordTimestamps(val, options) : redactDeep(val, options, seen);
    } else {
      out[key] = redactDeep(val, options, seen);
    }
  }
  return out;
}

/**
 * Log-safe sanitizer — always masks contacts, credentials, tokens, and sensitive keys.
 */
function sanitizeForLog(value) {
  return redactDeep(value, { maskContacts: true });
}

/**
 * Extracts explicit caller contact fields from raw transcript BEFORE masking.
 * Never extracts passwords, tokens, SSNs, or cards.
 */
function extractContactInfo(text) {
  if (!text || typeof text !== 'string') {
    return {
      employee_name: '',
      employee_id: '',
      mobile_number: '',
      email: ''
    };
  }

  const normalizedForEmail = normalizeSpokenEmails(text);
  const emailMatches = normalizedForEmail.match(new RegExp(EMAIL_REGEX.source, 'gi'));
  const email = emailMatches && emailMatches.length > 0 ? emailMatches[0].trim() : '';

  const phoneMatches = text.match(new RegExp(PHONE_REGEX.source, 'g')) || [];
  const validPhones = phoneMatches.filter((p) => !isPhoneFalsePositive(p));
  const mobile_number = validPhones.length > 0 ? validPhones[0].trim() : '';

  const idMatches = text.match(new RegExp(EMPLOYEE_ID_REGEX.source, 'gi'));
  const employee_id = idMatches && idMatches.length > 0 ? idMatches[0].toUpperCase().trim() : '';

  let employee_name = '';
  for (const pattern of NAME_PATTERNS) {
    const match = text.match(pattern);
    if (match && match[1]) {
      const candidate = match[1].trim();
      if (!/^(calling|calling from|support|help|it|here|today|now|a|the)$/i.test(candidate)) {
        employee_name = candidate;
        break;
      }
    }
  }

  return { employee_name, employee_id, mobile_number, email };
}

module.exports = {
  redactText,
  redactPII,
  redactWithSummary,
  redactWordTimestamps,
  redactDeep,
  sanitizeForLog,
  extractContactInfo,
  normalizeSpokenEmails,
  findSpokenEmailSpans,
  findPasswordSpans,
  isValidLuhn,
  EMAIL_REGEX,
  SPOKEN_EMAIL_REGEX,
  SSN_REGEX,
  CREDIT_CARD_CANDIDATE_REGEX,
  PHONE_REGEX,
  PASSWORD_REGEX,
  API_KEY_REGEX,
  BEARER_REGEX,
  JWT_REGEX,
  SECRET_KV_REGEX,
  EMPLOYEE_ID_REGEX
};
