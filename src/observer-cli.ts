// Dedicated observer entrypoint. It imports no control, PTY, SSH or cloud code.
import { OfficeState } from './server/state.ts';
import { startServer, DEFAULT_PORT } from './server/http.ts';

const externalConfig = process.env.AGENT_OFFICE_INGEST_CONFIG;
if (!externalConfig) throw Error('AGENT_OFFICE_INGEST_CONFIG must name a mounted producer configuration file');
const host = process.env.AGENT_OFFICE_HOST || '0.0.0.0';
const port = Number(process.env.AGENT_OFFICE_PORT || DEFAULT_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid AGENT_OFFICE_PORT');
const publicHosts = (process.env.AGENT_OFFICE_PUBLIC_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
const state = new OfficeState();
state.start();
const server = await startServer({state, externalConfig, observerOnly: true, host, port, portFallback: 0, publicHosts});
process.stdout.write(`Agent Office observer listening on ${server.host}:${server.port}\n`);
let closing = false;
const close = () => {
  if (closing) return;
  closing = true;
  void server.close().finally(() => { state.stop(); process.exit(0); });
};
process.on('SIGINT', close);
process.on('SIGTERM', close);
