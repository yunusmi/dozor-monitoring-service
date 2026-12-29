// Run from a checkout. The digest must already be present. No ports, named volumes, external networks or credentials.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = (file) => fileURLToPath(new URL(file, import.meta.url));
const compose = readFileSync(path('../compose.yml'), 'utf8');
const image = /^  backup:\n    image: (timescale\/timescaledb:[\w.-]+@sha256:[a-f0-9]{64})$/m.exec(compose)?.[1];
if (!image) throw new Error('Expected the backup image pinned by digest');
execFileSync('docker', [
  'run', '--rm', '--pull=never', '--network=none', '--read-only', '--user=70:70', '--cap-drop=ALL',
  '--security-opt=no-new-privileges', '--tmpfs=/tmp:size=512m,mode=1777,exec', '--tmpfs=/backups:size=64m,uid=70,gid=70,mode=700',
  '--tmpfs=/var/lib/postgresql/data:size=1m', '--env=PGDATA=/tmp/rehearsal',
  '--mount', 'type=bind,readonly,src=' + path('./') + ',dst=/etc/dozor/backup',
  '--mount', 'type=bind,readonly,src=' + path('../postgres/database.sql') + ',dst=/etc/dozor/postgres/database.sql',
  '--entrypoint=sh', image, '/etc/dozor/backup/rehearse.sh',
], { stdio: 'inherit' });
