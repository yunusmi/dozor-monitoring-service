import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Only mount files and entry points for the standalone Compose deployment.
const revision = '75d98124fe8692f6ad0169f06f5a91a14f3227f6';
const root = fileURLToPath(new URL('../../', import.meta.url));
const license = readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const files = [
  'backup/backup.sh', 'caddy/Caddyfile', 'certs/make-certs.sh', 'compose.yml', 'dozor.sh',
  'migrate/migrate.sh', 'postgres/database.sql', 'postgres/health.sh', 'postgres/health.sql',
  'postgres/initdb/10-dozor.sh', 'postgres/pg_hba.conf', 'postgres/provision.sh', 'postgres/roles.sql',
  'rabbitmq/provision.sh', 'rabbitmq/rabbitmq.conf', 'redis/start.sh', 'smoke.sh',
];
const output = process.argv[2];
if (!output) throw Error('Supply an unused tar filename');
const archive = execFileSync('git', [
  '-c', 'tar.umask=0022', 'archive', '--format=tar', '--add-virtual-file=infra/prod/LICENSE:' + license,
  revision, '--', ...files.map((file) => 'infra/prod/' + file),
], { cwd: root });
writeFileSync(output, archive, { flag: 'wx' });
console.log(createHash('sha256').update(archive).digest('hex'));
