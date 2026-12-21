// Multica hosts this single file in a sandboxed iframe; all data uses its host bridge.
const port = globalThis.__multicaPluginBridgePortV2;
if (!(port instanceof MessagePort)) throw Error('Multica surface bridge is unavailable');
delete globalThis.__multicaPluginBridgePortV2;

const pending = new Map();
let sequence = 0;
let issueId;
port.onmessage = ({ data }) => {
  if (data?.kind === 'theme') {
    for (const [name, value] of Object.entries(data.theme ?? {})) document.documentElement.style.setProperty(name, value);
    return;
  }
  const request = pending.get(data?.id);
  if (!request) return;
  pending.delete(data.id);
  clearTimeout(request.timer);
  if (data.ok) request.resolve(data.data);
  else request.reject(Error(data.error ?? 'Multica request failed'));
};
port.start();

function call(method, path, body) {
  const id = `office-${++sequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Error('Multica did not respond'));
    }, 12_000);
    pending.set(id, { resolve, reject, timer });
    port.postMessage({ id, kind: 'action', method, path, body });
  });
}
function resize() {
  port.postMessage({ id: `resize-${++sequence}`, kind: 'ui.resize', height: document.body.scrollHeight + 16 });
}
function bytes(value) {
  if (!Number.isFinite(value)) return 'unknown';
  const gib = value / 1073741824;
  return `${gib >= 10 ? gib.toFixed(0) : gib.toFixed(1)} GiB`;
}
function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`;
}
function element(tag, text, style) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (style) node.style.cssText = style;
  return node;
}
const muted = 'color:var(--muted-foreground,inherit);font-size:12px;line-height:1.55';
const rule = '1px solid var(--border,#8884)';
const root = document.getElementById('root');
root.style.cssText = 'padding:10px 12px;display:grid;gap:8px;color:var(--foreground);font:13px/1.45 var(--font-ui,system-ui);overflow-wrap:anywhere;font-variant-numeric:tabular-nums';
const heading = element('strong');
const scope = element('select', '', 'justify-self:start;color:inherit;background:var(--background,transparent);font:inherit;border:1px solid var(--border,#8884);border-radius:5px;padding:3px 6px');
scope.setAttribute('aria-label', 'Activity scope');
for (const [value, title] of [['issue', 'This issue'], ['workspace', 'Workspace']]) {
  const option = element('option', title);
  option.value = value;
  scope.append(option);
}
let nextRefresh;
scope.addEventListener('change', () => {
  clearTimeout(nextRefresh);
  heading.textContent = '';
  workers.replaceChildren();
  history.box.hidden = hosts.box.hidden = true;
  status.textContent = 'Loading activity…';
  void refresh();
});
const workers = element('div');
const status = element('div', 'Connecting to Multica…', muted);
status.setAttribute('role', 'status');
function disclosure(title) {
  const box = element('details');
  const label = element('summary', title, 'cursor:pointer;font-weight:600');
  const rows = element('div');
  box.append(label, rows);
  box.addEventListener('toggle', resize);
  return { box, label, rows };
}
const history = disclosure('Recently ended');
const hosts = disclosure('Sandbox resources');
history.box.hidden = hosts.box.hidden = true;
root.append(scope, heading, workers, history.box, hosts.box, status);

