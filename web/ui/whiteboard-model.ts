import type { WorkerState } from '../../src/shared/events.ts';
import type { OfficePlan } from '../../src/shared/plan.ts';
export interface BoardView {
  owner: WorkerState; plan: OfficePlan|null; workers: WorkerState[];
  total: number; completed: number; blocked: number; current?: string;
}
export function boardViews(workers: Iterable<WorkerState>): BoardView[] {
  const all=[...workers];
  return all.filter(w=>!w.parentId && w.agent==='omp' && ['coordinator','leader'].includes(w.orchestration?.role??''))
    .sort((a,b)=>a.workerId.localeCompare(b.workerId)).map(owner=>{
      const plan=owner.plan??null, tasks=plan?.phases.flatMap(p=>p.tasks)??[];
      // Equal project names are not ownership. Orca groups by host and Run;
      // Multica's squad/issue run key can link members on different hosts.
      const run=owner.orchestration?.runId;
      const assigned=run?all.filter(w=>!w.parentId && w.workerId!==owner.workerId &&
        !['coordinator','leader','solo'].includes(w.orchestration?.role??'') &&
        w.orchestration?.provider===owner.orchestration?.provider && w.orchestration?.runId===run &&
        (owner.orchestration?.provider==='multica'?!!owner.workspaceId&&w.workspaceId===owner.workspaceId:w.host?.id===owner.host?.id)):[];
      return {owner,plan,workers:assigned,total:tasks.length,completed:tasks.filter(t=>t.status==='completed').length,
        blocked:tasks.filter(t=>t.status==='blocked').length,current:tasks.find(t=>t.status==='in_progress')?.content};
    });
}
