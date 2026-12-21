# Multica + OMP: local Agent Office observer

The standalone web office needs the OMP extension and a watch-only observer. Each active OMP task reports directly to the observer without the Multica plugin or its signed bridge.

## Multiple runs at one desk

Runs with the same workspace and Multica agent ID share one desk. A stack of documents and the count beside the name show concurrent runs. Select the agent, then choose a run to see its issue, stage, model, tools and usage. Helpers keep their owning run. Separate agents with identical names stay separate. Workers without a confirmed identity keep individual seats.

The extension reads the current task and issue with its task-scoped credential. It sends a short issue title and identifier for unrestricted tasks. Only grant viewer access to people authorized to see all reported projects. The observer doesn't inherit Multica's per-issue access rules. Leave `AGENT_OFFICE_WORKFLOW_SOURCE` unset for standalone operation. This view covers active reporting sessions. Queued work, uninstrumented workers and future wakeups require a separate source of data.

Agent Office is an observer service. Multica continues to own agent execution. The OMP extension reports events to Office and its bundled MCP server offers `office_status`, `office_peers`, `office_shout`, `office_celebrate`, and `office_flip`. These tools only update or read the Office display.

## Build and configure

From this repository, run `npm ci && npm run build`. `dist/observer-cli.js` is the watch-only service; `dist/omp/` is the complete OMP package; `dist/multica/approval-watch.mjs` is the separate read-only issue status watcher. Copy the **OMP directory**, including its hidden `.mcp.json`, to the machine where Multica launches OMP. The Teck.AiTools Multica kit already installs it at `/home/agent/.local/share/agent-office/omp`. Point each agent's `custom_args` at that directory with `--extension /home/agent/.local/share/agent-office/omp`. OMP loads both `agent-office.mjs` and the package's MCP server. The default producer path is `/home/agent/.config/agent-office/producer.json`; set `AGENT_OFFICE_CONFIG` only for a different path. Do not put its token in custom arguments.

Generate matching source credentials with:

```text
node scripts/create-observer-config.mjs WORKSPACE_ID SOURCE_ID SANDBOX_ID https://office.example/api/ingest OUTPUT_DIR
```

The script creates `ingest.json` for the Office server and `producer.json` for OMP. It prints paths, never the random bearer token. The server file has version 2, binds the token to one Multica workspace and a server-owned host, and can optionally include a `project` fallback. The producer file has version 1 because the event packet protocol remains version 1. Copy it with owner-only permissions. Multiple runtimes/hosts can use separate source IDs and tokens in the same server file.

For a local Docker Sandbox test where the observer also runs inside the sandbox, use `http://127.0.0.1:4747/api/ingest` as the URL. For a separate deployment, use HTTPS. A second local sandbox can reach a viewer published on the host with `http://host.docker.internal:4750/api/ingest` when Docker Sandbox permits that specific local port, OMP has `AGENT_OFFICE_ALLOW_HTTP_LOCAL=1`, and the observer has `AGENT_OFFICE_PUBLIC_HOSTS=host.docker.internal`. Give each sandbox a separate source ID and token in the observer config. The source ID is independent of the host ID.

### Current two-sandbox local test

`teck-multica-omp-1-v22` and `teck-multica-omp-1-v23` both have Multica daemons that can claim runs for the workspace's OMP runtime. A task assigned to one of the seven real agents can start in either sandbox. Their additional custom arguments are `--extension /home/agent/.local/share/agent-office/omp`, with previous flags and six-task concurrency limits preserved. Both sandboxes therefore have the complete OMP bundle, including `.mcp.json`, at that same path. The agents' custom environment contains `AGENT_OFFICE_CONFIG=/home/agent/.config/agent-office/producer.json` and `AGENT_OFFICE_ALLOW_HTTP_LOCAL=1`.

Each sandbox has its own owner-only producer file at that config path and a distinct source ID/token. v22 reports to `http://127.0.0.1:4747/api/ingest`; v23 reports to `http://host.docker.internal:4750/api/ingest`. The observer and plan approval watcher currently run from `/home/agent/agent-office-test/` in v22. The observer is published on the host as `http://localhost:4750/`. This is a live local test setup, not a service installed to survive sandbox replacement. When replacing a sandbox, copy its OMP bundle and matching producer config into the new sandbox before it claims runs. When replacing v22, also start one observer and one approval watcher with the matching ingest config. Treat `multica agent update --custom-args` and `multica agent env set --custom-env-file` as **replacement** operations: preserve each agent's existing flags and environment entries. New OMP runs load the extension; a run that started while the extension path was missing stays invisible to Office. There is no need to stop an agent to make the corrected configuration apply to its next run.

