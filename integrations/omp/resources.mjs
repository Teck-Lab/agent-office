// Independent of OMP sessions: a quiet sandbox still reports its capacity.
import { readFileSync, statfsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const configPath = () => process.env.AGENT_OFFICE_CONFIG ?? '/home/agent/.config/agent-office/producer.json';
function sandboxCgroup(read) {
  // Docker Sandboxes puts each exec in its own child cgroup. The parent
  // accounts for all of this worker's execs, including its OMP processes.
  const member = read('/proc/self/cgroup', 'utf8');
  const match = /^0::(\/docker\/[a-f0-9]{64})\/sailor-exec-[a-f0-9]+$/m.exec(member);
  return '/sys/fs/cgroup' + (match?.[1] ?? '');
}
const integer = value => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

export function sampleResources(previous, { read = readFileSync, statfs = statfsSync, now = Date.now,
  diskPath = '/home/agent/multica_workspaces' } = {}) {
  const at = now();
  const cgroup = sandboxCgroup(read);
  const cpuStat = read(`${cgroup}/cpu.stat`, 'utf8');
  const usage = integer(cpuStat.match(/^usage_usec\s+(\d+)$/m)?.[1]);
  const memoryBytes = integer(read(`${cgroup}/memory.current`, 'utf8').trim());
  const memoryMax = read(`${cgroup}/memory.max`, 'utf8').trim();
  const memoryLimitBytes = memoryMax === 'max' ? undefined : integer(memoryMax);
  const [quota, period] = read(`${cgroup}/cpu.max`, 'utf8').trim().split(/\s+/);
  const cpuLimitCores = quota === 'max' ? undefined : Number(quota) / Number(period);
  const disk = statfs(diskPath, { bigint: true });
  const diskTotalBytes = integer(disk.blocks * disk.bsize);
  const diskUsedBytes = integer((disk.blocks - disk.bfree) * disk.bsize);
  if (usage === undefined || memoryBytes === undefined || diskTotalBytes === undefined ||
      diskUsedBytes === undefined || (memoryMax !== 'max' && memoryLimitBytes === undefined) ||
      (quota !== 'max' && (!Number.isFinite(cpuLimitCores) || cpuLimitCores <= 0))) throw Error('Invalid sandbox counters');
  const elapsed = previous ? at - previous.at : 0;
  const cpuCores = previous && elapsed > 0 && usage >= previous.usage
    ? Math.min(1024, (usage - previous.usage) / (elapsed * 1000)) : 0;
  return { counters: { at, usage }, resources: {
    sampledAt: new Date(at).toISOString(), cpuCores,
    ...(cpuLimitCores !== undefined ? { cpuLimitCores } : {}),
    memoryBytes, ...(memoryLimitBytes !== undefined ? { memoryLimitBytes } : {}),
    diskUsedBytes, diskTotalBytes,
  } };
}

export async function reportResources(path = configPath(), request = fetch) {
  let previous;
  let working = false;
  const tick = async () => {
    if (working) return;
    working = true;
    try {
      const config = JSON.parse(readFileSync(path, 'utf8'));
      const url = new URL(config.url);
      if (config.version !== 1 || !/^[a-f0-9]{64}$/.test(config.token) ||
          !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$/.test(config.sourceId) ||
          url.pathname !== '/api/ingest' || url.search || url.hash || url.username || url.password ||
          !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', 'host.docker.internal'].includes(url.hostname)))) return;
      const sample = sampleResources(previous);
      previous = sample.counters;
      const response = await request(url, { method: 'POST', signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: JSON.stringify({ version: 1, sourceId: config.sourceId, events: [], resources: sample.resources }) });
      await response.body?.cancel();
    } catch {
      // The producer config may arrive after startup or rotate while running.
    } finally { working = false; }
  };
  await tick();
  const timer = setInterval(tick, 15_000);
  const stop = () => { clearInterval(timer); process.exitCode = 0; };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return { stop, tick };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  reportResources();
