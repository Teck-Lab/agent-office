// Observe documented OMP events only. Network delivery never gates tools or approvals.
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isOfficeTool, officeSignalFromResult } from './lib/office-tools.mjs';
import { createOfficeUsage, ompMessageTokens } from './lib/office-usage.mjs';
import { cleanPlan } from './lib/office-plan.mjs';
import { readMulticaTask, readMulticaIssueStatus } from './lib/multica-task.mjs';
const registry = new Map();
const key = value => createHash('sha256').update(value).digest('hex').slice(0, 32);
const categories = { read: 'read', edit: 'edit', write: 'edit', bash: 'bash', exec: 'bash', grep: 'search', find: 'search', glob: 'search', task: 'agent', eval: 'agent', wait: 'agent', todo: 'todo', web_search: 'web', fetch: 'web' };
const category = name => categories[name] ?? (/^(?:mcp[_.]|github(?:-projects)?[-_/])|\//.test(name) ? 'mcp' : 'other');
const safe = (value, length = 48) => typeof value === 'string' ? value.replace(/[^A-Za-z0-9_.:/@ -]/g, '').slice(0, length) : undefined;
const displayName = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64) || undefined : undefined;
// Rehydrate only canonical native state on this branch, never prompt text,
// arbitrary tool results, assignment descriptions or a different session.
export function readOfficePlan(ctx, liveGoal) {
  let goal = null, phases = [];
  for (const e of ctx.sessionManager.getBranch?.() ?? []) {
    if (e.type === 'mode_change') goal = e.data?.goal ?? null;
    if (e.type === 'custom' && e.customType === 'user_todo_edit' && Array.isArray(e.data?.phases)) phases = e.data.phases;
    const m = e.type === 'message' ? e.message : null;
    if (m?.role !== 'toolResult' || m.isError) continue;
    if (m.toolName === 'todo' && m.details?.op !== 'view' && Array.isArray(m.details?.phases)) phases = m.details.phases;
    if (m.toolName === 'goal' && m.details?.goal) goal = m.details.goal;
  }
  return cleanPlan({goal: liveGoal === undefined ? goal : liveGoal, phases}) ?? {goal:null,phases:[]};
}

const defaultConfigPath = () => process.env.AGENT_OFFICE_CONFIG ?? '/home/agent/.config/agent-office/producer.json';
const localOfficeHost = host => ['127.0.0.1', 'localhost', '[::1]'].includes(host) ||
  (process.env.AGENT_OFFICE_ALLOW_HTTP_LOCAL === '1' && host === 'host.docker.internal');
