/**
 * Audio Upload & Content Validation Service.
 * Validates extension AND MIME type AND actual file magic bytes,
 * enforces configurable size limit, and detects silent PCM WAV audio.
 */
const path = require('path');
const { ValidationError, UnsupportedMediaError, PayloadTooLargeError, UnprocessableError } = require('../utils/errors');

const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 25);
const MAX_UPLOAD_BYTES = Math.max(1, MAX_UPLOAD_MB) * 1024 * 1024;

const ALLOWED_EXT_TO_MIMES = Object.freeze({
  '.wav': ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  '.mp3': ['audio/mpeg', 'audio/mp3'],
  '.mpga': ['audio/mpeg', 'audio/mp3'],
  '.mpeg': ['audio/mpeg', 'video/mpeg'],
  '.m4a': ['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'video/mp4'],
  '.mp4': ['audio/mp4', 'video/mp4'],
  '.webm': ['audio/webm', 'video/webm'],
  '.ogg': ['audio/ogg', 'application/ogg'],
  '.oga': ['audio/ogg', 'application/ogg'],
  '.flac': ['audio/flac', 'audio/x-flac'],
  '.aac': ['audio/aac', 'audio/x-aac']
});

const ALLOWED_EXTENSIONS = Object.freeze(Object.keys(ALLOWED_EXT_TO_MIMES));

/**
 * Inspects leading magic bytes of an audio buffer.
 * Returns detected container format name or null if unrecognized/corrupt.
 */
function detectAudioFormatByMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;

  // WAV: RIFF....WAVE
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') {
    return 'wav';
  }
  // OGG / OGA: OggS
  if (buffer.toString('ascii', 0, 4) === 'OggS') {
    return 'ogg';
  }
  // FLAC: fLaC
  if (buffer.toString('ascii', 0, 4) === 'fLaC') {
    return 'flac';
  }
  // WebM / Matroska EBML: 1A 45 DF A3
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'webm';
  }
  // MP4 / M4A: ....ftyp
  if (buffer.length >= 8 && buffer.toString('ascii', 4, 8) === 'ftyp') {
    return 'mp4';
  }
  // MP3 with ID3v2 tag
  if (buffer.toString('ascii', 0, 3) === 'ID3') {
    return 'mp3';
  }
  // MP3 / AAC frame sync (0xFF followed by 0xE0 mask)
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    // Distinguish ADTS AAC (layer bits == 00) from MPEG Layer I/II/III (layer != 00)
    const layer = (buffer[1] >> 1) & 0x03;
    return layer === 0 ? 'aac' : 'mp3';
  }

  return null;
}

function isFormatCompatible(ext, detectedFormat) {
  if (!detectedFormat) return false;
  const map = {
    '.wav': ['wav'],
    '.mp3': ['mp3'],
    '.mpga': ['mp3'],
    '.mpeg': ['mp3'],
    '.m4a': ['mp4'],
    '.mp4': ['mp4'],
    '.webm': ['webm'],
    '.ogg': ['ogg'],
    '.oga': ['ogg'],
    '.flac': ['flac'],
    '.aac': ['aac', 'mp4']
  };
  return Boolean(map[ext]?.includes(detectedFormat));
}

/**
 * Checks whether a 16-bit PCM WAV buffer is effectively silent.
 * Respects RIFF even-byte chunk padding and skips non-PCM/non-16-bit formats safely.
 */
function isPcmWavSilent(buffer, threshold = 60) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return false;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return false;
  }

  let audioFormat = null;
  let bitsPerSample = null;
  let offset = 12;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === 'fmt ' && bodyStart + 16 <= buffer.length) {
      audioFormat = buffer.readUInt16LE(bodyStart);
      bitsPerSample = buffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      // Only inspect standard 16-bit integer PCM
      if (audioFormat !== null && (audioFormat !== 1 || bitsPerSample !== 16)) {
        return false;
      }
      const dataEnd = Math.min(buffer.length, bodyStart + chunkSize);
      if (dataEnd <= bodyStart) return true;

      let sumSquares = 0;
      let sampleCount = 0;
      let maxAmp = 0;
      for (let i = bodyStart; i + 2 <= dataEnd; i += 2) {
        const sample = Math.abs(buffer.readInt16LE(i));
        if (sample > maxAmp) maxAmp = sample;
        sumSquares += sample * sample;
        sampleCount += 1;
        if (sampleCount > 50000 && maxAmp > threshold * 2) return false;
      }
      if (sampleCount === 0) return true;
      const rms = Math.sqrt(sumSquares / sampleCount);
      return rms < threshold && maxAmp < threshold * 2;
    }

    // RIFF chunks are padded to even byte boundaries
    const paddedSize = chunkSize + (chunkSize % 2);
    offset = bodyStart + paddedSize;
  }

  // WAV header with no data chunk is corrupt/empty
  return true;
}

/**
 * Full server-side audio validation. Throws typed AppError on failure.
 */
function validateAudioUpload(file) {
  if (!file) {
    throw new ValidationError('No audio file provided. Attach a file under the "audio" field.');
  }
  if (!Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new ValidationError('Uploaded audio file is empty (0 bytes).');
  }
  if (file.buffer.length > MAX_UPLOAD_BYTES) {
    throw new PayloadTooLargeError(`Audio file exceeds the maximum size limit of ${MAX_UPLOAD_MB}MB.`);
  }

  const ext = path.extname(file.originalname || '').toLowerCase();
  const baseMime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();

  // Require BOTH an allowed extension AND a compatible MIME type
  const allowedMimes = ALLOWED_EXT_TO_MIMES[ext];
  if (!allowedMimes || !allowedMimes.includes(baseMime)) {
    throw new UnsupportedMediaError(
      `Unsupported audio format (extension "${ext || 'none'}", MIME "${baseMime || 'none'}"). Allowed formats: ${ALLOWED_EXTENSIONS.join(', ')}.`
    );
  }

  // Verify actual binary content via magic bytes
  const detected = detectAudioFormatByMagicBytes(file.buffer);
  if (!detected || !isFormatCompatible(ext, detected)) {
    throw new UnsupportedMediaError(
      `Audio file content does not match the declared format "${ext}". File may be corrupt or disguised.`
    );
  }

  // Reject empty or silent PCM WAVs early
  if (detected === 'wav' && isPcmWavSilent(file.buffer)) {
    throw new UnprocessableError('No intelligible speech detected in the uploaded WAV audio file.');
  }

  return { ext, mimeType: baseMime, detectedFormat: detected, sizeBytes: file.buffer.length };
}

module.exports = {
  MAX_UPLOAD_MB,
  MAX_UPLOAD_BYTES,
  ALLOWED_EXTENSIONS,
  ALLOWED_EXT_TO_MIMES,
  detectAudioFormatByMagicBytes,
  isFormatCompatible,
  isPcmWavSilent,
  validateAudioUpload
};
