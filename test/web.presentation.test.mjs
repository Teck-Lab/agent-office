import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'office-view-')),file=join(dir,'test.mjs');after(()=>rmSync(dir,{recursive:true,force:true}));
await build({stdin:{contents:'export * from "./web/scene/park-life.ts";export * from "./web/scene/office-details.ts";export * from "./web/ui/state.ts";export * from "./web/scene/presentation.ts";export * from "./web/scene/sky.ts";export * from "./web/scene/workers.ts";export * from "./web/scene/meeting-room.ts";export * from "./web/ui/appearance.ts";export * from "./web/ui/person-name.ts";',resolveDir:fileURLToPath(new URL('..',import.meta.url)),loader:'ts'},bundle:true,platform:'node',format:'esm',outfile:file,logLevel:'error',loader:{'.svg':'text'}});
const {parkTraffic,drawPassers,drawWetPath,Sky,drawPersonalDesk,Handoffs,seasonAt,drawSeason,deskIdentity,OfficeModel,Crew,DEFAULT_VIEW,cleanView,viewHour,skyAt,visualState,meetingRoom,meetingSeats,meetingTable,createAppearance,personName}=await import(pathToFileURL(file));
const host={kind:'docker-sandbox',id:'sandbox',name:'Sandbox'},ts=new Date().toISOString();
const coord=(role,runId='run_1')=>({role,runId,...(role==='coordinator'?{}:{taskId:'task_1',dispatchId:'ctx_1'})});
const worker=(id,extra={})=>({workerId:id,agent:'omp',project:'Repo',host,placement:'cloud',status:'idle',lastTs:ts,toolCalls:0,tokens:0,filesTouched:0,...extra});
const plan=(status='active',taskStatus='in_progress')=>({goal:{id:'goal1',objective:'Implement feature',status},phases:[{name:'Implement',tasks:[{content:'Add endpoint',status:taskStatus}]}]});
const load=(workers)=>{let now=10000;const crew=new Crew(()=>now);crew.load({version:1,startedAt:ts,demo:false,workers,recent:[]});crew.update(16);return {crew,tick:(count=1)=>{for(let i=0;i<count;i++){now+=16;crew.update(16);}},now:()=>now};};
test('parallel Multica runs and helpers keep distinct human identities and seats',()=>{
 const people=Array.from({length:50},(_,i)=>`external:sandbox-a:task-${i}`);
 const names=people.map(personName);
 assert.equal(new Set(names).size,people.length);
 assert.equal(personName(people[0]),names[0]);
 const runs=people.map((id,i)=>worker(id,{project:`Project ${Math.floor(i/6)+1}`,placement:'office',orchestration:{provider:'multica',role:'solo',taskId:`task-${i}`}}));
 const child=worker('external:sandbox-a:helper-0',{parentId:people[0],project:'Alpha',placement:'office',orchestration:runs[0].orchestration});
 const {crew}=load([...runs,child]);
 assert.equal(crew.workers.size,51);
 assert.equal(new Set(runs.map(w=>crew.workers.get(w.workerId).seat)).size,50);
 assert.equal(crew.workers.get(child.workerId).seat.block,crew.workers.get(people[0]).seat.block);
 assert.notEqual(personName(child.workerId),personName(people[0]));
});
test('plan review and Multica stages appear without confusing helper work or live activity',()=>{
 const base={id:'main',act:'idle',project:'Repo',summary:'',needsHuman:false,leaving:false};
 const coord=status=>({provider:'multica',role:'solo',taskId:'task-1',workflowStatus:status});
 assert.equal(visualState({...base,orchestration:coord('plan')},[]).label,'Planning');
 assert.equal(visualState({...base,orchestration:coord('plan_review')},[]).label,'Plan review');
 assert.equal(visualState({...base,orchestration:coord('plan_approval')},[]).label,'Plan approval');
 assert.equal(visualState({...base,orchestration:coord('plan_rejected')},[]).label,'Plan rejected');
 assert.equal(visualState({...base,orchestration:coord('in_progress')},[]).label,'In progress');
 assert.equal(visualState({...base,orchestration:coord('in_review')},[]).label,'In review');
 assert.equal(visualState({...base,planReview:'auto_approved'},[]).label,'OMP plan auto-approved');
 assert.equal(visualState({...base,parentId:'parent',act:'thinking',orchestration:coord('plan_approval')},[]).label,'Thinking');
 assert.equal(visualState({...base,act:'thinking',orchestration:coord('plan_approval')},[]).label,'Thinking');
 assert.equal(visualState({...base,planReview:'awaiting',orchestration:coord('plan')},[]).label,'Plan awaiting approval');
 assert.equal(visualState({...base,act:'thinking',planReview:'approved',orchestration:coord('in_progress')},[]).label,'Thinking');
 const nativePlan={goal:{id:'goal',objective:'Work',status:'active'},phases:[]};
 const {crew}=load([worker('main',{plan:nativePlan,orchestration:coord('in_progress')})]);
 crew.apply({kind:'plan',workerId:'main',agent:'omp',project:'Repo',ts,planReview:'revision_requested'});
 assert.equal(crew.workers.get('main').plan,nativePlan);
 assert.equal(crew.workers.get('main').planReview,'revision_requested');
});
test('activity uses reported execution first, and idle plan states never imply success',()=>{
 const w={id:'main',act:'idle',project:'Repo',host,summary:'',needsHuman:false,leaving:false,orchestration:coord('coordinator'),plan:plan('active','blocked')};
 assert.equal(visualState(w,[]).kind,'blocked');
 assert.equal(visualState({...w,act:'edit'},[]).kind,'coding');
 assert.equal(visualState({...w,needsHuman:true},[]).kind,'waiting-human');
 assert.equal(visualState({...w,plan:plan('paused')},[]).kind,'paused');
 assert.equal(visualState({...w,plan:plan('complete','completed')},[]).kind,'finished');
 const idle={...w,plan:null},child={...w,id:'executor',act:'edit',orchestration:coord('executor')};
 assert.equal(visualState(idle,[child]).label,'Team present');
 assert.equal(visualState(idle,[{...child,host:{...host,id:'different'}}]).kind,'idle');
 assert.equal(visualState(idle,[{...child,project:'Other'}]).kind,'idle');
 assert.equal(visualState(idle,[{...child,leaving:true}]).kind,'idle');
});
test('separate Runs get separate cloud pods; helpers keep their actual parent and host',()=>{
 const {crew}=load([worker('a',{orchestration:coord('executor','run_a')}),worker('b',{orchestration:coord('executor','run_b')}),worker('helper',{parentId:'a'})]);
 assert.notEqual(crew.workers.get('a').seat.block,crew.workers.get('b').seat.block);
 assert.equal(crew.workers.get('a').seat.block,crew.workers.get('helper').seat.block);
 assert.equal(crew.workers.get('helper').host.id,'sandbox');
 assert.equal(crew.sameTeam('a','b'),false);assert.equal(crew.sameTeam('a','helper'),true);
 crew.apply({kind:'status',workerId:'a',agent:'omp',project:'Repo',ts,orchestration:coord('executor','run_b')});
 assert.equal(crew.workers.get('a').seat.block,crew.workers.get('b').seat.block);
 assert.equal(crew.workers.get('a').seat.block,crew.workers.get('helper').seat.block);
});
test('native goal completion celebrates once; snapshots and metadata preserve real activity',()=>{
 const {crew,tick}=load([worker('main',{plan:plan(),status:'thinking'})]);const w=crew.workers.get('main');
 const done={kind:'plan',workerId:'main',agent:'omp',project:'Repo',ts,plan:plan('complete','completed')};
 crew.apply(done);assert.equal(w.show.kind,'cheer');assert.equal(w.act,'thinking');
 tick(200);assert.equal(w.show,null);crew.apply(done);assert.equal(w.show,null);
 crew.load({version:1,startedAt:ts,demo:false,workers:[worker('main',{plan:done.plan})],recent:[]});crew.apply(done);assert.equal(crew.workers.get('main').show,null);
});
test('meeting traversal reaches a seat, handles activity in transit, and returns without moving helpers',()=>{
 const {crew,tick}=load([worker('main'),worker('helper',{parentId:'main'})]);const w=crew.workers.get('main'),helper=crew.workers.get('helper'),desk=w.seat,helperDesk=helper.seat,room=meetingRoom(crew.layout.main),seats=meetingSeats(room);
 crew.setMeeting({participants:['main','helper']},seats);assert.equal(w.walking,true);assert.notEqual(w.x,seats[0].x);
 crew.apply({kind:'tool_start',workerId:'main',agent:'omp',project:'Repo',ts,category:'read',summary:'Read contract'});
 tick(1500);assert.equal(w.walking,false);assert.equal(w.x,seats[0].x);assert.equal(w.y,seats[0].y);assert.equal(w.act,'read');assert.equal(w.host.id,'sandbox');assert.equal(w.seat,desk);assert.equal(helper.seat,helperDesk);
 crew.setMeeting(null,seats);assert.equal(w.walking,true);tick(1500);assert.equal(w.x,desk.x);assert.equal(w.y,desk.y);assert.equal(w.seated,true);
});
test('reduced motion and switching meeting layout settle positions without losing session identity',()=>{
 const {crew,tick}=load([worker('main')]);const w=crew.workers.get('main'),room=meetingRoom(crew.layout.main);
 crew.setMeeting({participants:['main']},meetingSeats(room));tick(10);crew.setAppearance({...DEFAULT_VIEW,motion:false});tick();
 assert.equal(w.walking,false);assert.equal(w.x,meetingSeats(room)[0].x);
 crew.setMeeting({participants:['main']},meetingSeats(room,'vertical'));tick();assert.equal(w.x,meetingSeats(room,'vertical')[0].x);
 crew.setMeeting(null,[]);tick();assert.equal(w.x,w.seat.x);assert.equal(w.host.id,'sandbox');
 for(const layout of ['horizontal','vertical']){const table=meetingTable(room,layout);assert.ok(table.x>room.x&&table.x+table.w<room.x+room.w-12&&table.y+table.h+4<=192);}
});
test('local clock drives sunrise/night while invalid stored settings fall back safely',()=>{
 assert.equal(viewHour(DEFAULT_VIEW,new Date(2026,0,1,6,30,0)),6.5);
 assert.equal(viewHour({...DEFAULT_VIEW,time:'day'},new Date(2026,0,1,23)),12);
 assert.ok(skyAt(23).stars>skyAt(12).stars);assert.ok(skyAt(23).dark>skyAt(12).dark);assert.notEqual(skyAt(6.5).top,skyAt(18).top);
 const safe=cleanView({time:'script',motion:'false',links:false,characters:'caps',unknown:'x'});assert.equal(safe.time,'local');assert.equal(safe.motion,true);assert.equal(safe.links,false);assert.equal(safe.characters,'caps');assert.equal(safe.unknown,undefined);
});
class Element {
 constructor(tag){this.tagName=tag;this.children=[];this.listeners={};this.attrs={};this.open=false;}
 append(...items){this.children.push(...items);}replaceChildren(...items){this.children=items;}setAttribute(k,v){this.attrs[k]=v;}removeAttribute(k){delete this.attrs[k];}addEventListener(k,f){this.listeners[k]=f;}showModal(){this.open=true;}close(){this.open=false;this.listeners.close?.();}focus(){}fire(k){this.listeners[k]?.({});}
}
test('appearance settings work without network, persist in this browser, and reset independently of agent state',()=>{
 const old={document:globalThis.document,localStorage:globalThis.localStorage,matchMedia:globalThis.matchMedia,fetch:globalThis.fetch};let saved=null,latest;
 globalThis.document={createElement:t=>new Element(t)};globalThis.localStorage={getItem:()=>saved,setItem:(_,v)=>saved=v};globalThis.matchMedia=()=>({matches:false});globalThis.fetch=()=>{throw Error('Appearance must not contact control APIs');};
 try{const trigger=new Element('button'),ui=createAppearance(p=>latest=p);ui.show(trigger);assert.equal(ui.el.open,true);
 const form=ui.el.children[2],theme=form.children.map(row=>row.children[1]).find(input=>input.attrs['aria-label']==='Room colours');theme.value='forest';theme.fire('change');assert.equal(latest.theme,'forest');assert.equal(JSON.parse(saved).theme,'forest');
 const other=createAppearance(p=>latest=p);assert.equal(latest.theme,'forest');other.show(trigger);const buttons=other.el.children.at(-1);buttons.children[0].fire('click');assert.equal(latest.theme,'original');buttons.children[1].fire('click');assert.equal(other.el.open,false);
 }finally{Object.assign(globalThis,old);}
});

