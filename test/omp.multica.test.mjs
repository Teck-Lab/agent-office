import test from 'node:test';
import assert from 'node:assert/strict';
import activate from '../integrations/omp/agent-office.mjs';
import { coordinationFromTask, readMulticaTask, readMulticaIssueStatus } from '../integrations/omp/lib/multica-task.mjs';

const task = (id, extra={}) => ({id,issue_id:'issue-1',...extra});

test('Multica run role comes from this task, not agent squad membership or host', () => {
  assert.equal(coordinationFromTask(task('solo', {agent_id:'squad-member'})).role,'solo');
  assert.equal(coordinationFromTask(task('leader', {is_leader_task:true,squad_id:'squad-1'})).role,'leader');
  assert.deepEqual(coordinationFromTask(task('worker',{squad_id:'squad-1',attribution:{delegated_from_task_id:'leader'}})),{
    provider:'multica',role:'member',taskId:'worker',teamId:'squad-1',issueId:'issue-1',parentTaskId:'leader',dispatchId:'worker',runId:'squad-1:issue-1',
  });
  assert.equal(coordinationFromTask(task('handoff',{attribution:{delegated_from_task_id:'solo'}})).role,'member');
  assert.equal(coordinationFromTask(task('nested',{parent_task_id:'leader'})).parentTaskId,'leader');
  assert.equal(coordinationFromTask(task('private',{restricted:true,squad_id:'squad-1'})),null);
});

test('office receives only the current agent and safe issue metadata without a plugin', async () => {
  const env = { MULTICA_AGENT_ID:'owner', MULTICA_TASK_ID:'task', MULTICA_WORKSPACE_ID:'w',
    MULTICA_SERVER_URL:'https://multica.example', MULTICA_TOKEN:'mat_test-token' };
  const read = extra => readMulticaTask({env, request:async () => ({ok:true, json:async () => [
    task('task', {agent_id:'owner', issue_identifier:'APP-1', issue_title:'Check\n build',
      description:'private', issue_description:'private', ...extra}),
  ]})});
  const result = await read({});
  assert.equal(result.coordination.agentId, 'owner');
  assert.equal(result.coordination.issue, 'APP-1');
  assert.equal(result.coordination.issueTitle, 'Check build');
  assert.doesNotMatch(JSON.stringify(result), /private|mat_test/);
  assert.equal(await read({agent_id:'other'}), null);
  assert.equal(await read({restricted:true}), null);
});

test('task lookup selects the exact active task and keeps the task token local', async () => {
  let called;
  const result=await readMulticaTask({
    env:{MULTICA_TASK_ID:'worker',MULTICA_WORKSPACE_ID:'workspace-1',MULTICA_TOKEN:'mat_test-token',MULTICA_SERVER_URL:'wss://multica.example/ws'},
    request:async (url,options)=>{called={url:String(url),options};return {ok:true,json:async()=>[
      task('other',{is_leader_task:true,squad_id:'squad-1'}),
      task('worker',{squad_id:'squad-1',attribution:{delegated_from_task_id:'leader'}}),
    ]};},
  });
  assert.equal(called.url,'https://multica.example/api/agent-task-snapshot');
  assert.equal(called.options.headers.Authorization,'Bearer mat_test-token');
  assert.equal(called.options.headers['X-Workspace-ID'],'workspace-1');
  assert.equal(result.coordination.role,'member');
  assert.equal(JSON.stringify(result).includes('mat_test-token'),false);
  assert.equal(await readMulticaTask({env:{MULTICA_TASK_ID:'worker',MULTICA_WORKSPACE_ID:'workspace-1',MULTICA_TOKEN:'mul_wrong',MULTICA_SERVER_URL:'https://multica.example'},request:()=>{throw Error('should not call');}}),null);
});

