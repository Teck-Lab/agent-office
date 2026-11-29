#!/usr/bin/env node
// Read-only Multica status producer. It never starts or controls an agent.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const exec = promisify(execFile);
const intervalMs = 20_000;
const pageSize = 100;
const maxNotices = 200;

export async function listPlanApprovals(run = async args => (await exec('multica', args, {timeout: 15_000, maxBuffer: 1024 * 1024})).stdout) {
  const notices = new Map();
  for (let offset = 0; offset < maxNotices; offset += pageSize) {
    const data = JSON.parse(await run(['issue','list','--status','plan_approval','--output','json','--fields','id,identifier,status','--limit',String(pageSize),'--offset',String(offset)]));
    if (!Array.isArray(data.issues) || typeof data.has_more !== 'boolean') throw Error('Invalid Multica issue response');
    for (const issue of data.issues) {
      if (typeof issue?.id !== 'string' || typeof issue?.identifier !== 'string' || issue.status !== 'plan_approval') throw Error('Invalid plan approval issue');
      notices.set(issue.id, {issueId:issue.id,identifier:issue.identifier});
    }
    if (!data.has_more) return [...notices.values()];
    if (data.issues.length !== pageSize) throw Error('Invalid Multica issue page');
  }
  throw Error('Too many pending plan approvals');
}

export async function publishApprovals(config, notices, send = fetch) {
  if (config?.version !== 1 || typeof config.sourceId !== 'string' || typeof config.url !== 'string' || !/^[a-f0-9]{64}$/.test(config.token)) throw Error('Invalid Agent Office producer config');
  const response = await send(config.url, {method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${config.token}`},
    body:JSON.stringify({version:1,sourceId:config.sourceId,events:[],approvalNotices:notices}),signal:AbortSignal.timeout(10_000)});
  if (!response.ok) throw Error(`Agent Office rejected plan statuses (${response.status})`);
}

async function main() {
  const configPath = process.env.AGENT_OFFICE_CONFIG || process.argv[2];
  if (!configPath) throw Error('AGENT_OFFICE_CONFIG is required');
  const config = JSON.parse(readFileSync(configPath,'utf8'));
  let running = true;
  process.on('SIGINT',()=>{running=false;});
  process.on('SIGTERM',()=>{running=false;});
  while (running) {
    try { await publishApprovals(config,await listPlanApprovals()); }
    catch { process.stderr.write('Agent Office plan approval watcher poll failed\n'); }
    if (!running) break;
    await new Promise(done=>setTimeout(done,intervalMs));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error=>{process.stderr.write(`${error.message}\n`);process.exitCode=1;});