const validOfficeUrl = raw => { try {
  const url = new URL(raw);
  return url.pathname === '/api/ingest' && !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && localOfficeHost(url.hostname)));
} catch { return false; } };
export function createOfficeReporter({ readConfig = () => JSON.parse(readFileSync(defaultConfigPath(), 'utf8')), request = fetch,
  schedule = setTimeout, cancel = clearTimeout, now = Date.now } = {}) {
  const queue = []; let timer, inFlight, stopped = false, retry = 500;
  let current, currentStatus, currentPlan;
  function later(ms = 20) {
    if (timer || stopped) return;
    timer = schedule(() => { timer = null; void flush(); }, ms); timer.unref?.();
  }
  function publish(event) {
    if (stopped) return;
    if (queue.length >= 200) queue.shift();
    queue.push({ ...event, eventId: randomUUID(), ts: new Date(now()).toISOString(), agent: 'omp' });
    if (event.plan !== undefined || event.planReview !== undefined) {
      const prior = currentPlan?.workerId === event.workerId ? currentPlan : null;
      currentPlan = { ...event, kind: 'plan',
        ...(event.plan === undefined && prior?.plan !== undefined ? { plan: prior.plan } : {}),
        ...(event.planReview === undefined && prior?.planReview !== undefined ? { planReview: prior.planReview } : {}) };
    }
    if (['plan','usage','status','shout','celebrate','flip'].includes(event.kind)) {
      if (event.kind === 'status') currentStatus = event;
      if (current?.workerId === event.workerId && event.tokenTotal !== undefined) {
        current = { ...current, tokenTotal: event.tokenTotal, activity: event.activity ?? current.activity };
      }
    } else if (!['session_end','subagent_end'].includes(event.kind)) current = event;
    else if (current?.workerId === event.workerId) { current = undefined; currentStatus = undefined; currentPlan = undefined; }
    later();
  }
  async function flush() {
    if (inFlight || stopped) return inFlight;
    // Defer the body until inFlight is assigned. A missing/rotating config can
    // fail before the first await; clearing the latch inside an eager async
    // function then assigning its settled promise wedges all future heartbeats.
    inFlight = Promise.resolve().then(async () => {
      try {
        const config = readConfig();
        if (config.version !== 1 || !validOfficeUrl(config.url) || !/^[a-f0-9]{64}$/.test(config.token) || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$/.test(config.sourceId)) return;
        while (queue.length && now() - Date.parse(queue[0].ts) > 90_000) queue.shift();
        // Ingestion accepts 64 KiB. Burst tool activity and native helper
        // metadata must not wedge the queue behind an oversized 100-event batch.
        const events = []; let bytes = 512;
        while (events.length < 100 && queue[events.length]) {
          const candidate = queue[events.length], size = Buffer.byteLength(JSON.stringify(candidate)) + 1;
          if (bytes + size > 60 * 1024) { if (!events.length) { queue.shift(); continue; } break; }
          events.push(candidate); bytes += size;
        }
        const response = await request(config.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
          body: JSON.stringify({ version: 1, sourceId: config.sourceId, events, heartbeat: current ? [current.workerId] : [] }), signal: AbortSignal.timeout(1200) });
        if (response.status !== 202) { await response.body?.cancel(); throw Error('Office unavailable'); }
        const receipt = await response.json();
        const delivered = new Set(events.map(e => e.eventId));
        for (let i = queue.length - 1; i >= 0; i--) if (delivered.has(queue[i].eventId)) queue.splice(i, 1);
        retry = 500;
        if (current && receipt.missing?.includes(current.workerId)) {
          const previous = current;
          publish({ ...previous, kind: previous.parentId ? 'subagent_start' : 'session_start' });
          publish(previous);
          if (currentPlan?.workerId === previous.workerId) publish({ ...currentPlan, activity: previous.activity });
          if (currentStatus?.workerId === previous.workerId) publish({ ...previous, kind: 'status', summary: currentStatus.summary, tool: currentStatus.tool });
        }
      } catch { retry = Math.min(retry * 2, 10_000); }
    }).finally(() => { inFlight = null; if (queue.length || current) later(queue.length ? retry : 10_000); });
    return inFlight;
  }
  return { publish, flush, get pending() { return queue.length; }, async close() {
    if (timer) cancel(timer); timer = null;
    if (inFlight) await inFlight;
    await flush(); stopped = true; if (timer) cancel(timer); timer = null;
  } };
}

