/*
 * The chrome's own fold of the event stream: who is in the office, the
 * running totals, which remote hosts are up, and each worker's recent
 * actions and mood. The scene keeps its own state for drawing; this one only
 * feeds counters, the legend and the inspector, so it can stay small.
 */
import { BRAND, nativeFamilyIds, type AgentKind, type EventKind, type Host, type OfficeEvent, type PlanReviewState, type Snapshot, type ToolCategory, type WorkerState } from "../../src/shared/events.ts";
import { parseTs } from "./format.ts";

export interface Action {
  seq: number;
  ts: number;
  kind: EventKind;
  category?: ToolCategory;
  tool?: string;
  summary?: string;
  isError?: boolean;
  role?: string;
  planReview?: PlanReviewState;
}

export interface Worker extends WorkerState {
  history: Action[];
  /** Edit summaries seen live, on top of the snapshot's filesTouched. */
  edits: Set<string>;
  baseFiles: number;
}

export interface Change {
  worker?: Worker;
  joined?: Worker;
  left?: Worker;
  /** OfficeEvent.replaces: this worker took over `from` in place, history and all. */
  renamed?: { from: string; to: string };
  /** a remote host went down or came back */
  hosts?: boolean;
}

export interface HostSummary {
  host: Host;
  workers: number;
  offline: boolean;
}

// A task is the unit of history and accounting. Only the drawing shares a desk.
export function deskKey(w?: WorkerState): string | undefined {
  const c = w?.orchestration;
  if (!w?.workspaceId || w.agent !== 'omp' || w.parentId || w.nativeKind === 'sub' ||
      c?.provider !== 'multica' || !c.agentId) return;
  return JSON.stringify([w.workspaceId, c.agentId]);
}

const HISTORY = 12;
/** Events an agent sends through MCP alongside its work; they never change what it is doing. */
const SIGNALS = new Set<EventKind>(["status", "shout", "celebrate", "usage", "plan", "meeting"]);
const OFFLINE = /^remote offline/i;
const isRemote = (h?: Host): h is Host => !!h && h.kind !== "local";

/** The mood line an MCP status event sets: emoji (sent as `tool`) and text. */
export function moodOf(e: Pick<OfficeEvent, "tool" | "summary">): string {
  const text = (e.summary ?? "").trim();
  const emoji = e.tool && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(e.tool) && !text.startsWith(e.tool) ? e.tool : "";
  return [emoji, text].filter(Boolean).join(" ");
}

export class OfficeModel {
  readonly workers = new Map<string, Worker>();
  private readonly tokenHighWater = new Map<string, number>();
  toolCalls = 0;
  tokens = 0;
  flips = 0;
  demo = false;
  loaded = false;
  /** remote hosts seen, by id, and which of them are down */
  readonly hostsSeen = new Map<string, Host>();
  readonly offline = new Set<string>();

  load(s: Snapshot): void {
    this.workers.clear();
    this.tokenHighWater.clear();
    this.hostsSeen.clear();
    this.offline.clear();
    this.demo = !!s.demo;
    this.loaded = true;
    for (const w of s.workers ?? []) this.workers.set(w.workerId, this.make(w));
    this.toolCalls = 0;
    this.tokens = 0;
    for (const w of this.workers.values()) {
      this.toolCalls += w.toolCalls || 0;
      this.tokens += w.tokens || 0;
      this.tokenHighWater.set(w.workerId, w.tokens || 0);
    }
    for (const w of this.workers.values()) if (isRemote(w.host)) this.hostsSeen.set(w.host.id, w.host);
    this.flips = 0;
    for (const e of s.recent ?? []) {
      if (e.kind === "test_fail" || e.kind === "flip") this.flips++;
      if (isRemote(e.host)) {
        this.hostsSeen.set(e.host.id, e.host);
        if (e.kind === "error" && OFFLINE.test(e.summary ?? "")) this.offline.add(e.host.id);
        else this.offline.delete(e.host.id);
      }
      const w = this.workers.get(e.workerId);
      if (w) push(w, e);
    }
    // a server may also list its remotes (optional; not part of every snapshot)
    const hosts = (s as Snapshot & { hosts?: { host?: Host; id?: string; kind?: Host["kind"]; name?: string; online?: boolean; status?: string }[] }).hosts;
    if (Array.isArray(hosts)) {
      for (const x of hosts) {
        const host = x.host ?? (x.id && x.kind ? { id: x.id, kind: x.kind, name: x.name ?? x.id } : undefined);
        if (!isRemote(host)) continue;
        this.hostsSeen.set(host.id, host);
        if (x.online === false || (typeof x.status === "string" && /off|down|error/i.test(x.status))) this.offline.add(host.id);
      }
    }
  }

