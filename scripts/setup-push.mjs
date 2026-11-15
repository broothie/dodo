import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createVapidKeys } from './vapid-keys.mjs';

if (!process.argv.includes('--remote')) {
  await import('./setup-local-auth.mjs');
  console.log('Local Web Push keys are ready. Restart npm run dev to load them.');
} else {
  const wrangler = resolve('node_modules/wrangler/bin/wrangler.js');
  const cwd = resolve('apps/api');
  const secrets = JSON.parse(execFileSync(process.execPath, [wrangler, 'secret', 'list'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
  if (secrets.some(secret => secret.name === 'WEB_PUSH_VAPID_KEYS')) throw new Error('Web Push is already configured. Refusing to rotate keys and invalidate existing subscriptions.');
  const result = spawnSync(process.execPath, [wrangler, 'secret', 'put', 'WEB_PUSH_VAPID_KEYS'], {
    cwd, input: JSON.stringify(createVapidKeys()), stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
