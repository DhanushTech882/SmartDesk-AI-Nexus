/**
 * Audio Transcription Service (Groq Whisper Large V3).
 *
 * Guarantees:
 *  - Uses Whisper Large V3 via Groq API by default (GROQ_WHISPER_MODEL).
 *  - Validates response text & filters known silence hallucinations.
 *  - Returns word-level timestamps when provided by the API.
 *  - NEVER silently falls back to mock transcription on API failure.
 *  - Mock mode is strictly DEVELOPMENT/TEST ONLY (blocked in NODE_ENV=production).
 */
const { OpenAI, toFile } = require('openai');
const { UnprocessableError, ExternalServiceError, ValidationError, PayloadTooLargeError } = require('../utils/errors');
const { MAX_UPLOAD_BYTES, isPcmWavSilent } = require('./audioValidation');
const logger = require('../utils/logger');

const WHISPER_SILENCE_HALLUCINATIONS = /^(you|\.|\.\.\.|\?|!|thank you\.?|thanks for watching\.?|bye|goodbye|\[music\]|\(music\)|music|\[applause\]|\(applause\)|\s*)$/i;

const DEV_MOCK_SCENARIOS = {
  networking: "Hello support desk, this is Sarah Connor, employee ID EMP-1984. My corporate GlobalProtect VPN keeps dropping every ten minutes after this morning's patch. My phone is +1-555-0199.",
  hardware: "Hello, this is Sarah Chen, staff ID E-8821. My Dell corporate laptop won't turn on and blinks amber and white diagnostic codes.",
  okta: "Hi support, this is Michael Scott, staff ID EMP-9021. My corporate Okta SSO account is locked out after password expiry.",
  email: "Hi, this is David Wallace, employee ID EMP-0001. My Outlook desktop client crashes with error 0x8004010F and Exchange is disconnected.",
  application: "Hello, this is Ryan Howard, staff ID EMP-4432. The ERP daemon crashed with error 500 when exporting quarterly reports."
};

function isDevMockEnabled() {
  if (process.env.NODE_ENV === 'production') return false;
  return process.env.MOCK_TRANSCRIPTION === 'true' || process.env.USE_MOCK_SERVICES === 'true';
}

function generateDevMockTranscript(originalname = '') {
  const fn = String(originalname).toLowerCase();
  let text = DEV_MOCK_SCENARIOS.networking;
  if (/laptop|hardware|motherboard|screen|monitor|boot/.test(fn)) text = DEV_MOCK_SCENARIOS.hardware;
  else if (/okta|auth|sso|lockout|password/.test(fn)) text = DEV_MOCK_SCENARIOS.okta;
  else if (/email|outlook|exchange|mail/.test(fn)) text = DEV_MOCK_SCENARIOS.email;
  else if (/app|erp|crm|daemon|service/.test(fn)) text = DEV_MOCK_SCENARIOS.application;

  const words = text.split(/\s+/).map((word, idx) => ({
    word,
    start: +(idx * 0.35).toFixed(2),
    end: +((idx + 1) * 0.35).toFixed(2)
  }));

  return {
    text,
    language: 'en',
    duration: +(words.length * 0.35).toFixed(1),
    words,
    provider: 'dev-mock',
    model: 'dev-mock-whisper'
  };
}

let injectedClientFactory = null;
function setClientFactory(factory) {
  injectedClientFactory = factory;
}

function getTranscriptionClient() {
  if (injectedClientFactory) return injectedClientFactory();

  const groqApiKey = process.env.GROQ_API_KEY;
  if (groqApiKey) {
    return {
      provider: 'groq',
      model: process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3',
      client: new OpenAI({
        apiKey: groqApiKey,
        baseURL: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
        timeout: Number(process.env.GROQ_TIMEOUT_MS || 60000),
        maxRetries: Number(process.env.GROQ_MAX_RETRIES || 2)
      })
    };
  }

  return null;
}