const labels = {
  tool_start: 'Using tool', tool_end: 'Working', thinking: 'Thinking', prompt: 'Starting',
  waiting: 'Waiting', idle: 'Idle', error: 'Error', completed: 'Completed', failed: 'Failed',
  cancelled: 'Cancelled', ended: 'Ended', test_fail: 'Test failed', test_pass: 'Test passed',
};
function agentRow(w, now) {
  const age = now - Date.parse(w.lastTs);
  const reportAge = now - Date.parse(w.reportedAt);
  const elapsed = (w.outcome ? Date.parse(w.lastTs) : now) - Date.parse(w.startedAt);
  const label = w.parentId ? w.helperId || w.role || 'Subagent' : w.agent;
  const depth = Math.min(w.depth ?? (w.parentId && !w.outcome ? 1 : 0), 4);
  const item = element('div', '', `padding:8px 0;border-top:${rule};` +
    (depth ? `margin-left:${depth * 12}px;border-left:${rule};padding-left:10px` : ''));
  const line = element('div', '', 'display:flex;gap:4px 10px;justify-content:space-between;align-items:baseline;flex-wrap:wrap');
  const state = w.outcome || w.status;
  const waiting = !w.outcome && w.summary?.startsWith('Awaiting ');
  const quiet = !w.outcome && !waiting && age >= 120_000;
  const runningTool = !w.outcome && (w.runningTool || (state === 'tool_start' && w.lastTool));
  const stateLabel = waiting ? w.summary : runningTool ? 'Using tool' : labels[state] ?? 'Working';
  const warning = ['failed', 'error', 'test_fail'].includes(state);
  const dot = element('span', '●', 'font-size:10px;color:' + (warning ? 'var(--destructive,#cf4955)' :
    w.outcome || state === 'idle' ? 'currentColor' : quiet || state === 'waiting' ? '#b88419' : '#209b82'));
  dot.setAttribute('aria-hidden', 'true');
  const badge = element('span', '', muted);
  badge.append(dot, ' ' + (quiet ? 'Quiet · ' : '') + stateLabel);
  line.append(element('strong', label), badge);
  item.append(line);
  const context = [w.outcome && w.agent, w.parentId && w.role !== label && w.role, w.model].filter(Boolean);
  if (context.length) item.append(element('div', context.join(' · '), muted));
  const tools = [runningTool && !waiting ? 'Running ' + runningTool : w.lastTool && 'Last tool ' + w.lastTool,
    Number.isInteger(w.toolCalls) && `${w.toolCalls} tool call${w.toolCalls === 1 ? '' : 's'}`,
    Number.isInteger(w.editedFiles) && `${w.editedFiles} file${w.editedFiles === 1 ? '' : 's'} edited`,
    Number.isInteger(w.modelReplies) && `${w.modelReplies} model ${w.modelReplies === 1 ? 'reply' : 'replies'}`,
    Number.isInteger(w.tokens) && `${w.tokens.toLocaleString()} tokens`].filter(Boolean);
  if (tools.length) item.append(element('div', tools.join(' · '), muted));
  const timing = [Number.isFinite(elapsed) && duration(elapsed) + (w.outcome ? ' total' : ' elapsed'),
    Number.isFinite(age) && (w.outcome ? 'Ended ' : 'Last activity ') + duration(age) + ' ago',
    !w.outcome && Number.isFinite(reportAge) && 'Last report ' + duration(reportAge) + ' ago'].filter(Boolean);
  if (timing.length) item.append(element('div', timing.join(' · '), muted));
  return item;
}

async function refresh() {
  scope.disabled = true;
  try {
    if (issueId === undefined) {
      const context = await call('GET', '/context');
      if (!context?.workspace?.id || !context.issue?.id) throw Error('Missing Multica issue context');
      issueId = context.issue.id;
    }
    const result = await call('POST', '/hooks/live_status', { trigger: 'ui', ...(scope.value === 'workspace' ? {} : { issue_id: issueId }) });
    const data = result?.output ?? result;
    if (!Array.isArray(data?.workers) || !Array.isArray(data?.hosts)) throw Error(result?.error ?? 'Invalid live status');
    const now = Date.now();
    const helpers = data.workers.filter(w => w.parentId).length;
    const parents = data.workers.length - helpers;
    heading.textContent = `${parents} agent${parents === 1 ? '' : 's'} · ${helpers} subagent${helpers === 1 ? '' : 's'}`;
    workers.replaceChildren(...data.workers.map(w => agentRow(w, now)));
    if (!data.workers.length) workers.append(element('div', 'No active agents reported. Check the OMP connection if a run is in progress.', muted));
    const finished = data.finished ?? [];
    history.box.hidden = !finished.length;
    history.label.textContent = `Recently ended (${finished.length})`;
    history.rows.replaceChildren(...finished.map(w => agentRow(w, now)));
    hosts.box.hidden = !data.hosts.length;
    hosts.rows.replaceChildren();
    for (const host of data.hosts) {
      const r = host.resources;
      const cpu = r ? `${r.cpuCores.toFixed(2)}${r.cpuLimitCores ? ' / ' + r.cpuLimitCores : ''} cores` : '';
      const memory = r ? `${bytes(r.memoryBytes)}${r.memoryLimitBytes ? ' / ' + bytes(r.memoryLimitBytes) : ''} RAM` : '';
      const disk = r ? `${bytes(r.diskUsedBytes)} / ${bytes(r.diskTotalBytes)} disk` : '';
      hosts.rows.append(element('div', [host.name, host.online ? 'Online' : 'Offline', cpu, memory, disk].filter(Boolean).join(' · '), muted));
    }
    status.textContent = 'Updated ' + new Date(now).toLocaleTimeString();
  } catch (error) {
    heading.textContent = '';
    workers.replaceChildren();
    hosts.box.hidden = history.box.hidden = true;
    hosts.rows.replaceChildren();
    history.rows.replaceChildren();
    status.textContent = 'Live status unavailable. Retrying in 15 seconds.';
  } finally {
    resize();
    scope.disabled = false;
    nextRefresh = setTimeout(refresh, 15_000);
  }
}
refresh();