test('reconnected meeting participants with unplaced desks do not stall on a non-finite route',()=>{
 let now=10000;const crew=new Crew(()=>now);crew.load({version:1,startedAt:ts,demo:false,workers:[worker('main')],recent:[]});
 const room=meetingRoom(crew.layout.main),seats=meetingSeats(room);crew.setMeeting({participants:['main']},seats);
 for(let i=0;i<1800;i++){now+=16;crew.update(16);}
 const w=crew.workers.get('main');assert.equal(w.walking,false);assert.equal(w.x,seats[0].x);assert.equal(w.y,seats[0].y);
});
test('leaving a meeting mid-walk returns to the desk and completed goals celebrate after arrival',()=>{
 const {crew,tick}=load([worker('main',{plan:plan()})]),w=crew.workers.get('main'),room=meetingRoom(crew.layout.main),seats=meetingSeats(room);
 crew.setMeeting({participants:['main']},seats);tick(20);crew.setMeeting(null,seats);tick(1500);assert.equal(w.walking,false);assert.equal(w.x,w.seat.x);
 crew.setMeeting({participants:['main']},seats);crew.apply({kind:'plan',workerId:'main',agent:'omp',project:'Repo',ts,plan:plan('complete','completed')});
 for(let i=0;i<1500&&w.walking;i++)tick();tick();assert.equal(w.show?.kind,'cheer');
});


