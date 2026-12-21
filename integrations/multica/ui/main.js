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
  port.postMessage({ id: `resize-${++sequence}`, kind: 'ui.resize', height: root.scrollHeight });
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
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// Multica owns the frame and sends resolved theme tokens over the bridge.
document.head.append(element('style', `
  :root { color-scheme:var(--color-scheme,light dark) }
  #root { padding:4px; font:400 var(--text-caption,12px)/1.45 var(--font-ui,system-ui);
    font-variant-numeric:tabular-nums; overflow-wrap:anywhere; color:var(--foreground,inherit) }
  .bar, summary, .row, .metric { display:flex; align-items:center; gap:7px; min-width:0 }
  .bar { flex-wrap:wrap; justify-content:space-between; padding-right:6px; gap:2px 6px }
  .subtle, .meta, .metric, .elapsed { color:var(--muted-foreground,inherit) }
  .scope, summary { cursor:pointer; padding:5px 6px; border-radius:var(--radius-button,5px); font-weight:500 }
  .scope { position:relative; padding:0 }
  select { font:inherit; appearance:none; padding:5px 22px 5px 6px; cursor:pointer;
    color:inherit; background:transparent; border:none; border-radius:inherit }
  option { color:var(--foreground); background:var(--background) }
  summary { list-style:none }
  summary::-webkit-details-marker { display:none }
  .scope:hover, summary:hover { background:var(--surface-hover,#8881) }
  :focus-visible { outline:2px solid var(--ring,currentColor); outline-offset:-2px }
  summary::after, .scope::after { content:''; flex:none; width:10px; height:10px;
    background:var(--faint-foreground,var(--muted-foreground,currentColor));
    clip-path:polygon(25% 12%,36% 1%,85% 50%,36% 99%,25% 88%,63% 50%) }
  details[open] > summary::after, .scope::after { transform:rotate(90deg) }
  .scope::after { position:absolute; right:6px; top:calc(50% - 5px); pointer-events:none }
  .agent { margin-inline-start:var(--indent) }
  .agent summary { font-size:var(--text-label,13px) }
  .dot { width:7px; height:7px; border-radius:50%; flex:none; background:var(--state); align-self:flex-start; margin-top:6px }
  .info { min-width:0; flex:1 }
  .row { align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:1px 6px }
  .elapsed, .meta { font-size:var(--text-caption,12px); font-weight:400 }
  .elapsed { white-space:nowrap }
  .details { margin:0 6px 6px 20px; display:grid; gap:3px }
  .metric { justify-content:space-between; padding:1px 6px 1px 14px; flex-wrap:wrap }
  .host { padding:4px 6px 6px }
  .host .row { padding:0 6px 3px; font-weight:500 }
  .note { padding:4px 6px; font-size:var(--text-caption,12px) }
`));
const root = document.getElementById('root');
if (typeof ResizeObserver === 'function') new ResizeObserver(resize).observe(root);
const bar = element('div', '', 'bar');
const heading = element('span', '', 'subtle');
const picker = element('label', '', 'scope');
const scope = element('select');
scope.setAttribute('aria-label', 'Activity scope');
for (const [value, title] of [['issue', 'This issue'], ['workspace', 'Workspace']]) {
  const option = element('option', title);
  option.value = value;
  scope.append(option);
}
picker.append(scope);
bar.append(picker, heading);
let nextRefresh;
let refreshId = 0;
scope.addEventListener('change', () => {
  clearTimeout(nextRefresh);
  heading.textContent = '';
  workers.replaceChildren();
  history.rows.replaceChildren();
  history.box.hidden = hosts.box.hidden = true;
  status.textContent = 'Loading activity…';
  void refresh();
});
const workers = element('div');
const status = element('div', 'Connecting to Multica…', 'note subtle');
status.setAttribute('role', 'status');
function disclosure(title) {
  const box = element('details');
  const label = element('summary', title);
  const rows = element('div');
  box.append(label, rows);
  box.addEventListener('toggle', resize);
  return { box, label, rows };
}
const history = disclosure('Recently ended');
const hosts = disclosure('Sandbox resources');
history.box.hidden = hosts.box.hidden = true;
root.append(bar, workers, history.box, hosts.box, status);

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
  const { box, label: summary, rows } = disclosure();
  box.className = 'agent';
  box.style.setProperty('--indent', `${depth * 12}px`);
  box.dataset.worker = w.id;
  rows.className = 'details subtle';
  const state = w.outcome || w.status;
  const waiting = !w.outcome && w.summary?.startsWith('Awaiting ');
  const quiet = !w.outcome && !waiting && age >= 120_000;
  const runningTool = !w.outcome && (w.runningTool || (state === 'tool_start' && w.lastTool));
  const stateLabel = waiting ? w.summary : runningTool ? 'Using tool' : labels[state] ?? 'Working';
  const warning = ['failed', 'error', 'test_fail'].includes(state);
  const dot = element('span', '', 'dot');
  dot.style.setProperty('--state', warning ? 'var(--destructive,#cf4955)' :
    w.outcome || state === 'idle' ? 'var(--muted-foreground,currentColor)' :
    quiet || waiting || state === 'waiting' ? 'var(--warning,#b88419)' : 'var(--success,#209b82)');
  dot.setAttribute('aria-hidden', 'true');
  const info = element('div', '', 'info');
  const line = element('div', '', 'row');
  line.append(element('span', label || 'Agent'));
  if (Number.isFinite(elapsed)) line.append(element('span', duration(elapsed), 'elapsed'));
  const detail = runningTool && !waiting ? runningTool : '';
  const activity = [quiet && 'Quiet', stateLabel, detail].filter(Boolean).join(' · ');
  info.append(line, element('div', activity, 'meta'));
  summary.append(dot, info);
  const context = [w.outcome && w.agent, w.parentId && w.role !== label && w.role, w.model].filter(Boolean);
  if (context.length) rows.append(element('div', context.join(' · ')));
  const tools = [runningTool && !waiting ? 'Running ' + runningTool : w.lastTool && 'Last tool ' + w.lastTool,
    Number.isInteger(w.toolCalls) && `${w.toolCalls} tool call${w.toolCalls === 1 ? '' : 's'}`,
    Number.isInteger(w.editedFiles) && `${w.editedFiles} file${w.editedFiles === 1 ? '' : 's'} edited`,
    Number.isInteger(w.modelReplies) && `${w.modelReplies} model ${w.modelReplies === 1 ? 'reply' : 'replies'}`,
    Number.isInteger(w.tokens) && `${w.tokens.toLocaleString()} tokens`].filter(Boolean);
  if (tools.length) rows.append(element('div', tools.join(' · ')));
  const timing = [Number.isFinite(elapsed) && duration(elapsed) + (w.outcome ? ' total' : ' elapsed'),
    Number.isFinite(age) && (w.outcome ? 'Ended ' : 'Last activity ') + duration(age) + ' ago',
    !w.outcome && Number.isFinite(reportAge) && 'Last report ' + duration(reportAge) + ' ago'].filter(Boolean);
  if (timing.length) rows.append(element('div', timing.join(' · ')));
  return box;
}

