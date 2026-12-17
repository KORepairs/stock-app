// Customer ID images live in their own table so customer, trade-in,
// export, and dashboard queries never select the bytes.
//
// Retention: rows are kept until an explicit deletion is approved.
// Removing a customer or trade-in does not remove an image. Nothing in
// this module expires or deletes a committed image, and disk files are
// never removed. A future deletion must name one stored image, use a
// separate confirmation, and must not run during deploy or backup restore.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { resolvePgConfig } from './pgConfig.js';
import { IMAGE_MAX_BYTES, detectImageType, resolveInsideDirectory } from './uploadSecurity.js';

const NAME_ROOT = path.join(path.sep, 'id-image-name-check');

const { Client } = pg;

export const CUSTOMER_ID_IMAGES_TABLE = 'customer_id_images';

export const CUSTOMER_ID_IMAGE_COLUMNS = [
  'id',
  'stored_name',
  'content_type',
  'byte_size',
  'sha256',
  'image_data',
  'created_at',
  'customer_id',
  'trade_in_id',
];

export const MIGRATION_MAX_BYTES = 32 * 1024 * 1024;

const CONTENT_TYPES = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
};

const EXTENSIONS = {
  jpeg: '.jpg',
  png: '.png',
  gif: '.gif',
  webp: '.webp',
};

const BACKUP_MAGIC = Buffer.from('KOIDIMG1');

export const CREATE_CUSTOMER_ID_IMAGES_SQL = `
CREATE TABLE IF NOT EXISTS customer_id_images (
  id BIGSERIAL PRIMARY KEY,
  stored_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  image_data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  customer_id INTEGER,
  trade_in_id INTEGER,
  CONSTRAINT customer_id_images_stored_name_uniq UNIQUE (stored_name),
  CONSTRAINT customer_id_images_byte_size_positive CHECK (byte_size > 0),
  CONSTRAINT customer_id_images_sha256_hex CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT customer_id_images_content_type_known CHECK (
    content_type IN ('image/jpeg', 'image/png', 'image/gif', 'image/webp')
  )
)`;

export const COPY_REPORT_KEYS = [
  'referenced_rows',
  'referenced_files',
  'copied',
  'already_present',
  'missing_referenced',
  'source_missing_stored',
  'invalid_referenced',
  'checksum_conflicts',
  'verification_failures',
  'unreferenced_files',
  'unsafe_entries',
];

export function emptyCopyReport() {
  return Object.fromEntries(COPY_REPORT_KEYS.map((key) => [key, 0]));
}

export function copyReportNeedsReview(report) {
  return COPY_REPORT_KEYS.some((key) => (
    key !== 'referenced_rows'
    && key !== 'referenced_files'
    && key !== 'copied'
    && key !== 'already_present'
    && report[key] > 0
  ));
}

export function classifyImageReference(value) {
  if (value == null) return { kind: 'blank' };
  const text = String(value).trim();
  if (!text) return { kind: 'blank' };
  let name = text;
  if (name.startsWith('/uploads/')) name = name.slice('/uploads/'.length);
  if (!resolveInsideDirectory(NAME_ROOT, name)) {
    return { kind: 'invalid' };
  }
  return { kind: 'file', storedName: name };
}

export function imageRecordFromUpload(file) {
  const buffer = file && file.buffer;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const error = new Error('Upload was rejected.');
    error.statusCode = 400;
    throw error;
  }
  if (buffer.length > IMAGE_MAX_BYTES) {
    const error = new Error('Upload is too large.');
    error.statusCode = 413;
    throw error;
  }
  return imageRecordFromBytes(buffer, { assignStorageKey: true });
}