test('calendar seasons cover both hemispheres and manual choices ignore date',()=>{
 const northern=['winter','winter','spring','spring','spring','summer','summer','summer','autumn','autumn','autumn','winter'];
 northern.forEach((s,month)=>assert.equal(seasonAt('north',new Date(2026,month,15)),s));
 assert.equal(seasonAt('south',new Date(2026,0,1)),'summer');assert.equal(seasonAt('south',new Date(2026,6,1)),'winter');
 assert.equal(seasonAt('spring',new Date(2026,11,31)),'spring');
 assert.equal(cleanView({season:'bad'}).season,'north');assert.equal(cleanView({season:'south'}).season,'south');
});
test('seasonal scenery retains distinct still details and restores canvas state',()=>{
 const samples=new Set();
 for(const season of ['spring','summer','autumn','winter']){
  const ops=[],g={save(){ops.push('save')},restore(){ops.push('restore')},fillRect(...rect){assert.ok(rect.every(Number.isFinite));ops.push([this.fillStyle,...rect])}};
  drawSeason(g,{x:0,w:300},12,60,season,0,.5);assert.equal(ops[0],'save');assert.equal(ops.at(-1),'restore');samples.add(JSON.stringify(ops));
  const n=ops.length;drawSeason(g,{x:0,w:300},12,60,season,1000,.5);assert.equal(ops.length>n*2,season!=='summer','only non-summer motion adds falling particles');
 }
 assert.equal(samples.size,4);
});
test('personal desk identity survives reconnect and rehoming without exposing file paths',()=>{
 const {crew}=load([worker('main',{orchestration:coord('coordinator')})]),w=crew.workers.get('main'),before=deskIdentity(w);
 crew.apply({kind:'status',workerId:'main',agent:'omp',project:'Repo',ts,placement:'office',cwd:'/private/path',orchestration:coord('coordinator')});
 assert.deepEqual(deskIdentity(w),before);
 const again=load([worker('main',{orchestration:coord('coordinator')})]);assert.deepEqual(deskIdentity(again.crew.workers.get('main')),before);
 assert.notEqual(deskIdentity({...w,id:'other-session'}).seed,before.seed);assert.ok(!JSON.stringify(before).includes('/private'));
});
test('handoffs are event driven, exact scoped, replay safe, and never change native state',()=>{
 const {crew}=load([worker('owner',{placement:'office',orchestration:coord('coordinator')}),worker('other-owner',{orchestration:coord('coordinator','run_other')})]);
 const assignment={seq:1,ts,kind:'session_start',workerId:'exec',agent:'omp',project:'Repo',host,orchestration:coord('executor')};
 crew.apply(assignment);assert.deepEqual(crew.handoffs.pending.map(h=>[h.from,h.to,h.kind]),[['owner','exec','assignment']]);
 crew.apply(assignment);assert.equal(crew.handoffs.pending.length,1);
 crew.apply({...assignment,seq:2,kind:'subagent_start',workerId:'helper',parentId:'exec'});
 assert.equal(crew.handoffs.pending.at(-1).kind,'helper-start');assert.equal(crew.handoffs.pending.at(-1).from,'exec');
 crew.apply({...assignment,seq:3,kind:'subagent_end',workerId:'helper',parentId:'exec'});assert.equal(crew.handoffs.pending.at(-1).kind,'helper-end');
 crew.apply({...assignment,seq:4,kind:'plan',plan:plan()});crew.apply({...assignment,seq:5,kind:'plan',plan:plan('complete','completed')});
 assert.equal(crew.handoffs.pending.at(-1).kind,'goal-complete');assert.equal(crew.handoffs.pending.at(-1).to,'owner');
 const count=crew.handoffs.pending.length;crew.apply({...assignment,seq:6,kind:'reply'});assert.equal(crew.handoffs.pending.length,count,'a human-directed reply is not a parent report');
 const snap={version:1,startedAt:ts,demo:false,recent:[{...assignment,seq:6}],workers:[worker('owner',{orchestration:coord('coordinator')}),worker('exec',{orchestration:coord('executor'),plan:plan('complete','completed')})]};
 crew.load(snap);crew.apply({...assignment,seq:7,kind:'plan',plan:plan('complete','completed')});assert.equal(crew.handoffs.pending.length,0,'snapshot does not replay dispatch or completion');
});
test('ambiguous coordinators and cross-sandbox helpers never get guessed handoffs',()=>{
 const {crew}=load([worker('one',{orchestration:coord('coordinator')}),worker('two',{orchestration:coord('coordinator')})]);
 crew.apply({seq:1,kind:'session_start',workerId:'exec',agent:'omp',project:'Repo',host,ts,orchestration:coord('executor')});assert.equal(crew.handoffs.pending.length,0);
 crew.apply({seq:2,kind:'subagent_start',workerId:'foreign',parentId:'one',agent:'omp',project:'Repo',host:{...host,id:'elsewhere'},ts});assert.equal(crew.handoffs.pending.length,0);
});
test('handoff buffers are bounded, expire, and obey motion preferences',()=>{
 const {crew}=load([worker('owner',{orchestration:coord('coordinator')})]);
 for(let i=1;i<=40;i++)crew.apply({seq:i,ts,kind:'subagent_start',workerId:'h'+i,parentId:'owner',agent:'omp',project:'Repo',host});
 assert.equal(crew.handoffs.pending.length,24);
 crew.handoffs.draw({},crew.workers,20000,true,()=>false);assert.equal(crew.handoffs.pending.length,0);
 crew.setAppearance({...DEFAULT_VIEW,motion:false});crew.apply({seq:41,ts,kind:'subagent_start',workerId:'still',parentId:'owner',agent:'omp',project:'Repo',host});assert.equal(crew.handoffs.pending.length,0);
});
test('browser loss freezes stale work; live notification alone waits for a fresh snapshot',()=>{
 const {crew,tick,now}=load([worker('main',{status:'tool_start',category:'edit',plan:plan()})]),w=crew.workers.get('main');
 const before={x:w.x,y:w.y,act:w.act,plan:w.plan};crew.setConnection('retrying');tick(20);
 assert.equal(crew.activityState(w).kind,'disconnected');assert.equal(crew.screenOf(w,now()),'off');assert.ok(['sit','stand'].includes(crew.pose(w,now()).pose));
 assert.deepEqual({x:w.x,y:w.y,act:w.act,plan:w.plan},before);crew.setConnection('live');assert.equal(crew.liveFeed,false);
 crew.load({version:1,startedAt:ts,demo:false,workers:[worker('main')],recent:[]});assert.equal(crew.liveFeed,true);
});
test('host notices never create agents or inflate counters and expiry preserves offline warning',()=>{
 const s={version:1,startedAt:ts,demo:false,workers:[worker('main',{status:'thinking'})],recent:[]},model=new OfficeModel(),crew=new Crew(()=>10000);model.load(s);crew.load(s);
 const event={seq:1,kind:'host_status',workerId:'host:sandbox',agent:'omp',project:'Repo',host,ts,hostStatus:{host,online:false,status:'offline'}};
 model.apply(event);crew.apply(event);assert.equal(model.workers.size,1);assert.equal(crew.workers.size,1);assert.equal(model.toolCalls,0);assert.equal(crew.activityState(crew.workers.get('main')).label,'Observer disconnected');
 const end={seq:2,kind:'session_end',workerId:'main',agent:'omp',project:'Repo',host,ts};model.apply(end);crew.apply(end);assert.ok(model.offline.has(host.id));assert.ok(crew.offline.has(host.id));
 const restored={...s,hosts:[event.hostStatus]};model.load(restored);crew.load(restored);assert.ok(model.offline.has(host.id));assert.ok(crew.offline.has(host.id));
 const online={...event,seq:3,hostStatus:{host,online:true,status:'online'}};model.apply(online);crew.apply(online);assert.equal(model.offline.size,0);assert.equal(crew.offline.size,0);
});

