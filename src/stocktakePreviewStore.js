import { createHash } from 'node:crypto';

export function workbookChecksum(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
