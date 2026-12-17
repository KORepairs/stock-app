import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import auth from 'basic-auth';
import pg from 'pg';
import { resolvePgConfig } from '../src/pgConfig.js';
import {
  RAILWAY_TARGETS,
  assertRailwayTarget,
  classifyImageReference,
  copyReportNeedsReview,
  openImageBackup,
  sealImageBackup,
} from '../src/customerIdImages.js';
import {
  registerProtectedUploads,
  verifiedStoredImage,
} from '../src/uploadSecurity.js';

const { Client } = pg;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexSrc = fs.readFileSync(path.join(projectRoot, 'src/index.js'), 'utf8');
const USER = 'upload-test';
const PASS = 'test-only-password';
const MARKER = 'SYNTHETIC-ID-MARKER-7f3a';
const jpeg = Buffer.concat([
  Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x00,
  ]),
  Buffer.from(MARKER),
  Buffer.from([0xff, 0xd9]),
]);
const otherJpeg = Buffer.concat([
  jpeg.subarray(0, 12),
  Buffer.from('SYNTHETIC-OTHER-IMAGE'),
  Buffer.from([0xff, 0xd9]),
]);

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed += 1;
    console.log('ok', name);
  });
}

function authHeader() {
  return `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function close(server) {
  await new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function startApp(port, env) {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: projectRoot,
    env: { ...process.env, ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('server did not start'));
    }, 20000);
    const onData = (chunk) => {
      output += chunk.toString();
      if (output.includes('Server running')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      if (code && code !== 0 && !output.includes('Server running')) {
        clearTimeout(timer);
        reject(new Error('server exited before listening'));
      }
    });
  });
  return { child, ready };
}

async function stopApp(child) {
  if (!child || child.killed) return;
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
}

function runNode(script, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      cwd: projectRoot,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function counts(output) {
  const report = {};
  for (const line of output.split('\n')) {
    const match = line.match(/^([a-z_]+): (\d+)$/);
    if (match) report[match[1]] = Number(match[2]);
  }
  return report;
}

function hidden(text, fragments) {
  for (const fragment of fragments) assert.equal(text.includes(fragment), false);
}

async function withClient(fn) {
  const resolved = resolvePgConfig(process.env);
  if (!resolved.ok) throw new Error('A development database configuration is required.');
  const client = new Client(resolved.config);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function imageCount(client, digest) {
  const { rows } = await client.query(
    'SELECT COUNT(*)::int AS count FROM customer_id_images WHERE sha256 = $1',
    [digest]
  );
  return rows[0].count;
}

await check('image references keep the existing storage key', () => {
  assert.deepEqual(classifyImageReference('/uploads/1700000000000-Existing_Photo.jpg'), {
    kind: 'file',
    storedName: '1700000000000-Existing_Photo.jpg',
  });
  assert.equal(classifyImageReference('').kind, 'blank');
  assert.equal(classifyImageReference('/uploads/../secret.jpg').kind, 'invalid');
  assert.equal(classifyImageReference('/etc/passwd').kind, 'invalid');
});

await check('stored images are served only when the checksum matches', () => {
  const record = {
    contentType: 'image/jpeg',
    byteSize: jpeg.length,
    sha256: sha256(jpeg),
    imageData: jpeg,
  };
  assert.equal(verifiedStoredImage(record).bytes.equals(jpeg), true);
  assert.equal(verifiedStoredImage({ ...record, sha256: 'a'.repeat(64) }), null);
  assert.equal(verifiedStoredImage({ ...record, imageData: otherJpeg, byteSize: otherJpeg.length }), null);
});

await check('a stored image is preferred over a different file on disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'id-image-route-'));
  const name = 'legacy-photo.jpg';
  fs.writeFileSync(path.join(dir, name), otherJpeg);
  const previousUser = process.env.BASIC_USER;
  const previousPass = process.env.BASIC_PASS;
  process.env.BASIC_USER = USER;
  process.env.BASIC_PASS = PASS;
  const app = express();
  registerProtectedUploads(app, {
    uploadDir: dir,
    parseAuth: auth,
    loadStoredImage: async () => ({
      contentType: 'image/jpeg',
      byteSize: jpeg.length,
      sha256: sha256(jpeg),
      imageData: jpeg,
    }),
  });
  const server = await listen(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/uploads/${name}`, {
      headers: { Authorization: authHeader() },
    });
    assert.equal(response.status, 200);
    assert.equal(Buffer.from(await response.arrayBuffer()).equals(jpeg), true);
  } finally {
    await close(server);
    if (previousUser === undefined) delete process.env.BASIC_USER;
    else process.env.BASIC_USER = previousUser;
    if (previousPass === undefined) delete process.env.BASIC_PASS;
    else process.env.BASIC_PASS = previousPass;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await check('a checksum mismatch is not replaced by a disk file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'id-image-mismatch-'));
  const name = 'legacy-photo.jpg';
  fs.writeFileSync(path.join(dir, name), jpeg);
  const previousUser = process.env.BASIC_USER;
  const previousPass = process.env.BASIC_PASS;
  process.env.BASIC_USER = USER;
  process.env.BASIC_PASS = PASS;
  const app = express();
  registerProtectedUploads(app, {
    uploadDir: dir,
    parseAuth: auth,
    loadStoredImage: async () => ({
      contentType: 'image/jpeg',
      byteSize: jpeg.length,
      sha256: 'b'.repeat(64),
      imageData: jpeg,
    }),
  });
  const server = await listen(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/uploads/${name}`, {
      headers: { Authorization: authHeader() },
    });
    assert.equal(response.status, 404);
  } finally {
    await close(server);
    if (previousUser === undefined) delete process.env.BASIC_USER;
    else process.env.BASIC_USER = previousUser;
    if (previousPass === undefined) delete process.env.BASIC_PASS;
    else process.env.BASIC_PASS = previousPass;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await check('the encrypted image backup does not reveal the image', () => {
  const sealed = sealImageBackup([{
    storedName: 'legacy-photo.jpg',
    contentType: 'image/jpeg',
    byteSize: jpeg.length,
    sha256: sha256(jpeg),
    createdAt: '2026-12-16T00:00:00.000Z',
    imageData: jpeg,
  }], 'test-only-backup-key');
  assert.equal(sealed.includes(Buffer.from(MARKER)), false);
  assert.equal(sealed.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])), false);
  const opened = openImageBackup(sealed, 'test-only-backup-key');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].imageData.equals(jpeg), true);
  assert.throws(() => openImageBackup(sealed, 'wrong-backup-key!!'));
});

await check('production migration must match the Stock App project, service and confirmation', () => {
  assert.throws(
    () => assertRailwayTarget({ NODE_ENV: 'production' }),
    /must run on the Stock App service/
  );
  const production = {
    NODE_ENV: 'production',
    RAILWAY_PROJECT_ID: RAILWAY_TARGETS.production.projectId,
    RAILWAY_ENVIRONMENT_ID: RAILWAY_TARGETS.production.environmentId,
    RAILWAY_SERVICE_ID: RAILWAY_TARGETS.production.serviceId,
    RAILWAY_SERVICE_NAME: RAILWAY_TARGETS.production.serviceName,
    CUSTOMER_ID_IMAGE_RAILWAY_PROJECT: RAILWAY_TARGETS.production.projectId,
    CUSTOMER_ID_IMAGE_RAILWAY_ENVIRONMENT: RAILWAY_TARGETS.production.environmentId,
    CUSTOMER_ID_IMAGE_RAILWAY_SERVICE: RAILWAY_TARGETS.development.serviceId,
  };
  assert.throws(() => assertRailwayTarget(production), /does not match Stock App production/);
  assert.throws(
    () => assertRailwayTarget({
      NODE_ENV: 'development',
      RAILWAY_PROJECT_ID: RAILWAY_TARGETS.production.projectId,
    }),
    /cannot target Stock App production/
  );
  assert.doesNotThrow(() => assertRailwayTarget({ NODE_ENV: 'development' }));
  assert.doesNotThrow(() => assertRailwayTarget({
    NODE_ENV: 'production',
    RAILWAY_PROJECT_ID: RAILWAY_TARGETS.production.projectId,
    RAILWAY_ENVIRONMENT_ID: RAILWAY_TARGETS.production.environmentId,
    RAILWAY_SERVICE_ID: RAILWAY_TARGETS.production.serviceId,
    RAILWAY_SERVICE_NAME: RAILWAY_TARGETS.production.serviceName,
    CUSTOMER_ID_IMAGE_RAILWAY_PROJECT: RAILWAY_TARGETS.production.projectId,
    CUSTOMER_ID_IMAGE_RAILWAY_ENVIRONMENT: RAILWAY_TARGETS.production.environmentId,
    CUSTOMER_ID_IMAGE_RAILWAY_SERVICE: RAILWAY_TARGETS.production.serviceId,
  }));
});

await check('the production migration command refuses a different service before connecting', async () => {
  const result = await runNode('scripts/migrateCustomerIdImageTable.js', {
    NODE_ENV: 'production',
    ALLOW_CUSTOMER_ID_IMAGE_TABLE: 'YES_CREATE_CUSTOMER_ID_IMAGE_TABLE_IN_PRODUCTION',
    CUSTOMER_ID_IMAGE_DATABASE: 'railway',
    RAILWAY_PROJECT_ID: RAILWAY_TARGETS.production.projectId,
    RAILWAY_ENVIRONMENT_ID: RAILWAY_TARGETS.production.environmentId,
    RAILWAY_SERVICE_ID: RAILWAY_TARGETS.development.serviceId,
    RAILWAY_SERVICE_NAME: RAILWAY_TARGETS.production.serviceName,
    CUSTOMER_ID_IMAGE_RAILWAY_PROJECT: RAILWAY_TARGETS.production.projectId,
    CUSTOMER_ID_IMAGE_RAILWAY_ENVIRONMENT: RAILWAY_TARGETS.production.environmentId,
    CUSTOMER_ID_IMAGE_RAILWAY_SERVICE: RAILWAY_TARGETS.production.serviceId,
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /does not match Stock App production/);
  assert.doesNotMatch(result.stdout + result.stderr, /created and verified|already present/);
});

await check('ordinary responses and the CSV backup cannot select image bytes', () => {
  assert.doesNotMatch(indexSrc, /customer_id_images/);
  assert.doesNotMatch(indexSrc, /image_data/);
  assert.match(indexSrc, /PUBLIC_PATHS/);
  assert.doesNotMatch(indexSrc, /if \(!USER \|\| !PASS\) return next\(\)/);
  assert.doesNotMatch(indexSrc, /express\.static\(uploadDir\)/);
  const exportSrc = fs.readFileSync(path.join(projectRoot, 'src/routes/exports.js'), 'utf8');
  assert.doesNotMatch(exportSrc, /customer_id_images|image_data|id_image/);
});

if (!process.env.DATABASE_URL && !process.env.PGHOST) {
  throw new Error('A development database configuration is required for the image storage tests.');
}

const baseEnv = {
  NODE_ENV: 'development',
  CUSTOMER_ID_IMAGE_DATABASE: 'secure_uploads_test',
};
const privateFragments = [MARKER, 'legacy-photo', 'orphan-photo', 'missing-photo', 'bad-id'];

await check('the image table migration is additive and idempotent', async () => {
  const first = await runNode('scripts/migrateCustomerIdImageTable.js', {
    ...baseEnv,
    ALLOW_CUSTOMER_ID_IMAGE_TABLE: 'YES_CREATE_CUSTOMER_ID_IMAGE_TABLE_IN_DEVELOPMENT',
  });
  assert.equal(first.code, 0);
  assert.match(first.stdout, /already present and verified/);
  await withClient(async (client) => {
    await client.query('DROP TABLE customer_id_images');
  });
  const created = await runNode('scripts/migrateCustomerIdImageTable.js', {
    ...baseEnv,
    ALLOW_CUSTOMER_ID_IMAGE_TABLE: 'YES_CREATE_CUSTOMER_ID_IMAGE_TABLE_IN_DEVELOPMENT',
  });
  assert.equal(created.code, 0);
  assert.match(created.stdout, /created and verified/);
  const again = await runNode('scripts/migrateCustomerIdImageTable.js', {
    ...baseEnv,
    ALLOW_CUSTOMER_ID_IMAGE_TABLE: 'YES_CREATE_CUSTOMER_ID_IMAGE_TABLE_IN_DEVELOPMENT',
  });
  assert.equal(again.code, 0);
  assert.match(again.stdout, /already present and verified/);
  hidden(first.stdout + first.stderr + created.stdout + created.stderr, privateFragments);
});

const port = 4137;
const restartPort = 4139;
const closedPort = 4138;
const uploadDir = path.join(projectRoot, 'uploads');
let sourceDir = '';
const app = startApp(port, {
  BASIC_USER: USER,
  BASIC_PASS: PASS,
  STOCKTAKE_TEST_DATABASE: 'secure_uploads_test',
});
await app.ready;
let url = `http://127.0.0.1:${port}`;
const headers = { Authorization: authHeader() };

try {
  await check('health stays public and the rest of the shop requires authentication', async () => {
    const health = await fetch(`${url}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const dbHealth = await fetch(`${url}/api/health/db`);
    assert.equal(dbHealth.status, 200);
    assert.equal((await dbHealth.json()).db, true);
    const customers = await fetch(`${url}/api/customers`);
    assert.equal(customers.status, 401);
    const page = await fetch(`${url}/`);
    assert.equal(page.status, 401);
    const stocktake = await fetch(`${url}/stocktake/reconcile`);
    assert.equal(stocktake.status, 401);
    const authed = await fetch(`${url}/api/dashboard/counts`, { headers });
    assert.equal(authed.status, 200);
  });

  let storedPath = '';
  await check('a new ID image is stored in the database and survives a new upload directory', async () => {
    const form = new FormData();
    form.append('id_image', new Blob([jpeg], { type: 'image/jpeg' }), 'customer-id.jpg');
    form.append('customer_name', 'Synthetic Customer');
    form.append('device_desc', 'Synthetic device');
    const created = await fetch(`${url}/api/tradein`, { method: 'POST', headers, body: form });
    assert.equal(created.status, 201);
    const body = await created.json();
    assert.match(body.id_image_path, /^\/uploads\/[a-f0-9]{32}\.jpg$/);
    assert.equal(JSON.stringify(body).includes(MARKER), false);
    assert.equal(Object.hasOwn(body, 'image_data'), false);
    storedPath = body.id_image_path;
    assert.equal(fs.existsSync(path.join(uploadDir, path.basename(storedPath))), false);
    const image = await fetch(`${url}${storedPath}`, { headers });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.equal(Buffer.from(await image.arrayBuffer()).equals(jpeg), true);
    const anonymous = await fetch(`${url}${storedPath}`);
    assert.equal(anonymous.status, 401);

    await stopApp(app.child);
    fs.rmSync(uploadDir, { recursive: true, force: true });
    const restarted = startApp(restartPort, {
      BASIC_USER: USER,
      BASIC_PASS: PASS,
      STOCKTAKE_TEST_DATABASE: 'secure_uploads_test',
    });
    await restarted.ready;
    app.child = restarted.child;
    url = `http://127.0.0.1:${restartPort}`;
    const again = await fetch(`${url}${storedPath}`, { headers });
    assert.equal(again.status, 200);
    assert.equal(Buffer.from(await again.arrayBuffer()).equals(jpeg), true);
    assert.equal(fs.existsSync(path.join(uploadDir, path.basename(storedPath))), false);
  });

  await check('customer, trade-in, dashboard and CSV responses omit image bytes', async () => {
    const customers = await fetch(`${url}/api/customers`, { headers });
    const trades = await fetch(`${url}/api/tradein`, { headers });
    const counts = await fetch(`${url}/api/dashboard/counts`, { headers });
    const products = await fetch(`${url}/api/products`, { headers });
    const backup = await fetch(`${url}/api/backup/download`, { headers });
    const customerText = await customers.text();
    const tradeText = await trades.text();
    const countText = await counts.text();
    const productText = await products.text();
    const archive = Buffer.from(await backup.arrayBuffer());
    for (const text of [customerText, tradeText, countText, productText, archive.toString('latin1')]) {
      assert.equal(text.includes(MARKER), false);
      assert.equal(text.includes('image_data'), false);
    }
    assert.equal(customerText.includes(storedPath), true);
    const zip = (await import('adm-zip')).default;
    const names = new zip(archive).getEntries().map((entry) => entry.entryName);
    assert.equal(names.includes('customer_id_images.csv'), false);
    assert.equal(names.includes('customers.csv'), true);
  });

  await check('deleting a trade-in does not delete the ID image', async () => {
    const trades = await fetch(`${url}/api/tradein`, { headers });
    const rows = await trades.json();
    const row = rows.find((item) => item.id_image_path === storedPath);
    assert.ok(row);
    const removed = await fetch(`${url}/api/tradein/${row.id}`, { method: 'DELETE', headers });
    assert.equal(removed.status, 200);
    const image = await fetch(`${url}${storedPath}`, { headers });
    assert.equal(image.status, 200);
    assert.equal(Buffer.from(await image.arrayBuffer()).equals(jpeg), true);
  });

  await check('a failed trade-in rolls the image and customer back', async () => {
    const digest = sha256(jpeg);
    const before = await withClient((client) => imageCount(client, digest));
    const missing = new FormData();
    missing.append('id_image', new Blob([jpeg], { type: 'image/jpeg' }), 'customer-id.jpg');
    missing.append('customer_id', '999999999');
    missing.append('device_desc', 'Synthetic device');
    const missingResponse = await fetch(`${url}/api/tradein`, { method: 'POST', headers, body: missing });
    assert.equal(missingResponse.status, 400);
    const invalid = new FormData();
    invalid.append('id_image', new Blob([jpeg], { type: 'image/jpeg' }), 'customer-id.jpg');
    invalid.append('customer_name', 'Synthetic Rollback');
    invalid.append('device_desc', 'Synthetic device');
    invalid.append('agreed_value', '100000000.00');
    const invalidResponse = await fetch(`${url}/api/tradein`, { method: 'POST', headers, body: invalid });
    assert.notEqual(invalidResponse.status, 201);
    const customers = await fetch(`${url}/api/customers`, { headers });
    const customerText = await customers.text();
    assert.equal(customerText.includes('Synthetic Rollback'), false);
    const after = await withClient((client) => imageCount(client, digest));
    assert.equal(after, before);
    assert.equal(fs.existsSync(path.join(uploadDir, 'customer-id.jpg')), false);
  });

  await check('invalid images are rejected and leave nothing stored', async () => {
    const before = await withClient(async (client) => {
      const { rows } = await client.query('SELECT COUNT(*)::int AS count FROM customer_id_images');
      return rows[0].count;
    });
    const form = new FormData();
    form.append('id_image', new Blob(['<html></html>'], { type: 'image/jpeg' }), 'photo.jpg');
    form.append('customer_name', 'Synthetic Customer');
    form.append('device_desc', 'Synthetic device');
    const response = await fetch(`${url}/api/tradein`, { method: 'POST', headers, body: form });
    assert.equal(response.status, 400);
    const after = await withClient(async (client) => {
      const { rows } = await client.query('SELECT COUNT(*)::int AS count FROM customer_id_images');
      return rows[0].count;
    });
    assert.equal(after, before);
  });

  sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'id-image-source-'));
  const legacyName = 'legacy-photo.jpg';
  const orphanName = 'orphan-photo.jpg';
  const badName = 'bad-id.html';
  fs.writeFileSync(path.join(sourceDir, legacyName), jpeg);
  fs.writeFileSync(path.join(sourceDir, orphanName), otherJpeg);
  fs.writeFileSync(path.join(sourceDir, badName), Buffer.from('<html></html>'));
  const copyEnv = {
    ...baseEnv,
    ALLOW_CUSTOMER_ID_IMAGE_COPY: 'YES_COPY_CUSTOMER_ID_IMAGES_IN_DEVELOPMENT',
    CUSTOMER_ID_IMAGE_SOURCE_DIR: sourceDir,
  };

  await check('the migration copies referenced images once and reports problems without names', async () => {
    await withClient(async (client) => {
      await client.query(
        `INSERT INTO customers (name, id_image_path) VALUES ($1, $2), ($3, $4)`,
        ['Synthetic Legacy', `/uploads/${legacyName}`, 'Synthetic Missing', '/uploads/missing-photo.jpg']
      );
      await client.query(
        `INSERT INTO trade_ins (customer_name, device_desc, id_image_path) VALUES ($1, $2, $3), ($4, $5, $6)`,
        [
          'Synthetic Bad',
          'Synthetic device',
          `/uploads/${badName}`,
          'Synthetic Unsafe',
          'Synthetic device',
          '/uploads/../secret.jpg',
        ]
      );
    });
    const first = await runNode('scripts/migrateCustomerIdImages.js', copyEnv);
    const report = counts(first.stdout);
    assert.equal(first.code, 1);
    assert.equal(report.copied, 1);
    assert.equal(report.missing_referenced, 1);
    assert.equal(report.invalid_referenced, 2);
    assert.equal(report.unreferenced_files, 1);
    assert.equal(report.checksum_conflicts, 0);
    assert.equal(copyReportNeedsReview(report), true);
    hidden(first.stdout + first.stderr, privateFragments);
    assert.equal(fs.existsSync(path.join(sourceDir, legacyName)), true);
    assert.equal(fs.existsSync(path.join(sourceDir, orphanName)), true);
    await withClient(async (client) => {
      const { rows } = await client.query(
        `SELECT byte_size, sha256, encode(sha256(image_data), 'hex') AS actual_sha,
                octet_length(image_data)::bigint AS actual_size
           FROM customer_id_images WHERE stored_name = $1`,
        [legacyName]
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].sha256, sha256(jpeg));
      assert.equal(rows[0].actual_sha, sha256(jpeg));
      assert.equal(Number(rows[0].byte_size), jpeg.length);
      assert.equal(Number(rows[0].actual_size), jpeg.length);
    });
    const image = await fetch(`${url}/uploads/${legacyName}`, { headers });
    assert.equal(image.status, 200);
    assert.equal(Buffer.from(await image.arrayBuffer()).equals(jpeg), true);

    const second = await runNode('scripts/migrateCustomerIdImages.js', copyEnv);
    const again = counts(second.stdout);
    assert.equal(second.code, 1);
    assert.equal(again.copied, 0);
    assert.equal(again.already_present, 1);
    assert.equal(again.missing_referenced, 1);
    hidden(second.stdout + second.stderr, privateFragments);

    fs.writeFileSync(path.join(sourceDir, legacyName), otherJpeg);
    const conflict = await runNode('scripts/migrateCustomerIdImages.js', copyEnv);
    const conflictReport = counts(conflict.stdout);
    assert.equal(conflictReport.checksum_conflicts, 1);
    assert.equal(conflictReport.copied, 0);
    await withClient(async (client) => {
      const { rows } = await client.query(
        'SELECT sha256 FROM customer_id_images WHERE stored_name = $1',
        [legacyName]
      );
      assert.equal(rows[0].sha256, sha256(jpeg));
    });
    const preserved = await fetch(`${url}/uploads/${legacyName}`, { headers });
    assert.equal(Buffer.from(await preserved.arrayBuffer()).equals(jpeg), true);
    fs.writeFileSync(path.join(sourceDir, legacyName), jpeg);
  });

  await check('the image backup restores independently of the CSV restore', async () => {
    const backupPath = path.join(os.tmpdir(), `id-image-backup-${crypto.randomBytes(6).toString('hex')}.bin`);
    const backupEnv = {
      ...baseEnv,
      ALLOW_CUSTOMER_ID_IMAGE_BACKUP: 'YES_BACKUP_CUSTOMER_ID_IMAGES_IN_DEVELOPMENT',
      CUSTOMER_ID_IMAGE_BACKUP_PATH: backupPath,
      CUSTOMER_ID_IMAGE_BACKUP_KEY: 'test-only-backup-key',
    };
    const backedUp = await runNode('scripts/backupCustomerIdImages.js', backupEnv);
    assert.equal(backedUp.code, 0);
    assert.match(backedUp.stdout, /backup_written: yes/);
    hidden(backedUp.stdout + backedUp.stderr, privateFragments);
    const sealed = fs.readFileSync(backupPath);
    assert.equal(sealed.includes(Buffer.from(MARKER)), false);
    assert.equal((fs.statSync(backupPath).mode & 0o077) === 0, true);

    const refused = await runNode('scripts/backupCustomerIdImages.js', {
      ...backupEnv,
      CUSTOMER_ID_IMAGE_BACKUP_PATH: path.join(projectRoot, 'public', 'id-backup.bin'),
    });
    assert.notEqual(refused.code, 0);
    assert.equal(fs.existsSync(path.join(projectRoot, 'public', 'id-backup.bin')), false);

    await withClient(async (client) => {
      await client.query('DELETE FROM customer_id_images WHERE stored_name = $1', [legacyName]);
    });
    const gone = await fetch(`${url}/uploads/${legacyName}`, { headers });
    assert.equal(gone.status, 404);
    const restored = await runNode('scripts/restoreCustomerIdImages.js', {
      ...baseEnv,
      ALLOW_CUSTOMER_ID_IMAGE_RESTORE: 'YES_RESTORE_CUSTOMER_ID_IMAGES_IN_DEVELOPMENT',
      CUSTOMER_ID_IMAGE_BACKUP_PATH: backupPath,
      CUSTOMER_ID_IMAGE_BACKUP_KEY: 'test-only-backup-key',
    });
    assert.equal(restored.code, 0);
    const restoredCounts = counts(restored.stdout);
    assert.equal(restoredCounts.inserted >= 1, true);
    hidden(restored.stdout + restored.stderr, privateFragments);
    const back = await fetch(`${url}/uploads/${legacyName}`, { headers });
    assert.equal(back.status, 200);
    assert.equal(Buffer.from(await back.arrayBuffer()).equals(jpeg), true);
    const repeat = await runNode('scripts/restoreCustomerIdImages.js', {
      ...baseEnv,
      ALLOW_CUSTOMER_ID_IMAGE_RESTORE: 'YES_RESTORE_CUSTOMER_ID_IMAGES_IN_DEVELOPMENT',
      CUSTOMER_ID_IMAGE_BACKUP_PATH: backupPath,
      CUSTOMER_ID_IMAGE_BACKUP_KEY: 'test-only-backup-key',
    });
    assert.equal(repeat.code, 0);
    assert.equal(counts(repeat.stdout).inserted, 0);
    assert.equal(counts(repeat.stdout).already_present >= 1, true);
    const wrong = await runNode('scripts/restoreCustomerIdImages.js', {
      ...baseEnv,
      ALLOW_CUSTOMER_ID_IMAGE_RESTORE: 'YES_RESTORE_CUSTOMER_ID_IMAGES_IN_DEVELOPMENT',
      CUSTOMER_ID_IMAGE_BACKUP_PATH: backupPath,
      CUSTOMER_ID_IMAGE_BACKUP_KEY: 'wrong-backup-key!!',
    });
    assert.notEqual(wrong.code, 0);
    fs.rmSync(backupPath, { force: true });
  });
} finally {
  await stopApp(app.child);
  fs.rmSync(uploadDir, { recursive: true, force: true });
  if (sourceDir) fs.rmSync(sourceDir, { recursive: true, force: true });
}

const closed = startApp(closedPort, {
  BASIC_USER: '',
  BASIC_PASS: '',
  STOCKTAKE_TEST_DATABASE: 'secure_uploads_test',
});
await closed.ready;
try {
  await check('missing authentication configuration fails closed without blocking health checks', async () => {
    const health = await fetch(`http://127.0.0.1:${closedPort}/api/health`);
    assert.equal(health.status, 200);
    const dbHealth = await fetch(`http://127.0.0.1:${closedPort}/api/health/db`);
    assert.equal(dbHealth.status, 200);
    const customers = await fetch(`http://127.0.0.1:${closedPort}/api/customers`);
    assert.equal(customers.status, 503);
    const page = await fetch(`http://127.0.0.1:${closedPort}/`);
    assert.equal(page.status, 503);
    const image = await fetch(`http://127.0.0.1:${closedPort}/uploads/legacy-photo.jpg`);
    assert.equal(image.status, 503);
    const text = await image.text();
    hidden(text, privateFragments);
  });
} finally {
  await stopApp(closed.child);
}

console.log(`${passed} ID image storage checks passed`);