test('offline notices do not draw empty Cloud pods',()=>{
 let now=10000;const crew=new Crew(()=>now);
 crew.load({version:1,startedAt:ts,demo:false,workers:[],recent:[]});
 const offline={seq:1,kind:'host_status',workerId:'host:sandbox',agent:'omp',project:'Repo',host,ts,hostStatus:{host,online:false,status:'offline'}};
 crew.apply(offline);
 assert.equal([...crew.layout.blocks.values()].filter(b=>b.zone==='cloud').length,0);
 crew.load({version:1,startedAt:ts,demo:false,workers:[worker('main')],recent:[]});
 crew.apply({seq:2,kind:'session_end',workerId:'main',agent:'omp',project:'Repo',host,ts});
 crew.apply(offline);
 for(let i=0;i<200;i++){now+=100;crew.update(100);}
 assert.equal([...crew.layout.blocks.values()].filter(b=>b.zone==='cloud').length,0);
});


test('desk details fit the desk width and stay clear of the keyboard',()=>{
 const previous=globalThis.document,rects=[],noop=()=>{};
 globalThis.document={createElement:()=>({width:1,height:1,getContext:()=>({fillRect:noop,drawImage:noop})})};
 const g={fillRect:(x,y,w,h)=>rects.push({x,y,w,h}),drawImage:(c,x,y)=>rects.push({x,y,w:c.width,h:c.height})};
 try{drawPersonalDesk(g,{id:'main',orchestration:coord('coordinator')},100,100);
 assert.ok(rects.every(r=>r.x>=100&&r.x+r.w<=136));assert.ok(rects.every(r=>r.y+r.h<=105||r.y>=111),'accessories do not cover the keyboard');
 }finally{globalThis.document=previous;}
});
test('seasonal scenery is painted under the actual window clip, not across the office',()=>{
 const previous=globalThis.document,noop=()=>{},atlas={fillRect:noop,drawImage:noop,beginPath:noop,moveTo:noop,lineTo:noop,closePath:noop,fill:noop};
 globalThis.document={createElement:()=>({width:1,height:1,getContext:()=>atlas})};
 let clipped=false,seasonPixels=0;const states=[],windows=[],parallax=[];
 const g={save(){states.push(clipped)},restore(){clipped=states.pop()},beginPath:noop,rect(...r){windows.push(r)},clip(){clipped=true},arc:noop,fill:noop,drawImage:noop,
 translate(x){assert.equal(clipped,true);parallax.push(x);},fillRect(){if(this.fillStyle==='#edb9ca'){seasonPixels++;assert.equal(clipped,true);}}};
 try{for(const deep of [false,true]){
 seasonPixels=0;windows.length=0;new Sky(7).draw(g,[{x:12,y:12,w:45,h:60},{x:80,y:12,w:45,h:60}],{x:0,w:150},12,60,skyAt(12),0,24,false,'spring',true,deep);
 assert.ok(seasonPixels>0);assert.deepEqual(windows.slice(0,2),[[12,12,45,60],[80,12,45,60]]);assert.equal(clipped,false);
 }assert.ok(parallax.some(x=>x<0),'near scenery shifts inside its window frame');
 }finally{globalThis.document=previous;}
});