export default function activate(pi, dependencies = {}) {
  const reporter = dependencies.reporter ?? createOfficeReporter(dependencies);
  const usage = createOfficeUsage();
  let identity, session, startupGeneration = 0, planKey, liveGoal, retired = false, visible = false;
  const identityDeadline = Date.now() + 5000;
  let earlyEvents = [];
  let multicaTask, multicaPending = false, multicaLastAttempt = 0;
  let workflowPending = false, workflowLastAttempt = 0; const tools = new Map();
  // Only counters and the tool name leave the worker. Never send paths or tool input.
  const edited = new Set();
  let activity, activitySession, outcome;
  function recordTool(tool) {
    if (activity) activity = { ...activity, lastTool: tool, toolCalls: activity.toolCalls + 1 };
  }
  function recordEdit(tool, details, failed) {
    if (!activity || failed || !['write', 'edit'].includes(tool)) return;
    const path = details?.resolvedPath ?? details?.path;
    if (typeof path !== 'string' || !path || path.includes('://')) return;
    edited.add(key(path));
    activity = { ...activity, editedFiles: edited.size };
  }
  const planYolo = dependencies.planYolo ?? process.argv.includes('--plan-yolo');
  const planYoloProposals = new Set();
  let planYoloCompleted = false;
  let planReview = 'none';
  function setPlanReview(state, ctx) {
    if (planReview === state) return;
    planReview = state;
    emit('plan', ctx, { planReview: state });
  }
  function refreshWorkflow(ctx) {
    // The standalone observer gets issue status from this task's read-only lookup.
    if (process.env.AGENT_OFFICE_WORKFLOW_SOURCE === 'multica') return;
    const issueId = multicaTask?.coordination?.issueId;
    if (!issueId || ctx.agent?.kind === 'sub' || workflowPending || Date.now() - workflowLastAttempt < 15_000) return;
    workflowLastAttempt = Date.now(); workflowPending = true;
    const generation = startupGeneration;
    void Promise.resolve().then(() => dependencies.readMulticaIssueStatus?.(issueId) ?? readMulticaIssueStatus(issueId, { request: dependencies.request ?? fetch }))
      .then(workflow => {
        if (!workflow || retired || generation !== startupGeneration || !multicaTask) return;
        const old = multicaTask.coordination;
        if (old.workflowStatus === workflow.workflowStatus && old.workflowName === workflow.workflowName) return;
        multicaTask = { ...multicaTask, coordination: { ...old, ...workflow } };
        ensure(ctx);
      }).catch(() => {}).finally(() => { workflowPending = false; });
  }
  function resolveMultica(ctx) {
    if (!process.env.MULTICA_TASK_ID || multicaTask || multicaPending || Date.now() - multicaLastAttempt < 5000) return;
    multicaLastAttempt = Date.now(); multicaPending = true;
    void Promise.resolve().then(() => dependencies.readMulticaTask?.() ?? readMulticaTask({ request: dependencies.request ?? fetch }))
      .then(task => { if (task && !retired) { multicaTask = task; ensure(ctx); refreshWorkflow(ctx); } })
      .catch(() => {}).finally(() => { multicaPending = false; });
  }
  function ensure(ctx) {
    if (retired) return false;
    const nextSession = ctx.sessionManager.getSessionId();
    const agent = ctx.agent ?? { kind: 'main', id: 'Main', name: 'main' };
    const helper = agent.kind === 'sub';
    // Tool calls can start before Multica resolves the task identity.
    if (!activity || activitySession !== nextSession) {
      activitySession = nextSession;
      edited.clear();
      tools.clear();
      outcome = undefined;
      activity = { startedAt: new Date().toISOString(), toolCalls: 0, editedFiles: 0,
        ...(helper ? { helperId: safe(agent.id, 64) } : {}) };
    }
    if (!helper && process.env.MULTICA_TASK_ID && !multicaTask && Date.now() < identityDeadline) {
      resolveMultica(ctx);
      return false;
    }
    const parent = helper ? registry.get(agent.parentId) : undefined;
    const orchestration = parent ? parent.orchestration : helper ? null : multicaTask?.coordination ?? null;
    const started = !identity || !visible || nextSession !== session;
    const ownershipChanged = !started && JSON.stringify(identity.orchestration) !== JSON.stringify(orchestration);
    if (started && identity && visible) reporter.publish({ ...identity, kind: identity.parentId ? 'subagent_end' : 'session_end' });
    if (started) { planKey = undefined; liveGoal = undefined; }
    session = nextSession;
    const multicaAgentName = displayName(process.env.MULTICA_AGENT_NAME) ?? parent?.multicaAgentName;
    // Different Multica tasks can share an OMP session and agent ID. Keep
    // their observer identities separate across concurrent processes.
    identity = { workerId: key(`${process.env.MULTICA_WORKSPACE_ID ?? ''}:${multicaTask?.coordination?.taskId ?? process.env.MULTICA_TASK_ID ?? ''}:${session}:${agent.id}`), ...(parent ? { parentId: parent.workerId } : {}),
      nativeKind: helper ? 'sub' : 'main',
      activity: { ...activity, modelReplies: usage.replies(ctx), runningTool: tools.values().next().value?.data.tool },
      role: helper ? displayName(agent.name) : displayName(process.env.MULTICA_AGENT_NAME) ?? displayName(agent.name), model: safe(ctx.model?.id, 64),
      ...(multicaAgentName ? { multicaAgentName } : {}),
      orchestration, placement: orchestration && !['coordinator','leader','solo'].includes(orchestration.role) ? 'cloud' : 'office',
      ...(multicaTask?.project ? { project: safe(multicaTask.project, 64) } : {}), tokenTotal: usage.total(ctx) };
    registry.set(agent.id, identity);
    visible = true;
    const plan = readOfficePlan(ctx, liveGoal), nextKey = JSON.stringify(plan);
    if (started) {
      reporter.publish({ ...identity, kind: parent ? 'subagent_start' : 'session_start', plan });
      if (planReview !== 'none') reporter.publish({ ...identity, kind: 'plan', planReview });
    }
    else if (nextKey !== planKey || ownershipChanged) reporter.publish({ ...identity, kind: 'plan', plan });
    if (earlyEvents.length) {
      for (const pending of earlyEvents) if (pending.session === nextSession) reporter.publish({ ...identity, kind: pending.kind, ...pending.extra });
      earlyEvents = [];
    }
    planKey = nextKey;
    return true;
  }
  function emit(kind, ctx, extra = {}) {
    if (ensure(ctx)) reporter.publish({ ...identity, kind, ...extra });
    else if (!retired && process.env.MULTICA_TASK_ID && Date.now() < identityDeadline && earlyEvents.length < 64)
      earlyEvents.push({ session: ctx.sessionManager.getSessionId(), kind, extra });
  }
  const on = (name, handler) => pi.on(name, (event, ctx) => {
    try { handler(event, ctx); } catch { /* Best-effort observer; never affect a model turn. */ }
  });
  function refresh(ctx) {
    const generation = ++startupGeneration;
    liveGoal = undefined; planKey = undefined;
    const announce = () => { try {
      if (generation !== startupGeneration || retired) return;
      resolveMultica(ctx);
      refreshWorkflow(ctx);
      const ready = ensure(ctx);
      // Also observe human /todo edits while idle, without inspecting prompts.
      if (typeof ctx.setTimeout === 'function') ctx.setTimeout(announce, ready ? 5000 : 50);
    } catch { /* Observer only. */ } };
    if (typeof ctx.setTimeout === 'function') ctx.setTimeout(announce, 0);
    else announce();
  }
  for (const name of ['session_start','session_switch','session_branch','session_tree']) on(name, (_e, ctx) => {
    retired = false;
    planReview = ctx.getPendingPlanReview?.() ? 'awaiting' :
      ctx.sessionModes?.getState?.()?.plan === 'active' ? 'planning' :
      ctx.sessionModes?.getState?.()?.plan === 'paused' ? 'paused' :
      planYolo && !planYoloCompleted && ctx.agent?.kind === 'main' ? 'planning' : 'none';
    refresh(ctx);
  });
  on('mode_changed', (e, ctx) => {
    if (e.state?.plan === 'active') setPlanReview('planning', ctx);
    else if (e.state?.plan === 'paused') setPlanReview('paused', ctx);
    else if (planReview === 'planning' || planReview === 'paused') setPlanReview('none', ctx);
  });
  on('plan_review_requested', (_e, ctx) => setPlanReview('awaiting', ctx));
  on('plan_review_resolved', (e, ctx) => {
    const choice = e.choice;
    setPlanReview(['execute', 'compact', 'keep'].includes(choice) ? 'approved' :
      choice === 'refine' ? 'revision_requested' : 'dismissed', ctx);
  });
  const wake = ctx => { if (retired) { retired = false; activity = undefined; refresh(ctx); } };
  on('before_agent_start', (_e, ctx) => { wake(ctx); emit('prompt', ctx); });
  on('agent_start', (_e, ctx) => { wake(ctx); emit('thinking', ctx); });
  // OMP 19.1+ emits execution events for Bash and call/result events for its
  // nested tool commands. Observe names only, never shell text or MCP payloads.
  function startTool(e, ctx) {
    if (tools.has(e.toolCallId)) return;
    ensure(ctx);
    const path = e.toolName === 'write' ? e.args?.path : undefined;
    const route = typeof path === 'string' && path.startsWith('xd://') ? path.slice(5) : undefined;
    const name = route && pi.getAllTools?.().some(t => t.name === route) ? route : e.toolName;
    if (planYolo && ctx.agent?.kind === 'main' && (name === 'propose' || route === 'propose'))
      planYoloProposals.add(e.toolCallId);
    const tool = safe(name) ?? 'tool', messaging = path?.startsWith('agent://');
    const data = { tool, category: messaging ? 'agent' : isOfficeTool(name) ? 'mcp' : category(tool),
      summary: messaging ? 'Messaging helper' : `Executing ${tool}` };
    recordTool(tool);
    tools.set(e.toolCallId, { data, parent: e.parentToolCallId });
    emit('tool_start', ctx, data);
  }
  function finishTool(id, ctx, result, isError) {
    const active = tools.get(id);
    if (!active) return;
    tools.delete(id);
    const { data } = active;
    recordEdit(data.tool, result?.details, isError);
    emit('tool_end', ctx, { ...data, isError: isError === true });
    if (planYoloProposals.delete(id) && isError === false && result?.details?.planExists === true) {
      planYoloCompleted = true;
      setPlanReview('auto_approved', ctx);
    }
    const signal = !isError ? officeSignalFromResult(data.tool, result) : null;
    if (signal) emit(signal.kind, ctx, {
      ...(signal.summary ? { summary: signal.summary } : {}), ...(signal.tool ? { tool: signal.tool } : {}) });
    if (!tools.size) emit('thinking', ctx);
  }
  on('tool_execution_start', startTool);
  on('tool_call', (e, ctx) => {
    if (e.parentToolCallId) startTool(e, ctx);
  });
  on('tool_result', (e, ctx) => {
    if (e.parentToolCallId) finishTool(e.toolCallId, ctx, e, e.isError);
  });
  on('tool_execution_end', (e, ctx) => {
    // A denied or interrupted command can lack its own result.
    for (const [id, active] of tools) {
      if (active.parent === e.toolCallId) finishTool(id, ctx, undefined, true);
    }
    finishTool(e.toolCallId, ctx, e.result, e.isError);
  });
  on('tool_approval_requested', (_e, ctx) => emit('waiting', ctx, { summary: 'Awaiting approval' }));
  on('tool_approval_resolved', (_e, ctx) => emit(tools.size ? 'thinking' : 'idle', ctx));
  on('agent_end', (e, ctx) => {
    if (ctx.agent?.kind === 'sub' && !e.willContinue && !e.awaitingAsyncWork) {
      if (ensure(ctx)) reporter.publish({ ...identity, kind: identity.parentId ? 'subagent_end' : 'session_end',
        activity: { ...identity.activity, outcome: outcome ?? 'ended' } });
      // Retire the seat, not the native helper. Only a real new turn revives
      // it; timer refreshes, late usage and plan events cannot resurrect it.
      retired = true; visible = false; ++startupGeneration;
      return;
    }
    emit('waiting', ctx, e.awaitingAsyncWork ? {summary:'Awaiting helper work'} : e.willContinue ? {summary:'Awaiting continuation'} : {});
  });
  on('goal_updated', (e, ctx) => {
    if (!ensure(ctx)) return;
    liveGoal = e.goal ?? null;
    ensure(ctx);
  });
  on('message_end', (e, ctx) => {
    if (e.message?.role === 'assistant') {
      outcome = ({ stop: 'completed', error: 'failed', aborted: 'cancelled' })[e.message.stopReason];
    }
    // Tool results have been persisted by this point, including successful
    // todo changes. Failed calls/view reads cannot replace the canonical list.
    if (e.message?.role === 'toolResult' && ['todo','goal'].includes(e.message.toolName)) ensure(ctx);
    if (ompMessageTokens(e.message) !== undefined) {
      const previous = usage.total(ctx), total = usage.observe(e.message, ctx);
      if (total !== previous) emit('usage', ctx, { tokenTotal: total });
    }
    if (e.message?.role === 'assistant' && ['error','aborted'].includes(e.message.stopReason)) emit('error', ctx, { summary: 'Turn interrupted or failed' });
  });
  // Native helpers can remain reusable after their Office seat has retired.
  pi.on('session_shutdown', async (_e, ctx) => {
    ++startupGeneration;
    try {
      if (!ensure(ctx)) {
        if (registry.get(ctx.agent?.id)?.workerId === identity?.workerId) registry.delete(ctx.agent.id);
        await reporter.close(); return;
      }
      reporter.publish({ ...identity, kind: identity.parentId ? 'subagent_end' : 'session_end' });
      if (registry.get(ctx.agent?.id)?.workerId === identity.workerId) registry.delete(ctx.agent.id);
      // Shutdown is the only awaited handler: preserve the final event before process exit.
      await reporter.close();
    } catch { /* Exit stays bounded by the reporter deadline. */ }
  });
}
