import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const id = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const relevant = new Set(['in_progress', 'in_review', 'blocked']);
const terminal = new Set(['done', 'cancelled']);
const recoveryPrefix = 'Agent Office parent recovery';
const recentCiMs = 24 * 60 * 60_000;

export function multicaCli(workspaceId, profile) {
  return async (...args) => {
    const prefix = profile ? ['--profile', profile] : [];
    const { stdout } = await exec('multica', [...prefix, '--workspace-id', workspaceId, ...args, '--output', 'json'], {
      timeout: 12_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    });
    return JSON.parse(stdout);
  };
}

async function listIssues(run, workspaceId, projectIds) {
  const result = [];
  for (const project of projectIds) {
    for (let offset = 0; ; offset += 100) {
      const page = await run('issue', 'list', '--project', project, '--limit', '100', '--offset', String(offset),
        '--fields', 'id,identifier,workspace_id,project_id,status,status_category,status_name,parent_issue_id,assignee_id,stage,blocked_count,updated_at');
      if (!Array.isArray(page?.issues) || typeof page.has_more !== 'boolean' || (page.has_more && page.issues.length !== 100)) {
        throw Error('Invalid Multica issue page');
      }
      for (const issue of page.issues) {
        if (issue.workspace_id !== workspaceId || issue.project_id !== project || !id.test(issue.id)) throw Error('Unexpected Multica issue scope');
        result.push(issue);
      }
      if (!page.has_more) break;
    }
  }
  return result;
}

function enabled(wakeup, now) {
  return wakeup.enabled === true && !wakeup.paused_reason &&
    (!wakeup.expires_at || Date.parse(wakeup.expires_at) > now);
}

function recovery(wakeup) {
  return typeof wakeup.instruction === 'string' &&
    (wakeup.instruction.startsWith(recoveryPrefix) || /^Parent recovery check\b/i.test(wakeup.instruction));
}

function ciState(pr, identifier, now) {
  if (!pr.snapshot_available || !pr.checks_total || !id.test(pr.id)) return;
  const pending = Number(pr.checks_pending || 0);
  const running = Number(pr.checks_running || 0);
  const failed = Number(pr.checks_failed || 0);
  const passed = Number(pr.checks_passed || 0);
  if (pr.state === 'open') {
    if (pr.snapshot_stale) return;
  } else {
    const finishedAt = Date.parse(pr.merged_at || pr.closed_at);
    if (!['merged', 'closed'].includes(pr.state) || !(finishedAt > now - recentCiMs) || pending || running) return;
  }
  const state = pending || running ? 'running' : failed ? 'failed' : passed ? 'passed' : undefined;
  if (state) return { id: pr.id, identifier, number: pr.number, state, pending, running, failed, passed };
}

function waitReason(wakeup) {
  const condition = String(wakeup.condition?.type ?? '');
  if (/pr|check/.test(condition)) return 'CI or pull request';
  if (/issue|children/.test(condition)) return 'Issue dependency';
  if (wakeup.event_types?.includes('comment.created')) return 'Reply';
  return wakeup.kind === 'at' || wakeup.kind === 'every' || wakeup.kind === 'cron' ? 'Scheduled check' : 'Multica event';
}

async function mapLimited(items, fn, concurrency = 6) {
  const result = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      result[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, worker));
  return result;
}

