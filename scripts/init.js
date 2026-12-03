import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

try {
  const template = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const contents = template.replace(/^CONFIG_ENCRYPTION_KEY=$/m, `CONFIG_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`);
  writeFileSync(new URL('../.env', import.meta.url), contents, { flag: 'wx', mode: 0o600 });
  console.log('Created private .env with a new encryption key. Set PUBLIC_BASE_URL for hosting, then run npm start.');
} catch (error) {
  console.error(error.code === 'EEXIST' ? '.env already exists; nothing was changed. Edit it manually for the desired mode.' : 'Could not create .env. Check filesystem permissions.');
  process.exitCode = 1;
}