Start the service with `AGENT_OFFICE_INGEST_CONFIG=/absolute/path/to/ingest.json` and `node dist/observer-cli.js`. Its default bind is `0.0.0.0:4747`; set `AGENT_OFFICE_HOST`, `AGENT_OFFICE_PORT`, and comma-separated `AGENT_OFFICE_PUBLIC_HOSTS` as needed. The observer endpoint set is the UI, `/healthz`, `/events`, `/api/snapshot`, and authenticated `POST /api/ingest`. It does not initialize the control plane, PTYs, cloud discovery, SSH, installers, or agent launching. The browser snapshot reports `control: "off"`; `/unlock`, `/api/control/**`, and `/api/hook/**` are unavailable.

## Container

`podman build -t agent-office-observer:local .` (or the equivalent Docker build) creates the separate observer image. Run it with a read-only root filesystem, a small writable `/tmp`, and `ingest.json` mounted read-only:

```text
podman run --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m \
  --mount type=bind,source=/private/ingest.json,target=/run/agent-office/ingest.json,readonly \
  -e AGENT_OFFICE_INGEST_CONFIG=/run/agent-office/ingest.json \
  -p 127.0.0.1:4747:4747 agent-office-observer:local
```

The service does not implement viewer login. For a server deployment, put the UI, snapshot, and SSE routes behind HTTPS and human authentication, expose the producer route only to trusted runtimes, and keep the container port private. The producer bearer credential grants event ingestion and workspace-wide Office presence; it must be treated as a workspace-scoped secret. "Read only" here means no remote control of agents or hosts. Authenticated OMP MCP signals still change visual Office state.

## Placement and checks

The extension uses the `MULTICA_TASK_ID`, `MULTICA_WORKSPACE_ID`, `MULTICA_SERVER_URL`, and task-scoped `MULTICA_TOKEN` supplied by Multica to request `GET /api/agent-task-snapshot`. It selects the exact task and sends only its role, task/issue/squad lineage, optional project label, and configured agent display name to Office. While the run is active, it also reads that exact issue's current status and display name; the clicked agent panel shows this as **Issue stage**, separate from live tool activity. The task token and issue content never go to Office. Each task has its own worker identity, including when one Multica agent runs several tasks concurrently. Agent Office assigns each run and native helper a stable human name; clicking one shows the original Multica agent name. Agent Office does not set or mirror Multica's per-agent or daemon concurrency caps. A direct run appears in Office, a squad leader appears in Office, and a delegated member appears in Cloud. Native OMP helpers inherit their parent's area. The top bar's Docker source count describes where events originate, independent of Office/Cloud placement. The extension waits briefly for task identity before first display so a member enters Cloud directly. Cloud workers appear beside their assigned desks and walk out through the Cloud edge when their runs finish. Only active runs appear; finished runs leave the scene.

Check `/healthz`, `/api/snapshot` (`control: "off"`), and the rendered room after starting a run. The active layout has no meeting room, floor picker, or OMP task board. Appearance is in the View toolbar group. The TV still shows Office activity and MCP announcements. `office_meeting` is not registered. Old meeting events are accepted and ignored so older producer queues do not wedge.

The empty Office no longer opens the terminal setup popup. The idle TV includes OMP alongside the other agent logos, and its active OMP tally uses the same live worker count as the other agent tallies.

For a running Multica task, Office shows the exact issue stage when the agent is otherwise idle or waiting: `plan` as Planning, `plan_review` as Plan review, `plan_approval` as Plan approval, `in_progress` as In progress, and review/blocked stages as appropriate. An explicit `plan_rejected` or `plan_rework` stage appears if a workflow defines one; moving backward to planning alone is not treated as a rejection. The inspector keeps the underlying Issue stage separate from the agent's live activity.

Multica's JSON transport can run OMP's headless `--plan-yolo` mode. For an agent launched with that flag, Office shows Planning from session start, then OMP plan auto-approved after a successful `xd://propose` tool result. This approval belongs to OMP's automatic plan-to-implementation handoff; it is separate from Multica's issue-level `plan_approval` stage. JSON mode does not open OMP's interactive plan-review prompt. The extension also observes interactive plan review events when a runtime provides them, including approval, revision requested, and dismissal. It never sends plan content, review feedback, or the proposal tool arguments to Office. Native plan indicators belong to active agents and leave with them when their run ends.

To keep pending plan approvals visible after an agent leaves, run `AGENT_OFFICE_CONFIG=/absolute/path/to/producer.json node /absolute/path/to/approval-watch.mjs` in one Multica sandbox with the `multica` CLI available. The watcher asks Multica every 20 seconds for `plan_approval` issues, requesting only `id`, `identifier`, and `status`. It sends a full replacement list over the same authenticated `/api/ingest` channel used by OMP. The observer binds each notice to the configured workspace; the viewer shows a small notice below the top bar without creating a worker or task board. When an issue leaves `plan_approval`, the next poll removes it. If the watcher stops reporting for 90 seconds, the observer clears its notices. The watcher never approves, rejects, launches, or stops work. Use one watcher per workspace; its producer config must have a version 2 source with `workspaceId`. The read-only observer container does not need Multica credentials or the CLI.
