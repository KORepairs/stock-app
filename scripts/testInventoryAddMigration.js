// Disposable local cluster only. Never reads DATABASE_URL from the environment.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import pg from 'pg';
import { BACKUP_CSV_TABLES, RAILWAY_TARGETS } from '../src/inventoryAddMigration.js';

const { Client } = pg;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = String(process.env.PGPORT || '').trim();
const user = process.env.USER || 'postgres';
if (!port || ['5432', '54331', '54332'].includes(port)) {
  throw new Error('Set PGPORT to a disposable local cluster before running this test.');
}

function adminConfig(database) {
  return {
    connectionString: `postgres://${encodeURIComponent(user)}@127.0.0.1:${port}/${database}?sslmode=disable`,
  };
}

function productionEnv(databaseUrl, extra = {}) {
  const production = RAILWAY_TARGETS.production;
  return {
    NODE_ENV: 'production',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_PRODUCTION',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'railway',
    RAILWAY_PROJECT_ID: production.projectId,
    RAILWAY_ENVIRONMENT_ID: production.environmentId,
    RAILWAY_SERVICE_ID: production.serviceId,
    RAILWAY_SERVICE_NAME: production.serviceName,
    INVENTORY_ADD_SUBMISSIONS_RAILWAY_PROJECT: production.projectId,
    INVENTORY_ADD_SUBMISSIONS_RAILWAY_ENVIRONMENT: production.environmentId,
    INVENTORY_ADD_SUBMISSIONS_RAILWAY_SERVICE: production.serviceId,
    INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: '1',
    INVENTORY_ADD_SUBMISSIONS_BACKUP_NOT_BEFORE: '2026-12-17T17:00:00.000Z',
    DATABASE_URL: databaseUrl,
    ...extra,
  };
}