test('issue stage lookup reads only the exact Multica issue and returns presentation fields', async () => {
  const env={MULTICA_WORKSPACE_ID:'workspace-1',MULTICA_TOKEN:'mat_test-token',MULTICA_SERVER_URL:'wss://multica.example/ws'};
  let called;
  const stage=await readMulticaIssueStatus('issue-1',{env,request:async (url,options)=>{called={url:String(url),options};return {ok:true,json:async()=>({id:'issue-1',status:'in_progress',status_name:'In progress',description:'private task text'})};}});
  assert.deepEqual(stage,{workflowStatus:'in_progress',workflowName:'In progress'});
  assert.equal(called.url,'https://multica.example/api/issues/issue-1');
  assert.equal(called.options.headers.Authorization,'Bearer mat_test-token');
  assert.equal(called.options.headers['X-Workspace-ID'],'workspace-1');
  assert.equal(JSON.stringify(stage).includes('private task text'),false);
  assert.equal(await readMulticaIssueStatus('issue-1',{env,request:async()=>({ok:true,json:async()=>({id:'other',status:'done'})})}),null);
});

test('OMP observer corrects the existing desk when Multica role arrives', async () => {
  const old=process.env.MULTICA_TASK_ID,oldName=process.env.MULTICA_AGENT_NAME;
  process.env.MULTICA_TASK_ID='worker';
  process.env.MULTICA_AGENT_NAME='Test Agent Æ';
  try {
    const events=[],handlers=new Map();
    const pi={on:(name,fn)=>handlers.set(name,fn)};
    const ctx={agent:{kind:'main',id:'Main',name:'main'},model:{id:'test-model'},
      sessionManager:{getSessionId:()=> 'session-1',getBranch:()=>[]},
      setTimeout:(fn,ms)=>{if(ms===0)queueMicrotask(fn);},
    };
    activate(pi,{reporter:{publish:e=>events.push(e),close:async()=>{}},readMulticaTask:async()=>({coordination:{provider:'multica',role:'member',taskId:'worker',teamId:'squad-1',issueId:'issue-1',runId:'squad-1:issue-1',dispatchId:'worker'},project:'Example'}),readMulticaIssueStatus:async()=>({workflowStatus:'planning',workflowName:'Planning'})});
    handlers.get('session_start')({},ctx);
    handlers.get('before_agent_start')({},ctx);
    handlers.get('agent_start')({},ctx);
    assert.equal(events.length,0,'the worker waits for its bounded Multica role lookup before appearing');
    await new Promise(resolve=>setTimeout(resolve,10));
    const starts=events.filter(e=>e.kind==='session_start');
    assert.equal(starts.length,1);
    assert.equal(starts[0].placement,'cloud');
    assert.equal(starts[0].role,'Test Agent Æ');
    assert.deepEqual(events.slice(0,3).map(e=>e.kind),['session_start','prompt','thinking']);
    assert.equal(starts[0].project,'Example');
    assert.equal(starts[0].orchestration.role,'member');
    assert.equal(starts[0].role,'Test Agent Æ');
    assert.ok(events.some(e=>e.kind==='plan'&&e.orchestration?.workflowStatus==='planning'));
  } finally {
    if(old===undefined)delete process.env.MULTICA_TASK_ID;else process.env.MULTICA_TASK_ID=old;
    if(oldName===undefined)delete process.env.MULTICA_AGENT_NAME;else process.env.MULTICA_AGENT_NAME=oldName;
  }
});

test('six simultaneous tasks of one Multica agent have separate observer identities', async () => {
  const oldTask=process.env.MULTICA_TASK_ID,oldName=process.env.MULTICA_AGENT_NAME;
  process.env.MULTICA_AGENT_NAME='Teck Multi';
  try {
    const starts=[];
    for(let i=0;i<6;i++){
      process.env.MULTICA_TASK_ID=`task-${i}`;
      const handlers=new Map();
      const pi={on:(name,fn)=>handlers.set(name,fn)};
      const ctx={agent:{kind:'main',id:'Main',name:'main'},model:{id:'model'},sessionManager:{getSessionId:()=> 'reused-session',getBranch:()=>[]},setTimeout:(fn,ms)=>{if(ms===0)queueMicrotask(fn);}};
      activate(pi,{reporter:{publish:e=>{if(e.kind==='session_start')starts.push(e);},close:async()=>{}},readMulticaTask:async()=>({coordination:{provider:'multica',role:'solo',taskId:`task-${i}`},project:i<3?'Alpha':'Beta'})});
      handlers.get('session_start')({},ctx);
      await new Promise(resolve=>setImmediate(resolve));
    }
    assert.equal(starts.length,6);
    assert.equal(new Set(starts.map(e=>e.workerId)).size,6);
    assert.ok(starts.every(e=>e.multicaAgentName==='Teck Multi'));
    assert.deepEqual(starts.map(e=>e.project),['Alpha','Alpha','Alpha','Beta','Beta','Beta']);
  } finally {
    if(oldTask===undefined)delete process.env.MULTICA_TASK_ID;else process.env.MULTICA_TASK_ID=oldTask;
    if(oldName===undefined)delete process.env.MULTICA_AGENT_NAME;else process.env.MULTICA_AGENT_NAME=oldName;
  }
});

