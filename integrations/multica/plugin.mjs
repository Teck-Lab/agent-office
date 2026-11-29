import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectWorkspace, multicaCli } from './workspace.mjs';

const signatureWindow = 5 * 60_000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const events = new Set(['issue.created', 'issue.updated', 'issue.status_changed', 'task.started', 'task.completed', 'task.failed']);

export function loadConfig(path) {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (!uuid.test(config.workspaceId) || !Array.isArray(config.projectIds) || !config.projectIds.length ||
      !config.projectIds.every(id => uuid.test(id))) throw Error('Set a workspace ID and the project IDs to observe');
  if (config.recovery !== undefined && (!Array.isArray(config.recovery) || config.recovery.some(row =>
    !config.projectIds.includes(row.projectId) || !uuid.test(row.assigneeId) || !uuid.test(row.agentId)))) throw Error('Invalid recovery target');
  const producer = JSON.parse(readFileSync(config.producerConfig, 'utf8'));
  const url = new URL(producer.url);
  if (producer.version !== 1 || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(producer.sourceId) ||
      !/^[0-9a-f]{64}$/.test(producer.token) || url.pathname !== '/api/ingest' || url.username || url.password ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw Error('Invalid Office producer configuration');
  }
  return { ...config, producer };
}

export function liveStatus(snapshot, issueId) {
  const workers = Array.isArray(snapshot?.workers) ? snapshot.workers : [];
  const selected = new Set(workers.filter(worker => worker.orchestration?.provider === 'multica' &&
    (!issueId || worker.orchestration.issueId === issueId) && !worker.workerId?.startsWith('multica-wait:'))
    .map(worker => worker.workerId));
  for (let changed = true; changed;) {
    changed = false;
    for (const worker of workers) if (worker.parentId && selected.has(worker.parentId) && !selected.has(worker.workerId)) {
      selected.add(worker.workerId);
      changed = true;
    }
  }
  return {
    workers: workers.filter(worker => selected.has(worker.workerId)).map(worker => ({
      id: worker.workerId, parentId: worker.parentId, agent: worker.multicaAgentName ?? worker.agent,
      role: worker.role, model: worker.model, status: worker.status, summary: worker.summary,
      issueId: worker.orchestration?.issueId, hostId: worker.host?.id, lastTs: worker.lastTs,
    })),
    hosts: (snapshot.hosts ?? []).filter(row => row.host?.kind === 'docker-sandbox').map(row => ({
      id: row.host.id, name: row.host.name, online: row.online, resources: row.resources,
    })),
  };
}

