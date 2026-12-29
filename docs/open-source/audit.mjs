// Read-only prepublication triage. Print only counts and object IDs, never matching lines.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
const ref = process.argv[2] ?? 'HEAD';
const allRefs = ref === '--all-refs';
if (!allRefs && !/^(HEAD|[0-9a-f]{7,40})$/.test(ref)) throw Error('Expected HEAD, commit hash or --all-refs');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }).trim();
const head = git('rev-parse', '--verify', (allRefs ? 'HEAD' : ref) + '^{commit}');
const revisions = allRefs ? [head, '--branches', '--remotes', '--tags'] : [head];
const objects = git('rev-list', '--objects', ...revisions).split('\n');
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
let count = 0, hits = 0, nulBodies = 0, occurrences = 0;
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
    if (type !== 'blob' && type !== 'commit' && type !== 'tag') continue;
    // A NUL can be part of a source fixture. Scan embedded ASCII in binaries too.
    const nul = body.includes(0);
    if (nul) nulBodies++;
    const views = [body.toString('utf8')];
    if (nul && body.length >= 2) {
      // Check both byte orders for UTF-16 encoded source with a byte-order mark.
      if (body.readUInt16BE() === 0xfffe) views.push(body.subarray(2).toString('utf16le'));
      if (body.readUInt16BE() === 0xfeff) {
        views.push(Buffer.from(body.subarray(2, body.length - body.length % 2)).swap16().toString('utf16le'));
      }
    }
    const text = views.join('\n');
    for (const [label,pattern] of rules) if (pattern.test(text)) {
      occurrences += [...text.matchAll(new RegExp(pattern.source, 'g'))].length;
      console.log(label,oid);
      hits++;
    }
  }
}
await write;
if ((await exit)[0] !== 0 || count !== ids.length || buffer.length) throw Error('Incomplete scan');
console.log({head,allRefs,commits:git('rev-list','--count',...revisions),objects:count,nulBodies,hits,occurrences,restricted:objects.length-count});
if (hits || objects.length !== count) process.exitCode = 1;
