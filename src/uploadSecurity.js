import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';

export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const BACKUP_ZIP_MAX_BYTES = 32 * 1024 * 1024;

const IMAGE_EXTENSIONS = {
  jpeg: '.jpg',
  png: '.png',
  gif: '.gif',
  webp: '.webp',
};

const IMAGE_CONTENT_TYPES = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};

export function uploadLocations(projectRoot) {
  const root = path.resolve(projectRoot);
  const uploadDir = path.resolve(root, 'uploads');
  const tempDir = path.resolve(root, 'tmp', 'backup-uploads');
  const publicDir = path.resolve(root, 'public');
  if (tempDir === uploadDir || tempDir.startsWith(`${uploadDir}${path.sep}`)) {
    throw new Error('Temporary backup storage must stay outside the upload directory.');
  }
  if (
    uploadDir === publicDir
    || uploadDir.startsWith(`${publicDir}${path.sep}`)
    || tempDir === publicDir
    || tempDir.startsWith(`${publicDir}${path.sep}`)
  ) {
    throw new Error('Upload storage must stay outside the public web directory.');
  }
  return { uploadDir, tempDir };
}

export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function uploadAccessFailure(configuredUser, configuredPass, creds) {
  const user = typeof configuredUser === 'string' ? configuredUser : '';
  const pass = typeof configuredPass === 'string' ? configuredPass : '';
  if (user.trim() === '' || pass.trim() === '') {
    return {
      statusCode: 503,
      error: 'Uploaded files are unavailable because authentication is not configured.',
    };
  }
  if (!creds || creds.name !== user || creds.pass !== pass) {
    return { statusCode: 401, error: 'Authentication required' };
  }
  return null;
}

export function clientSentIdImagePath(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (!Object.prototype.hasOwnProperty.call(body, 'id_image_path')) return false;
  const value = body.id_image_path;
  return value !== undefined && value !== null && String(value).trim() !== '';
}

export function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (
    buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a
  ) return 'png';
  const gif = buffer.subarray(0, 6).toString('ascii');
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'webp';
  }
  return null;
}

export function isZipBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  return buffer[0] === 0x50
    && buffer[1] === 0x4b
    && (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07)
    && (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08);
}

export function resolveInsideDirectory(root, requestedName) {
  if (typeof requestedName !== 'string') return null;
  if (requestedName.length === 0 || requestedName.length > 255) return null;
  if (requestedName.includes('\0') || requestedName.includes('/') || requestedName.includes('\\')) return null;
  if (requestedName.includes('..')) return null;
  const base = path.basename(requestedName);
  if (base !== requestedName || base === '.' || base === '..') return null;
  const rootResolved = path.resolve(root);
  const full = path.resolve(rootResolved, base);
  if (full !== rootResolved && !full.startsWith(`${rootResolved}${path.sep}`)) return null;
  return full;
}

function randomId() {
  return crypto.randomBytes(16).toString('hex');
}

async function readPrefix(filePath, length) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function discardUploadedFile(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      console.error('Failed to remove a temporary upload.');
    }
  }
}

export async function discardRequestUpload(req) {
  const filePath = req && req.file && req.file.path;
  if (req && req.file) req.file.path = null;
  await discardUploadedFile(filePath);
}

export function createImageUpload() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: IMAGE_MAX_BYTES, files: 1 },
  });
}

export function createBackupUpload(tempDir) {
  ensurePrivateDir(tempDir);
  return multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, tempDir),
      filename: (req, file, cb) => cb(null, `${randomId()}.zip`),
    }),
    limits: { fileSize: BACKUP_ZIP_MAX_BYTES, files: 1 },
  });
}

export function receiveSingle(upload, field) {
  return function receiveSingleUpload(req, res, next) {
    upload.single(field)(req, res, (err) => {
      if (!err) return next();
      const filePath = req.file && req.file.path;
      discardUploadedFile(filePath).finally(() => {
        if (req.file) req.file.path = null;
        if (res.headersSent) return;
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: 'Upload is too large.' });
        }
        return res.status(400).json({ error: 'Upload was rejected.' });
      });
    });
  };
}

