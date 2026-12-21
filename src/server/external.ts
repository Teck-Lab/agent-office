/** Opt-in, push-based observer API. It grants no terminal or agent-control access. */
import { timingSafeEqual } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { cleanOrchestration, nativeFamilyIds, placementFor, PLAN_REVIEW_STATES, type WorkerState, type Host, type HostResources, type RawEvent } from '../shared/events.ts';
import type { OfficeState } from './state.ts';
import type { ApprovalNotice } from '../shared/events.ts';
import {cleanMeeting} from '../shared/meetings.ts';
import { cleanPlan } from '../shared/plan.ts';
import { scrubText } from '../ingest/redact.ts';
import { parseMood } from '../mcp/tools.ts';
import { cleanWorkflow, MULTICA_WAIT, type WorkflowActivity, type WorkflowCheck } from '../shared/workflow.ts';

const ID = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$/;
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9:@/_.-]{0,199}$/;
const kinds = new Set(['session_start','session_end','subagent_start','subagent_end','prompt','thinking','tool_start','tool_end','waiting','reply','plan','usage','error','idle','test_pass','test_fail','status','shout','celebrate','flip','meeting']);
const signals = new Set(['status','shout','celebrate','flip']);
const categories = new Set(['read','edit','bash','search','web','agent','todo','mcp','other']);
const agents = new Set(['omp','claude','codex','commandcode','opencode','droid','gemini','qwen','cursor']);
const label = (v: unknown, limit = 64) => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').slice(0, limit) : undefined;
type Source = { token: string; project?: string; workspaceId?: string; host: Host; workflow?: true };
const hostKinds = new Set(['docker-sandbox', 'local', 'ssh', 'daytona', 'boat', 'railway', 'vercel']);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// Optional producer metadata for signed workflow snapshots only.
function readActivity(value: unknown, ts: string) {
  if (!record(value) || typeof value.startedAt !== 'string' ||
      !(Date.parse(value.startedAt) <= Date.parse(ts)) ||
      !Number.isSafeInteger(value.toolCalls) || Number(value.toolCalls) < 0 ||
      !Number.isSafeInteger(value.editedFiles) || Number(value.editedFiles) < 0) return;
  return {
    startedAt: new Date(value.startedAt).toISOString(),
    helperId: label(value.helperId), lastTool: label(value.lastTool, 48),
    runningTool: label(value.runningTool, 48),
    modelReplies: Number.isSafeInteger(value.modelReplies) && Number(value.modelReplies) >= 0
      ? Number(value.modelReplies) : undefined,
    toolCalls: Number(value.toolCalls), editedFiles: Number(value.editedFiles),
    outcome: typeof value.outcome === 'string' && ['completed', 'failed', 'cancelled', 'ended'].includes(value.outcome)
      ? value.outcome : undefined,
  };
}
type Activity = ReturnType<typeof readActivity>;