test('all tree trunks meet the ground in both ordinary and taller cloud windows',()=>{
 const previous=globalThis.document,noop=()=>{},atlas={fillRect:noop,drawImage:noop};
 globalThis.document={createElement:()=>({width:1,height:1,getContext:()=>atlas})};
 const bottoms=new Set(),heights=new Set(),state=[];let path=[],clip=[];
 const g={save(){state.push(clip)},restore(){clip=state.pop()},beginPath(){path=[]},rect(x,y,w,h){path.push({x,y,w,h})},clip(){clip=path},arc:noop,fill:noop,drawImage:noop,
 fillRect(x,y,w,h){if(this.fillStyle==='#584b54'){assert.equal(clip.length,1);assert.equal(y+h,clip[0].y+clip[0].h,'trunk reaches this sill, regardless of canopy height');bottoms.add(y+h);heights.add(h);}}};
 try{new Sky(7).draw(g,[{x:0,y:12,w:150,h:60},{x:170,y:8,w:150,h:80}],{x:0,w:320},12,60,skyAt(12),0,0,false,'autumn');
 assert.deepEqual([...bottoms].sort((a,b)=>a-b),[72,88]);assert.equal(heights.size,3,'height variation is preserved without lifting the roots');
 }finally{globalThis.document=previous;}
});