  apply(e: OfficeEvent): Change {
    const change: Change = {};
    if(e.kind==='host_status'){
      if(e.hostStatus){const {host,online}=e.hostStatus;this.hostsSeen.set(host.id,host);if(online)this.offline.delete(host.id);else this.offline.add(host.id);change.hosts=true;}
      return change;
    }
    if (isRemote(e.host)) {
      const known = this.hostsSeen.has(e.host.id);
      this.hostsSeen.set(e.host.id, e.host);
      if (e.kind === "error" && OFFLINE.test(e.summary ?? "")) {
        change.hosts = !this.offline.has(e.host.id) || !known;
        this.offline.add(e.host.id);
        // the notice is about the host, not a worker
        if (!this.workers.has(e.workerId)) return change;
      } else if (!this.offline.has(e.host.id) || !["session_end","subagent_end","idle"].includes(e.kind)) {if (this.offline.delete(e.host.id) || !known) change.hosts = true;}
    }
    if (e.kind === "session_start" && e.replaces && e.replaces !== e.workerId) {
      const old = this.workers.get(e.replaces);
      if (old) {
        const oldTotal = this.tokenHighWater.get(e.replaces) ?? old.tokens;
        this.tokenHighWater.delete(e.replaces);
        this.tokenHighWater.set(e.workerId, Math.max(this.tokenHighWater.get(e.workerId) ?? 0, oldTotal));
        this.workers.delete(e.replaces);
        if (!this.workers.has(e.workerId)) {
          old.workerId = e.workerId;
          this.workers.set(e.workerId, old);
        }
        for (const k of this.workers.values()) if (k.parentId === e.replaces) k.parentId = e.workerId;
        change.renamed = { from: e.replaces, to: e.workerId };
      }
    }
    const ending = e.kind === "session_end" || e.kind === "subagent_end";
    // A parent announcing its subagent (no parentId) must not spawn a worker.
    const announcesOnly = e.kind === "subagent_start" && !e.parentId && !this.workers.has(e.workerId);
    let w = this.workers.get(e.workerId);

    if (!w && !ending && !announcesOnly) {
      w = this.make({
        workerId: e.workerId,
        workspaceId: e.workspaceId,
        nativeKind: e.nativeKind,
        parentId: e.parentId,
        agent: e.agent,
        project: e.project,
        cwd: e.cwd,
        model: e.model,
        role: e.role,
        multicaAgentName: e.multicaAgentName,
        host: e.host,
        placement: e.placement,
        orchestration: e.orchestration,
        plan: e.plan,
        planReview: e.planReview,
        status: SIGNALS.has(e.kind) ? "thinking" : e.kind,
        lastTs: e.ts,
        toolCalls: 0,
        tokens: 0,
        filesTouched: 0,
      });
      this.workers.set(w.workerId, w);
      change.joined = w;
    }

    if (e.kind === "test_fail" || e.kind === "flip") this.flips++;
    if (e.kind === "tool_start") this.toolCalls++;
    const previousTokens = this.tokenHighWater.get(e.workerId) ?? w?.tokens ?? 0;
    const tokensDelta = e.tokenTotal !== undefined ? Math.max(0, e.tokenTotal - previousTokens) : (e.tokens ?? 0);
    if (tokensDelta > 0) this.tokens += tokensDelta;
    if (e.tokenTotal !== undefined || tokensDelta > 0) this.tokenHighWater.set(e.workerId, previousTokens + tokensDelta);
    if (!w) return change;

    if (e.project) w.project = e.project;
    if (e.workspaceId) w.workspaceId = e.workspaceId;
    if (e.nativeKind) w.nativeKind = e.nativeKind;
    if (e.cwd) w.cwd = e.cwd;
    if (e.model) w.model = e.model;
    if (e.plan !== undefined) w.plan = e.plan;
    if (e.planReview !== undefined) w.planReview = e.planReview;
    if (e.role) w.role = e.role;
    if (e.multicaAgentName) w.multicaAgentName = e.multicaAgentName;
    if (e.host) w.host = e.host;
    if (e.parentId) w.parentId = e.parentId;
    if (e.placement) w.placement = e.placement;
    if (e.orchestration !== undefined) {
      const parent = w.parentId ? this.workers.get(w.parentId) : undefined;
      w.orchestration = parent?.orchestration !== undefined ? parent.orchestration : e.orchestration;
      w.placement = parent?.placement ?? e.placement ?? w.placement;
      for (const id of nativeFamilyIds(w.workerId, this.workers.values()).slice(1)) {
        const child = this.workers.get(id)!; child.orchestration = w.orchestration; child.placement = w.placement;
      }
    }
    if(e.kind!=="plan"&&e.kind!=="meeting")w.lastTs = e.ts;
    if (e.kind === "status") w.mood = moodOf(e) || undefined;
    if (e.kind !== "tool_end" && !SIGNALS.has(e.kind)) w.status = e.kind;
    if (e.kind === "tool_start") {
      w.toolCalls++;
      w.tool = e.tool;
      w.category = e.category;
      w.summary = e.summary;
      if (e.category === "edit" && e.summary) w.edits.add(e.summary);
      w.filesTouched = w.baseFiles + w.edits.size;
    } else if (e.kind === "thinking" || e.kind === "waiting" || e.kind === "idle" || e.kind === "prompt") {
      w.tool = undefined;
      w.category = undefined;
      w.summary = e.kind === "idle" || e.kind === "waiting" ? e.summary : undefined;
    } else if (e.summary && e.kind !== "tool_end" && !SIGNALS.has(e.kind)) {
      w.summary = e.summary;
    }
    if (e.tokenTotal !== undefined) w.tokens = Math.max(w.tokens, e.tokenTotal);
    else if (e.tokens && e.tokens > 0) w.tokens += e.tokens;
    push(w, e);
    change.worker = w;

    // subagent_end only removes an intern; a parent reporting it is left alone.
    if (e.kind === "session_end" || (e.kind === "subagent_end" && w.parentId)) {
      this.workers.delete(w.workerId);
      change.left = w;
    }
    return change;
  }