export function imageRecordFromBytes(buffer, { storedName, assignStorageKey = false, createdAt = null } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MIGRATION_MAX_BYTES) {
    const error = new Error('The ID image must be a JPEG, PNG, GIF, or WebP file.');
    error.statusCode = 400;
    throw error;
  }
  const kind = detectImageType(buffer);
  if (!kind) {
    const error = new Error('The ID image must be a JPEG, PNG, GIF, or WebP file.');
    error.statusCode = 400;
    throw error;
  }
  const name = assignStorageKey
    ? `${crypto.randomBytes(16).toString('hex')}${EXTENSIONS[kind]}`
    : storedName;
  if (!name || !resolveInsideDirectory(NAME_ROOT, name)) {
    const error = new Error('Upload was rejected.');
    error.statusCode = 400;
    throw error;
  }
  return {
    storedName: name,
    contentType: CONTENT_TYPES[kind],
    byteSize: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    imageData: buffer,
    publicPath: `/uploads/${name}`,
    createdAt,
  };
}

export async function insertCustomerIdImage(client, record, links = {}) {
  await client.query(
    `
    INSERT INTO customer_id_images (
      stored_name, content_type, byte_size, sha256, image_data, created_at, customer_id, trade_in_id
    )
    VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()), $7, $8)
    `,
    [
      record.storedName,
      record.contentType,
      record.byteSize,
      record.sha256,
      record.imageData,
      record.createdAt,
      links.customerId ?? null,
      links.tradeInId ?? null,
    ]
  );
}

export async function linkCustomerIdImage(client, storedName, links) {
  await client.query(
    `
    UPDATE customer_id_images
       SET customer_id = $1,
           trade_in_id = $2
     WHERE stored_name = $3
    `,
    [links.customerId ?? null, links.tradeInId ?? null, storedName]
  );
}

export async function findCustomerIdImage(queryFn, storedName) {
  const { rows } = await queryFn(
    `
    SELECT content_type, byte_size, sha256, image_data
      FROM customer_id_images
     WHERE stored_name = $1
    `,
    [storedName]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    contentType: row.content_type,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    imageData: row.image_data,
  };
}

async function storedChecksum(client, storedName) {
  const { rows } = await client.query(
    `
    SELECT sha256,
           byte_size,
           encode(sha256(image_data), 'hex') AS actual_sha,
           octet_length(image_data)::bigint AS actual_size
      FROM customer_id_images
     WHERE stored_name = $1
    `,
    [storedName]
  );
  return rows[0] || null;
}

function checksumMatches(row, sha256, byteSize) {
  if (!row) return false;
  return row.sha256 === sha256
    && row.actual_sha === sha256
    && Number(row.byte_size) === byteSize
    && Number(row.actual_size) === byteSize;
}

export function assertSourceDirectory(sourceDir, projectRoot) {
  if (typeof sourceDir !== 'string' || !path.isAbsolute(sourceDir)) {
    throw new Error('The source directory must be an absolute path.');
  }
  if (!fs.existsSync(sourceDir)) {
    throw new Error('The source directory does not exist.');
  }
  const resolved = fs.realpathSync(sourceDir);
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error('The source path is not a directory.');
  }
  const publicDir = path.resolve(projectRoot, 'public');
  if (resolved === publicDir || resolved.startsWith(`${publicDir}${path.sep}`)) {
    throw new Error('The source directory must stay outside the public web directory.');
  }
  return resolved;
}

