# Agent Office plugin for Multica

## Subagents in Multica

Open **Subagents** on an issue to see each agent and its nested OMP helpers. Select **Workspace** in that panel to see activity across issues you can access. Expand a row to see model, usage and timing details. Expanded rows stay open across refreshes. Multica v0.17 supplies the outer frame and border for every issue panel. Both views work without opening the animated Office and reuse the OMP extension, observer and signed `live_status` hook. You only need one installation.

Both views refresh every 15 seconds. The bridge checks the viewer's issue access for both active and recently ended helpers, including in the workspace view. Each row shows the last reported state, model, running or last tool, tool calls, files edited and elapsed time. Model replies and tokens use the worker's own session usage records. Reusing a helper starts a new elapsed timer and resets the tool and file counts. File counts cover distinct targets reported by successful OMP edit and write tools. They exclude virtual URLs, shell changes and failed tools. Paths stay on the worker.

**Last activity** advances on a state change or model usage update. **Last report** also includes heartbeats. After two minutes without activity a row shows **Quiet** unless the agent has reported an explicit wait. A long build can be quiet while the worker keeps reporting. A worker that stops reporting for over a minute drops out of the active list. Neither case marks the helper as failed or completed.

**Recently ended** shows up to 20 explicit helper endings from the last ten minutes. The observer retains at most 200 in memory across workspaces. Reusing the same helper removes its previous ending. Completed means the helper's final assistant message stopped normally. It says nothing about whether tests passed. Interrupted helpers can report Failed or Cancelled. Ended means there was no conclusive result.

### Read-only installation

If you already use the full plugin, update it in place with the normal package below. To run only the panels, package the same plugin with the UI hook alone. Replace the example hostname with the HTTPS bridge address.

```sh
node integrations/multica/package-plugin.mjs https://office-hooks.example.com/hooks/multica agent-activity --panel-only
```

1. Use the same observer and a separate workflow source for this workspace as described below. Deploy the updated observer and OMP extension together. The sandbox kit bundles the extension under `/home/agent/.local/share/agent-office/omp`.
2. Verify each worker can read its producer file at `AGENT_OFFICE_CONFIG` or the default `/home/agent/.config/agent-office/producer.json`. Use a runtime source for each worker. Keep the workflow source credential on the bridge.
3. Package and install the generated directory using the signed hook instructions below. Set `"panelOnly": true` in the bridge config with `workspaceId`, `installationId` and `producerConfig`. Omit `projectIds` and `recovery`. Start the bridge with its signing secret. This mode skips CLI polling and rejects schedules and event hooks.
4. Start an OMP run with a helper. Check its parent and tool activity on that issue and confirm the helper moves to Recently ended. If the panel reports no agents during a run, check the worker's producer path and workspace mapping. If live status is unavailable, check the signing secret, callback URL and issue access. An unavailable panel clears its previous data.

## Full workflow integration

The plugin bridges Multica workflow activity into the read-only Office observer. It supplies pending Plan Approval notices, linked pull request checks, and agents with enabled issue wakeups. An agent without an active run on that issue sleeps at an Office desk until work resumes or the wait clears. The CI monitor lights up for running checks, failures, and passes. It keeps finished results for 24 hours after a linked PR merges or closes and displays Idle when there are no results to show. CI data comes from Multica's GitHub integration.

Keep the existing OMP extension for session activity, subagents, tool and plan events, and Office MCP. It also identifies the exact Multica task and squad lineage. The Multica bridge takes over the standalone `approval-watch.mjs` process when both observe the same projects. The observer also uses the bridge's current issue stage for matching OMP runs. After verifying every intended project's stage data arrives, set `AGENT_OFFICE_WORKFLOW_SOURCE=multica` on the upgraded OMP runs to turn off their per-session issue status polling.

The issue panel asks Multica to invoke the read-only `live_status` UI hook; Multica signs the request and checks the viewer's workspace membership. For an issue panel, the bridge checks the issue through Multica's invocation-scoped callback token before returning its runs and native helpers. Configure Multica's public plugin API URL so the signed callback includes `callback_url`; without it, issue data fails closed. The bridge uses its existing workflow source credential to request a workspace-filtered Office snapshot. The panel contains no producer token and makes no direct browser request to the observer. It refreshes every 15 seconds and never writes a comment. Both views show each reporting sandbox's CPU cores, cgroup memory, and workspace disk use. The OMP resource sampler in `dist/omp/resources.mjs` sends those counters even without a running agent; start it as a background service in each sandbox after provisioning the producer config. The Teck.AiTools Multica kit includes this sampler and its startup hook.

## Build and run locally

1. Run `npm ci` and `npm run build` in Agent Office. The bridge, manifest template, and single-file panel are in `dist/multica/`.
2. Generate a separate observer source using `node scripts/create-observer-config.mjs WORKSPACE_ID multica-workflow multica-workflow http://127.0.0.1:4747/api/ingest OUTPUT_DIR --workflow`. Merge the resulting source into the observer's version 2 `ingest.json`. Keep the matching producer file private. Use one workflow source per workspace.
3. Run the bridge on a machine with the authenticated `multica` CLI. Set `MULTICA_OFFICE_CONFIG` to the path of a config such as the one below and run `node dist/multica/plugin.mjs`. With no signing secret, the bridge polls Multica every 30 seconds for display data. This is enough to see real CI and waiting agents during local testing.

```json
{
  "workspaceId": "<workspace UUID>",
  "projectIds": ["<project UUID>"],
  "producerConfig": "/private/agent-office/producer.json",
  "host": "127.0.0.1",
  "port": 8787
}
```

## Install the signed hooks

Run the bridge behind HTTPS, and route POST `/hooks/multica` to its listener. Keep the observer separately available to authenticated viewers as described in [the local integration guide](MULTICA-LOCAL.md). The Multica server must have Plugins enabled and a persistent `MULTICA_PLUGIN_SECRET_KEY`. Prepare the plugin directory with:

```text
node dist/multica/package-plugin.mjs https://office-hooks.example.com/hooks/multica agent-office-plugin
```

Package that directory with `multica.plugin.json` at the ZIP root and upload it in Multica **Settings → Plugins**. Install it into the same workspace as the CLI profile and observer source. Rotate the installation token to obtain the hook signing secret and supply the `whsec_…` value as `MULTICA_SIGNING_SECRET`. Set `installationId` in the bridge config. The bridge verifies the signature, timestamp, installation, and workspace for every hook.

The plugin API in Multica v0.13.0 exposes issue reads and task messages. Reading PR checks, reading wakeups, and creating a recovery wakeup use the separately authenticated Multica CLI. Give that credential only to the bridge process. The Office observer and browser need no Multica credential.

## Enable parent recovery

Add a `recovery` array to the bridge config. Each entry names an allowed project, the issue assignee that owns the parent (agent or squad), and the agent to wake (for a squad, its leader).

```json
{
  "recovery": [
    { "projectId": "<project UUID>", "assigneeId": "<squad or agent UUID>", "agentId": "<coordinator agent UUID>" }
  ]
}
```

The signed five-minute schedule checks whether an In Progress parent with children has lost its next handoff. It checks the current stage, active and queued runs, and existing recovery wakeups. When needed it creates one short, native Multica wakeup for the coordinator. The coordinator still checks plan approval and dependencies before moving or dispatching issues. Run a single bridge per workspace. Omit `recovery` for display only.
