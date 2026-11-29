import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { collectWorkspace } from '../integrations/multica/workspace.mjs';
import { createHookHandler, liveStatus, readOfficeSnapshot, verifyIssueAccess } from '../integrations/multica/plugin.mjs';

const uuid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const workspaceId = uuid(1), projectId = uuid(2), assigneeId = uuid(3), agentId = uuid(4);
const parentId = uuid(5), childId = uuid(6), prId = uuid(7), installationId = uuid(8);
const config = { workspaceId, projectIds: [projectId], recovery: [{ projectId, assigneeId, agentId }] };
const now = Date.parse('2026-11-26T18:00:00Z');

function workspace({ active = false, wakeups = [], status = 'in_progress', pullRequest, updatedAt } = {}) {
  const base = { workspace_id: workspaceId, project_id: projectId };
  const parent = { ...base, id: parentId, identifier: 'TEST-1', status: 'in_progress', assignee_id: assigneeId };
  const child = { ...base, id: childId, identifier: 'TEST-2', status, parent_issue_id: parentId, stage: 1, updated_at: updatedAt };
  const scheduled = [];
  const run = async (...args) => {
    switch (args.slice(0, 2).join(' ')) {
      case 'issue list': return { issues: [parent, child], has_more: false };
      case 'issue get': return parent;
      case 'issue runs': return active && args[2] === childId ? [{ agent_id: agentId }] : [];
      case 'issue pull-requests': return { pull_requests: args[2] === childId ? [{
        id: prId, number: 28, state: 'open', snapshot_available: true, checks_total: 3, checks_running: 1, checks_passed: 2, ...pullRequest,
      }] : [] };
      case 'issue wakeup':
        if (args[2] === 'create') {
          scheduled.push(args);
          return {};
        }
        return args[3] === childId ? wakeups : scheduled.map(args => ({ enabled: true, instruction: args.at(-1) }));
      default: throw Error(`Unexpected CLI call: ${args.join(' ')}`);
    }
  };
  return { run, scheduled };
}

test('workflow snapshot shows live CI and a real wakeup, then suppresses sleeping during a run', async () => {
  const wakeups = [{ agent_id: agentId, agent_name: 'Anders', enabled: true, event_types: ['comment.created'] }];
  const { workflow } = await collectWorkspace(config, workspace({ wakeups }).run, { now });
  assert.deepEqual(workflow.checks, [{ id: prId, identifier: 'TEST-2', number: 28, state: 'running', pending: 0, running: 1, failed: 0, passed: 2 }]);
  assert.deepEqual(workflow.waiting, [{ issueId: childId, identifier: 'TEST-2', agentId, agentName: 'Anders', reason: 'Reply' }]);
  const ran = await collectWorkspace(config, workspace({ active: true, wakeups }).run, { now });
  assert.deepEqual(ran.workflow.waiting, []);
});

test('CI keeps a merged result on a finished issue and expires it by merge time', async () => {
  const { run } = workspace({ status: 'done', updatedAt: new Date(now).toISOString(), pullRequest: {
    state: 'merged', merged_at: new Date(now - 1000).toISOString(), snapshot_stale: true, checks_running: 0, checks_passed: 3,
  } });
  const current = await collectWorkspace(config, run, { now });
  assert.deepEqual(current.workflow.checks, [{ id: prId, identifier: 'TEST-2', number: 28, state: 'passed', pending: 0, running: 0, failed: 0, passed: 3 }]);
  const later = await collectWorkspace(config, run, { now: now + 24 * 60 * 60_000 - 500 });
  assert.deepEqual(later.workflow.checks, []);
});

test('only a recovery pass schedules an orphaned parent and it does not duplicate its own timer', async () => {
  const orphan = workspace();
  await collectWorkspace(config, orphan.run, { now });
  assert.equal(orphan.scheduled.length, 0);
  await collectWorkspace(config, orphan.run, { now, recover: true });
  await collectWorkspace(config, orphan.run, { now, recover: true });
  assert.equal(orphan.scheduled.length, 1);
  assert.equal(orphan.scheduled[0][3], parentId);
  const working = workspace({ active: true });
  await collectWorkspace(config, working.run, { now, recover: true });
  assert.equal(working.scheduled.length, 0);
  const delivered = workspace({ status: 'done' });
  await collectWorkspace(config, delivered.run, { now, recover: true });
  assert.equal(delivered.scheduled.length, 1);
});