export async function finalizeStoredImage(uploadDir, file) {
  if (!file || !file.path) {
    const error = new Error('Upload was rejected.');
    error.statusCode = 400;
    throw error;
  }
  const prefix = await readPrefix(file.path, 16);
  const kind = detectImageType(prefix);
  if (!kind) {
    await discardUploadedFile(file.path);
    file.path = null;
    const error = new Error('The ID image must be a JPEG, PNG, GIF, or WebP file.');
    error.statusCode = 400;
    throw error;
  }
  const current = path.basename(String(file.filename || ''));
  const id = current.endsWith('.part') ? current.slice(0, -5) : '';
  if (!/^[a-f0-9]{32}$/.test(id)) {
    await discardUploadedFile(file.path);
    file.path = null;
    const error = new Error('Upload was rejected.');
    error.statusCode = 400;
    throw error;
  }
  const finalName = `${id}${IMAGE_EXTENSIONS[kind]}`;
  const finalPath = resolveInsideDirectory(uploadDir, finalName);
  if (!finalPath) {
    await discardUploadedFile(file.path);
    file.path = null;
    const error = new Error('Upload was rejected.');
    error.statusCode = 400;
    throw error;
  }
  await fs.promises.rename(file.path, finalPath);
  file.filename = finalName;
  file.path = finalPath;
  return { publicPath: `/uploads/${finalName}`, filename: finalName };
}

export async function assertZipUpload(file) {
  if (!file || !file.path) {
    const error = new Error('No backup file uploaded');
    error.statusCode = 400;
    throw error;
  }
  const prefix = await readPrefix(file.path, 4);
  if (!isZipBuffer(prefix)) {
    const error = new Error('The backup file must be a zip archive.');
    error.statusCode = 400;
    throw error;
  }
}

export function verifiedStoredImage(record) {
  if (!record || record.imageData == null) return null;
  const bytes = Buffer.isBuffer(record.imageData) ? record.imageData : Buffer.from(record.imageData);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (typeof record.sha256 !== 'string' || digest !== record.sha256) return null;
  if (Number(record.byteSize) !== bytes.length) return null;
  const kind = detectImageType(bytes);
  if (!kind || IMAGE_CONTENT_TYPES[kind] !== record.contentType) return null;
  return { kind, bytes };
}

function uploadHeaders(kind) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-store',
  };
  if (kind) {
    headers['Content-Type'] = IMAGE_CONTENT_TYPES[kind];
    headers['Content-Disposition'] = 'inline';
  } else {
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Disposition'] = 'attachment';
  }
  return headers;
}

export function registerProtectedUploads(app, { uploadDir, parseAuth, loadStoredImage }) {
  ensurePrivateDir(uploadDir);
  app.get('/uploads/:filename', async (req, res) => {
    const failure = uploadAccessFailure(
      process.env.BASIC_USER,
      process.env.BASIC_PASS,
      parseAuth(req),
    );
    if (failure) {
      if (failure.statusCode === 401) {
        res.set('WWW-Authenticate', 'Basic realm="stock-app"');
      }
      return res.status(failure.statusCode).type('text/plain').send(failure.error);
    }

    const full = resolveInsideDirectory(uploadDir, req.params.filename);
    if (!full) return res.status(400).type('text/plain').send('Invalid file name.');
    const storedName = path.basename(full);

    if (typeof loadStoredImage === 'function') {
      let record;
      try {
        record = await loadStoredImage(storedName);
      } catch {
        console.error('ID image lookup failed.');
        return res.status(500).type('text/plain').send('Not found');
      }
      if (record) {
        const stored = verifiedStoredImage(record);
        if (!stored) return res.status(404).type('text/plain').send('Not found');
        res.set(uploadHeaders(stored.kind));
        return res.status(200).send(stored.bytes);
      }
    }

    let prefix;
    try {
      prefix = await readPrefix(full, 16);
    } catch (err) {
      if (err && err.code === 'ENOENT') return res.status(404).type('text/plain').send('Not found');
      return res.status(404).type('text/plain').send('Not found');
    }

    const kind = detectImageType(prefix);
    res.sendFile(full, { dotfiles: 'deny', headers: uploadHeaders(kind) }, (err) => {
      if (!err || res.headersSent) return;
      res.status(404).type('text/plain').send('Not found');
    });
  });
}
