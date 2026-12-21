import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { liveStatus } from '../integrations/multica/plugin.mjs';
import activate from '../integrations/omp/agent-office.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'agentoffice-external-'));
const bundle = join(temp, 'server.mjs');
await build({ stdin: { contents: 'export * from "./src/server/http.ts"; export * from "./src/server/state.ts"; export * from "./src/server/external.ts";', resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'error' });
const { startServer, OfficeState, createExternalIngest } = await import(pathToFileURL(bundle));
process.on('exit', () => rmSync(temp, { recursive: true, force: true }));
const token = 'a'.repeat(64), sourceId = 'sandbox-a';
const source = { token, project: 'Teck.Monorepo', host: { kind: 'docker-sandbox', id: sourceId, name: 'teck-orca-a' } };
async function office(t, enabled = true) {
  const config = join(temp, `${crypto.randomUUID()}.json`);
  writeFileSync(config, JSON.stringify({ version: 1, sources: { [sourceId]: source } }));
  const state = new OfficeState();
  const srv = await startServer({ state, port: 0, externalConfig: enabled ? config : undefined });
  t.after(() => srv.close());
  const send = async (data, headers = {}) => {
    const r = await fetch(`${srv.url}/api/ingest`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify({ version: 1, sourceId, ...data }) });
    return { status: r.status, body: await r.text() };
  };
  return { config, state, send, srv };
}
const event = (kind, workerId = 'main', extra = {}) => ({ eventId: crypto.randomUUID(), ts: new Date().toISOString(), agent: 'omp', workerId, kind, ...extra });

