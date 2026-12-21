// Resolve the current Multica run with its task-scoped credential. Only the
// selected task's presentation metadata leaves this process; never the token.
const ID = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$/;
const value = input => typeof input === 'string' && ID.test(input) ? input : undefined;
const name = input => typeof input === 'string' ? input.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 64) || undefined : undefined;
const taskUrl = env => {
  try {
    const url = new URL(env.MULTICA_SERVER_URL);
    if (url.protocol === 'ws:') url.protocol = 'http:';
    if (url.protocol === 'wss:') url.protocol = 'https:';
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
};

export async function readMulticaIssueStatus(issueId, { env = process.env, request = fetch, timeoutMs = 1500 } = {}) {
  const workspaceId = value(env.MULTICA_WORKSPACE_ID), token = env.MULTICA_TOKEN, server = taskUrl(env);
  if (!value(issueId) || !workspaceId || typeof token !== 'string' || !token.startsWith('mat_') || !server) return null;
  const url = new URL(`/api/issues/${encodeURIComponent(issueId)}`, server);
  try {
    const response = await request(url, { headers: { Authorization: `Bearer ${token}`, 'X-Workspace-ID': workspaceId }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) { await response.body?.cancel(); return null; }
    const issue = await response.json();
    if (issue?.id !== issueId || !value(issue.status)) return null;
    return { workflowStatus: issue.status, ...(name(issue.status_name) ? { workflowName: name(issue.status_name) } : {}) };
  } catch { return null; }
}

export function coordinationFromTask(task) {
  if (!task || typeof task !== 'object' || !value(task.id) || task.restricted) return null;
  const taskId = task.id;
  const teamId = value(task.squad_id);
  const issueId = value(task.issue_id);
  const agentId = value(task.agent_id);
  const issue = issueId && value(task.issue_identifier);
  const issueTitle = issueId && name(task.issue_title);
  const parentTaskId = value(task.attribution?.delegated_from_task_id) ?? value(task.parent_task_id);
  const role = task.is_leader_task === true ? 'leader' : teamId || parentTaskId ? 'member' : 'solo';
  const runId = teamId && issueId ? `${teamId}:${issueId}` : teamId || parentTaskId;
  return {
    provider: 'multica', role, taskId,
    ...(agentId ? { agentId } : {}),
    ...(issue ? { issue } : {}),
    ...(issueTitle ? { issueTitle } : {}),
    ...(teamId ? { teamId } : {}),
    ...(issueId ? { issueId } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
    ...(role === 'member' ? { dispatchId: taskId } : {}),
    ...(runId ? { runId } : {}),
  };
}

export async function readMulticaTask({ env = process.env, request = fetch, timeoutMs = 1500 } = {}) {
  const taskId = value(env.MULTICA_TASK_ID), workspaceId = value(env.MULTICA_WORKSPACE_ID), token = env.MULTICA_TOKEN;
  if (!taskId || !workspaceId || typeof token !== 'string' || !token.startsWith('mat_') || !env.MULTICA_SERVER_URL) return null;
  const server = taskUrl(env);
  if (!server) return null;
  const url = new URL('/api/agent-task-snapshot', server);
  const response = await request(url, { headers: { Authorization: `Bearer ${token}`, 'X-Workspace-ID': workspaceId }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) { await response.body?.cancel(); return null; }
  const tasks = await response.json();
  if (!Array.isArray(tasks)) return null;
  const task = tasks.find(item => item?.id === taskId);
  const coordination = coordinationFromTask(task);
  if (!coordination) return null;
  const agentId = value(env.MULTICA_AGENT_ID);
  if (agentId && coordination.agentId && coordination.agentId !== agentId) return null;
  if (agentId) coordination.agentId = agentId;
  const project = typeof task.project_title === 'string' && task.project_title.trim()
    ? task.project_title.trim().slice(0, 64)
    : typeof env.AGENT_OFFICE_PROJECT === 'string' ? env.AGENT_OFFICE_PROJECT.trim().slice(0, 64) : undefined;
  return { coordination, project };
}