export async function collectWorkspace(config, run, { recover = false, now = Date.now() } = {}) {
  const issues = await listIssues(run, config.workspaceId, config.projectIds);
  const active = issues.filter(i => relevant.has(i.status_category ?? i.status));
  const recent = issues.filter(i => terminal.has(i.status_category ?? i.status) && Date.parse(i.updated_at) > now - recentCiMs)
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)).slice(0, 20);
  const details = await mapLimited([...active, ...recent], async issue => {
    const [waits, prs] = await Promise.all([
      terminal.has(issue.status_category ?? issue.status) ? [] : run('issue', 'wakeup', 'list', issue.id),
      run('issue', 'pull-requests', issue.id),
    ]);
    if (!Array.isArray(waits) || !Array.isArray(prs?.pull_requests)) throw Error('Invalid Multica workflow response');
    return { issue, waits: waits.filter(w => enabled(w, now)), prs: prs.pull_requests };
  });
  const sleeping = new Map();
  const checks = new Map();
  for (const { issue, waits, prs } of details) {
    for (const pr of prs) {
      const check = ciState(pr, issue.identifier, now);
      if (check) checks.set(check.id, check);
    }
    for (const wait of waits) {
      if (recovery(wait) || !id.test(wait.agent_id) || typeof wait.agent_name !== 'string' || !wait.agent_name.trim()) continue;
      const key = `${issue.id}:${wait.agent_id}`;
      if (!sleeping.has(key)) sleeping.set(key, { issueId: issue.id, identifier: issue.identifier,
        agentId: wait.agent_id, agentName: wait.agent_name.slice(0, 64), reason: waitReason(wait) });
    }
  }
  const waiting = await mapLimited([...new Set([...sleeping.values()].map(w => w.issueId))], async issueId => {
    const runs = await run('issue', 'runs', issueId, '--active');
    if (!Array.isArray(runs)) throw Error('Invalid Multica run response');
    return runs.map(r => `${issueId}:${r.agent_id}`);
  });
  for (const key of waiting.flat()) sleeping.delete(key);

  if (recover) {
    const detailsById = new Map(details.map(row => [row.issue.id, row]));
    for (const { issue, waits } of details) {
      const target = config.recovery?.find(row => row.projectId === issue.project_id && row.assigneeId === issue.assignee_id);
      const children = issues.filter(child => child.parent_issue_id === issue.id);
      if (!target || issue.status !== 'in_progress' || !children.length || waits.some(recovery)) continue;
      const unfinished = children.filter(child => !terminal.has(child.status_category ?? child.status));
      const stage = Math.min(...unfinished.map(child => child.stage ?? 0));
      const currentStage = unfinished.filter(child => (child.stage ?? 0) === stage);
      const pendingWithoutOwner = currentStage.some(child => {
        const status = child.status_category ?? child.status;
        if (status === 'backlog' || status === 'todo') return !(child.blocked_count > 0) || !waits.length;
        if (status === 'blocked') return true;
        return relevant.has(status) && !detailsById.get(child.id)?.waits.length;
      });
      if (unfinished.length && !pendingWithoutOwner) continue;
      const open = [issue, ...unfinished];
      const runs = await mapLimited(open, row => run('issue', 'runs', row.id, '--active'));
      if (runs.some(rows => !Array.isArray(rows))) throw Error('Invalid Multica run response');
      if (runs.some(rows => rows.length)) continue;
      // Re-read before the write. The signed schedule runs serially in one bridge instance.
      const current = await run('issue', 'get', issue.id);
      const currentWaits = await run('issue', 'wakeup', 'list', issue.id);
      if (current.status !== 'in_progress' || current.assignee_id !== target.assigneeId ||
          !Array.isArray(currentWaits) || currentWaits.some(w => enabled(w, now) && recovery(w))) continue;
      await run('issue', 'wakeup', 'create', issue.id, '--agent-id', target.agentId, '--kind', 'at', '--at',
        new Date(now + 90_000).toISOString(), '--instruction', `${recoveryPrefix}. Re-read this parent, its linked children, active or queued runs, and wakeups. If it is still In Progress, follow the approved parent plan and the parent and child execution rules. Dispatch only a missing handoff after verifying its dependencies and that no equivalent run is active. Record a genuine blocker on its child and keep a route to resume. Summarize verified deliveries on the parent before review.`);
    }
  }
  return {
    approvalNotices: issues.filter(i => i.status === 'plan_approval').slice(0, 200).map(i => ({ issueId: i.id, identifier: i.identifier })),
    workflow: { waiting: [...sleeping.values()].slice(0, 60), checks: [...checks.values()].slice(0, 60),
      stages: issues.slice(0, 240).map(i => ({ issueId: i.id, status: i.status, ...(i.status_name ? { name: i.status_name.slice(0, 64) } : {}) })) },
  };
}
