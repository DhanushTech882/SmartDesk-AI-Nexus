const test = require('node:test');
const assert = require('node:assert/strict');
const {
  redactText,
  redactWordTimestamps,
  redactDeep,
  sanitizeForLog,
  extractContactInfo,
  isValidLuhn
} = require('../services/piiService');

test('PII Service — Complete Category Coverage', async (t) => {
  await t.test('masks email addresses', () => {
    const out = redactText('Contact alice.smith@originx.corp for updates.');
    assert.ok(out.includes('[REDACTED_EMAIL]'));
    assert.ok(!out.includes('alice.smith@originx.corp'));
  });

  await t.test('masks US and international phone numbers without masking ISO dates', () => {
    const out = redactText('Call +1-555-839-2011 or (555) 123-4567 regarding outage on 2026-12-22.');
    assert.ok(out.includes('[REDACTED_PHONE]'));
    assert.ok(out.includes('2026-12-22'));
    assert.ok(!out.includes('839-2011'));
    assert.ok(!out.includes('123-4567'));
  });

  await t.test('masks SSNs', () => {
    const out = redactText('My SSN is 123-45-6789.');
    assert.ok(out.includes('[REDACTED_SSN]'));
    assert.ok(!out.includes('123-45-6789'));
  });

  await t.test('masks Luhn-valid credit cards and avoids non-Luhn false positives', () => {
    assert.equal(isValidLuhn('4111 1111 1111 1111'), true);
    assert.equal(isValidLuhn('4111 2222 3333 4444'), false);
    const out = redactText('Card 4111-1111-1111-1111 and tracking 4111-2222-3333-4444');
    assert.ok(out.includes('[REDACTED_CARD]'));
    assert.ok(!out.includes('4111-1111-1111-1111'));
    assert.ok(out.includes('4111-2222-3333-4444'));
  });

  await t.test('masks passwords (is, =, :, quoted, pwd)', () => {
    const out = redactText('password is "MySecret#123!" and pwd=AnotherPass456');
    assert.ok(!out.includes('MySecret#123!'));
    assert.ok(!out.includes('AnotherPass456'));
    assert.equal((out.match(/\[REDACTED_PASSWORD\]/g) || []).length, 2);
  });

  await t.test('masks API keys, Bearer tokens, and JWTs', () => {
    const sampleJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const raw = `sk-proj-1234567890abcdefghijklmno gsk_1234567890abcdefghijklmno Bearer abcdef1234567890 ${sampleJwt}`;
    const out = redactText(raw);
    assert.ok(!out.includes('sk-proj-1234567890'));
    assert.ok(!out.includes('gsk_1234567890'));
    assert.ok(!out.includes('abcdef1234567890'));
    assert.ok(!out.includes('eyJhbGciOi'));
    assert.ok(out.includes('[REDACTED_API_KEY]'));
    assert.ok(out.includes('[REDACTED_ACCESS_TOKEN]'));
  });

  await t.test('redacts word-level timestamps preserving start/end times (multi-word & single-token)', () => {
    const words = [
      { word: 'My', start: 0.0, end: 0.2 },
      { word: 'password', start: 0.2, end: 0.6 },
      { word: 'is', start: 0.6, end: 0.8 },
      { word: 'UltraSecret99!', start: 0.8, end: 1.5 },
      { word: 'email', start: 1.6, end: 1.9 },
      { word: 'bob@corp.com', start: 1.9, end: 2.6 }
    ];
    const redacted = redactWordTimestamps(words);
    assert.equal(redacted.length, words.length);
    assert.equal(redacted[3].word, '[REDACTED_PASSWORD]');
    assert.equal(redacted[3].start, 0.8);
    assert.equal(redacted[3].end, 1.5);
    assert.equal(redacted[5].word, '[REDACTED_EMAIL]');
    assert.equal(redacted[5].start, 1.9);
    assert.equal(redacted[5].end, 2.6);
  });

  await t.test('recursively redacts nested metadata and sensitive object keys', () => {
    const nested = {
      note: 'User email alice@example.com',
      api_key: 'should-not-appear',
      meta: { words: [{ word: 'bob@corp.com', start: 0.1, end: 0.5 }] }
    };
    const safe = sanitizeForLog(nested);
    assert.equal(safe.api_key, '[REDACTED_SECRET]');
    assert.ok(safe.note.includes('[REDACTED_EMAIL]'));
    assert.equal(safe.meta.words[0].word, '[REDACTED_EMAIL]');
    assert.equal(safe.meta.words[0].start, 0.1);
  });

  await t.test('extractContactInfo captures contact metadata BEFORE redaction', () => {
    const raw = 'Hi, this is Alice Smith, EMP-4921, email alice@originx.corp, phone +1-555-839-2011.';
    const info = extractContactInfo(raw);
    assert.equal(info.employee_name, 'Alice Smith');
    assert.equal(info.employee_id, 'EMP-4921');
    assert.equal(info.email, 'alice@originx.corp');
    assert.ok(info.mobile_number.includes('555-839-2011'));
  });

  await t.test('masks spoken multi-word passwords and passphrases completely', () => {
    const cases = [
      {
        input: 'My temporary password is secret value 99',
        expected: 'My temporary password is [REDACTED_PASSWORD]',
        forbidden: ['secret', 'value', '99']
      },
      {
        input: 'Password is blue sky 42 and my VPN keeps dropping.',
        expected: 'Password is [REDACTED_PASSWORD] and my VPN keeps dropping.',
        forbidden: ['blue', 'sky', '42']
      },
      {
        input: 'My password is red horse battery 7. Please check Okta.',
        expected: 'My password is [REDACTED_PASSWORD]. Please check Okta.',
        forbidden: ['red', 'horse', 'battery']
      },
      {
        input: 'Passphrase is correct horse battery staple',
        expected: 'Passphrase is [REDACTED_PASSWORD]',
        forbidden: ['correct', 'horse', 'battery', 'staple']
      },
      {
        input: 'My new password is "winter oak 2026!"',
        expected: 'My new password is "[REDACTED_PASSWORD]"',
        forbidden: ['winter', 'oak', '2026!']
      }
    ];

    for (const c of cases) {
      const out = redactText(c.input);
      assert.equal(out, c.expected, `Failed on: ${c.input}`);
      const withoutPlaceholder = out.replace(/\[REDACTED_PASSWORD\]/g, '');
      for (const f of c.forbidden) {
        assert.ok(!withoutPlaceholder.toLowerCase().includes(f.toLowerCase()), `Leaked "${f}" in: ${out}`);
      }
    }
  });

  await t.test('normalizes and masks spoken email formats', () => {
    const cases = [
      'alex at example.com',
      'alex dot kumar at example dot com',
      'alex underscore kumar at example dot com',
      'alex hyphen kumar at example dot com',
      'Reach me at alex dot kumar at corp dot co dot uk today.'
    ];
    for (const input of cases) {
      const out = redactText(input);
      assert.ok(out.includes('[REDACTED_EMAIL]'), `Missing [REDACTED_EMAIL] for: ${input} -> ${out}`);
      assert.ok(!out.toLowerCase().includes('alex'), `Leaked local part for: ${input} -> ${out}`);
    }

    const info = extractContactInfo('My email is alex dot kumar at example dot com.');
    assert.equal(info.email, 'alex.kumar@example.com');
  });

  await t.test('does not skip valid spoken emails after stopword matches (regex lastIndex regression)', () => {
    const singleCases = [
      {
        input: 'Please reach me at alex.kumar at example.com',
        forbidden: ['alex.kumar', 'example.com'],
        expectedCount: 1,
        extracted: 'alex.kumar@example.com'
      },
      {
        input: 'Contact me at john dot smith at example dot org',
        forbidden: ['john', 'smith', 'example'],
        expectedCount: 1,
        extracted: 'john.smith@example.org'
      },
      {
        input: 'Send it to support at example.com',
        forbidden: ['support', 'example.com'],
        expectedCount: 1,
        extracted: 'support@example.com'
      },
      {
        input: 'Call us at maria.chen at corp.org regarding the VPN outage.',
        forbidden: ['maria.chen', 'corp.org'],
        expectedCount: 1,
        extracted: 'maria.chen@corp.org'
      },
      {
        input: 'Email is at dev.ops at originx.corp and backup is onops@originx.corp.',
        forbidden: ['dev.ops', 'originx.corp', 'onops@originx.corp'],
        expectedCount: 2,
        extracted: 'dev.ops@originx.corp'
      }
    ];

    for (const c of singleCases) {
      const out = redactText(c.input);
      assert.equal((out.match(/\[REDACTED_EMAIL\]/g) || []).length, c.expectedCount, `Wrong count for: ${c.input} -> ${out}`);
      for (const f of c.forbidden) {
        assert.ok(!out.toLowerCase().includes(f.toLowerCase()), `Leaked "${f}" in: ${out}`);
      }
      assert.equal(extractContactInfo(c.input).email, c.extracted, `Bad extraction for: ${c.input}`);
    }

    // Multiple spoken emails preceded by stopwords in one sentence + multi-word password
    const multi = 'Please reach me at alex.kumar at example.com or contact us at jane.doe at corp.org. My temporary password is blue rocket forty two.';
    const multiOut = redactText(multi);
    assert.equal((multiOut.match(/\[REDACTED_EMAIL\]/g) || []).length, 2, `Expected 2 redacted emails in: ${multiOut}`);
    assert.equal((multiOut.match(/\[REDACTED_PASSWORD\]/g) || []).length, 1, `Expected 1 redacted password in: ${multiOut}`);
    for (const leaked of ['alex.kumar', 'example.com', 'jane.doe', 'corp.org', 'blue rocket', 'forty two']) {
      assert.ok(!multiOut.toLowerCase().includes(leaked), `Leaked "${leaked}" in: ${multiOut}`);
    }

    // Word-level timestamps matching the exact Whisper Phase 2B Task 3 token shape
    const words = [
      { word: 'Please', start: 12.0, end: 12.3 },
      { word: 'reach', start: 12.3, end: 12.6 },
      { word: 'me', start: 12.6, end: 12.8 },
      { word: 'at', start: 12.8, end: 13.0 },
      { word: 'alex.kumar', start: 13.94, end: 15.02 },
      { word: 'at', start: 15.02, end: 15.32 },
      { word: 'example.com.', start: 15.32, end: 16.46 },
      { word: 'Also,', start: 17.0, end: 17.3 },
      { word: 'my', start: 17.3, end: 17.5 },
      { word: 'temporary', start: 17.5, end: 18.0 },
      { word: 'password', start: 18.0, end: 18.5 },
      { word: 'is', start: 18.5, end: 18.7 },
      { word: 'blue', start: 20.12, end: 20.4 },
      { word: 'rocket', start: 20.4, end: 20.8 },
      { word: 'forty', start: 20.8, end: 21.0 },
      { word: 'two.', start: 21.0, end: 21.24 }
    ];
    const redactedWords = redactWordTimestamps(words);
    assert.equal(redactedWords.length, words.length);
    for (const idx of [4, 5, 6]) {
      assert.equal(redactedWords[idx].word, '[REDACTED_EMAIL]');
      assert.equal(redactedWords[idx].start, words[idx].start);
      assert.equal(redactedWords[idx].end, words[idx].end);
    }
    for (const idx of [12, 13, 14, 15]) {
      assert.equal(redactedWords[idx].word, '[REDACTED_PASSWORD]');
      assert.equal(redactedWords[idx].start, words[idx].start);
      assert.equal(redactedWords[idx].end, words[idx].end);
    }
    assert.equal(redactedWords[2].word, 'me');
    assert.equal(redactedWords[3].word, 'at');
  });

  await t.test('avoids false positives on ordinary technical descriptions without credentials', () => {
    const safeInputs = [
      'My email password is expired and I cannot access DNS or VPN resources.',
      'My password is not working after the Windows update.',
      'Password is required to sign into the corporate VPN portal.',
      'I reset my email and VPN client, error at line 42 on the DNS server.',
      'Meeting at office tomorrow after fixing the laptop screen.'
    ];
    for (const input of safeInputs) {
      const out = redactText(input);
      assert.equal(out, input, `False positive redaction on: ${input} -> ${out}`);
    }
  });

  await t.test('redacts spoken multi-word passwords and spoken emails in word-level timestamps', () => {
    const words = [
      { word: 'My', start: 0.0, end: 0.2 },
      { word: 'temporary', start: 0.2, end: 0.6 },
      { word: 'password', start: 0.6, end: 1.0 },
      { word: 'is', start: 1.0, end: 1.2 },
      { word: 'secret', start: 1.2, end: 1.5 },
      { word: 'value', start: 1.5, end: 1.8 },
      { word: '99.', start: 1.8, end: 2.2 },
      { word: 'Email', start: 2.3, end: 2.6 },
      { word: 'alex', start: 2.6, end: 2.9 },
      { word: 'dot', start: 2.9, end: 3.1 },
      { word: 'kumar', start: 3.1, end: 3.4 },
      { word: 'at', start: 3.4, end: 3.6 },
      { word: 'example', start: 3.6, end: 3.9 },
      { word: 'dot', start: 3.9, end: 4.1 },
      { word: 'com', start: 4.1, end: 4.4 }
    ];
    const redacted = redactWordTimestamps(words);
    assert.equal(redacted.length, words.length);
    for (const idx of [4, 5, 6]) {
      assert.equal(redacted[idx].word, '[REDACTED_PASSWORD]');
      assert.equal(redacted[idx].start, words[idx].start);
      assert.equal(redacted[idx].end, words[idx].end);
    }
    for (let idx = 8; idx <= 14; idx += 1) {
      assert.equal(redacted[idx].word, '[REDACTED_EMAIL]');
      assert.equal(redacted[idx].start, words[idx].start);
      assert.equal(redacted[idx].end, words[idx].end);
    }
    assert.equal(redacted[0].word, 'My');
    assert.equal(redacted[7].word, 'Email');
  });

  await t.test('redacts spoken credentials inside nested metadata objects', () => {
    const nested = {
      transcript: 'My temporary password is secret value 99 and email alex hyphen kumar at example dot com',
      meta: {
        note: 'Passphrase is alpha beta 77',
        password: 'raw-field-password'
      }
    };
    const safe = redactDeep(nested);
    assert.ok(!safe.transcript.includes('secret'));
    assert.ok(!safe.transcript.includes('value 99'));
    assert.ok(!safe.transcript.includes('alex'));
    assert.ok(safe.transcript.includes('[REDACTED_PASSWORD]'));
    assert.ok(safe.transcript.includes('[REDACTED_EMAIL]'));
    assert.equal(safe.meta.note, 'Passphrase is [REDACTED_PASSWORD]');
    assert.equal(safe.meta.password, '[REDACTED_SECRET]');
  });
});
