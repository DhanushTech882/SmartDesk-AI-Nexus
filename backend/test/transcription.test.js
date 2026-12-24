const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateAudioUpload,
  detectAudioFormatByMagicBytes,
  isPcmWavSilent
} = require('../services/audioValidation');
const {
  transcribeAudioBuffer,
  setClientFactory
} = require('../services/transcriptionService');
const {
  extractTicketInfo,
  parseJsonStrict,
  setChatClientFactory
} = require('../services/extractionService');
const { redactWordTimestamps } = require('../services/piiService');

function makeWav({ silent = false, durationSec = 0.5 } = {}) {
  const sampleRate = 8000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  if (!silent) {
    for (let i = 0; i < numSamples; i += 1) {
      buf.writeInt16LE(i % 20 < 10 ? 3000 : -3000, 44 + i * 2);
    }
  }
  return buf;
}

test('Voice Pipeline — Validation, Provider Errors, Redaction & Extraction', async (t) => {
  t.afterEach(() => {
    setClientFactory(null);
    setChatClientFactory(null);
  });

  await t.test('rejects spoofed MIME type when magic bytes do not match WAV', () => {
    assert.throws(
      () =>
        validateAudioUpload({
          originalname: 'fake.wav',
          mimetype: 'audio/wav',
          buffer: Buffer.from('not really audio data')
        }),
      (err) => err.statusCode === 415
    );
  });

  await t.test('rejects empty and silent WAV files', () => {
    assert.throws(
      () => validateAudioUpload({ originalname: 'empty.wav', mimetype: 'audio/wav', buffer: Buffer.alloc(0) }),
      (err) => err.statusCode === 400
    );
    const silent = makeWav({ silent: true });
    assert.equal(isPcmWavSilent(silent), true);
    assert.throws(
      () => validateAudioUpload({ originalname: 'silent.wav', mimetype: 'audio/wav', buffer: silent }),
      (err) => err.statusCode === 422
    );
  });

  await t.test('accepts valid PCM WAV buffer', () => {
    const wav = makeWav({ silent: false });
    assert.equal(detectAudioFormatByMagicBytes(wav), 'wav');
    const info = validateAudioUpload({ originalname: 'valid.wav', mimetype: 'audio/wav', buffer: wav });
    assert.equal(info.detectedFormat, 'wav');
  });

  await t.test('propagates Whisper API failure without silent mock fallback', async () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origMock = process.env.USE_MOCK_SERVICES;
    process.env.NODE_ENV = 'production';
    process.env.USE_MOCK_SERVICES = 'true';

    setClientFactory(() => ({
      provider: 'groq',
      model: 'whisper-large-v3',
      client: {
        audio: {
          transcriptions: {
            create: async () => {
              const e = new Error('rate limit');
              e.status = 429;
              throw e;
            }
          }
        }
      }
    }));

    try {
      await assert.rejects(
        () => transcribeAudioBuffer(makeWav({ silent: false }), 'test.wav', 'audio/wav'),
        (err) => err.statusCode === 429 && err.code === 'STT_RATE_LIMITED'
      );
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      if (origMock === undefined) delete process.env.USE_MOCK_SERVICES;
      else process.env.USE_MOCK_SERVICES = origMock;
    }
  });

  await t.test('handles Whisper timeout error cleanly with 504', async () => {
    setClientFactory(() => ({
      provider: 'groq',
      model: 'whisper-large-v3',
      client: {
        audio: {
          transcriptions: {
            create: async () => {
              const e = new Error('Request timed out.');
              e.name = 'APIConnectionTimeoutError';
              throw e;
            }
          }
        }
      }
    }));

    await assert.rejects(
      () => transcribeAudioBuffer(makeWav({ silent: false }), 'test.wav', 'audio/wav'),
      (err) => err.statusCode === 504 && err.code === 'STT_TIMEOUT'
    );
  });

  await t.test('extractTicketInfo extracts contact BEFORE redacting and sends redacted text to LLM', async () => {
    let sentPrompt = '';
    setChatClientFactory(() => ({
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      client: {
        chat: {
          completions: {
            create: async (args) => {
              sentPrompt = args.messages[1].content;
              return {
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        title: 'VPN Handshake Timeout',
                        description: 'VPN drops repeatedly after patch.',
                        category: 'Networking',
                        priority: 'High',
                        assigned_team: 'Networking Team',
                        sentiment: 'Frustrated',
                        summary: 'VPN drops every 10 minutes.',
                        suggested_resolution: '1. Flush DNS',
                        can_auto_resolve: true,
                        runbook_action: 'flush_dns_vpn'
                      })
                    }
                  }
                ]
              };
            }
          }
        }
      }
    }));

    const raw = 'Hi, this is Alice Smith, EMP-4921, email alice@originx.corp, password is SecretPassword123! My VPN keeps dropping.';
    const result = await extractTicketInfo(raw);

    assert.ok(!sentPrompt.includes('SecretPassword123!'));
    assert.ok(!sentPrompt.includes('alice@originx.corp'));
    assert.equal(result.email, 'alice@originx.corp');
    assert.equal(result.employee_id, 'EMP-4921');
    assert.equal(result.extractionModel, 'openai/gpt-oss-20b');
    assert.equal(result.isHeuristic, false);
    assert.equal(result.category, 'Networking');
  });

  await t.test('parseJsonStrict strips markdown fences and rejects invalid JSON', () => {
    const parsed = parseJsonStrict('```json\n{"title":"VPN Issue","description":"Drops","category":"Networking","priority":"High"}\n```');
    assert.equal(parsed.title, 'VPN Issue');
    assert.throws(() => parseJsonStrict('not-json'));
  });

  await t.test('redacts PII from mocked Whisper word timestamps', () => {
    const words = [
      { word: 'token', start: 0.1, end: 0.3 },
      { word: 'gsk_1234567890abcdefghijklmno', start: 0.3, end: 1.0 }
    ];
    const clean = redactWordTimestamps(words);
    assert.equal(clean[1].word, '[REDACTED_API_KEY]');
    assert.equal(clean[1].start, 0.3);
  });
});