function runMigration(env) {
  return spawnSync(process.execPath, ['scripts/migrateInventoryAddSubmissions.js'], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
}

function zipBuffer(omit) {
  const zip = new AdmZip();
  for (const table of BACKUP_CSV_TABLES) {
    if (table === omit) continue;
    zip.addFile(`${table}.csv`, Buffer.from('id\n1\n'));
  }
  return zip.toBuffer();
}

const admin = new Client(adminConfig('postgres'));
await admin.connect();
const where = await admin.query('SELECT inet_server_addr()::text AS addr');
const addr = String(where.rows[0].addr || '');
if (addr !== '127.0.0.1' && addr !== '127.0.0.1/32') {
  await admin.end();
  throw new Error('Refusing to run migration tests on a non-local server.');
}
const existingRailway = await admin.query(`SELECT 1 FROM pg_database WHERE datname = 'railway'`);
if (existingRailway.rows.length) {
  await admin.end();
  throw new Error('A database named railway is already present. Refusing to continue.');
}

const created = ['inventory_add_mig_dev', 'inventory_add_mig_other'];
try {
  for (const name of created) {
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
  }

  const devUrl = adminConfig('inventory_add_mig_dev').connectionString;
  const dev = runMigration({
    NODE_ENV: 'development',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'inventory_add_mig_dev',
    DATABASE_URL: devUrl,
  });
  assert.equal(dev.status, 0, dev.stderr);
  assert.match(dev.stdout, /created and verified/);
  const devAgain = runMigration({
    NODE_ENV: 'development',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'inventory_add_mig_dev',
    DATABASE_URL: devUrl,
  });
  assert.equal(devAgain.status, 0, devAgain.stderr);
  assert.match(devAgain.stdout, /already present and verified/);

  const namedRailway = runMigration({
    NODE_ENV: 'development',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'railway',
    DATABASE_URL: 'postgres://127.0.0.1:1/railway?sslmode=disable',
  });
  assert.notEqual(namedRailway.status, 0);
  assert.match(namedRailway.stderr, /disposable development database/);

  const workbook = runMigration({
    NODE_ENV: 'development',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'stocktake_workbook_test',
    DATABASE_URL: 'postgres://127.0.0.1:1/stocktake_workbook_test?sslmode=disable',
  });
  assert.notEqual(workbook.status, 0);
  assert.match(workbook.stderr, /disposable development database/);

  const pointedAtProduction = runMigration({
    NODE_ENV: 'development',
    ALLOW_INVENTORY_ADD_SUBMISSIONS: 'YES_CREATE_INVENTORY_ADD_SUBMISSIONS_IN_DEVELOPMENT',
    INVENTORY_ADD_SUBMISSIONS_DATABASE: 'inventory_add_mig_dev',
    RAILWAY_PROJECT_ID: RAILWAY_TARGETS.production.projectId,
    DATABASE_URL: 'postgres://127.0.0.1:1/unused?sslmode=disable',
  });
  assert.notEqual(pointedAtProduction.status, 0);
  assert.match(pointedAtProduction.stderr, /cannot target Stock App production/);

  const wrongService = runMigration(productionEnv('postgres://127.0.0.1:1/railway?sslmode=disable', {
    RAILWAY_SERVICE_ID: 'not-the-stock-app',
  }));
  assert.notEqual(wrongService.status, 0);
  assert.match(wrongService.stderr, /does not match Stock App production/);
  assert.equal(wrongService.stdout.includes('created and verified'), false);

  const otherUrl = adminConfig('inventory_add_mig_other').connectionString;
  const wrongDatabase = runMigration(productionEnv(otherUrl));
  assert.notEqual(wrongDatabase.status, 0);
  assert.match(wrongDatabase.stderr, /does not match the intended database/);
  const other = new Client(adminConfig('inventory_add_mig_other'));
  await other.connect();
  const otherTables = await other.query(
    `SELECT to_regclass('public.inventory_add_submissions') AS name`
  );
  assert.equal(otherTables.rows[0].name, null);
  await other.end();

  await admin.query('CREATE DATABASE railway');
  created.push('railway');
  const localRailway = new Client(adminConfig('railway'));
  await localRailway.connect();
  const localWhere = await localRailway.query('SELECT inet_server_addr()::text AS addr, current_database() AS name');
  assert.equal(localWhere.rows[0].name, 'railway');
  assert.equal(String(localWhere.rows[0].addr), addr);
  await localRailway.query(`
    CREATE TABLE backup_files (
      id SERIAL PRIMARY KEY,
      filename TEXT NOT NULL,
      file_data BYTEA NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  const fresh = await localRailway.query(
    `INSERT INTO backup_files (filename, file_data, created_at)
     VALUES ('stock-app-backup-test.zip', $1, '2026-12-17T17:30:00.000Z')
     RETURNING id`,
    [zipBuffer()]
  );
  const backupId = String(fresh.rows[0].id);
  await localRailway.query(
    `INSERT INTO backup_files (filename, file_data, created_at)
     VALUES ('stock-app-backup-old.zip', $1, '2026-12-01T00:00:00.000Z')`,
    [zipBuffer()]
  );
  await localRailway.query(
    `INSERT INTO backup_files (filename, file_data, created_at)
     VALUES ('stock-app-backup-empty.zip', $1, '2026-12-17T17:40:00.000Z')`,
    [Buffer.alloc(0)]
  );
  await localRailway.query(
    `INSERT INTO backup_files (filename, file_data, created_at)
     VALUES ('stock-app-backup-partial.zip', $1, '2026-12-17T17:45:00.000Z')`,
    [zipBuffer('products')]
  );

  const railwayUrl = adminConfig('railway').connectionString;
  const missingBackup = runMigration(productionEnv(railwayUrl, {
    INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: '999',
  }));
  assert.match(missingBackup.stderr, /backup was not found/);

  const oldBackup = runMigration(productionEnv(railwayUrl, {
    INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: '2',
  }));
  assert.match(oldBackup.stderr, /older than the required backup/);

  const emptyBackup = runMigration(productionEnv(railwayUrl, {
    INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: '3',
  }));
  assert.match(emptyBackup.stderr, /backup is empty/);

  const partialBackup = runMigration(productionEnv(railwayUrl, {
    INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: '4',
  }));
  assert.match(partialBackup.stderr, /missing an expected shop table/);
  const stillAbsent = await localRailway.query(
    `SELECT to_regclass('public.inventory_add_submissions') AS name`
  );
  assert.equal(stillAbsent.rows[0].name, null);

  const createdMigration = runMigration(productionEnv(railwayUrl, {
    INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: backupId,
  }));
  assert.equal(createdMigration.status, 0, createdMigration.stderr);
  assert.match(createdMigration.stdout, /created and verified/);
  assert.equal(createdMigration.stdout.includes('id\n'), false);
  const present = await localRailway.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'inventory_add_submissions'
     ORDER BY column_name`
  );
  assert.deepEqual(
    present.rows.map((row) => row.column_name),
    ['completed_at', 'created_at', 'fingerprint', 'response_body', 'response_status', 'state', 'submission_id']
  );
  const again = runMigration(productionEnv(railwayUrl, {
    INVENTORY_ADD_SUBMISSIONS_BACKUP_ID: backupId,
  }));
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already present and verified/);
  await localRailway.end();
  console.log('inventory add migration tests passed');
} finally {
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = ANY($1::text[]) AND pid <> pg_backend_pid()`,
    [created]
  );
  for (const name of created) {
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  }
  await admin.end();
}
