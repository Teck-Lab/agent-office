import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Generate a matching server/source pair without putting the bearer token on
// the command line or in the terminal output.
const [workspaceId, sourceId, hostId, officeUrl, directory, mode] = process.argv.slice(2);
const ID = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9:@/_.-]{0,199}$/;
if (!ID.test(workspaceId ?? '') || !ID.test(sourceId ?? '') || !HOST.test(hostId ?? '') || !directory) {
  throw Error('Usage: node scripts/create-observer-config.mjs WORKSPACE_ID SOURCE_ID HOST_ID OFFICE_INGEST_URL OUTPUT_DIR [--workflow]');
}
if (mode !== undefined && mode !== '--workflow') throw Error('Expected --workflow');
const url = new URL(officeUrl);
if (url.pathname !== '/api/ingest' || !['http:', 'https:'].includes(url.protocol)) throw Error('Expected an Office ingest URL');
const token = randomBytes(32).toString('hex');
const output = resolve(directory);
mkdirSync(output, { recursive: true });
const write = (name, value) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
write('ingest.json', { version: 2, sources: {
  [sourceId]: { token, workspaceId, host: { kind: mode === '--workflow' ? 'local' : 'docker-sandbox', id: hostId, name: hostId },
    ...(mode === '--workflow' ? { workflow: true } : {}) },
} });
write('producer.json', { version: 1, sourceId, url: officeUrl, token });
process.stdout.write(`Created ${join(output, 'ingest.json')} and ${join(output, 'producer.json')}\n`);
