import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import auth from 'basic-auth';
import AdmZip from 'adm-zip';
import {
  IMAGE_MAX_BYTES,
  clientSentIdImagePath,
  detectImageType,
  isZipBuffer,
  registerProtectedUploads,
  resolveInsideDirectory,
  uploadLocations,
} from '../src/uploadSecurity.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexSrc = fs.readFileSync(path.join(projectRoot, 'src/index.js'), 'utf8');
const USER = 'upload-test';
const PASS = 'test-only-password';

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed += 1;
    console.log('ok', name);
  });
}

const jpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x00, 0x00, 0x00, 0x00, 0xff, 0xd9,
]);
const html = Buffer.from('<html><script>alert(1)</script></html>');

function authHeader(user = USER, pass = PASS) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function baseUrl(server) {
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function namesIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir);
}

async function runUnitAndRouteTests() {
  await check('locations keep backup temp files outside uploads and public', () => {
    const locations = uploadLocations(projectRoot);
    assert.equal(path.basename(locations.uploadDir), 'uploads');
    assert.ok(locations.tempDir.includes(`${path.sep}tmp${path.sep}backup-uploads`));
    assert.equal(locations.tempDir.startsWith(`${locations.uploadDir}${path.sep}`), false);
    assert.equal(locations.tempDir.startsWith(path.join(projectRoot, 'public')), false);
  });

  await check('image and zip detection uses file contents', () => {
    assert.equal(detectImageType(jpeg), 'jpeg');
    assert.equal(detectImageType(html), null);
    assert.equal(isZipBuffer(Buffer.from([0x50, 0x4b, 0x03, 0x04])), true);
    assert.equal(isZipBuffer(jpeg), false);
  });

  await check('path resolution stays inside the upload directory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-root-'));
    assert.ok(resolveInsideDirectory(root, '1700000000000-Existing_Photo.jpg'));
    assert.equal(resolveInsideDirectory(root, '../package.json'), null);
    assert.equal(resolveInsideDirectory(root, '..'), null);
    assert.equal(resolveInsideDirectory(root, 'a/b.jpg'), null);
    assert.equal(resolveInsideDirectory(root, 'a\\b.jpg'), null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  await check('customer bodies cannot carry an ID image path', () => {
    assert.equal(clientSentIdImagePath({ name: 'A' }), false);
    assert.equal(clientSentIdImagePath({ id_image_path: null }), false);
    assert.equal(clientSentIdImagePath({ id_image_path: '' }), false);
    assert.equal(clientSentIdImagePath({ id_image_path: '/uploads/secret.jpg' }), true);
    assert.equal(clientSentIdImagePath({ id_image_path: '../../.env' }), true);
  });

  await check('the server no longer publishes the upload directory', () => {
    assert.doesNotMatch(indexSrc, /express\.static\(uploadDir\)/);
    assert.match(indexSrc, /registerProtectedUploads\(app/);
    assert.match(indexSrc, /createBackupUpload\(tempDir\)/);
    assert.match(indexSrc, /clientSentIdImagePath\(req\.body\)/);
    assert.doesNotMatch(indexSrc, /Date\.now\(\) \+ '-' \+ safeName/);
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-http-'));
  const existingName = '1700000000000-Existing_Photo.jpg';
  fs.writeFileSync(path.join(dir, existingName), jpeg);
  fs.writeFileSync(path.join(dir, 'notes.html'), html);
  const previousUser = process.env.BASIC_USER;
  const previousPass = process.env.BASIC_PASS;
  process.env.BASIC_USER = USER;
  process.env.BASIC_PASS = PASS;
  const app = express();
  registerProtectedUploads(app, { uploadDir: dir, parseAuth: auth });
  const server = await listen(app);
  const url = baseUrl(server);

  try {
    await check('unauthenticated upload requests are rejected', async () => {
      const response = await fetch(`${url}/uploads/${existingName}`);
      assert.equal(response.status, 401);
      assert.equal(await response.text(), 'Authentication required');
    });

    await check('authenticated requests retrieve an existing image path', async () => {
      const response = await fetch(`${url}/uploads/${existingName}`, {
        headers: { Authorization: authHeader() },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'image/jpeg');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('content-disposition'), 'inline');
      const body = Buffer.from(await response.arrayBuffer());
      assert.equal(body.equals(jpeg), true);
    });

    await check('non-image content is not served as an executable page', async () => {
      const response = await fetch(`${url}/uploads/notes.html`, {
        headers: { Authorization: authHeader() },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/octet-stream');
      assert.equal(response.headers.get('content-disposition'), 'attachment');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    });

    await check('directory traversal in the URL is rejected', async () => {
      const encoded = await fetch(`${url}/uploads/${encodeURIComponent('../package.json')}`, {
        headers: { Authorization: authHeader() },
      });
      assert.ok(encoded.status === 400 || encoded.status === 404);
      const dotted = await fetch(`${url}/uploads/..`, {
        headers: { Authorization: authHeader() },
      });
      assert.ok(dotted.status === 400 || dotted.status === 404);
      assert.equal(fs.existsSync(path.join(projectRoot, 'package.json')), true);
    });
  } finally {
    await close(server);
    if (previousUser === undefined) delete process.env.BASIC_USER;
    else process.env.BASIC_USER = previousUser;
    if (previousPass === undefined) delete process.env.BASIC_PASS;
    else process.env.BASIC_PASS = previousPass;
    fs.rmSync(dir, { recursive: true, force: true });
  }

  await check('missing authentication configuration fails closed', async () => {
    const closedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-closed-'));
    fs.writeFileSync(path.join(closedDir, existingName), jpeg);
    const savedUser = process.env.BASIC_USER;
    const savedPass = process.env.BASIC_PASS;
    delete process.env.BASIC_USER;
    delete process.env.BASIC_PASS;
    const closedApp = express();
    registerProtectedUploads(closedApp, { uploadDir: closedDir, parseAuth: auth });
    const closedServer = await listen(closedApp);
    try {
      const response = await fetch(`${baseUrl(closedServer)}/uploads/${existingName}`);
      assert.equal(response.status, 503);
      const text = await response.text();
      assert.match(text, /authentication is not configured/);
      assert.doesNotMatch(text, /Existing_Photo/);
    } finally {
      await close(closedServer);
      if (savedUser === undefined) delete process.env.BASIC_USER;
      else process.env.BASIC_USER = savedUser;
      if (savedPass === undefined) delete process.env.BASIC_PASS;
      else process.env.BASIC_PASS = savedPass;
      fs.rmSync(closedDir, { recursive: true, force: true });
    }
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
      if (output.includes('Refusing to start') || output.includes('schema')) {
        if (output.includes('Refusing to start') || /relation .* does not exist/i.test(output)) {
          clearTimeout(timer);
          child.kill();
          reject(new Error('server refused to start'));
        }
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

async function runServerTests() {
  if (!process.env.DATABASE_URL && !process.env.PGHOST) {
    throw new Error('A development database configuration is required for the upload server tests.');
  }
  const port = 4127;
  const closedPort = 4128;
  const uploadDir = path.join(projectRoot, 'uploads');
  const tempDir = path.join(projectRoot, 'tmp', 'backup-uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const before = new Set(namesIn(uploadDir));
  const app = startApp(port, {
    BASIC_USER: USER,
    BASIC_PASS: PASS,
    STOCKTAKE_TEST_DATABASE: 'secure_uploads_test',
  });
  await app.ready;
  const url = `http://127.0.0.1:${port}`;
  const headers = { Authorization: authHeader() };

  try {
    await check('failed trade-in submissions leave no uploaded file', async () => {
      const form = new FormData();
      form.append('id_image', new Blob([jpeg], { type: 'image/jpeg' }), 'customer-id.jpg');
      form.append('customer_name', 'Synthetic Customer');
      const response = await fetch(`${url}/api/tradein`, { method: 'POST', headers, body: form });
      assert.equal(response.status, 400);
      const created = namesIn(uploadDir).filter((name) => !before.has(name));
      assert.deepEqual(created, []);
    });

    await check('disguised and escaped filenames are rejected or contained', async () => {
      const disguised = new FormData();
      disguised.append('id_image', new Blob([html], { type: 'image/jpeg' }), 'photo.jpg');
      disguised.append('customer_name', 'Synthetic Customer');
      disguised.append('device_desc', 'Synthetic device');
      const rejected = await fetch(`${url}/api/tradein`, { method: 'POST', headers, body: disguised });
      assert.equal(rejected.status, 400);
      assert.equal(fs.existsSync(path.join(projectRoot, 'photo.jpg')), false);

      const hostile = new FormData();
      hostile.append('id_image', new Blob([jpeg], { type: 'image/jpeg' }), '../../outside.jpg');
      hostile.append('customer_name', 'Synthetic Customer');
      hostile.append('device_desc', 'Synthetic device');
      const accepted = await fetch(`${url}/api/tradein`, { method: 'POST', headers, body: hostile });
      assert.equal(accepted.status, 201);
      const body = await accepted.json();
      assert.match(body.id_image_path, /^\/uploads\/[a-f0-9]{32}\.jpg$/);
      assert.equal(fs.existsSync(path.join(projectRoot, 'outside.jpg')), false);
      assert.equal(fs.existsSync(path.join(projectRoot, 'uploads', path.basename(body.id_image_path))), false);
      assert.equal(namesIn(uploadDir).some((name) => name.endsWith('.part')), false);
      const image = await fetch(`${url}${body.id_image_path}`, { headers });
      assert.equal(image.status, 200);
      assert.equal(image.headers.get('content-type'), 'image/jpeg');
      const anonymous = await fetch(`${url}${body.id_image_path}`);
      assert.equal(anonymous.status, 401);
      fs.writeFileSync('/tmp/secure-upload-browser.json', JSON.stringify({
        origin: url,
        imagePath: body.id_image_path,
        user: USER,
      }));
      fs.chmodSync('/tmp/secure-upload-browser.json', 0o600);
    });

    await check('oversized ID images are rejected', async () => {
      const oversized = Buffer.concat([
        jpeg.subarray(0, 12),
        Buffer.alloc(IMAGE_MAX_BYTES, 0),
      ]);
      const form = new FormData();
      form.append('id_image', new Blob([oversized], { type: 'image/jpeg' }), 'large.jpg');
      form.append('customer_name', 'Synthetic Customer');
      form.append('device_desc', 'Synthetic device');
      const response = await fetch(`${url}/api/tradein`, { method: 'POST', headers, body: form });
      assert.equal(response.status, 413);
      const created = namesIn(uploadDir).filter((name) => name.endsWith('.part') || name.includes('large'));
      assert.deepEqual(created, []);
    });

    await check('customer endpoints reject a supplied ID image path', async () => {
      const created = await fetch(`${url}/api/customers`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Synthetic Customer',
          id_image_path: '/uploads/not-allowed.jpg',
        }),
      });
      assert.equal(created.status, 400);
      const plain = await fetch(`${url}/api/customers`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Synthetic Customer' }),
      });
      assert.equal(plain.status, 201);
      const customer = await plain.json();
      assert.equal(customer.id_image_path, null);
      const updated = await fetch(`${url}/api/customers/${customer.id}`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id_image_path: '../../.env' }),
      });
      assert.equal(updated.status, 400);
    });

    await check('backup preview and rejected restore leave no temp files', async () => {
      const zip = new AdmZip();
      zip.addFile('products.csv', Buffer.from('sku,name\n'));
      const bytes = zip.toBuffer();
      const preview = new FormData();
      preview.append('backup_zip', new Blob([bytes], { type: 'application/zip' }), 'backup.zip');
      const previewResponse = await fetch(`${url}/api/backup/preview`, {
        method: 'POST',
        headers,
        body: preview,
      });
      assert.equal(previewResponse.status, 200);
      assert.deepEqual(namesIn(tempDir), []);
      assert.equal(namesIn(uploadDir).some((name) => name.endsWith('.zip')), false);

      const fake = new FormData();
      fake.append('backup_zip', new Blob([html], { type: 'application/zip' }), 'not-a-zip.zip');
      const fakeResponse = await fetch(`${url}/api/backup/preview`, {
        method: 'POST',
        headers,
        body: fake,
      });
      assert.equal(fakeResponse.status, 400);
      assert.deepEqual(namesIn(tempDir), []);

      const marker = await fetch(`${url}/api/customers`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Restore Marker' }),
      });
      assert.equal(marker.status, 201);
      const restore = new FormData();
      restore.append('backup_zip', new Blob([bytes], { type: 'application/zip' }), 'backup.zip');
      restore.append('confirm', 'no');
      const restoreResponse = await fetch(`${url}/api/backup/restore`, {
        method: 'POST',
        headers,
        body: restore,
      });
      assert.equal(restoreResponse.status, 400);
      assert.deepEqual(namesIn(tempDir), []);
      const stillThere = await fetch(`${url}/api/customers`, { headers });
      const customers = await stillThere.json();
      assert.equal(customers.some((row) => row.name === 'Restore Marker'), true);
    });

    await check('authenticated backup creation and download still work', async () => {
      const created = await fetch(`${url}/api/backup/run`, { method: 'POST', headers });
      assert.equal(created.status, 200);
      const createdBody = await created.json();
      assert.equal(createdBody.ok, true);
      assert.match(createdBody.backup.filename, /^stock-app-backup-.*\.zip$/);
      const downloaded = await fetch(`${url}/api/backup/latest`, { headers });
      assert.equal(downloaded.status, 200);
      const archive = Buffer.from(await downloaded.arrayBuffer());
      assert.equal(isZipBuffer(archive), true);
      const anonymous = await fetch(`${url}/api/backup/latest`);
      assert.equal(anonymous.status, 401);
      const fresh = await fetch(`${url}/api/backup/download`, { headers });
      assert.equal(fresh.status, 200);
      assert.equal(isZipBuffer(Buffer.from(await fresh.arrayBuffer())), true);
    });
  } finally {
    await stopApp(app.child);
  }

  const closed = startApp(closedPort, {
    BASIC_USER: '',
    BASIC_PASS: '',
    STOCKTAKE_TEST_DATABASE: 'secure_uploads_test',
  });
  await closed.ready;
  try {
    await check('the running server fails closed when credentials are missing', async () => {
      const info = JSON.parse(fs.readFileSync('/tmp/secure-upload-browser.json', 'utf8'));
      const response = await fetch(`http://127.0.0.1:${closedPort}${info.imagePath}`);
      assert.equal(response.status, 503);
    });
  } finally {
    await stopApp(closed.child);
    fs.rmSync('/tmp/secure-upload-browser.json', { force: true });
  }
}

await runUnitAndRouteTests();
await runServerTests();
console.log(`${passed} upload security checks passed`);
