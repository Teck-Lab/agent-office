import test from 'node:test';
import assert from 'node:assert/strict';
import {listPlanApprovals,publishApprovals} from '../integrations/multica/approval-watch.mjs';

test('approval watcher reads only plan approval fields and paginates',async()=>{
  const calls=[];
  const list=await listPlanApprovals(async args=>{
    calls.push(args);
    if(calls.length===1)return JSON.stringify({issues:Array.from({length:100},(_,i)=>({id:`issue-${i}`,identifier:`TECK-${i}`,status:'plan_approval'})),has_more:true});
    return JSON.stringify({issues:[{id:'issue-100',identifier:'TECK-100',status:'plan_approval'}],has_more:false});
  });
  assert.equal(list.length,101);
  assert.deepEqual(calls[0].slice(0,8),['issue','list','--status','plan_approval','--output','json','--fields','id,identifier,status']);
  assert.equal(calls[1].at(-1),'100');
});

test('approval watcher sends only issue identifiers through producer authentication',async()=>{
  const config={version:1,sourceId:'sandbox-a',url:'http://127.0.0.1:4747/api/ingest',token:'a'.repeat(64)};
  const notices=[{issueId:'issue-one',identifier:'TECK-42'}];
  let request;
  await publishApprovals(config,notices,async (_url,options)=>{request=options;return {ok:true};});
  assert.deepEqual(JSON.parse(request.body),{version:1,sourceId:'sandbox-a',events:[],approvalNotices:notices});
  assert.equal(request.headers.authorization,`Bearer ${config.token}`);
});