test('OMP plan decisions publish only bounded review states, never plan content', async () => {
  const oldTask=process.env.MULTICA_TASK_ID;
  delete process.env.MULTICA_TASK_ID;
  try {
    const events=[],handlers=new Map();
    const ctx={agent:{kind:'main',id:'Main',name:'main'},model:{id:'model'},
      sessionManager:{getSessionId:()=> 'plan-session',getBranch:()=>[]},
      sessionModes:{getState:()=>({plan:'inactive'})},
      setTimeout:(fn,ms)=>{if(ms===0)queueMicrotask(fn);}};
    activate({on:(name,fn)=>handlers.set(name,fn)}, {reporter:{publish:e=>events.push(e),close:async()=>{}}});
    handlers.get('session_start')({},ctx);
    await new Promise(resolve=>setImmediate(resolve));
    handlers.get('mode_changed')({state:{plan:'active'}},ctx);
    handlers.get('plan_review_requested')({reviewId:'review-1',planContent:'private plan text'},ctx);
    handlers.get('plan_review_resolved')({choice:'refine',feedback:'private correction'},ctx);
    handlers.get('plan_review_requested')({reviewId:'review-2',planContent:'private revised plan'},ctx);
    handlers.get('plan_review_resolved')({choice:'execute'},ctx);
    assert.deepEqual(events.filter(e=>e.kind==='plan'&&e.planReview).map(e=>e.planReview),
      ['planning','awaiting','revision_requested','awaiting','approved']);
    assert.equal(JSON.stringify(events).includes('private'),false);
    assert.equal(events.filter(e=>e.kind==='session_start').length,1);
  } finally {if(oldTask===undefined)delete process.env.MULTICA_TASK_ID;else process.env.MULTICA_TASK_ID=oldTask;}
});

test('headless plan-yolo reports planning and only a successful automatic proposal',async()=>{
  const events=[],handlers=new Map();
  const ctx={agent:{kind:'main',id:'Main',name:'main'},model:{id:'model'},
    sessionManager:{getSessionId:()=> 'plan-yolo-session',getBranch:()=>[]},setTimeout:(fn,ms)=>{if(ms===0)queueMicrotask(fn);}};
  activate({on:(name,fn)=>handlers.set(name,fn)}, {planYolo:true,reporter:{publish:e=>events.push(e),close:async()=>{}}});
  handlers.get('session_start')({},ctx);
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(events.some(e=>e.kind==='plan'&&e.planReview==='planning'));
  handlers.get('tool_execution_start')({toolCallId:'failed',toolName:'write',args:{path:'xd://propose',content:'private plan slug'}},ctx);
  handlers.get('tool_execution_end')({toolCallId:'failed',toolName:'write',isError:true,result:{details:{planExists:true}}},ctx);
  assert.equal(events.some(e=>e.planReview==='auto_approved'),false);
  handlers.get('tool_execution_start')({toolCallId:'success',toolName:'write',args:{path:'xd://propose',content:'private plan slug'}},ctx);
  handlers.get('tool_execution_end')({toolCallId:'success',toolName:'write',isError:false,result:{details:{planExists:true,title:'private title'}}},ctx);
  assert.ok(events.some(e=>e.kind==='plan'&&e.planReview==='auto_approved'));
  assert.equal(JSON.stringify(events).includes('private'),false);
  handlers.get('session_switch')({},ctx);
  assert.equal(events.filter(e=>e.kind==='plan'&&e.planReview==='planning').length,1);
});