function validateTranscriptText(rawText) {
  const text = (rawText || '').trim();
  if (!text) {
    throw new ExternalServiceError('Transcription provider returned an empty transcript.', { statusCode: 502, code: 'EMPTY_TRANSCRIPT' });
  }
  const hasAlnum = /[a-zA-Z0-9]/.test(text) && text.replace(/[^\w\s]/g, '').trim().length > 0;
  if (!hasAlnum || WHISPER_SILENCE_HALLUCINATIONS.test(text)) {
    throw new UnprocessableError('No intelligible speech detected in audio file. Please record clear vocal audio and try again.');
  }
  return text;
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function transcribeAudioBuffer(buffer, originalname = 'audio.wav', mimetype = 'audio/wav') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ValidationError('Audio file is empty (0 bytes).');
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new PayloadTooLargeError(`Audio file exceeds maximum allowed size.`);
  }
  if (isPcmWavSilent(buffer)) {
    throw new UnprocessableError('No intelligible speech detected in audio file. Please record clear vocal audio and try again.');
  }

  if (isDevMockEnabled()) {
    logger.warn('transcribe_dev_mock_active', { originalname });
    return generateDevMockTranscript(originalname);
  }

  const clientInfo = getTranscriptionClient();
  if (!clientInfo) {
    throw new ExternalServiceError(
      'Groq transcription service is not configured. Set GROQ_API_KEY on the server.',
      { statusCode: 503, code: 'STT_NOT_CONFIGURED' }
    );
  }

  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(originalname || '');
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : '.wav';
  const uploadName = `audio_${Date.now()}${ext}`;
  const fileObj = await toFile(buffer, uploadName, { type: mimetype || 'audio/wav' });

  const maxAttempts = 2;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await clientInfo.client.audio.transcriptions.create({
        file: fileObj,
        model: clientInfo.model,
        response_format: 'verbose_json',
        timestamp_granularities: ['word']
      });

      const text = validateTranscriptText(response.text);
      const words = Array.isArray(response.words)
        ? response.words.map((w) => ({
            word: typeof w.word === 'string' ? w.word : String(w.word ?? ''),
            start: typeof w.start === 'number' ? w.start : 0,
            end: typeof w.end === 'number' ? w.end : 0
          }))
        : [];

      return {
        text,
        language: response.language || null,
        duration: typeof response.duration === 'number' ? response.duration : null,
        words,
        provider: clientInfo.provider,
        model: clientInfo.model
      };
    } catch (err) {
      if (err instanceof UnprocessableError || err.code === 'EMPTY_TRANSCRIPT') {
        throw err;
      }
      lastError = err;
      const status = err.status || err.statusCode || 500;
      const isTimeout = err.name === 'APIConnectionTimeoutError' || /timeout/i.test(err.message || '');
      const retryable = attempt < maxAttempts && (status === 429 || status >= 500 || isTimeout);

      logger.warn('transcription_provider_attempt_failed', {
        attempt,
        status,
        isTimeout,
        retryable,
        provider: clientInfo.provider,
        model: clientInfo.model
      });

      if (retryable) {
        await sleep(500 * attempt);
        continue;
      }

      if (isTimeout) {
        throw new ExternalServiceError('Transcription request timed out. Please try again with a shorter clip.', {
          statusCode: 504,
          code: 'STT_TIMEOUT'
        });
      }
      if (status === 429) {
        throw new ExternalServiceError('Transcription service rate limit reached. Please retry shortly.', {
          statusCode: 429,
          code: 'STT_RATE_LIMITED'
        });
      }
      if (status === 401 || status === 403) {
        throw new ExternalServiceError('Transcription provider authentication failed. Check server API configuration.', {
          statusCode: 502,
          code: 'STT_AUTH_FAILED'
        });
      }
      throw new ExternalServiceError('Transcription service failed to process audio. Please try again later.', {
        statusCode: 502,
        code: 'STT_PROVIDER_ERROR'
      });
    }
  }

  throw new ExternalServiceError(
    `Transcription service failed: ${lastError?.message ? 'upstream error' : 'unknown error'}.`,
    { statusCode: 502, code: 'STT_PROVIDER_ERROR' }
  );
}

module.exports = {
  transcribeAudioBuffer,
  validateTranscriptText,
  getTranscriptionClient,
  setClientFactory,
  isDevMockEnabled
};