function containedFile(sourceDir, name) {
  const full = resolveInsideDirectory(sourceDir, name);
  if (!full) return null;
  try {
    const real = fs.realpathSync(full);
    if (real !== full && real !== path.resolve(sourceDir, name)) {
      if (!real.startsWith(`${sourceDir}${path.sep}`)) return { unsafe: true };
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
    return { full: real, stat };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { missing: true };
    return null;
  }
}

export async function copyReferencedImages(client, sourceDir) {
  const report = emptyCopyReport();
  const { rows } = await client.query(
    `
    SELECT id_image_path AS image_path
      FROM customers
     WHERE id_image_path IS NOT NULL AND btrim(id_image_path) <> ''
    UNION ALL
    SELECT id_image_path
      FROM trade_ins
     WHERE id_image_path IS NOT NULL AND btrim(id_image_path) <> ''
    `
  );

  const referenced = new Set();
  for (const row of rows) {
    report.referenced_rows += 1;
    const classified = classifyImageReference(row.image_path);
    if (classified.kind !== 'file') {
      report.invalid_referenced += 1;
      continue;
    }
    referenced.add(classified.storedName);
  }
  report.referenced_files = referenced.size;

  for (const storedName of referenced.keys()) {
    const located = containedFile(sourceDir, storedName);
    if (!located || located.missing) {
      const existing = await storedChecksum(client, storedName);
      if (existing) report.source_missing_stored += 1;
      else report.missing_referenced += 1;
      continue;
    }
    if (located.unsafe || !located.full) {
      report.unsafe_entries += 1;
      continue;
    }
    if (located.stat.size <= 0 || located.stat.size > MIGRATION_MAX_BYTES) {
      report.invalid_referenced += 1;
      continue;
    }
    let bytes;
    try {
      bytes = await fs.promises.readFile(located.full);
    } catch {
      report.invalid_referenced += 1;
      continue;
    }
    let record;
    try {
      record = imageRecordFromBytes(bytes, {
        storedName,
        createdAt: located.stat.mtime.toISOString(),
      });
    } catch {
      report.invalid_referenced += 1;
      continue;
    }

    const existing = await storedChecksum(client, storedName);
    if (existing) {
      if (checksumMatches(existing, record.sha256, record.byteSize)) {
        report.already_present += 1;
      } else {
        report.checksum_conflicts += 1;
      }
      continue;
    }

    let began = false;
    try {
      await client.query('BEGIN');
      began = true;
      await insertCustomerIdImage(client, record);
      const verified = await storedChecksum(client, storedName);
      if (!checksumMatches(verified, record.sha256, record.byteSize)) {
        await client.query('ROLLBACK');
        began = false;
        report.verification_failures += 1;
        continue;
      }
      await client.query('COMMIT');
      began = false;
      report.copied += 1;
    } catch (err) {
      if (began) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Keep the original failure.
        }
        began = false;
      }
      if (err && err.code === '23505') {
        const raced = await storedChecksum(client, storedName);
        if (checksumMatches(raced, record.sha256, record.byteSize)) report.already_present += 1;
        else report.checksum_conflicts += 1;
        continue;
      }
      report.verification_failures += 1;
    }
  }

  const entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      report.unsafe_entries += 1;
      continue;
    }
    const name = entry.name;
    if (referenced.has(name)) continue;
    if (entry.isSymbolicLink()) {
      let real;
      try {
        real = fs.realpathSync(path.join(sourceDir, name));
      } catch {
        report.unsafe_entries += 1;
        continue;
      }
      if (!real.startsWith(`${sourceDir}${path.sep}`)) {
        report.unsafe_entries += 1;
        continue;
      }
    }
    if (!resolveInsideDirectory(sourceDir, name)) {
      report.unsafe_entries += 1;
      continue;
    }
    report.unreferenced_files += 1;
  }

  return report;
}

function encodeRecords(records) {
  const parts = [Buffer.alloc(4)];
  parts[0].writeUInt32BE(records.length, 0);
  for (const record of records) {
    const name = Buffer.from(record.storedName, 'utf8');
    const type = Buffer.from(record.contentType, 'utf8');
    const sha = Buffer.from(record.sha256, 'utf8');
    const created = Buffer.from(record.createdAt || '', 'utf8');
    const header = Buffer.alloc(2 + 2 + 2 + 2 + 4);
    let offset = 0;
    header.writeUInt16BE(name.length, offset); offset += 2;
    header.writeUInt16BE(type.length, offset); offset += 2;
    header.writeUInt16BE(sha.length, offset); offset += 2;
    header.writeUInt16BE(created.length, offset); offset += 2;
    header.writeUInt32BE(record.imageData.length, offset);
    parts.push(header, name, type, sha, created, record.imageData);
  }
  return Buffer.concat(parts);
}