test('external ingestion is opt-in, authenticated and rejects browser origins', async t => {
  const off = await office(t, false);
  assert.equal((await off.send({ events: [] })).status, 405);
  const on = await office(t);
  assert.equal((await on.send({ events: [] }, { Authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await on.send({ sourceId: 'unknown', events: [] })).status, 401);
  assert.equal((await on.send({ events: [] }, { Origin: 'https://other.example' })).status, 403);
});

test('OMP helpers reach their signed workspace snapshot with private file counts and explicit endings', async t => {
  const { config, send } = await office(t);
  const workspaceId = crypto.randomUUID(), issueId = crypto.randomUUID();
  const workflow = { ...source, token: 'b'.repeat(64), workspaceId, workflow: true };
  writeFileSync(config, JSON.stringify({ version: 2, sources: {
    [sourceId]: { ...source, workspaceId }, workflow,
    other: { ...workflow, workspaceId: crypto.randomUUID(), token: 'c'.repeat(64) },
  } }));
  async function snapshot(id = 'workflow') {
    const r = await send({ sourceId: id, events: [], wantSnapshot: true },
      { Authorization: 'Bearer ' + (id === 'workflow' ? workflow.token : 'c'.repeat(64)) });
    assert.equal(r.status, 202);
    return JSON.parse(r.body).snapshot;
  }
  const taskId = crypto.randomUUID();
  const old = process.env.MULTICA_TASK_ID;
  process.env.MULTICA_TASK_ID = taskId;
  t.after(() => { if (old === undefined) delete process.env.MULTICA_TASK_ID; else process.env.MULTICA_TASK_ID = old; });
  const events = [];
  function observer(agent) {
    const hooks = new Map();
    const ctx = { agent, sessionManager: { getSessionId: () => agent.id, getBranch: () => [] }, model: { id: 'test-model' } };
    activate({ on: (name, fn) => hooks.set(name, fn) }, {
      reporter: { publish: e => events.push(event(e.kind, e.workerId, e)) },
      readMulticaTask: async () => ({ coordination: { provider: 'multica', role: 'solo', taskId, issueId } }),
      readMulticaIssueStatus: async () => null,
    });
    return (kind, e = {}) => hooks.get(kind)(e, ctx);
  }
  const parent = observer({ kind: 'main', id: 'Main', name: 'Anders' });
  parent('session_start');
  await new Promise(resolve => setImmediate(resolve));
  parent('agent_start');
  const child = observer({ kind: 'sub', id: 'CacheTest-4', parentId: 'Main', name: 'Executor' });
  child('session_start');
  for (const [id, path, failed] of [['1', '/private/src.cs', false], ['2', '/private/src.cs', false], ['3', '/secret', true]]) {
    child('tool_execution_start', { toolName: 'edit', toolCallId: id, args: { input: 'private patch' } });
    child('tool_execution_end', { toolName: 'edit', toolCallId: id, result: { details: { path } }, isError: failed });
  }
  assert.doesNotMatch(JSON.stringify(events), /private|secret/);
  assert.equal((await send({ events: events.splice(0) })).status, 202);
  const live = liveStatus(await snapshot(), issueId);
  assert.equal(live.workers.length, 2);
  const helper = live.workers[1];
  assert.equal(helper.parentId, live.workers[0].id);
  assert.equal(helper.helperId, 'CacheTest-4');
  assert.equal(helper.lastTool, 'edit');
  assert.equal(helper.toolCalls, 3);
  assert.equal(helper.editedFiles, 1);
  assert.ok(Date.parse(helper.startedAt));
  const reply = { role: 'assistant', timestamp: Date.now(), usage: { totalTokens: 127 }, stopReason: 'toolUse' };
  child('message_end', { message: reply });
  child('message_end', { message: reply });
  assert.equal(events.length, 1, 'a repeated model response is not progress');
  const usage = events.shift();
  assert.equal(usage.kind, 'usage');
  usage.ts = new Date(Date.parse(helper.lastTs) + 1).toISOString();
  assert.equal((await send({ events: [usage] })).status, 202);
  const updated = liveStatus(await snapshot(), issueId).workers[1];
  assert.equal(updated.modelReplies, 1);
  assert.equal(updated.tokens, 127);
  assert.equal(updated.lastTs, usage.ts);
  assert.equal(updated.status, helper.status);
  assert.equal((await send({ events: [], heartbeat: [usage.workerId] })).status, 202);
  const quiet = liveStatus(await snapshot(), issueId).workers[1];
  assert.equal(quiet.lastTs, updated.lastTs);
  assert.ok(Date.parse(quiet.reportedAt) >= Date.parse(updated.reportedAt));
  child('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
  child('agent_end');
  assert.equal((await send({ events: events.splice(0) })).status, 202);
  const after = await snapshot();
  assert.equal(liveStatus(after, issueId).workers.length, 1);
  assert.equal(liveStatus(after, issueId).finished[0].outcome, 'completed');
  assert.equal(liveStatus(after, issueId).finished[0].modelReplies, 1);
  assert.deepEqual(liveStatus(after, crypto.randomUUID()).finished, []);
  assert.deepEqual((await snapshot('other')).finishedHelpers, []);
  assert.equal(JSON.parse((await send({ events: [], wantSnapshot: true })).body).snapshot.finishedHelpers, undefined);
  child('agent_start');
  assert.equal((await send({ events: events.splice(0) })).status, 202);
  assert.deepEqual((await snapshot()).finishedHelpers, []);
  const reused = liveStatus(await snapshot(), issueId).workers[1];
  assert.equal(reused.toolCalls, 0);
  assert.equal(reused.editedFiles, 0);
  child('agent_end');
  assert.equal((await send({ events })).status, 202);
  assert.equal(liveStatus(await snapshot(), issueId).finished[0].outcome, 'ended');
});

test('workspace workflow source shows CI and a sleeping desk until the corresponding live run arrives', async t => {
  const { config, send, srv } = await office(t);
  const workspaceId = crypto.randomUUID(), issueId = crypto.randomUUID(), agentId = crypto.randomUUID();
  const workflowToken = 'b'.repeat(64);
  writeFileSync(config, JSON.stringify({ version: 2, sources: {
    [sourceId]: { ...source, workspaceId },
    workflow: { ...source, token: workflowToken, workspaceId, workflow: true },
  } }));
  const checks = [{ id: crypto.randomUUID(), identifier: 'TECCL-11', number: 28, state: 'running', running: 1, pending: 0, passed: 5, failed: 0 }];
  const workflow = { waiting: [{ issueId, identifier: 'TECCL-11', agentId, agentName: 'Anders', reason: 'CI or pull request' }], checks };
  assert.equal((await send({ events: [], workflow })).status, 400);
  const sendWorkflow = data => send({ sourceId: 'workflow', events: [], ...data }, { Authorization: `Bearer ${workflowToken}` });
  assert.equal((await sendWorkflow({ workflow, events: [event('session_start')] })).status, 400);
  assert.equal((await sendWorkflow({ workflow })).status, 202);
  const snapshot = async () => (await fetch(`${srv.url}/api/snapshot`)).json();
  const sleeping = await snapshot();
  assert.deepEqual(sleeping.ciChecks, checks);
  assert.equal(sleeping.workers[0].status, 'idle');
  assert.match(sleeping.workers[0].workerId, /^multica-wait:/);
  assert.match(sleeping.workers[0].summary, /Awaiting Multica wakeup/);
  assert.equal(sleeping.hosts?.length ?? 0, 0);
  assert.equal((await send({ events: [event('session_start', 'actual', {
    multicaAgentName: 'Anders', orchestration: { provider: 'multica', role: 'member', issueId, taskId: crypto.randomUUID(), workflowStatus: 'in_progress' },
  })] })).status, 202);
  assert.deepEqual((await snapshot()).workers.map(w => w.workerId), ['external:sandbox-a:actual']);
  assert.equal((await sendWorkflow({ workflow: { waiting: [], checks: [], stages: [{ issueId, status: 'in_review', name: 'In Review' }] } })).status, 202);
  const active = await snapshot();
  assert.deepEqual(active.ciChecks, []);
  assert.equal(active.workers[0].orchestration.workflowName, 'In Review');
  assert.equal(active.workers[0].status, 'session_start');
  assert.equal((await sendWorkflow({ workflow: { waiting: [], checks: [] } })).status, 202);
  assert.equal((await snapshot()).workers[0].orchestration.workflowStatus, 'in_progress');
});

test('sandbox resources remain visible without a run and stay inside their workspace snapshot', async t => {
  const { config, send } = await office(t);
  const workspaceId = crypto.randomUUID();
  const workflowToken = 'b'.repeat(64);
  writeFileSync(config, JSON.stringify({ version: 2, sources: {
    [sourceId]: { ...source, workspaceId },
    workflow: { ...source, token: workflowToken, workspaceId, workflow: true },
  } }));
  const resources = { sampledAt: new Date().toISOString(), cpuCores: 1.25, cpuLimitCores: 4,
    memoryBytes: 1024, memoryLimitBytes: 4096, diskUsedBytes: 20, diskTotalBytes: 100 };
  assert.equal((await send({ events: [], resources })).status, 202);
  const read = data => send({ sourceId: 'workflow', events: [], ...data }, { Authorization: `Bearer ${workflowToken}` });
  const response = await read({ wantSnapshot: true });
  assert.equal(response.status, 202, response.body);
  const snapshot = JSON.parse(response.body).snapshot;
  assert.equal(snapshot.workers.length, 0);
  assert.deepEqual(snapshot.hosts[0].resources, resources);
  assert.equal(snapshot.hosts[0].workspaceId, workspaceId);
  assert.equal((await read({ resources })).status, 400);
  assert.equal((await send({ events: [], resources: { ...resources, memoryBytes: -1 } })).status, 400);
});

test('OMP workers and helpers are namespaced and sandbox identity is server-owned', async t => {
  const { state, send } = await office(t);
  const response = await send({ events: [event('session_start'), event('subagent_start', 'child', { parentId: 'main', role: 'researcher', project: 'spoof', host: { kind: 'ssh', id: 'other', name: 'other' } })] });
  assert.equal(response.status, 202, response.body);
  const [main, child] = state.snapshot().workers;
  assert.equal(main.agent, 'omp');
  assert.equal(main.project, 'Teck.Monorepo');
  assert.equal(main.host.kind, 'docker-sandbox');
  assert.equal(main.host.id, sourceId);
  assert.notEqual(main.workerId, 'main');
  assert.equal(child.parentId, main.workerId);
  assert.equal(child.role, 'researcher');
});

test('Multica issue stage reaches the worker snapshot without issue content', async t => {
  const {state,send}=await office(t);
  const orchestration={provider:'multica',role:'solo',taskId:'task-1',issueId:'issue-1',workflowStatus:'planning',workflowName:'Planning'};
  const response=await send({events:[event('session_start','main',{orchestration})]});
  assert.equal(response.status,202,response.body);
  assert.deepEqual(state.snapshot().workers[0].orchestration,orchestration);
  const bad=await send({events:[event('plan','main',{orchestration:{...orchestration,workflowName:'Private\ntext'}})]});
  assert.equal(bad.status,400);
});

test('Multica agent name survives ingestion on separate runs and helpers', async t => {
  const {state,send}=await office(t);
  const orchestration=id=>({provider:'multica',role:'solo',taskId:id});
  const events=[event('session_start','one',{orchestration:orchestration('task-one'),multicaAgentName:'Teck Multi'}),
    event('session_start','two',{orchestration:orchestration('task-two'),multicaAgentName:'Teck Multi'}),
    event('subagent_start','helper',{parentId:'one',orchestration:orchestration('task-one'),multicaAgentName:'Teck Multi',role:'Researcher'})];
  const result=await send({events});
  assert.equal(result.status,202,result.body);
  const workers=state.snapshot().workers;
  assert.equal(workers.length,3);
  assert.equal(new Set(workers.map(w=>w.workerId)).size,3);
  assert.ok(workers.every(w=>w.multicaAgentName==='Teck Multi'));
  assert.equal(workers.find(w=>w.parentId)?.role,'Researcher');
});

test('OMP plan review states survive snapshots without changing work activity', async t => {
  const {state,send}=await office(t);
  const orchestration={provider:'multica',role:'solo',taskId:'task-1',issueId:'issue-1'};
  assert.equal((await send({events:[event('session_start','main',{orchestration}),event('thinking','main',{orchestration}),event('plan','main',{orchestration,planReview:'awaiting'})]})).status,202);
  let w=state.snapshot().workers[0];
  assert.equal(w.planReview,'awaiting');
  assert.equal(w.status,'thinking');
  assert.equal((await send({events:[event('plan','main',{orchestration,planReview:'approved'})]})).status,202);
  w=state.snapshot().workers[0];
  assert.equal(w.planReview,'approved');
  assert.equal((await send({events:[event('plan','main',{orchestration,planReview:'auto_approved'})]})).status,202);
  assert.equal(state.snapshot().workers[0].planReview,'auto_approved');
  assert.equal(w.status,'thinking');
  assert.equal((await send({events:[event('plan','main',{planReview:'untrusted'})]})).status,400);
  assert.equal(state.snapshot().workers[0].planReview,'auto_approved');
});

test('plan approval notices outlive agents, require workspace credentials, and clear on status change', async t => {
  const config=join(temp,`${crypto.randomUUID()}.json`);
  writeFileSync(config,JSON.stringify({version:2,sources:{[sourceId]:{token,workspaceId:'workspace-one',host:source.host}}}));
  const state=new OfficeState(),srv=await startServer({state,port:0,externalConfig:config,observerOnly:true});
  t.after(()=>srv.close());
  const post=async (body,authorization=`Bearer ${token}`)=>fetch(`${srv.url}/api/ingest`,{method:'POST',headers:{'content-type':'application/json',authorization},body:JSON.stringify({version:1,sourceId,events:[],...body})});
  const notice={issueId:'issue-one',identifier:'TECK-42'};
  assert.equal((await post({approvalNotices:[notice]},'Bearer wrong')).status,401);
  assert.equal((await post({approvalNotices:[{...notice,identifier:'bad\nline'}]})).status,400);
  assert.equal((await post({approvalNotices:[notice]})).status,202);
  assert.equal((await post({events:[event('session_start','main'),event('session_end','main')]})).status,202);
  let snapshot=await (await fetch(`${srv.url}/api/snapshot`)).json();
  assert.deepEqual(snapshot.approvalNotices,[{...notice,workspaceId:'workspace-one'}]);
  assert.equal(snapshot.workers.length,0);
  assert.equal((await post({approvalNotices:[]})).status,202);
  snapshot=await (await fetch(`${srv.url}/api/snapshot`)).json();
  assert.deepEqual(snapshot.approvalNotices,[]);
});

test('stale approval notices expire when the Multica watcher stops reporting',async t=>{
  const config=join(temp,`${crypto.randomUUID()}.json`);
  writeFileSync(config,JSON.stringify({version:2,sources:{[sourceId]:{token,workspaceId:'workspace-one',host:source.host}}}));
  let now=Date.now(),sweep;
  const state=new OfficeState(),ingest=createExternalIngest(config,state,{now:()=>now,schedule:fn=>{sweep=fn;return {unref(){}};},cancel:()=>{}});
  const server=createServer((req,res)=>{void ingest.handle(req,res);});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{ingest.close();server.close();});
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/ingest`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:JSON.stringify({version:1,sourceId,events:[],approvalNotices:[{issueId:'issue-one',identifier:'TECK-42'}]})});
  assert.equal(response.status,202);
  assert.equal(ingest.approvalNotices().length,1);
  now+=91_000;sweep();
  assert.deepEqual(ingest.approvalNotices(),[]);
});

test('approval changes reach connected viewers without a page refresh',async t=>{
  const config=join(temp,`${crypto.randomUUID()}.json`);
  writeFileSync(config,JSON.stringify({version:2,sources:{[sourceId]:{token,workspaceId:'workspace-one',host:source.host}}}));
  const state=new OfficeState(),srv=await startServer({state,port:0,externalConfig:config,observerOnly:true});
  t.after(()=>srv.close());
  const abort=new AbortController();t.after(()=>abort.abort());
  const stream=await fetch(`${srv.url}/events`,{signal:abort.signal});
  const reader=stream.body.getReader();await reader.read();
  const response=await fetch(`${srv.url}/api/ingest`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:JSON.stringify({version:1,sourceId,events:[],approvalNotices:[{issueId:'issue-one',identifier:'TECK-42'}]})});
  assert.equal(response.status,202);
  let data='';
  for(let i=0;i<4&&!data.includes('event: approvals');i++)data+=new TextDecoder().decode((await reader.read()).value);
  assert.match(data,/event: approvals\ndata: .*TECK-42/);
  await reader.cancel();
});

test('retry delivery and heartbeats never duplicate tool counts or change activity', async t => {
  const { state, send } = await office(t);
  const events = [event('session_start'), event('tool_start', 'main', { tool: 'bash', category: 'bash', summary: 'Executing bash' })];
  assert.equal((await send({ events })).status, 202);
  assert.equal((await send({ events })).status, 202);
  const before = state.snapshot().workers[0];
  assert.equal(before.toolCalls, 1);
  assert.equal((await send({ events: [], heartbeat: ['main'] })).status, 202);
  const after = state.snapshot().workers[0];
  assert.equal(after.toolCalls, 1);
  assert.equal(after.status, before.status);
  assert.equal(after.lastTs, before.lastTs);
});

test('external own-session usage is replay-safe, preserves activity and keeps helpers separate',async t=>{
  const {state,send}=await office(t);
  await send({events:[event('session_start'),event('tool_start','main',{tool:'read',category:'read'}),event('subagent_start','helper',{parentId:'main'})]});
  const usage=event('usage','main',{tokenTotal:20_000_000});
  assert.equal((await send({events:[usage]})).status,202);
  await send({events:[usage,event('usage','main',{tokenTotal:20_000_000}),event('usage','helper',{parentId:'main',tokenTotal:350})]});
  let main=state.snapshot().workers.find(w=>w.workerId.endsWith(':main'));
  assert.equal(main.tokens,20_000_000);assert.equal(main.toolCalls,1);assert.equal(main.status,'tool_start');assert.equal(main.tool,'read');
  assert.equal(state.snapshot().workers.find(w=>w.workerId.endsWith(':helper')).tokens,350);
  await send({events:[event('usage','main',{tokenTotal:19_000_000}),event('usage','main',{tokens:7})]});
  main=state.snapshot().workers.find(w=>w.workerId.endsWith(':main'));assert.equal(main.tokens,20_000_007);
  for(const tokenTotal of [-1,1.5,'123',null,Number.MAX_SAFE_INTEGER+1]){
    assert.equal((await send({events:[event('usage','main',{tokenTotal})]})).status,400);
  }
  assert.equal(state.snapshot().workers.find(w=>w.workerId.endsWith(':main')).tokens,20_000_007);
});

test('malformed batches are rejected atomically; revoked credentials stop working', async t => {
  const { state, send, config } = await office(t);
  assert.equal((await send({ events: [event('session_start'), event('invented')] })).status, 400);
  assert.equal(state.size, 0);
  assert.equal((await send({ events: Array.from({ length: 101 }, () => event('session_start')) })).status, 400);
  assert.equal((await send({ events: [event('session_start', '../bad')] })).status, 400);
  writeFileSync(config, JSON.stringify({ version: 1, sources: {} }));
  assert.equal((await send({ events: [event('session_start')] })).status, 401);
});

test('unknown payload fields never enter the office snapshot', async t => {
  const { state, send } = await office(t);
  const secret = 'sensitive-prompt-and-tool-output';
  assert.equal((await send({ events: [event('session_start', 'main', { prompt: secret, args: { key: secret }, output: secret, cwd: '/private/root' })] })).status, 202);
  assert.ok(!JSON.stringify(state.snapshot()).includes(secret));
  assert.ok(!JSON.stringify(state.snapshot()).includes('/private/root'));
});


test('Orca placement is separate from the server-owned sandbox and preserves bounded lifecycle IDs',async t=>{
  const {state,send}=await office(t);
  const orchestration={role:'coordinator',runId:'run-one',extra:'discard-me'};
  assert.equal((await send({events:[event('session_start','coordinator',{orchestration,placement:'cloud'}),event('subagent_start','helper',{parentId:'coordinator',orchestration,role:'researcher'}),event('session_start','executor',{orchestration:{role:'executor',runId:'run-one',taskId:'task-one',dispatchId:'dispatch-one'},placement:'office'})]})).status,202);
  const [coordinator,helper,executor]=state.snapshot().workers;
  assert.equal(coordinator.placement,'office');assert.equal(coordinator.host.kind,'docker-sandbox');
  assert.equal(helper.placement,'office');assert.equal(helper.parentId,coordinator.workerId);
  assert.equal(executor.placement,'cloud');assert.equal(executor.parentId,undefined);
  assert.equal(executor.orchestration.dispatchId,'dispatch-one');assert.equal(coordinator.orchestration.extra,undefined);
  assert.equal((await send({events:[event('thinking','coordinator',{orchestration:null,placement:'office'})]})).status,202);
  const cleared=state.snapshot().workers.find(w=>w.workerId===coordinator.workerId);
  assert.equal(cleared.orchestration,null);assert.equal(cleared.placement,'cloud');
  assert.equal((await send({events:[event('session_start','invalid',{orchestration:{role:'executor',runId:'run-one'}})]})).status,400);
});


test('late same-room Run binding refreshes idle native descendants and revocation clears them',async t=>{
  const {state,send}=await office(t);
  assert.equal((await send({events:[event('session_start','main',{orchestration:{role:'coordinator'}}),event('subagent_start','child',{parentId:'main'}),event('subagent_start','deep',{parentId:'child'})]})).status,202);
  const childBefore=state.snapshot().workers.find(w=>w.parentId?.endsWith(':main'));
  assert.equal((await send({events:[event('thinking','main',{orchestration:{role:'coordinator',runId:'run-late'}})]})).status,202);
  for(const w of state.snapshot().workers){assert.equal(w.orchestration.runId,'run-late');assert.equal(w.placement,'office');}
  const childAfter=state.snapshot().workers.find(w=>w.workerId===childBefore.workerId);
  assert.equal(childAfter.lastTs,childBefore.lastTs);assert.equal(childAfter.toolCalls,childBefore.toolCalls);
  assert.equal((await send({events:[event('thinking','main',{orchestration:null})]})).status,202);
  for(const w of state.snapshot().workers){assert.equal(w.orchestration,null);assert.equal(w.placement,'cloud');}
  assert.equal((await send({events:[event('thinking','deep',{parentId:'child',orchestration:{role:'coordinator',runId:'stale'}})]})).status,202);
  const deep=state.snapshot().workers.find(w=>w.workerId.endsWith(':deep'));
  assert.equal(deep.orchestration,null);assert.equal(deep.placement,'cloud');
});

test('ending a native root retires every descendant, with cycle-safe cleanup',async t=>{
  const {state,send}=await office(t);
  await send({events:[event('session_start'),event('subagent_start','child',{parentId:'main'}),event('subagent_start','deep',{parentId:'child'})]});
  await send({events:[event('session_end')]});assert.equal(state.size,0);
  assert.ok(state.snapshot().recent.some(e=>e.kind==='subagent_end'&&e.workerId.endsWith(':deep')));
  await send({events:[event('subagent_start','cycle-a',{parentId:'cycle-b'}),event('subagent_start','cycle-b',{parentId:'cycle-a'})]});
  await send({events:[event('session_end','cycle-a')]});assert.equal(state.size,0);
});


test('native plans persist across snapshots and replay without changing worker activity',async t=>{
  const {state,send}=await office(t);
  const plan={goal:{id:'goal-main',objective:'Ship preview',status:'active'},phases:[{name:'Delivery',tasks:[{content:'Verify CNPG',status:'blocked',blocker:'Waiting for restore proof'}]}]};
  await send({events:[event('session_start','main',{orchestration:{role:'coordinator',runId:'run-board'}}),event('tool_start','main',{tool:'read',category:'read'})]});
  const before=state.snapshot().workers[0], update=event('plan','main',{plan});
  assert.equal((await send({events:[update]})).status,202);
  await send({events:[update]});
  let after=state.snapshot().workers[0];
  assert.deepEqual(after.plan,plan);assert.equal(after.status,before.status);assert.equal(after.lastTs,before.lastTs);assert.equal(after.toolCalls,1);
  const childPlan={goal:null,phases:[]};
  await send({events:[event('subagent_start','child',{parentId:'main',plan:childPlan})]});
  assert.deepEqual(state.snapshot().workers.find(w=>w.parentId).plan,childPlan,'plans belong to a session, not its inherited placement');
  assert.equal((await send({events:[event('plan','main',{plan:{...plan,goal:{...plan.goal,status:'invented'}}})]})).status,400);
  assert.deepEqual(state.snapshot().workers[0].plan,plan,'invalid snapshots cannot replace the current plan');
  await send({events:[event('plan','main',{plan:null})]});assert.equal(state.snapshot().workers[0].plan,null);
});

test('plan payloads are capped, redacted and stripped of unrecognized fields',async t=>{
  const {state,send}=await office(t);
  const secret='ghp_'+'z'.repeat(36);
  const plan={goal:{id:'goal-redacted',objective:'Verify '+secret,status:'paused',raw:'PRIVATE'},phases:Array.from({length:14},()=>({name:'Tests',tasks:Array.from({length:10},()=>({content:'Check password=unsafe',status:'pending',raw:'PRIVATE'}))})),transcript:'PRIVATE'};
  assert.equal((await send({events:[event('session_start','main',{plan})]})).status,202);
  const saved=state.snapshot().workers[0].plan;
  assert.ok(saved.truncated);assert.equal(saved.phases.length,12);assert.equal(saved.phases.flatMap(p=>p.tasks).length,60);
  assert.ok(!JSON.stringify(saved).includes(secret));assert.ok(!JSON.stringify(saved).includes('unsafe'));assert.ok(!JSON.stringify(saved).includes('PRIVATE'));
});


test('Unicode goals and blocker notes stay inside the ingestion envelope',async t=>{
  const {state,send}=await office(t);
  // The incoming packet itself must fit; test the shared sanitizer separately
  // through a normal batch with repetitive but valid Unicode titles.
  const plan={goal:{id:'g-unicode',objective:'界'.repeat(240),status:'active'},phases:[{name:'Delivery',tasks:Array.from({length:60},()=>({content:'界'.repeat(100),status:'blocked',blocker:'界'.repeat(100)}))}]};
  assert.equal((await send({events:[event('session_start','unicode',{plan})]})).status,202);
  const saved=state.snapshot().workers[0].plan;assert.ok(saved.truncated);
  assert.ok(Buffer.byteLength(JSON.stringify(saved))<=24*1024);assert.ok(saved.phases[0].tasks.length>0);
});


async function timedOffice(t){
  let clock=Date.now(),sweep;const state=new OfficeState({now:()=>clock});
  const config=join(temp,crypto.randomUUID()+'.json');writeFileSync(config,JSON.stringify({version:1,sources:{[sourceId]:source}}));
  const ingest=createExternalIngest(config,state,{now:()=>clock,schedule:fn=>{sweep=fn;return {unref(){}}},cancel(){}});
  const server=createServer((req,res)=>void ingest.handle(req,res));server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{ingest.close();server.closeAllConnections();server.close()});
  const send=async(events=[],heartbeat=[])=>{const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/ingest',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({version:1,sourceId,events,heartbeat})});assert.equal(r.status,202);return r.json()};
  return {state,send,advance:ms=>{clock+=ms},tick:()=>sweep(),at:()=>new Date(clock).toISOString()};
}

test('warm finished helpers leave after quiet grace despite heartbeats, stay gone and can be reused',async t=>{
  const o=await timedOffice(t),plan={goal:null,phases:[{name:'Helper',tasks:[{content:'Inspect',status:'completed'}]}]};
  await o.send([event('session_start'),event('subagent_start','helper',{parentId:'main',plan}),event('waiting','helper',{parentId:'main'})]);
  o.advance(30000);await o.send([],['main','helper']);o.advance(31000);let r=await o.send([],['main','helper']);
  assert.deepEqual(r.missing,[],'warm helper presence is acknowledged without respawning its seat');
  assert.deepEqual(o.state.snapshot().workers.map(w=>w.workerId.split(':').at(-1)),['main']);
  for(let i=0;i<4;i++){o.advance(15000);r=await o.send([],['main','helper']);assert.deepEqual(r.missing,[]);assert.equal(o.state.snapshot().workers.length,1);}
  await o.send([event('plan','helper',{parentId:'main',ts:o.at(),plan})]);assert.equal(o.state.snapshot().workers.length,1,'metadata does not wake dormant helpers');
  o.advance(1);await o.send([event('thinking','helper',{parentId:'main',ts:o.at()})]);
  const restored=o.state.snapshot().workers.find(w=>w.parentId);assert.ok(restored);assert.equal(restored.status,'thinking');assert.deepEqual(restored.plan,plan);
});

test('helper approval/continuation waits and parents supervising busy descendants do not disappear',async t=>{
  const o=await timedOffice(t),ids=['main','approval','continuation','supervisor','nested'];
  await o.send([event('session_start'),event('subagent_start','approval',{parentId:'main'}),event('waiting','approval',{parentId:'main',summary:'Awaiting approval'}),
    event('subagent_start','continuation',{parentId:'main'}),event('waiting','continuation',{parentId:'main',summary:'Awaiting helper work'}),
    event('subagent_start','supervisor',{parentId:'main'}),event('waiting','supervisor',{parentId:'main'}),
    event('subagent_start','nested',{parentId:'supervisor'}),event('tool_start','nested',{parentId:'supervisor',tool:'read'})]);
  o.advance(30000);await o.send([],ids);o.advance(31000);await o.send([],ids);
  assert.equal(o.state.snapshot().workers.length,5);
  await o.send([event('waiting','nested',{parentId:'supervisor',summary:'Awaiting continuation',ts:o.at()})]);
  o.advance(30000);await o.send([],ids);o.advance(31000);await o.send([],ids);assert.equal(o.state.snapshot().workers.length,5);
});

test('legacy meeting events drain without adding an invisible meeting to the Office',async t=>{
 const {state,send}=await office(t);
 await send({events:[event('session_start','a',{nativeKind:'main'})]});
 const before=state.snapshot().workers[0];
 const result=await send({events:[event('meeting','a',{nativeKind:'main',meeting:{action:'start',id:'old-room',title:'Old room'}})]});
 assert.equal(result.status,202);
 assert.deepEqual(state.snapshot().meetings,[]);
 assert.deepEqual(state.snapshot().workers[0],before);
 assert.equal(state.snapshot().recent.filter(e=>e.kind==='meeting').length,0);
});


test('quiet observer heartbeats keep the source online without inventing worker activity',async t=>{
 const o=await timedOffice(t);await o.send([event('session_start'),event('waiting')]);const before=o.state.snapshot().workers[0];
 for(let i=0;i<4;i++){o.advance(30000);await o.send([],['main']);o.tick();}
 const snap=o.state.snapshot();assert.equal(snap.hosts[0].online,true);assert.equal(snap.workers.length,1);assert.equal(snap.workers[0].status,before.status);assert.equal(snap.workers[0].toolCalls,0);
 assert.equal(snap.recent.filter(e=>e.kind==='host_status').length,1,'no status spam on each heartbeat');
 o.advance(60001);o.tick();let lost=o.state.snapshot();assert.equal(lost.hosts[0].online,false);assert.equal(lost.hosts[0].error,'Observer heartbeat timed out');
 o.tick();assert.equal(o.state.recent().filter(e=>e.kind==='host_status'&&!e.hostStatus.online).length,1);
 await o.send([]);assert.equal(o.state.snapshot().hosts[0].online,true);assert.equal(o.state.snapshot().workers.length,0,'reconnection alone never fabricates an agent');
});
test('ended sessions do not report the observer host offline when its heartbeat stops',async t=>{
 const o=await timedOffice(t);
 await o.send([event('session_start'),event('session_end')]);
 o.advance(60001);o.tick();
 assert.equal(o.state.snapshot().workers.length,0);
 assert.equal(o.state.recent().filter(e=>e.kind==='host_status'&&!e.hostStatus.online).length,0);
});
test('untrusted packets cannot forge host health; snapshots scope observer status to their source',async t=>{
 const {state,send}=await office(t);
 assert.equal((await send({events:[event('host_status','main',{hostStatus:{host:{...source.host,id:'victim'},online:false,status:'offline'}})]})).status,400);
 assert.equal(state.snapshot().hosts,undefined);assert.equal(state.size,0);
 state.connection({kind:'docker-sandbox',id:'other',name:'Other'},false);
 const response=await send({events:[],wantSnapshot:true});const snap=JSON.parse(response.body).snapshot;
 assert.deepEqual(snap.hosts.map(h=>h.host.id),[sourceId]);assert.equal(snap.workers.length,0);assert.equal(state.size,0);
 state.reset();assert.equal(state.snapshot().hosts,undefined);
});