test('sky paints an opaque background across every exposed pixel of mixed-height windows',()=>{
 const previous=globalThis.document,noop=()=>{},atlas={fillRect:noop,drawImage:noop};
 globalThis.document={createElement:()=>({width:1,height:1,getContext:()=>atlas})};
 const windows=[{x:0,y:12,w:45,h:60},{x:55,y:8,w:45,h:80}],covered=new Set(),states=[];let path=[],clips=[];
 const g={globalAlpha:1,save(){states.push({clips,alpha:this.globalAlpha})},restore(){const s=states.pop();clips=s.clips;this.globalAlpha=s.alpha},beginPath(){path=[]},rect(x,y,w,h){path.push({x,y,w,h})},clip(){clips=[...clips,path]},arc:noop,fill:noop,drawImage:noop,
 fillRect(x,y,w,h){if(this.globalAlpha!==1)return;for(let py=Math.ceil(y);py<y+h;py++)for(let px=Math.ceil(x);px<x+w;px++)if(clips.every(group=>group.some(r=>px>=r.x&&px<r.x+r.w&&py>=r.y&&py<r.y+r.h)))covered.add(px+':'+py);}};
 try{for(const hour of [6,12,18,23]){covered.clear();new Sky(7).draw(g,windows,{x:0,w:100},12,60,skyAt(hour),0,0,false,'autumn');
  for(const r of windows)for(let y=r.y;y<r.y+r.h;y++)for(let x=r.x;x<r.x+r.w;x++)assert.ok(covered.has(x+':'+y),'unpainted outdoor pixel at '+x+','+y+' hour '+hour);
 }}finally{globalThis.document=previous;}
});


