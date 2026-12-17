// Manual additive migration. Never imported by application startup.
// Creates inventory_add_submissions only. Does not read a local environment file.
//
// Development refuses a database named railway or stocktake_workbook_test
// before connecting, and again after connecting.
//
// Production deployment order, after a separate approval:
// 1. Create a fresh production CSV backup and record its backup_files id
//    and created_at. The backup must be non-empty and contain the seven
//    shop CSV tables.
// 2. Run this script with NODE_ENV=production, the production confirmation,
//    the Stock App Railway project, environment and service, the same three
//    ids confirmed again, INVENTORY_ADD_SUBMISSIONS_DATABASE=railway, and
//    the backup id plus the time that backup must be newer than.
// 3. Confirm the log says the table was created and verified. Run the script
//    once more and confirm it is already present.
// 4. Deploy the new application only after that verification. Startup now
//    requires this table, so a deploy that arrives first will fail closed.
//
// Do not restore a CSV backup over completed submission rows until backup
// and restore include this table. Pending rows are not deleted here.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assessInventoryAddMigration,
  BACKUP_CSV_TABLES,
  submissionSchemaProblems,
} from '../src/inventoryAddMigration.js';
import {
  CREATE_INVENTORY_ADD_SUBMISSIONS_SQL,
  INVENTORY_ADD_SUBMISSIONS_TABLE,
} from '../src/inventoryAddSubmissions.js';

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function columnRows(client) {
  const { rows } = await client.query(
    `
    SELECT column_name, udt_name, is_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = $1
    `,
    [INVENTORY_ADD_SUBMISSIONS_TABLE]
  );
  return rows;
}

async function constraintRows(client) {
  const { rows } = await client.query(
    `
    SELECT c.contype, pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public' AND r.relname = $1
    `,
    [INVENTORY_ADD_SUBMISSIONS_TABLE]
  );
  return rows;
}

async function verifyBackup(client, decision) {
  const { rows } = await client.query(
    `
    SELECT octet_length(file_data) AS size_bytes, created_at, file_data
    FROM backup_files
    WHERE id = $1
    `,
    [decision.backupId]
  );
  const backup = rows[0];
  if (!backup) {
    throw new Error('Refusing to migrate: the production backup was not found.');
  }
  if (Number(backup.size_bytes) <= 0) {
    throw new Error('Refusing to migrate: the production backup is empty.');
  }
  const createdAt = new Date(backup.created_at).getTime();
  if (!Number.isFinite(createdAt) || createdAt < decision.notBefore.getTime()) {
    throw new Error('Refusing to migrate: the production backup is older than the required backup.');
  }
  const { default: AdmZip } = await import('adm-zip');
  const names = new Set(new AdmZip(backup.file_data).getEntries().map((entry) => entry.entryName));
  const missing = BACKUP_CSV_TABLES.some((table) => !names.has(`${table}.csv`));
  if (missing) {
    throw new Error('Refusing to migrate: the production backup is missing an expected shop table.');
  }
}

async function migrate(decision) {
  const { default: pg } = await import('pg');
  const { resolvePgConfig } = await import('../src/pgConfig.js');
  const resolved = resolvePgConfig(process.env);
  if (!resolved.ok) {
    fail('Refusing to migrate: a database configuration is required.');
    return;
  }

  const client = new pg.Client(resolved.config);
  let began = false;
  try {
    await client.connect();
    const identity = await client.query('SELECT current_database() AS name');
    const connected = identity.rows[0] ? String(identity.rows[0].name) : '';
    if (!connected || connected !== decision.databaseName) {
      fail('Refusing to migrate: connected database does not match the intended database.');
      return;
    }
    if (
      decision.mode === 'development'
      && (connected === 'railway' || connected === 'stocktake_workbook_test')
    ) {
      fail('Refusing to migrate: connected database does not match the disposable development database.');
      return;
    }
    if (decision.mode === 'production' && connected !== 'railway') {
      fail('Refusing to migrate: production migration must use the railway database.');
      return;
    }

    if (decision.mode === 'production') await verifyBackup(client, decision);

    await client.query('BEGIN');
    began = true;
    const before = await columnRows(client);
    const already = submissionSchemaProblems(before, await constraintRows(client)).length === 0;
    if (!already) await client.query(CREATE_INVENTORY_ADD_SUBMISSIONS_SQL);
    const problems = submissionSchemaProblems(await columnRows(client), await constraintRows(client));
    if (problems.length) {
      fail('Inventory Add submission table could not be verified.');
      throw new Error('VERIFY_FAILED');
    }
    await client.query('COMMIT');
    began = false;
    console.log(
      already
        ? 'Inventory Add submission table already present and verified.'
        : 'Inventory Add submission table created and verified.'
    );
  } catch (err) {
    if (began) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Keep the original error.
      }
    }
    if (process.exitCode !== 1) {
      const message = err && err.message ? String(err.message) : '';
      fail(
        message.startsWith('Refusing to migrate:')
          ? message
          : 'Inventory Add submission migration failed.'
      );
    }
  } finally {
    try {
      await client.end();
    } catch {
      // Ignore disconnect errors.
    }
  }
}

async function main() {
  const decision = assessInventoryAddMigration(process.env);
  if (!decision.ok) {
    fail(decision.message);
    return;
  }
  await migrate(decision);
}

function isExecutedDirectly() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return fileURLToPath(import.meta.url) === path.resolve(argv1);
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) await main();
