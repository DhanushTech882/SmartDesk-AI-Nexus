/**
 * Restricted Raw Audio Storage Service.
 *
 * NOTE: Raw uploaded audio is NOT anonymized — access MUST remain strictly
 * authenticated and ownership-checked via GET /api/transcripts/:id/audio.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STORAGE_DIR = path.resolve(
  process.env.AUDIO_STORAGE_DIR || path.join(__dirname, '..', 'uploads', 'recordings')
);

function ensureStorageDir() {
  if (!fs.existsSync(STORAGE_DIR)) {
    fs.mkdirSync(STORAGE_DIR, { recursive: true, mode: 0o700 });
  }
}

function resolveSafePath(storageKey) {
  if (!storageKey || typeof storageKey !== 'string') return null;
  // Strictly permit only UUID + safe audio extension filenames (blocks path traversal)
  if (!/^[0-9a-f-]{36}\.[a-z0-9]{2,5}$/i.test(storageKey)) return null;
  const fullPath = path.resolve(STORAGE_DIR, storageKey);
  if (!fullPath.startsWith(STORAGE_DIR + path.sep)) return null;
  return fullPath;
}

async function saveRawAudio(buffer, ext = '.wav') {
  ensureStorageDir();
  const safeExt = /^\.[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : '.bin';
  const storageKey = `${crypto.randomUUID()}${safeExt}`;
  const fullPath = resolveSafePath(storageKey);
  if (!fullPath) throw new Error('Failed to resolve safe audio storage path.');
  await fs.promises.writeFile(fullPath, buffer, { mode: 0o600 });
  return { storageKey, fullPath };
}

async function removeRawAudio(storageKey) {
  const fullPath = resolveSafePath(storageKey);
  if (!fullPath) return false;
  try {
    await fs.promises.unlink(fullPath);
    return true;
  } catch {
    return false;
  }
}

function getReadableAudioStream(storageKey) {
  const fullPath = resolveSafePath(storageKey);
  if (!fullPath || !fs.existsSync(fullPath)) return null;
  return { fullPath, stream: fs.createReadStream(fullPath) };
}

module.exports = {
  STORAGE_DIR,
  resolveSafePath,
  saveRawAudio,
  removeRawAudio,
  getReadableAudioStream
};