function recordedPark(draw){
 const ops=[],stack=[],g={globalAlpha:1,save(){stack.push(this.globalAlpha)},restore(){this.globalAlpha=stack.pop()},fillRect(x,y,w,h){assert.ok([x,y,w,h].every(Number.isFinite));assert.ok(w>0&&h>0);ops.push({color:this.fillStyle,alpha:this.globalAlpha,x,y,w,h});}};
 draw(g);assert.equal(g.globalAlpha,1,'renderer restores alpha');return ops;
}
test('park traffic is sparse, deterministic, pauses between visits and obeys ambient/motion controls',()=>{
 const room={x:-164,w:800};assert.deepEqual(parkTraffic(room,0),[]);assert.deepEqual(parkTraffic(room,100000,false),[]);
 let walkers=0,cyclists=0,quiet=0;
 for(let t=0;t<360000;t+=1000){const people=parkTraffic(room,t);assert.ok(people.length<=2);assert.equal(new Set(people.map(p=>p.kind)).size,people.length);assert.deepEqual(people,parkTraffic(room,t));
 for(const p of people){assert.ok(p.x>=room.x-12&&p.x<=room.x+room.w+12);if(p.kind==='walker')walkers++;else cyclists++;}if(!people.length)quiet++;}
 assert.ok(walkers&&cyclists&&quiet);
 const a=parkTraffic(room,30000),b=parkTraffic(room,31000);assert.ok(b.find(p=>p.kind==='walker').x>a.find(p=>p.kind==='walker').x);assert.ok(b.find(p=>p.kind==='cyclist').x<a.find(p=>p.kind==='cyclist').x);
 const pixels=recordedPark(g=>drawPassers(g,room,88,30000,true));assert.ok(pixels.length>15);assert.ok(pixels.every(p=>p.y+p.h<=85),'feet and wheels stay on pavement');
 assert.deepEqual(recordedPark(g=>drawPassers(g,room,88,0,true)),[]);
});
test('wet reflections only appear for wet weather and remain still without motion',()=>{
 const room={x:0,w:300};assert.deepEqual(recordedPark(g=>drawWetPath(g,room,88,1000,1,false)),[]);
 const still=recordedPark(g=>drawWetPath(g,room,88,0,1,true)),moving=recordedPark(g=>drawWetPath(g,room,88,1000,1,true));assert.ok(still.length>0&&moving.length>still.length);
 assert.ok(moving.every(p=>p.y>=80&&p.y+p.h<=85),'reflections stay inside the path');
 assert.deepEqual(still,recordedPark(g=>drawWetPath(g,room,88,0,1,true)));
 assert.ok(still.some(p=>p.color==='#f7d896'),'lamp reflections remain on the wet path');
});
test('reduced-motion rain keeps wet scenery but produces no rain animation or lightning',()=>{
 const previous=globalThis.document,noop=()=>{},atlas={fillRect:noop,drawImage:noop};globalThis.document={createElement:()=>({width:1,height:1,getContext:()=>atlas})};
 try{const sky=new Sky(7);sky.rain=()=>{throw Error('rain must not animate at time zero');};
 const g={save:noop,restore:noop,beginPath:noop,rect:noop,clip:noop,arc:noop,fill:noop,drawImage:noop,fillRect:noop};
 sky.draw(g,[{x:0,y:8,w:100,h:80}],{x:0,w:100},12,60,skyAt(23),0,0,true,'autumn',false);assert.equal(sky.flash,0);
 }finally{globalThis.document=previous;}
});


test('Orca supervision clears the needs-you pose and keeps its explanation in the live view',()=>{
 const {crew,tick}=load([worker('boss',{placement:'office',orchestration:coord('coordinator'),status:'waiting'})]);
 const model=new OfficeModel();model.load({version:1,startedAt:ts,demo:false,workers:[worker('boss',{status:'waiting'})],recent:[]});
 const e={seq:1,kind:'idle',workerId:'boss',agent:'omp',project:'Repo',ts,summary:'Awaiting 1 Orca worker'};
 crew.apply(e);model.apply(e);tick(100);
 assert.equal(crew.workers.get('boss').needsHuman,false);
 assert.equal(crew.workers.get('boss').act,'idle');
 assert.equal(crew.workers.get('boss').summary,e.summary);
 assert.equal(model.workers.get('boss').summary,e.summary);
 assert.equal(visualState(crew.workers.get('boss'),crew.workers.values()).label,e.summary);
});