// Keep expanded rows and keyboard focus when a new snapshot replaces the list.
function renderAgents(container, agents, now) {
  const previous = new Map(Array.from(container.children, row => [row.dataset.worker, row]));
  let focus;
  container.replaceChildren(...agents.map(agent => {
    const row = agentRow(agent, now);
    const old = previous.get(agent.id);
    if (old?.open) row.open = true;
    if (old && old.firstElementChild === document.activeElement) focus = row.firstElementChild;
    return row;
  }));
  focus?.focus({ preventScroll: true });
}

async function refresh() {
  const requestId = ++refreshId;
  scope.setAttribute('aria-busy', 'true');
  try {
    if (issueId === undefined) {
      const context = await call('GET', '/context');
      if (requestId !== refreshId) return;
      if (!context?.workspace?.id || !context.issue?.id) throw Error('Missing Multica issue context');
      issueId = context.issue.id;
    }
    const result = await call('POST', '/hooks/live_status', { trigger: 'ui', ...(scope.value === 'workspace' ? {} : { issue_id: issueId }) });
    if (requestId !== refreshId) return;
    const data = result?.output ?? result;
    if (!Array.isArray(data?.workers) || !Array.isArray(data?.hosts)) throw Error(result?.error ?? 'Invalid live status');
    const now = Date.now();
    const helpers = data.workers.filter(w => w.parentId).length;
    const parents = data.workers.length - helpers;
    heading.textContent = `${parents} agent${parents === 1 ? '' : 's'} · ${helpers} subagent${helpers === 1 ? '' : 's'}`;
    renderAgents(workers, data.workers, now);
    if (!data.workers.length) workers.append(element('div', 'No active agents.', 'note subtle'));
    const finished = data.finished ?? [];
    history.box.hidden = !finished.length;
    history.label.textContent = `Recently ended (${finished.length})`;
    renderAgents(history.rows, finished, now);
    hosts.box.hidden = !data.hosts.length;
    hosts.rows.replaceChildren();
    for (const host of data.hosts) {
      const r = host.resources;
      const block = element('div', '', 'host');
      const heading = element('div', '', 'row');
      heading.append(element('span', host.name), element('span', host.online ? 'Online' : 'Offline', 'subtle'));
      block.append(heading);
      if (r) {
        const metrics = [
          ['CPU', `${r.cpuCores.toFixed(2)}${r.cpuLimitCores ? ' / ' + r.cpuLimitCores : ''} cores`],
          ['Memory', bytes(r.memoryBytes) + (r.memoryLimitBytes ? ' / ' + bytes(r.memoryLimitBytes) : '')],
          ['Disk', bytes(r.diskUsedBytes) + ' / ' + bytes(r.diskTotalBytes)],
        ];
        for (const [title, value] of metrics) {
          const metric = element('div', '', 'metric');
          metric.append(element('span', title), element('span', value));
          block.append(metric);
        }
      }
      hosts.rows.append(block);
    }
    status.textContent = 'Updated ' + new Date(now).toLocaleTimeString();
  } catch {
    if (requestId !== refreshId) return;
    heading.textContent = '';
    workers.replaceChildren();
    hosts.box.hidden = history.box.hidden = true;
    hosts.rows.replaceChildren();
    history.rows.replaceChildren();
    status.textContent = 'Live status unavailable. Retrying in 15 seconds.';
  } finally {
    if (requestId === refreshId) {
      resize();
      scope.setAttribute('aria-busy', 'false');
      nextRefresh = setTimeout(refresh, 15_000);
    }
  }
}
refresh();