function readCounted(buffer, offset, length, label) {
  if (offset + length > buffer.length) {
    throw new Error(`The image backup is incomplete (${label}).`);
  }
  return buffer.subarray(offset, offset + length);
}

function decodeRecords(payload) {
  if (payload.length < 4) throw new Error('The image backup is incomplete.');
  const count = payload.readUInt32BE(0);
  const records = [];
  let offset = 4;
  for (let index = 0; index < count; index += 1) {
    const header = readCounted(payload, offset, 12, 'header');
    offset += 12;
    const nameLen = header.readUInt16BE(0);
    const typeLen = header.readUInt16BE(2);
    const shaLen = header.readUInt16BE(4);
    const createdLen = header.readUInt16BE(6);
    const byteSize = header.readUInt32BE(8);
    const name = readCounted(payload, offset, nameLen, 'name').toString('utf8');
    offset += nameLen;
    const contentType = readCounted(payload, offset, typeLen, 'type').toString('utf8');
    offset += typeLen;
    const sha256 = readCounted(payload, offset, shaLen, 'checksum').toString('utf8');
    offset += shaLen;
    const createdAt = readCounted(payload, offset, createdLen, 'time').toString('utf8');
    offset += createdLen;
    const imageData = Buffer.from(readCounted(payload, offset, byteSize, 'bytes'));
    offset += byteSize;
    records.push({ storedName: name, contentType, sha256, createdAt, imageData, byteSize: imageData.length });
  }
  if (offset !== payload.length) throw new Error('The image backup has trailing data.');
  return records;
}

function backupKey(passphrase, salt) {
  if (typeof passphrase !== 'string' || passphrase.length < 16) {
    throw new Error('A backup key of at least 16 characters is required.');
  }
  return crypto.scryptSync(passphrase, salt, 32);
}

export function sealImageBackup(records, passphrase) {
  const payload = encodeRecords(records);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKey(passphrase, salt), iv);
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([BACKUP_MAGIC, salt, iv, tag, ciphertext]);
}

export function openImageBackup(sealed, passphrase) {
  if (!Buffer.isBuffer(sealed) || sealed.length < BACKUP_MAGIC.length + 16 + 12 + 16) {
    throw new Error('The image backup could not be read.');
  }
  if (!sealed.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new Error('The image backup could not be read.');
  }
  let offset = BACKUP_MAGIC.length;
  const salt = sealed.subarray(offset, offset + 16);
  offset += 16;
  const iv = sealed.subarray(offset, offset + 12);
  offset += 12;
  const tag = sealed.subarray(offset, offset + 16);
  offset += 16;
  const ciphertext = sealed.subarray(offset);
  const decipher = crypto.createDecipheriv('aes-256-gcm', backupKey(passphrase, salt), iv);
  decipher.setAuthTag(tag);
  const payload = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decodeRecords(payload);
}

export async function exportImageRecords(client) {
  const { rows } = await client.query(
    `
    SELECT stored_name, content_type, byte_size, sha256, created_at, image_data
      FROM customer_id_images
     ORDER BY id
    `
  );
  return rows.map((row) => ({
    storedName: row.stored_name,
    contentType: row.content_type,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    imageData: row.image_data,
  }));
}

