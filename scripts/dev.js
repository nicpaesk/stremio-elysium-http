import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';

// Development tooling can assign a port without rewriting the operator's .env.
const { values } = parseArgs({ options: { host: { type: 'string' }, port: { type: 'string' }, strictPort: { type: 'boolean' } } });
const host = values.host || process.env.HOST || '127.0.0.1';
const port = values.port || process.env.PORT || '7000';
const originHost = host === '0.0.0.0' ? 'localhost' : host.includes(':') ? `[${host}]` : host;
const publicBaseUrl = process.env.DEV_PUBLIC_BASE_URL || (values.port ? `http://${originHost}:${port}` : process.env.PUBLIC_BASE_URL);
try {
  process.umask(0o077);
  const config = loadConfig({ ...process.env, HOST: host, PORT: port, PUBLIC_BASE_URL: publicBaseUrl });
  const server = createServer(config);
  server.listen(config.port, config.host, () => console.log(`Elysium development server listening on port ${config.port}.`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
} catch (error) { console.error(error.message); process.exitCode = 1; }
