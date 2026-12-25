// Read-only prepublication triage. Print only counts and object IDs, never matching lines.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
const ref = process.argv[2] ?? 'HEAD';
if (!/^(HEAD|[0-9a-f]{7,40})$/.test(ref)) throw Error('Expected HEAD or commit hash');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }).trim();
const head = git('rev-parse', '--verify', ref + '^{commit}');
const objects = git('rev-list', '--objects', head).split('\n');
const suspicious = /(?:^|\/)(?:\.env(?:\..*)?|id_(?:rsa|ed25519)|[^/]*\.(?:pem|p12|pfx|key)|environment)$/i;
const rules = [
  ['private-key', /-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----/],
  ['provider-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{75,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{20,}|sk-(?:proj-)?[a-zA-Z0-9_-]{32,})\b/],
  ['bot-token', /\b\d{8,12}:[a-zA-Z0-9_-]{35}\b/],
  ['dozor-credential', /\bdz_(?:op|ak)_[A-Za-z0-9_-]{43}\b/],
];
const child = spawn('git', ['cat-file','--batch']);
const exit = once(child, 'close');
const ids = [];
for (const row of objects) {
  const oid = row.slice(0,40);
  const name = row.slice(41);
  if (suspicious.test(name) && !name.endsWith('.env.example')) {
    console.log('restricted-path',oid);
    continue;
  }
  ids.push(oid);
}
const write = (async () => {
  for (const id of ids) if (!child.stdin.write(id + '\n')) await once(child.stdin, 'drain');
  child.stdin.end();
})();
let buffer = Buffer.alloc(0);
let count = 0, hits = 0, binaries = 0;
for await (const chunk of child.stdout) {
  buffer = Buffer.concat([buffer,chunk]);
  while (buffer.length) {
    const end = buffer.indexOf(10);
    if (end < 0) break;
    const [oid,type,bytes] = buffer.subarray(0,end).toString().split(' ');
    const next = end + 2 + Number(bytes);
    if (!Number.isSafeInteger(next)) throw Error('Missing object');
    if (next > buffer.length) break;
    const body = buffer.subarray(end+1,next-1);
    buffer = buffer.subarray(next);
    if (oid !== ids[count++]) throw Error('Object order mismatch');
    if (type !== 'blob' && type !== 'commit') continue;
    if (body.includes(0)) { binaries++; continue; }
    const text = body.toString('utf8');
    for (const [label,pattern] of rules) if (pattern.test(text)) {
      console.log(label,oid);
      hits++;
    }
  }
}
await write;
if ((await exit)[0] !== 0 || count !== ids.length || buffer.length) throw Error('Incomplete scan');
console.log({head,commits:git('rev-list','--count',head),objects:count,binaries,hits,restricted:objects.length-count});
if (hits || objects.length !== count) process.exitCode = 1;
