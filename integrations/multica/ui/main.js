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
  if (data.ok) request.resolve(data.data);
  else request.reject(Error(data.error ?? 'Multica request failed'));
};
port.start();

function call(method, path, body) {
  const id = `office-${++sequence}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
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
function row(parent, title, detail) {
  const item = document.createElement('div');
  item.style.cssText = 'padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius-card,8px);display:grid;gap:3px';
  const strong = document.createElement('strong');
  strong.textContent = title;
  const small = document.createElement('span');
  small.style.color = 'var(--muted-foreground)';
  small.textContent = detail;
  item.append(strong, small);
  parent.append(item);
  return item;
}

const root = document.getElementById('root');
root.style.cssText = 'padding:12px 14px;display:grid;gap:10px;background:var(--background);color:var(--foreground);font:var(--text-body) var(--font-ui)';
const heading = document.createElement('strong');
const workers = document.createElement('div');
const hosts = document.createElement('div');
const status = document.createElement('small');
workers.style.cssText = hosts.style.cssText = 'display:grid;gap:6px';
status.style.color = 'var(--muted-foreground)';
root.append(heading, workers, hosts, status);

async function refresh() {
  try {
    const result = await call('POST', '/hooks/live_status', issueId ? { issue_id: issueId } : {});
    const data = result?.output ?? result;
    if (!Array.isArray(data?.workers) || !Array.isArray(data?.hosts)) throw Error(result?.error ?? 'Invalid live status');
    workers.replaceChildren();
    hosts.replaceChildren();
    heading.textContent = `${data.workers.length} active agent${data.workers.length === 1 ? '' : 's'}`;
    if (!data.workers.length) row(workers, 'No active agents', 'The next OMP run will appear here.');
    for (const worker of data.workers) {
      const label = worker.parentId ? `↳ ${worker.role ?? 'Helper'}` : worker.agent;
      row(workers, label, [worker.status, worker.model, worker.summary].filter(Boolean).join(' · '));
    }
    for (const host of data.hosts) {
      const resources = host.resources;
      const cpu = resources ? `${resources.cpuCores.toFixed(2)}${resources.cpuLimitCores ? ` / ${resources.cpuLimitCores}` : ''} cores` : 'CPU unavailable';
      const memory = resources ? `${bytes(resources.memoryBytes)}${resources.memoryLimitBytes ? ` / ${bytes(resources.memoryLimitBytes)}` : ''} RAM` : 'RAM unavailable';
      const disk = resources ? `${bytes(resources.diskUsedBytes)} / ${bytes(resources.diskTotalBytes)} disk` : 'Disk unavailable';
      row(hosts, `${host.name} · ${host.online ? 'online' : 'offline'}`, `${cpu} · ${memory} · ${disk}`);
    }
    if (!data.hosts.length) row(hosts, 'No sandbox metrics', 'Resource reporting has not connected.');
    status.textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (error) {
    status.textContent = `Live status unavailable: ${error.message}`;
  }
  resize();
}
call('GET', '/context').then(context => {
  issueId = context.issue?.id;
  refresh();
  setInterval(refresh, 15_000);
}).catch(error => { status.textContent = `Multica context unavailable: ${error.message}`; resize(); });
