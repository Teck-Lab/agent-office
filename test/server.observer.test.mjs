import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root=fileURLToPath(new URL('..',import.meta.url));
const dir=mkdtempSync(join(tmpdir(),'office-observer-'));
const bundle=join(dir,'server.mjs');
await build({stdin:{contents:'export * from "./src/server/http.ts";export * from "./src/server/state.ts";',resolveDir:root,loader:'ts'},bundle:true,platform:'node',format:'esm',outfile:bundle,logLevel:'error'});
const {startServer,OfficeState}=await import(pathToFileURL(bundle));

test('workspace-scoped producers share peers across hosts and observer mode has no controls', async t=>{
  const config=join(dir,'sources.json');
  const sources={
    leader:{token:'a'.repeat(64),workspaceId:'workspace-one',host:{kind:'local',id:'local',name:'Workstation'}},
    member:{token:'b'.repeat(64),workspaceId:'workspace-one',host:{kind:'ssh',id:'ssh:agent@box',name:'Server'}},
    other:{token:'c'.repeat(64),workspaceId:'workspace-two',host:{kind:'local',id:'other-host',name:'Other'}},
  };
  writeFileSync(config,JSON.stringify({version:2,sources}));
  const state=new OfficeState(),server=await startServer({state,host:'0.0.0.0',port:0,portFallback:0,externalConfig:config,observerOnly:true});
  t.after(async()=>{await server.close();rmSync(dir,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${server.port}`;
  async function post(sourceId,workerId,role,issueId='issue-one',wantSnapshot=false){
    const source=sources[sourceId];
    const response=await fetch(base+'/api/ingest',{method:'POST',headers:{'content-type':'application/json',Authorization:'Bearer '+source.token},body:JSON.stringify({version:1,sourceId,wantSnapshot,events:[{eventId:crypto.randomUUID(),ts:new Date().toISOString(),agent:'omp',workerId,kind:'session_start',project:'Example',nativeKind:'main',orchestration:{provider:'multica',role,taskId:workerId,teamId:'squad-one',issueId,runId:'squad-one:'+issueId,...(role==='member'?{dispatchId:workerId}:{})}}]})});
    assert.equal(response.status,202);
    return response.json();
  }
  await post('leader','lead','leader');
  await post('member','worker','member');
  await post('other','unrelated','solo');
  const snapshot=await post('member','worker','member','issue-one',true);
  assert.deepEqual(snapshot.snapshot.workers.map(w=>w.workerId).sort(),['external:leader:lead','external:member:worker']);
  const lead=snapshot.snapshot.workers.find(w=>w.workerId.endsWith(':lead'));
  const worker=snapshot.snapshot.workers.find(w=>w.workerId.endsWith(':worker'));
  assert.equal(lead.placement,'office');assert.equal(worker.placement,'cloud');
  assert.equal(worker.host.id,'ssh:agent@box');
  assert.equal((await fetch(base+'/api/control')).status,404);
  assert.equal((await fetch(base+'/unlock')).status,404);
  assert.equal((await fetch(base+'/api/hook/test',{method:'POST'})).status,405);
  assert.equal((await fetch(base+'/api/snapshot')).status,200);
});
