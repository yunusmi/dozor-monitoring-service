// Test code, entry point of a child process: which client of pg is used is decided when pg is imported.
//   <port>   runs the checker against a server on that port
//   entry    says what the main entry of pg exports
import { POSTGRES_OPTIONS } from '../data-shared/testing/options.ts';

const [, , argument = ''] = process.argv;

if (argument === 'entry') {
  let text = 'not the javascript client';
  try {
    const { default: pg } = await import('pg');
    const { Client } = await import('./pg-client.ts');
    if (pg.Client === Client) text = 'javascript client';
  } catch {
    // without pg-native the main entry cannot be imported at all
  }
  process.stdout.write(`${text}\n`);
} else {
  const { runPostgres } = await import('./index.ts');
  const result = await runPostgres(
    { host: '127.0.0.1', port: Number(argument), db: 'app', user: 'dozor', password: { secret: 'pg' }, ssl: false, reject_unauthorized: true },
    { password: 'p@ss-Sup3rSecret!' },
    { ...POSTGRES_OPTIONS, clock: { now: () => Date.now() }, dial: () => Promise.resolve({ ok: true, address: '127.0.0.1' }), timeoutMs: 10_000 },
  );
  process.stdout.write(`${result.error?.code ?? 'ok'} ${result.payload?.server_version ?? '-'}\n`);
}