export async function restoreImageRecords(client, records) {
  const report = {
    images_in_archive: records.length,
    inserted: 0,
    already_present: 0,
    checksum_conflicts: 0,
    rejected_records: 0,
    verification_failures: 0,
  };
  for (const record of records) {
    let prepared;
    try {
      prepared = imageRecordFromBytes(record.imageData, {
        storedName: record.storedName,
        createdAt: record.createdAt || null,
      });
    } catch {
      report.rejected_records += 1;
      continue;
    }
    if (prepared.sha256 !== record.sha256 || prepared.byteSize !== Number(record.byteSize) || prepared.contentType !== record.contentType) {
      report.rejected_records += 1;
      continue;
    }
    const existing = await storedChecksum(client, prepared.storedName);
    if (existing) {
      if (checksumMatches(existing, prepared.sha256, prepared.byteSize)) report.already_present += 1;
      else report.checksum_conflicts += 1;
      continue;
    }
    let began = false;
    try {
      await client.query('BEGIN');
      began = true;
      await insertCustomerIdImage(client, prepared);
      const verified = await storedChecksum(client, prepared.storedName);
      if (!checksumMatches(verified, prepared.sha256, prepared.byteSize)) {
        await client.query('ROLLBACK');
        began = false;
        report.verification_failures += 1;
        continue;
      }
      await client.query('COMMIT');
      began = false;
      report.inserted += 1;
    } catch (err) {
      if (began) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Keep the original failure.
        }
      }
      if (err && err.code === '23505') {
        const raced = await storedChecksum(client, prepared.storedName);
        if (checksumMatches(raced, prepared.sha256, prepared.byteSize)) report.already_present += 1;
        else report.checksum_conflicts += 1;
      } else {
        report.verification_failures += 1;
      }
    }
  }
  return report;
}

export function assertPrivateOutputPath(filePath, projectRoot) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new Error('The backup path must be absolute.');
  }
  const resolved = path.resolve(filePath);
  const parent = path.dirname(resolved);
  if (!fs.existsSync(parent)) throw new Error('The backup directory does not exist.');
  const parentReal = fs.realpathSync(parent);
  const forbidden = [path.resolve(projectRoot, 'public'), path.resolve(projectRoot, 'uploads')];
  for (const dir of forbidden) {
    if (parentReal === dir || parentReal.startsWith(`${dir}${path.sep}`)) {
      throw new Error('The backup path must stay outside public and upload directories.');
    }
  }
  if (fs.existsSync(resolved)) throw new Error('The backup path already exists.');
  return resolved;
}

export const RAILWAY_TARGETS = {
  production: {
    projectId: 'd80b5a23-83af-4426-b25b-379aaa6f16ef',
    environmentId: '7aedd905-6f2c-4822-8fcf-55698091e4c6',
    serviceId: '7a6b5a99-5ff7-4330-a295-bbc8ffb55598',
    serviceName: 'stock-app',
    databaseName: 'railway',
  },
  development: {
    projectId: 'ca319819-6a73-455d-b493-3495e76eed17',
    environmentId: 'f672e6aa-6b80-4122-a69c-1951640a7459',
    serviceId: '82c3dfa9-85c8-4da1-a53b-f62273e27738',
    serviceName: 'stock-app-dev',
    databaseName: null,
  },
};

function railwayValue(env, key) {
  return String(env[key] || '').trim();
}

