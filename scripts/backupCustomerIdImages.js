// Independent encrypted backup of customer_id_images.
// Not used by the CSV backup or the restore screen. Prints counts only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPrivateOutputPath,
  exportImageRecords,
  openConfirmedClient,
  publicError,
  sealImageBackup,
} from '../src/customerIdImages.js';

const CONFIRMATION_ENV = 'ALLOW_CUSTOMER_ID_IMAGE_BACKUP';
const CONFIRMATIONS = {
  development: 'YES_BACKUP_CUSTOMER_ID_IMAGES_IN_DEVELOPMENT',
  production: 'YES_BACKUP_CUSTOMER_ID_IMAGES_IN_PRODUCTION',
};

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function main() {
  await import('dotenv/config');
  let client = null;
  try {
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const outputPath = assertPrivateOutputPath(process.env.CUSTOMER_ID_IMAGE_BACKUP_PATH, projectRoot);
    client = await openConfirmedClient(process.env, CONFIRMATION_ENV, CONFIRMATIONS);
    const records = await exportImageRecords(client);
    const sealed = sealImageBackup(records, process.env.CUSTOMER_ID_IMAGE_BACKUP_KEY);
    await fs.promises.writeFile(outputPath, sealed, { mode: 0o600, flag: 'wx' });
    const bytes = records.reduce((sum, record) => sum + record.byteSize, 0);
    console.log(`images_exported: ${records.length}`);
    console.log(`bytes_exported: ${bytes}`);
    console.log('backup_written: yes');
  } catch (err) {
    if (process.exitCode !== 1) {
      fail(publicError(err, 'Image backup failed.'));
    }
  } finally {
    if (client) {
      try {
        await client.end();
      } catch {
        // Ignore disconnect errors.
      }
    }
  }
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
