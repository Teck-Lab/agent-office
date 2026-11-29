export const MULTICA_WAIT = 'Awaiting Multica wakeup';

export interface WorkflowWait {
  issueId: string;
  identifier: string;
  agentId: string;
  agentName: string;
  reason: string;
}

export interface WorkflowCheck {
  id: string;
  identifier: string;
  number: number;
  state: 'running' | 'failed' | 'passed';
  pending: number;
  running: number;
  failed: number;
  passed: number;
}

export interface WorkflowActivity {
  waiting: WorkflowWait[];
  checks: WorkflowCheck[];
  stages?: { issueId: string; status: string; name?: string }[];
}

const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const issue = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100_000;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const reasons = new Set(['CI or pull request', 'Issue dependency', 'Reply', 'Scheduled check', 'Multica event']);

export function cleanWorkflow(value: unknown): WorkflowActivity | null {
  if (!record(value) || !Array.isArray(value.waiting) || !Array.isArray(value.checks) ||
      value.waiting.length > 100 || value.checks.length > 100 ||
      (value.stages !== undefined && (!Array.isArray(value.stages) || value.stages.length > 400))) return null;
  const waiting: WorkflowWait[] = [];
  const checks: WorkflowCheck[] = [];
  for (const row of value.waiting) {
    if (!record(row) || !uuid(row.issueId) || !uuid(row.agentId) || !issue(row.identifier) ||
        typeof row.agentName !== 'string' || !row.agentName.trim() || row.agentName.length > 64 || /[\x00-\x1f\x7f]/.test(row.agentName) ||
        typeof row.reason !== 'string' || !reasons.has(row.reason)) return null;
    waiting.push({ issueId: row.issueId, identifier: row.identifier, agentId: row.agentId, agentName: row.agentName, reason: row.reason });
  }
  for (const row of value.checks) {
    if (!record(row) || !uuid(row.id) || !issue(row.identifier) || !count(row.number) || row.number === 0 ||
        (row.state !== 'running' && row.state !== 'failed' && row.state !== 'passed') ||
        !count(row.pending) || !count(row.running) || !count(row.failed) || !count(row.passed)) return null;
    checks.push({ id: row.id, identifier: row.identifier, number: row.number, state: row.state,
      pending: row.pending, running: row.running, failed: row.failed, passed: row.passed });
  }
  const stages: NonNullable<WorkflowActivity['stages']> = [];
  for (const row of value.stages ?? []) {
    if (!record(row) || !uuid(row.issueId) || typeof row.status !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(row.status) ||
        (row.name !== undefined && (typeof row.name !== 'string' || row.name.length > 64 || /[\x00-\x1f\x7f]/.test(row.name)))) return null;
    stages.push({ issueId: row.issueId, status: row.status, ...(row.name ? { name: row.name } : {}) });
  }
  return { waiting, checks, stages };
}