test('hook verifies raw signed bytes, rejects another workspace and deduplicates scheduled deliveries', async t => {
  const key = 'ab'.repeat(32);
  const calls = [];
  const snapshot = { workers: [{ workerId: 'main', agent: 'omp', multicaAgentName: 'Anders', status: 'thinking',
    orchestration: { provider: 'multica', issueId: childId } }], hosts: [] };
  const server = createServer(createHookHandler({ secret: `whsec_${key}`, workspaceId, installationId,
    refresh: scheduled => calls.push(scheduled), snapshot: async () => snapshot,
    verifyIssue: async message => message.issue_id === childId, now: () => now }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const url = `http://127.0.0.1:${server.address().port}/hooks/multica`;
  const message = { hook_key: 'reconcile', trigger: 'schedule', delivery_id: uuid(9), workspace_id: workspaceId, installation_id: installationId };
  const send = async (body, valid = true, timestamp = String(now / 1000)) => {
    const text = JSON.stringify(body);
    const signature = createHmac('sha256', Buffer.from(key, 'hex')).update(`${timestamp}.${text}`).digest('hex');
    const response = await fetch(url, { method: 'POST', body: valid ? text : text + ' ', headers: {
      'x-multica-timestamp': timestamp, 'x-multica-signature': `v1=${signature}`,
    } });
    await response.text();
    return response.status;
  };
  assert.equal(await send(message, false), 401);
  assert.equal(await send(message, true, String(now / 1000 - 600)), 401);
  assert.equal(await send({ ...message, workspace_id: uuid(11) }), 403);
  assert.equal(await send(message), 200);
  assert.equal(await send(message), 200);
  assert.deepEqual(calls, [true]);
  const ui = { hook_key: 'live_status', trigger: 'ui', invocation_id: uuid(13), issue_id: childId,
    workspace_id: workspaceId, installation_id: installationId, input: { issue_id: childId } };
  const uiText = JSON.stringify(ui);
  const timestamp = String(now / 1000);
  const signature = createHmac('sha256', Buffer.from(key, 'hex')).update(`${timestamp}.${uiText}`).digest('hex');
  const response = await fetch(url, { method: 'POST', body: uiText,
    headers: { 'x-multica-timestamp': timestamp, 'x-multica-signature': `v1=${signature}` } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).workers.map(worker => worker.id), ['main']);
  assert.equal(await send({ ...ui, input: { issue_id: uuid(12) } }), 403);
});

test('live status selects an issue and its native helpers', () => {
  const otherIssue = uuid(12);
  const snapshot = { workers: [
    { workerId: 'main', agent: 'omp', multicaAgentName: 'Anders', status: 'tool_start', lastTs: new Date(now).toISOString(), orchestration: { provider: 'multica', issueId: childId } },
    { workerId: 'helper', parentId: 'main', agent: 'omp', role: 'Researcher', status: 'thinking', lastTs: new Date(now).toISOString() },
    { workerId: 'other', agent: 'omp', status: 'thinking', orchestration: { provider: 'multica', issueId: otherIssue } },
  ], hosts: [{ host: { kind: 'docker-sandbox', id: 'sandbox-a', name: 'Sandbox A' }, online: true,
    resources: { sampledAt: new Date(now).toISOString(), cpuCores: 1, memoryBytes: 10, diskUsedBytes: 20, diskTotalBytes: 100 } }] };
  assert.deepEqual(liveStatus(snapshot, childId).workers.map(worker => worker.id), ['main', 'helper']);
  assert.equal(liveStatus(snapshot, childId).hosts[0].resources.diskTotalBytes, 100);
});

test('issue panel access uses the invocation-scoped Multica callback', async () => {
  let requested;
  const allowed = await verifyIssueAccess({ issue_id: childId, callback_url: 'https://multica.example/v1',
    callback_token: 'scoped-token' }, async (url, options) => {
    requested = { url: String(url), options };
    return { ok: true, body: null };
  });
  assert.equal(allowed, true);
  assert.equal(requested.url, `https://multica.example/v1/issues/${childId}`);
  assert.equal(requested.options.headers.authorization, 'Bearer scoped-token');
  assert.equal(await verifyIssueAccess({ issue_id: childId, callback_url: 'http://multica.example/v1',
    callback_token: 'scoped-token' }, () => { throw Error('Unexpected request'); }), false);
});

test('workspace snapshot can be empty before any sandbox has reported', async () => {
  const result = await readOfficeSnapshot({ producer: { url: 'https://office.example/api/ingest', token: 'a'.repeat(64), sourceId: 'workflow' } },
    async () => ({ status: 202, json: async () => ({ snapshot: { workers: [] } }) }));
  assert.deepEqual(result.hosts, []);
});