export async function verifyIssueAccess(message, send = fetch) {
  if (!uuid.test(message.issue_id) || typeof message.callback_url !== 'string' ||
      typeof message.callback_token !== 'string') return false;
  let url;
  try {
    const base = new URL(message.callback_url);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) return false;
    url = new URL(`issues/${encodeURIComponent(message.issue_id)}`, `${base.href.replace(/\/$/, '')}/`);
  } catch { return false; }
  const response = await send(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${message.callback_token}` } });
  await response.body?.cancel();
  return response.ok;
}

export function createHookHandler({ secret, workspaceId, installationId, refresh, snapshot,
  verifyIssue = verifyIssueAccess, now = Date.now }) {
  if (!/^whsec_[0-9a-f]{64}$/i.test(secret)) throw Error('Set the Multica installation signing secret');
  if (!uuid.test(installationId)) throw Error('Set the Multica plugin installation ID');
  const key = Buffer.from(secret.slice(6), 'hex');
  const seen = new Map();
  return async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/hooks/multica') return res.writeHead(404).end();
    const timestamp = req.headers['x-multica-timestamp'];
    const signature = req.headers['x-multica-signature'];
    const time = now();
    if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) || Math.abs(time - Number(timestamp) * 1000) > signatureWindow ||
        typeof signature !== 'string' || !/^v1=[a-f0-9]{64}$/.test(signature)) return res.writeHead(401).end();
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 256 * 1024) return res.writeHead(413, { connection: 'close' }).end();
        chunks.push(chunk);
      }
    } catch { return res.writeHead(400).end(); }
    const raw = Buffer.concat(chunks);
    const expected = createHmac('sha256', key).update(timestamp).update('.').update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'))) return res.writeHead(401).end();
    let message;
    try { message = JSON.parse(raw.toString('utf8')); } catch { return res.writeHead(400).end(); }
    if (message?.workspace_id !== workspaceId || message.installation_id !== installationId) return res.writeHead(403).end();
    const scheduled = message.hook_key === 'reconcile' && message.trigger === 'schedule';
    const event = message.hook_key === 'activity' && message.trigger === 'event' && events.has(message.event_type);
    const ui = message.hook_key === 'live_status' && message.trigger === 'ui';
    if (!scheduled && !event && !ui) return res.writeHead(400).end();
    const delivery = scheduled ? message.delivery_id : message.invocation_id;
    if (!uuid.test(delivery)) return res.writeHead(400).end();
    if (ui) {
      const issueId = message.input?.issue_id ?? message.issue_id;
      if (issueId !== undefined && !uuid.test(issueId)) return res.writeHead(400).end();
      if (message.issue_id && issueId !== message.issue_id) return res.writeHead(403).end();
      if (!snapshot) return res.writeHead(503).end();
      try {
        if (issueId && !await verifyIssue({ ...message, issue_id: issueId })) return res.writeHead(403).end();
        const result = liveStatus(await snapshot(), issueId);
        return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(result));
      } catch { return res.writeHead(503).end(); }
    }
    for (const [id, until] of seen) if (until <= time) seen.delete(id);
    if (!seen.has(delivery)) {
      if (seen.size >= 8192) return res.writeHead(503).end();
      refresh(scheduled);
      seen.set(delivery, time + 2 * signatureWindow);
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"received":true}');
  };
}

export async function publish(config, data, send = fetch) {
  const { url, token, sourceId } = config.producer;
  const res = await send(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ version: 1, sourceId, events: [], ...data }) });
  if (!res.ok) throw Error(`Office rejected workflow snapshot (${res.status})`);
}

export async function readOfficeSnapshot(config, send = fetch) {
  const { url, token, sourceId } = config.producer;
  const res = await send(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ version: 1, sourceId, events: [], wantSnapshot: true }) });
  if (res.status !== 202) throw Error(`Office rejected snapshot (${res.status})`);
  const data = await res.json();
  if (!data?.snapshot || !Array.isArray(data.snapshot.workers) ||
      (data.snapshot.hosts !== undefined && !Array.isArray(data.snapshot.hosts))) throw Error('Invalid Office snapshot');
  return { ...data.snapshot, hosts: data.snapshot.hosts ?? [] };
}

async function main() {
  const config = loadConfig(process.env.MULTICA_OFFICE_CONFIG);
  const run = multicaCli(config.workspaceId, config.profile);
  let busy = false;
  let pending = false;
  let recover = false;
  let timer;
  let closed = false;
  function refresh(scheduled = false) {
    pending = true;
    recover ||= scheduled;
    if (!busy && !timer && !closed) timer = setTimeout(flush, 1000);
  }
  async function flush() {
    timer = undefined;
    pending = false;
    busy = true;
    const reconcile = recover;
    recover = false;
    try { await publish(config, await collectWorkspace(config, run, { recover: reconcile })); }
    catch { process.stderr.write('Multica Office workspace refresh failed\n'); }
    finally {
      busy = false;
      if (pending) refresh();
    }
  }
  const secret = process.env.MULTICA_SIGNING_SECRET;
  const handler = secret ? createHookHandler({ secret, workspaceId: config.workspaceId, installationId: config.installationId,
    refresh, snapshot: () => readOfficeSnapshot(config) }) : null;
  if (!handler && config.recovery?.length) throw Error('Recovery needs a signed Multica schedule hook');
  const interval = setInterval(refresh, 30_000);
  const server = handler && createServer(handler);
  if (server) server.listen(config.port ?? 8787, config.host ?? '127.0.0.1');
  refresh();
  function close() {
    closed = true;
    clearInterval(interval);
    clearTimeout(timer);
    if (server) server.close();
  }
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