  get(id: string | null): Worker | undefined {
    return id ? this.workers.get(id) : undefined;
  }

  runsAtDesk(w?: Worker): Worker[] {
    const key = deskKey(w);
    if (!key) return w ? [w] : [];
    return [...this.workers.values()].filter(run => deskKey(run) === key);
  }

  deskId(id: string): string {
    return this.runsAtDesk(this.get(id))[0]?.workerId ?? id;
  }

  // Snapshots and live events must map helpers to the same seat. Leave their
  // actual parent IDs intact in the model, inspector, feed and observer.
  deskSnapshot(source: Snapshot): Snapshot {
    const workers: WorkerState[] = [];
    for (const w of this.workers.values()) {
      const runs = this.runsAtDesk(w);
      if (runs[0] !== w) continue;
      if (runs.length > 1 && w.orchestration?.provider === 'multica') {
        workers.push({ ...w, orchestration: { ...w.orchestration, deskRuns: runs.length },
          toolCalls: runs.reduce((n, r) => n + r.toolCalls, 0) });
      } else workers.push(w.parentId ? { ...w, parentId: this.deskId(w.parentId) } : w);
    }
    return { ...source, workers };
  }

  deskEvent(e: OfficeEvent, change: Change, previousDesk: string): OfficeEvent {
    if (e.parentId) return { ...e, parentId: this.deskId(e.parentId) };
    const runs = this.runsAtDesk(change.worker);
    const owner = runs[0];
    if (!owner || owner.orchestration?.provider !== 'multica' || !deskKey(owner)) return e;
    const orchestration = { ...owner.orchestration, deskRuns: runs.length };
    if (change.left) {
      // The first task can finish before its siblings. Transfer the existing
      // desk to the next task rather than making the entire family leave.
      return { seq: e.seq, ts: e.ts, kind: 'session_start', agent: owner.agent,
        project: owner.project, host: owner.host, placement: owner.placement, orchestration,
        workerId: owner.workerId, multicaAgentName: owner.multicaAgentName,
        replaces: previousDesk !== owner.workerId ? previousDesk : undefined };
    }
    if (runs.length === 1) return e;
    return { ...e, workerId: owner.workerId, project: owner.project, host: owner.host,
      placement: owner.placement, orchestration };
  }

  byAgent(): Record<AgentKind, number> {
    const out = Object.fromEntries(Object.keys(BRAND).map((k) => [k, 0])) as Record<AgentKind, number>;
    const seen = new Set<string>();
    for (const w of this.workers.values()) {
      const key = deskKey(w);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out[w.agent] = (out[w.agent] ?? 0) + 1;
    }
    return out;
  }

  /** Remote hosts with workers on them, plus any that are down. */
  hosts(): HostSummary[] {
    const by = new Map<string, HostSummary>();
    for (const w of this.workers.values()) {
      if (!isRemote(w.host)) continue;
      const have = by.get(w.host.id);
      if (have) have.workers++;
      else by.set(w.host.id, { host: w.host, workers: 1, offline: this.offline.has(w.host.id) });
    }
    for (const id of this.offline) {
      const host = this.hostsSeen.get(id);
      if (host && !by.has(id)) by.set(id, { host, workers: 0, offline: true });
    }
    return [...by.values()];
  }

  private make(w: WorkerState): Worker {
    return { ...w, history: [], edits: new Set(), baseFiles: w.filesTouched || 0 };
  }
}

function push(w: Worker, e: OfficeEvent): void {
  if (e.kind === "thinking" || e.kind === "reply" || (e.kind === "plan" && !e.planReview) || e.kind === "meeting" || e.kind === "usage" || (e.kind === "tool_end" && !e.isError)) return;
  w.history.push({
    seq: e.seq,
    ts: parseTs(e.ts),
    kind: e.kind,
    category: e.category,
    tool: e.tool,
    summary: e.summary,
    isError: e.isError,
    role: e.role,
    planReview: e.planReview,
  });
  if (w.history.length > HISTORY) w.history.splice(0, w.history.length - HISTORY);
}
