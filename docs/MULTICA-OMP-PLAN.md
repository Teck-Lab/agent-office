# Multica + OMP Agent Office integration plan

## Intended behavior

Agent Office runs as a separate observer service. An OMP extension reports session activity and exposes the Office MCP tools. A Multica adapter classifies each **run**, using Multica task metadata rather than the agent's permanent squad membership or the machine where it executes.

| Multica run | Office area |
| --- | --- |
| Direct, standalone run | Office |
| Squad leader turn | Office |
| Delegated squad member or other agent-to-agent handoff | Cloud |
| Native OMP helper | Its parent session's area |

The physical host remains separate metadata in the inspector. A member can run on a workstation and still appear in Cloud; a leader can run in a container and still appear in Office. Unknown role information starts in Office and is corrected when the task lookup succeeds. A failed metadata lookup never guesses from an agent name, prompt, or host type.

Remove the physical meeting room, its UI controls, and `office_meeting` from the new MCP bundle. Multica coordination happens through tasks and comments. Keep the other MCP tools: `office_status`, `office_peers`, `office_shout`, `office_celebrate`, and `office_flip`. These change only the visual Office state.

## Verified starting point

- Multica injects `MULTICA_TASK_ID`, `MULTICA_AGENT_ID`, `MULTICA_WORKSPACE_ID`, `MULTICA_SERVER_URL`, and a task-scoped `MULTICA_TOKEN` into the OMP process. It does not inject the squad role. See [daemon env](https://github.com/multica-ai/multica/blob/main/server/internal/daemon/daemon.go) and [runtime docs](https://multica.ai/docs/daemon-runtimes).
- Multica's workspace task snapshot includes `is_leader_task`, effective `squad_id`, `issue_id`, and attribution with `delegated_from_task_id`. The API route is `GET /api/agent-task-snapshot`. See [task response](https://github.com/multica-ai/multica/blob/main/server/internal/handler/agent.go) and [router](https://github.com/multica-ai/multica/blob/main/server/cmd/server/router.go). The adapter must select the exact `MULTICA_TASK_ID`, never classify from another task on the same agent or issue.
- Multica passes OMP custom arguments, including an explicit `--extension`, and OMP retains its own MCP configuration. See [OMP launch](https://github.com/multica-ai/multica/blob/main/server/pkg/agent/omp_session.go) and [Pi/OMP argument builder](https://github.com/multica-ai/multica/blob/main/server/pkg/agent/pi.go).
- The earlier Office ingest accepts authenticated event batches but was tied to a sandbox source and Orca coordination. Version 2 source configuration now binds a workspace and host; the new OMP bundle has no Orca runtime dependency.

## Implementation sequence

### 1. Make the Office event model vendor neutral

- Introduce a versioned, normalized coordination record with provider, role (`solo`, `leader`, `member`), task/run ID, optional team ID, optional parent run ID, and issue/project identity. Map existing Orca events into it so their current presentation remains usable. Keep native OMP `parentId` distinct from orchestration lineage.
- Derive placement in Office: `member` to Cloud, `leader` and `solo` to Office; native helpers inherit the parent placement. Do not accept caller-supplied placement as authority.
- Group a squad's work by exact workspace and coordination lineage. A `squad_id` alone can cover several concurrent issues, so use task/issue lineage to avoid merging unrelated work. Remove the current same-host requirement for linked team activity.
- Generalize source configuration to bind each producer credential to a workspace and real host without requiring `docker-sandbox` or `sourceId == host.id`. Derive a run's project from Multica task metadata, with a workspace floor fallback for runs without a project.
- Keep the source-scoped ingest credential and event limits. For `office_peers`, return only the bounded, redacted presence permitted for that source's workspace/team, including relevant peers on other hosts. Never return other workspaces' sessions or raw transcripts.

### 2. Package a standalone OMP observer and Multica adapter

- Move the reusable OMP observer and identity-aware MCP bridge into an Agent Office integration bundle. Provide configuration via a mounted file or environment variables rather than an Orca path. Support loopback HTTP for development and HTTPS for a remote Office service; use bounded timeouts, retries, and stable event IDs.
- On session start, read the Multica task ID and task-scoped token from the OMP environment. Query the workspace task snapshot, select the exact task, and map `is_leader_task`, `squad_id`, and delegation lineage to the normalized record. Refresh after a short retry if the task is not yet visible. Do not send `MULTICA_TOKEN` to Agent Office.
- Preserve OMP native helper events, status/plan/usage events, and final session shutdown. A role arriving after session start updates the existing desk instead of creating another worker.
- Package the Multica OMP observer as an explicit extension directory with its own MCP definition. Keep the older integration separate; it is not part of this local Multica rollout.

### 3. Keep MCP visual and identity aware

- Ship the Office stdio MCP server with the OMP bundle and document its OMP MCP configuration. Tool results carry structured Office signals; the observer ties each signal to the actual calling main session or helper. The model cannot choose an arbitrary target worker.
- Preserve text scrubbing, length limits, cooldowns, and per-source authentication. `office_peers` is a read; `office_status`, `office_shout`, `office_celebrate`, and `office_flip` only update the visual display. Remove meeting tool registration and UI wiring as part of the layout change.
- Test that tool failures do not block agent work and that no Office MCP tool can launch, stop, approve, or control an agent or host.

### 4. Remove the meeting layout

- Remove the meeting room from the active scene, its entryway/space allocation, Meeting button, and the new MCP tool definition. Reclaim that floor space for ordinary desks and Cloud pods.
- Accept and ignore meeting events from older producers so their retry queues can drain. The new OMP package has no meeting tool.

### 5. Build the observer container and server mode

- Add a multi-stage OCI build for the web assets and Node service. Run as a non-root user with a read-only filesystem, a writable temporary directory only where needed, and mounted producer configuration/secrets. Publish the image and OMP integration bundle as separate artifacts.
- Add an explicit observer-only startup path. It must not start local transcript discovery, SSH/cloud discovery, PTY sessions, installers, agent hiring, approval handling, or the control plane. Serve only static UI, health, SSE/snapshot, and authenticated event ingest. Assert that `/unlock`, `/api/control/**`, `/api/hook/**`, and terminal/WebSocket control routes are absent or denied.
- Resolve the current loopback-only ingestion guard with an explicit container mode. Bind within the container network and publish only through a reverse proxy. Put viewer UI and SSE behind HTTPS and human authentication; keep producer ingest separately routed with its per-source bearer token. The proxy must not expose any control route. A container flag must not silently enable control features.
- Treat “read-only” as read-only **agent/host control**. Authenticated MCP visual signals still update the display, and SSE still broadcasts those changes.

## Local verification and release gates

1. Unit tests: solo agent who also belongs to a squad stays in Office; leader goes to Office; delegated member goes to Cloud; multi-hop handoff stays grouped; native helpers inherit placement; cross-host teammates link; unrelated issues/squads/workspaces do not merge. Test missing/stale metadata and late correction.
2. Contract tests: reject invalid producer tokens and malformed events; keep snapshots and `office_peers` within the authorized workspace/team; scrub text; accept no control commands. Verify old Orca event input during migration.
3. Run the Office service and installed OMP locally with a fixture Multica task API. Exercise all five MCP tools and verify the browser scene, SSE, reconnect, and end-of-run cleanup. Capture a visual check after the meeting room is removed.
4. Run an actual Multica workspace scenario when the CLI/daemon is available: one direct run, one squad leader dispatch, one member run, and a leader wakeup. Confirm the same agent changes area according to its current run. Multica's documented leader turn ends after dispatch, so any retained leader seat must be visibly idle rather than presented as an active OMP session.
5. Build and run the OCI image locally. Verify UI/SSE/ingest through the intended proxy path and verify that agent/host control endpoints cannot be used. Test restart and token rotation.

The current local Docker Sandbox runs the Multica daemon and OMP. Podman builds the observer OCI image on the host. The sandbox cannot reach the Windows host observer port through `host.docker.internal` in this environment, so the live local session test uses a temporary observer process in the same sandbox and publishes its viewer port to Windows. This does not change the separate-container deployment design.

## Completion criteria

Agent Office displays direct runs and squad leaders in Office, delegated runs in Cloud, and native helpers beside their parents, independent of execution host. The five MCP tools work from Multica-launched OMP sessions. The meeting room and its live MCP action are gone. The container serves the observer behind authenticated access, accepts only authenticated visual events, and exposes no remote agent or host controls. Multica source changes are unnecessary for the verified task snapshot contract; re-evaluate only if the deployed Multica version lacks those fields or denies the task's metadata read.