export function createExternalIngest(configPath: string, state: OfficeState, options: {
  now?:()=>number; schedule?:typeof setInterval; cancel?:typeof clearInterval;
  onApprovals?:(notices:ApprovalNotice[])=>void;
  onChecks?:(checks:WorkflowCheck[])=>void;
} = {}) {
  const sources = new Map<string,{host:Host;at:number;online:boolean;metrics:boolean}>();
  const seen = new Map<string, number>();
  const active = new Map<string, { at: number; event: RawEvent; activity?: Activity; lastUsage?: string }>();
  // The animation drops helpers immediately. Keep explicit endings across UI refreshes.
  const finished = new Map<string, { at: number; worker: WorkerState & { activity?: Activity } }>();
  // Older loaded OMP observers heartbeat warm/finished helpers indefinitely.
  // Dormancy is presentation-only; a real new turn can reuse the same identity.
  const dormant = new Map<string,{at:number; parkedAt:number; state:WorkerState; event:RawEvent}>();
  const approvalSources = new Map<string,{at:number;notices:ApprovalNotice[]}>();
  type Stage = NonNullable<WorkflowActivity['stages']>[number];
  const workflows = new Map<string, { at: number; activity: WorkflowActivity; stages: Map<string, Stage> }>();
  const sleepers = new Map<string, RawEvent>();
  const now = options.now ?? Date.now;
  const ciChecks = (): WorkflowCheck[] => [...workflows.values()].flatMap(row => row.activity.checks);
  function withWorkflowStage(event: RawEvent): RawEvent {
    const coordination = event.orchestration;
    if (!event.workspaceId || coordination?.provider !== 'multica' || !coordination.issueId) return event;
    const stage = workflows.get(event.workspaceId)?.stages.get(coordination.issueId);
    if (!stage) return event;
    return { ...event, orchestration: { ...coordination, workflowStatus: stage.status, workflowName: stage.name } };
  }
  function syncStages() {
    const ts = new Date(now()).toISOString();
    for (const worker of state.snapshot().workers) {
      const event = active.get(worker.workerId)?.event;
      if (!event || worker.orchestration?.provider !== 'multica') continue;
      const next = withWorkflowStage(event).orchestration;
      if (next?.provider !== 'multica' || (next.workflowStatus === worker.orchestration.workflowStatus &&
          next.workflowName === worker.orchestration.workflowName)) continue;
      state.ingest({ ...event, orchestration: next, kind: 'usage', ts, tokens: undefined, tokenTotal: undefined, plan: undefined, planReview: undefined });
    }
  }
  function syncSleepers() {
    const running = new Set<string>();
    for (const { event } of active.values()) {
      if (!event.parentId && event.orchestration?.provider === 'multica' && event.multicaAgentName) {
        running.add(`${event.workspaceId}:${event.orchestration.issueId}:${event.multicaAgentName}`);
      }
    }
    const wanted = new Map<string, RawEvent>();
    const ts = new Date(now()).toISOString();
    for (const [workspaceId, { activity }] of workflows) for (const wait of activity.waiting) {
      if (running.has(`${workspaceId}:${wait.issueId}:${wait.agentName}`)) continue;
      const workerId = `multica-wait:${workspaceId}:${wait.issueId}:${wait.agentId}`;
      wanted.set(workerId, { workerId, ts, workspaceId, agent: 'omp', kind: 'idle', project: wait.identifier,
        nativeKind: 'main', multicaAgentName: wait.agentName, summary: `${MULTICA_WAIT} · ${wait.reason}` });
    }
    for (const [workerId, event] of sleepers) if (!wanted.has(workerId)) {
      state.ingest({ ...event, ts, kind: 'session_end' });
      sleepers.delete(workerId);
    }
    for (const [workerId, event] of wanted) {
      const prior = sleepers.get(workerId);
      if (!prior) state.ingest({ ...event, kind: 'session_start' });
      if (!prior || prior.summary !== event.summary) state.ingest(event);
      sleepers.set(workerId, event);
    }
    state.heartbeat([...wanted.keys()]);
  }
  const approvalNotices = ():ApprovalNotice[] => {
    const byIssue = new Map<string,ApprovalNotice>();
    for(const source of approvalSources.values())for(const notice of source.notices)
      byIssue.set(`${notice.workspaceId}:${notice.issueId}`,notice);
    return [...byIssue.values()].sort((a,b)=>a.identifier.localeCompare(b.identifier));
  };
  const activeKinds = new Set(['session_start','subagent_start','prompt','thinking','tool_start','tool_end','reply','error','test_pass','test_fail']);
  const protectedWaits = new Set(['Awaiting approval','Awaiting helper work','Awaiting continuation']);
  const sweep = () => {
    const time = now();
    for (const [id, row] of finished) if (time - row.at >= 600_000) finished.delete(id);
    for(const [sourceId,source] of sources)if(source.online&&time-source.at>60_000){
      source.online=false;
      if(source.metrics||[...active.keys()].some(id=>id.startsWith(`external:${sourceId}:`)))state.connection(source.host,false);
    }
    for (const [id, worker] of active) if (time - worker.at > 60_000) {
      state.ingest({ ...worker.event, ts: new Date(time).toISOString(), kind: worker.event.parentId ? 'subagent_end' : 'session_end' });
      active.delete(id);
    }
    const workers = state.snapshot().workers, byId = new Map(workers.map(w=>[w.workerId,w]));
    for(const [id, worker] of active){
      const w=byId.get(id);
      if(!w?.parentId || w.status!=='waiting' || protectedWaits.has(w.summary??'') || time-Date.parse(w.lastTs)<60_000)continue;
      const children=nativeFamilyIds(id,workers).slice(1);
      if(children.some(childId=>{const c=byId.get(childId);return c&&c.status!=='subagent_end'&&c.status!=='session_end'&&
        (protectedWaits.has(c.summary??'')||time-Date.parse(c.lastTs)<60_000||!['waiting','idle'].includes(c.status));}))continue;
      state.ingest({...worker.event,kind:'subagent_end',ts:new Date(time).toISOString()});
      active.delete(id);dormant.set(id,{at:time,parkedAt:time,state:w,event:worker.event});
    }
    for(const [id,worker] of dormant)if(time-worker.at>60_000)dormant.delete(id);
    for (const [id, at] of seen) if (time - at > 120_000) seen.delete(id);
    let expired = false;
    for(const [id,source] of approvalSources)if(time-source.at>90_000){approvalSources.delete(id);expired=true;}
    if(expired)options.onApprovals?.(approvalNotices());
    let workflowExpired = false;
    for (const [id, row] of workflows) if (time - row.at > 90_000) { workflows.delete(id); workflowExpired = true; }
    if (workflowExpired) {
      options.onChecks?.(ciChecks());
      syncStages();
    }
    syncSleepers();
  };
  const timer = (options.schedule??setInterval)(sweep, 5000); timer.unref?.();
  const reply = (res: ServerResponse, code: number, message: string) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ message }));
  };
  function sourceFor(id: string): Source | undefined {
    try {
      if (!lstatSync(configPath).isFile()) return;
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      if (![1, 2].includes(config.version) || !record(config.sources) || !Object.hasOwn(config.sources, id)) return;
      const source = config.sources[id];
      if (!record(source) || typeof source.token !== 'string' || !/^[a-f0-9]{64}$/.test(source.token) ||
          !record(source.host) || typeof source.host.kind !== 'string' || !hostKinds.has(source.host.kind) ||
          typeof source.host.id !== 'string' || !HOST_ID.test(source.host.id) || typeof source.host.name !== 'string') return;
      if (config.version === 1 && (typeof source.project !== 'string' || source.host.kind !== 'docker-sandbox' || source.host.id !== id)) return;
      if (config.version === 2 && (typeof source.workspaceId !== 'string' || !ID.test(source.workspaceId) ||
          (source.project !== undefined && typeof source.project !== 'string'))) return;
      if (source.workflow !== undefined && (config.version !== 2 || source.workflow !== true)) return;
      return source as Source;
    } catch { return; }
  }
  return {
    close() { (options.cancel??clearInterval)(timer); },
    approvalNotices,
    ciChecks,
    async handle(req: IncomingMessage, res: ServerResponse) {
      if (req.method !== 'POST') return reply(res, 405, 'POST required');
      if (req.headers.origin || req.headers['sec-fetch-site']) return reply(res, 403, 'Producer requests only');
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return reply(res, 415, 'JSON required');
      let packet: Record<string, unknown>;
      try {
        let length = 0; const chunks: Buffer[] = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 64 * 1024) return reply(res, 413, 'Batch too large');
          chunks.push(Buffer.from(chunk));
        }
        const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!record(data)) return reply(res, 400, 'Invalid packet');
        packet = data;
      } catch { return reply(res, 400, 'Invalid JSON'); }
      const sourceId = packet.sourceId;
      if (typeof sourceId !== 'string' || !ID.test(sourceId)) return reply(res, 401, 'Unknown source');
      const source = sourceFor(sourceId);
      const provided = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      if (!source || !/^[a-f0-9]{64}$/.test(provided) || !timingSafeEqual(Buffer.from(provided), Buffer.from(source.token))) return reply(res, 401, 'Invalid credential');
      if (packet.version !== 1 || !Array.isArray(packet.events) || packet.events.length > 100 ||
          (packet.wantSnapshot !== undefined && typeof packet.wantSnapshot !== 'boolean') ||
          (packet.heartbeat !== undefined && (!Array.isArray(packet.heartbeat) || packet.heartbeat.length > 256 || packet.heartbeat.some(id => typeof id !== 'string' || !ID.test(id))))) return reply(res, 400, 'Invalid batch');
      if(packet.approvalNotices !== undefined && (!source.workspaceId || !Array.isArray(packet.approvalNotices) || packet.approvalNotices.length>200 ||
        packet.approvalNotices.some(value=>!record(value)||typeof value.issueId!=='string'||!ID.test(value.issueId)||typeof value.identifier!=='string'||!ID.test(value.identifier))))
        return reply(res,400,'Invalid approval notices');
      const workflow = packet.workflow === undefined ? undefined : cleanWorkflow(packet.workflow);
      if (packet.workflow !== undefined && (!source.workflow || !workflow)) return reply(res,400,'Invalid workflow activity');
      if (source.workflow && (packet.events.length || packet.heartbeat?.length || packet.resources !== undefined)) return reply(res,400,'Workflow source cannot report runtime events');
      let resources: HostResources | undefined;
      if (packet.resources !== undefined) {
        const value = packet.resources;
        const safeBytes = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
        if (source.host.kind !== 'docker-sandbox' || !record(value) ||
            typeof value.sampledAt !== 'string' || !Number.isFinite(Date.parse(value.sampledAt)) ||
            Math.abs(now() - Date.parse(value.sampledAt)) > 120_000 ||
            typeof value.cpuCores !== 'number' || !Number.isFinite(value.cpuCores) || value.cpuCores < 0 || value.cpuCores > 1024 ||
            (value.cpuLimitCores !== undefined && (typeof value.cpuLimitCores !== 'number' || !Number.isFinite(value.cpuLimitCores) || value.cpuLimitCores <= 0 || value.cpuLimitCores > 1024)) ||
            !safeBytes(value.memoryBytes) || !safeBytes(value.diskUsedBytes) || !safeBytes(value.diskTotalBytes) ||
            (value.memoryLimitBytes !== undefined && !safeBytes(value.memoryLimitBytes)) ||
            Number(value.diskUsedBytes) > Number(value.diskTotalBytes)) return reply(res,400,'Invalid resources');
        resources = value as unknown as HostResources;
      }
      const pending: { id: string; event: RawEvent; activity?: Activity }[] = [];
      for (const value of packet.events) {
        if (!record(value) || typeof value.eventId !== 'string' || !ID.test(value.eventId) ||
            typeof value.workerId !== 'string' || !ID.test(value.workerId) ||
            (value.parentId !== undefined && (typeof value.parentId !== 'string' || !ID.test(value.parentId) || value.parentId === value.workerId)) ||
            typeof value.kind !== 'string' || !kinds.has(value.kind) || typeof value.agent !== 'string' || !agents.has(value.agent) ||
            typeof value.ts !== 'string' || !Number.isFinite(Date.parse(value.ts)) || Math.abs(now() - Date.parse(value.ts)) > 120_000 ||
            (value.category !== undefined && (typeof value.category !== 'string' || !categories.has(value.category))) ||
            (value.tokens !== undefined && (!Number.isSafeInteger(value.tokens) || Number(value.tokens) < 0 || Number(value.tokens) > 10_000_000)) ||
            (value.tokenTotal !== undefined && (!Number.isSafeInteger(value.tokenTotal) || Number(value.tokenTotal) < 0))) return reply(res, 400, 'Invalid event');
        const meeting=value.kind==='meeting'?cleanMeeting(value.meeting):undefined;
        if(value.kind==='meeting'&&(!meeting||value.nativeKind!=='main'||value.parentId))return reply(res,400,'Meetings require a main session');
        if(value.nativeKind!==undefined&&!['main','sub'].includes(String(value.nativeKind)))return reply(res,400,'Invalid native identity');
        const plan = value.plan === null ? null : value.plan === undefined ? undefined : cleanPlan(value.plan);
        if (value.plan !== undefined && value.plan !== null && !plan) return reply(res,400,'Invalid plan');
        if (value.planReview !== undefined && (value.kind !== 'plan' || typeof value.planReview !== 'string' || !PLAN_REVIEW_STATES.has(value.planReview as NonNullable<RawEvent['planReview']>))) return reply(res,400,'Invalid plan review state');
        const orchestration = cleanOrchestration(value.orchestration);
        if (value.orchestration !== undefined && value.orchestration !== null && !orchestration) return reply(res, 400, 'Invalid coordination');
        const prefix = `external:${sourceId}:`;
        pending.push({ id: `${sourceId}:${value.eventId}`, activity: readActivity(value.activity, value.ts), event: {
          ts: value.ts, agent: value.agent as RawEvent['agent'], workerId: prefix + value.workerId,
          ...(meeting?{meeting}:{}),
          ...(value.nativeKind?{nativeKind:value.nativeKind as 'main'|'sub'}:{}),
          ...(value.parentId ? { parentId: prefix + value.parentId } : {}), kind: value.kind as RawEvent['kind'],
          project: label(source.workspaceId ? value.project ?? source.project ?? 'Workspace' : source.project) ?? 'Workspace',
          ...(source.workspaceId ? {workspaceId: source.workspaceId} : {}),
          host: { ...source.host, name: label(source.host.name)! },
          ...(plan !== undefined ? {plan} : {}),
          ...(value.planReview !== undefined ? {planReview:value.planReview as RawEvent['planReview']} : {}),
          orchestration, placement: placementFor(orchestration),
          ...(value.tool ? { tool: value.kind === 'status' ? parseMood(value.tool) : label(value.tool, 48) } : {}),
          ...(value.category ? { category: value.category as RawEvent['category'] } : {}),
          ...(value.summary ? { summary: signals.has(value.kind) ? scrubText(value.summary) : label(value.summary) } : {}),
          ...(value.model ? { model: label(value.model) } : {}),
          ...(value.role ? { role: label(value.role) } : {}),
          ...(value.multicaAgentName ? { multicaAgentName: label(value.multicaAgentName, 64) } : {}),
          ...(value.isError === true ? { isError: true } : {}),
          ...(value.tokens !== undefined ? { tokens: Number(value.tokens) } : {}),
          ...(value.tokenTotal !== undefined ? { tokenTotal: Number(value.tokenTotal) } : {}),
        } });
      }
      // Only a fully validated, authenticated packet proves observer liveness.
      if (!source.workflow) {
        if(!sources.has(sourceId)&&sources.size>=1024)sources.delete(sources.keys().next().value!);
        sources.set(sourceId,{host:source.host,at:now(),online:true,metrics:!!resources||!!sources.get(sourceId)?.metrics});
        state.connection(source.host,true,source.workspaceId);
        if (resources) state.resources(source.host,source.workspaceId,resources);
      }
      if(packet.approvalNotices !== undefined){
        const notices = [...new Map((packet.approvalNotices as {issueId:string;identifier:string}[]).map(value=>[value.issueId,
          {issueId:value.issueId,identifier:value.identifier,workspaceId:source.workspaceId!} as ApprovalNotice])).values()];
        const before = JSON.stringify(approvalNotices());
        approvalSources.set(sourceId,{at:now(),notices});
        const after = approvalNotices();
        if(JSON.stringify(after)!==before)options.onApprovals?.(after);
      }
      sweep();
      for (const { id, event, activity } of pending) {
        if (seen.has(id)) continue;
        if (seen.size >= 10_000) seen.delete(seen.keys().next().value!);
        seen.set(id, now());
        // Older producers may still send meeting events. Drain those queues;
        // the current Office has no meeting area or meeting action.
        if (event.kind === 'meeting') continue;
        const sleeping=dormant.get(event.workerId);
        if(sleeping){
          sleeping.at=now();
          if(event.kind==='session_end'||event.kind==='subagent_end'){dormant.delete(event.workerId);continue;}
          if((!activeKinds.has(event.kind) && !(event.kind==='plan' && event.planReview && event.planReview!=='none'))||Date.parse(event.ts)<=sleeping.parkedAt){
            if(event.plan!==undefined)sleeping.state.plan=event.plan;
            if(event.tokenTotal!==undefined)sleeping.state.tokens=Math.max(sleeping.state.tokens,event.tokenTotal);
            continue;
          }
          dormant.delete(event.workerId);
          state.ingest({...withWorkflowStage(event),kind:'subagent_start',plan:event.plan??sleeping.state.plan,tokenTotal:event.tokenTotal??sleeping.state.tokens});
        }
        if (!active.has(event.workerId) && active.size+dormant.size >= 1024) continue;
        if (event.kind === 'subagent_end' && event.parentId && event.orchestration?.provider === 'multica') {
          if (finished.size >= 200) finished.delete(finished.keys().next().value!);
          finished.set(event.workerId, { at: now(), worker: {
            workerId: event.workerId, parentId: event.parentId, workspaceId: event.workspaceId,
            agent: event.agent, role: event.role, model: event.model, multicaAgentName: event.multicaAgentName,
            project: event.project, orchestration: event.orchestration, status: 'subagent_end', lastTs: event.ts,
            tokens: event.tokenTotal ?? 0, toolCalls: activity?.toolCalls ?? 0, filesTouched: activity?.editedFiles ?? 0,
            activity,
          } });
        } else finished.delete(event.workerId);
        state.ingest(withWorkflowStage(event));
        if (event.kind === 'session_end' || event.kind === 'subagent_end') active.delete(event.workerId);
        else {
          // A usage event advances the panel clock without changing the Office pose.
          const lastUsage = event.kind === 'usage' ? event.ts : active.get(event.workerId)?.lastUsage;
          active.set(event.workerId, { at: now(), event, activity, lastUsage });
        }
      }
      const live: string[] = [];
      for (const id of (packet.heartbeat ?? []) as string[]) {
        const key = `external:${sourceId}:${id}`, worker = active.get(key);
        if (worker) { worker.at = now(); live.push(key); }
        else {const sleeping=dormant.get(key);if(sleeping)sleeping.at=now();}
      }
      state.heartbeat(live);
      if (workflow) {
        const before = JSON.stringify(ciChecks());
        workflows.set(source.workspaceId!, { at: now(), activity: workflow, stages: new Map((workflow.stages ?? []).map(stage => [stage.issueId, stage])) });
        const after = ciChecks();
        if (JSON.stringify(after) !== before) options.onChecks?.(after);
        syncStages();
      }
      syncSleepers();
      const current = packet.wantSnapshot === true ? state.snapshot() : undefined;
      const visible = (w: {workerId:string;workspaceId?:string;host?:Host}) => source.workspaceId ? w.workspaceId === source.workspaceId : w.host?.kind === 'docker-sandbox' && w.host.id === sourceId;
      const visibleWorkers = current?.workers.filter(visible) ?? [];
      const visibleHostIds = new Set([source.host.id, ...visibleWorkers.map(w=>w.host?.id).filter((id):id is string=>!!id)]);
      const snapshot = current ? { version: 1, startedAt: current.startedAt, demo: false,
        workers: source.workflow ? visibleWorkers.map(w => {
          const report = active.get(w.workerId);
          if (!report) return w;
          return { ...w, activity: report.activity, reportedAt: new Date(report.at).toISOString(),
            lastActivityAt: report.lastUsage && Date.parse(report.lastUsage) > Date.parse(w.lastTs) ? report.lastUsage : w.lastTs };
        }) : visibleWorkers,
        ...(source.workflow ? { finishedHelpers: [...finished.values()].map(row => row.worker).filter(visible) } : {}),
        hosts: current.hosts?.filter(h=>source.workspaceId ? h.workspaceId===source.workspaceId : visibleHostIds.has(h.host.id)),
        meetings: current.meetings?.filter(m=>m.sourceId===sourceId),
        recent: current.recent.filter(visible).slice(-100) } : undefined;
      res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ accepted: true, missing: ((packet.heartbeat ?? []) as string[]).filter(id => !active.has(`external:${sourceId}:${id}`)&&!dormant.has(`external:${sourceId}:${id}`)), ...(snapshot ? { snapshot } : {}) }));
    },
  };
}
