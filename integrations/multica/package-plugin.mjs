import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';

const [hook, directory] = process.argv.slice(2);
if (!hook || !directory) throw Error('Usage: node package-plugin.mjs HTTPS_HOOK_URL OUTPUT_DIRECTORY');
const target = new URL(hook);
if (target.protocol !== 'https:' || target.pathname !== '/hooks/multica' ||
    target.username || target.password || target.search || target.hash) throw Error('Expected an HTTPS /hooks/multica URL');
const manifest = JSON.parse(readFileSync(new URL('multica.plugin.json', import.meta.url), 'utf8'));
manifest.scopes = manifest.scopes.map(scope => scope.startsWith('net:') ? `net:${target.hostname}` : scope);
for (const contribution of manifest.contributes.hooks) contribution.transport.url = target.href;
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, 'multica.plugin.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
mkdirSync(join(directory, 'ui'), { recursive: true });
copyFileSync(new URL('ui/main.js', import.meta.url), join(directory, 'ui/main.js'));