export function assertRailwayTarget(env) {
  const nodeEnv = String(env.NODE_ENV || '').trim();
  const target = RAILWAY_TARGETS[nodeEnv];
  if (!target) {
    throw new Error('Refusing to continue: NODE_ENV must be exactly "development" or "production".');
  }
  const injected = {
    projectId: railwayValue(env, 'RAILWAY_PROJECT_ID'),
    environmentId: railwayValue(env, 'RAILWAY_ENVIRONMENT_ID'),
    serviceId: railwayValue(env, 'RAILWAY_SERVICE_ID'),
    serviceName: railwayValue(env, 'RAILWAY_SERVICE_NAME'),
  };
  const confirmed = {
    projectId: railwayValue(env, 'CUSTOMER_ID_IMAGE_RAILWAY_PROJECT'),
    environmentId: railwayValue(env, 'CUSTOMER_ID_IMAGE_RAILWAY_ENVIRONMENT'),
    serviceId: railwayValue(env, 'CUSTOMER_ID_IMAGE_RAILWAY_SERVICE'),
  };
  const production = RAILWAY_TARGETS.production;
  const mentionsProduction = Object.values(injected).concat(Object.values(confirmed)).some((value) => (
    value === production.projectId
    || value === production.environmentId
    || value === production.serviceId
    || value === production.serviceName
  ));
  if (nodeEnv !== 'production' && mentionsProduction) {
    throw new Error('Refusing to continue: development image migration cannot target Stock App production.');
  }
  if (nodeEnv !== 'production') {
    if (injected.projectId && injected.projectId !== target.projectId) {
      throw new Error('Refusing to continue: Railway project does not match Stock App Development.');
    }
    if (injected.environmentId && injected.environmentId !== target.environmentId) {
      throw new Error('Refusing to continue: Railway environment does not match Stock App Development.');
    }
    if (injected.serviceId && injected.serviceId !== target.serviceId) {
      throw new Error('Refusing to continue: Railway service does not match the development application.');
    }
    if (injected.serviceName && injected.serviceName !== target.serviceName) {
      throw new Error('Refusing to continue: Railway service does not match the development application.');
    }
    return;
  }
  if (!injected.projectId || !injected.environmentId || !injected.serviceId || !injected.serviceName) {
    throw new Error('Refusing to continue: production image migration must run on the Stock App service.');
  }
  if (
    injected.projectId !== target.projectId
    || injected.environmentId !== target.environmentId
    || injected.serviceId !== target.serviceId
    || injected.serviceName !== target.serviceName
    || confirmed.projectId !== target.projectId
    || confirmed.environmentId !== target.environmentId
    || confirmed.serviceId !== target.serviceId
  ) {
    throw new Error('Refusing to continue: Railway project, environment, or service does not match Stock App production.');
  }
}

export async function assertNamedDatabase(client, expectedName, nodeEnv) {
  const expected = String(expectedName || '').trim();
  if (!expected) throw new Error('The intended database name is required.');
  const { rows } = await client.query('SELECT current_database() AS name');
  const actual = rows[0] ? String(rows[0].name) : '';
  if (!actual || actual !== expected) {
    throw new Error('Connected database does not match the intended database.');
  }
  if (nodeEnv === 'production' && actual !== RAILWAY_TARGETS.production.databaseName) {
    throw new Error('Refusing to continue: production image migration must use the railway database.');
  }
  if (nodeEnv !== 'production' && actual === 'railway') {
    throw new Error('Refusing to use the railway database outside production.');
  }
  return actual;
}

export async function openConfirmedClient(env, confirmationEnv, confirmations) {
  const nodeEnv = String(env.NODE_ENV || '').trim();
  if (nodeEnv !== 'development' && nodeEnv !== 'production') {
    throw new Error('Refusing to continue: NODE_ENV must be exactly "development" or "production".');
  }
  if (env[confirmationEnv] !== confirmations[nodeEnv]) {
    throw new Error(`Refusing to continue: ${confirmationEnv} must be exactly the ${nodeEnv} confirmation value.`);
  }
  assertRailwayTarget(env);
  const resolved = resolvePgConfig(env);
  if (!resolved.ok) throw new Error('Refusing to continue: a valid database configuration is required.');
  const client = new Client(resolved.config);
  await client.connect();
  try {
    await assertNamedDatabase(client, env.CUSTOMER_ID_IMAGE_DATABASE, nodeEnv);
    return client;
  } catch (err) {
    try {
      await client.end();
    } catch {
      // Ignore disconnect errors.
    }
    throw err;
  }
}

export function publicError(err, fallback) {
  const message = err && typeof err.message === 'string' ? err.message : '';
  if (!message || message.length > 240 || message.includes('/') || message.includes('\\')) return fallback;
  return message;
}

export async function verifiedTableColumns(client) {
  const { rows } = await client.query(
    `
    SELECT column_name, udt_name
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = $1
    `,
    [CUSTOMER_ID_IMAGES_TABLE]
  );
  const present = new Map(rows.map((row) => [String(row.column_name), String(row.udt_name)]));
  const missing = CUSTOMER_ID_IMAGE_COLUMNS.filter((column) => !present.has(column));
  const imageType = present.get('image_data');
  return {
    missing,
    imageTypeOk: imageType === 'bytea',
  };
}
