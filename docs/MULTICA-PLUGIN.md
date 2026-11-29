# Agent Office plugin for Multica

The plugin bridges Multica workflow activity into the read-only Office observer. It supplies pending Plan Approval notices, linked pull request checks, and agents with enabled issue wakeups. An agent without an active run on that issue sleeps at an Office desk until work resumes or the wait clears. The CI monitor lights up for running checks, failures, and passes. It keeps finished results for 24 hours after a linked PR merges or closes and displays Idle when there are no results to show. CI data comes from Multica's GitHub integration.

Keep the existing OMP extension for session activity, subagents, tool and plan events, and Office MCP. It also identifies the exact Multica task and squad lineage. The Multica bridge takes over the standalone `approval-watch.mjs` process when both observe the same projects. The observer also uses the bridge's current issue stage for matching OMP runs. After verifying every intended project's stage data arrives, set `AGENT_OFFICE_WORKFLOW_SOURCE=multica` on the upgraded OMP runs to turn off their per-session issue status polling.

The plugin also mounts an issue panel and a workspace sidebar panel. Each asks Multica to invoke the read-only `live_status` UI hook; Multica signs the request and checks the viewer's workspace membership. For an issue panel, the bridge checks the issue through Multica's invocation-scoped callback token before returning its runs and native helpers. Configure Multica's public plugin API URL so the signed callback includes `callback_url`; without it, issue data fails closed. The bridge uses its existing workflow source credential to request a workspace-filtered Office snapshot. The panel contains no producer token and makes no direct browser request to the observer. It refreshes every 15 seconds and never writes a comment. The sidebar shows active runs throughout the workspace. Both panels show each reporting sandbox's CPU cores, cgroup memory, and workspace disk use. The OMP resource sampler in `dist/omp/resources.mjs` sends those counters even without a running agent; start it as a background service in each sandbox after provisioning the producer config. The Teck.AiTools Multica kit includes this sampler and its startup hook.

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
