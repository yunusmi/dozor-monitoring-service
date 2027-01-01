// Adds the tasks of tasks.json to the tracker with the next free numbers, in order.
// Run from the root of the repository:
//   node design_handoffs/design_handoff_dozor/add-tasks.mjs          prints the plan, changes nothing
//   node design_handoffs/design_handoff_dozor/add-tasks.mjs --write  adds the tasks through scripts/harness/tasks.mjs
// A task whose code (DZ-NN) is already in the title of a tracker task is skipped, so a second run adds nothing twice.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tasks = JSON.parse(readFileSync(path.join(here, 'tasks.json'), 'utf8'));
const known = JSON.parse(readFileSync('.claude/tasks/roadmap.json', 'utf8')).tasks;
const write = process.argv.includes('--write');

let next = Math.max(0, ...known.map((t) => Number(/^T-(\d+)$/.exec(t.id)?.[1] ?? 0)));
const ids = new Map();
for (const t of known) {
  const code = /^\[(DZ-\d+)\]/.exec(t.title)?.[1];
  if (code) ids.set(code, t.id);
}
for (const t of tasks) {
  if (ids.has(t.code)) {
    console.log(`${t.code} -> ${ids.get(t.code)} (already there)`);
    continue;
  }
  next += 1;
  const id = `T-${String(next).padStart(3, '0')}`;
  ids.set(t.code, id);
  const args = ['scripts/harness/tasks.mjs', 'add', id, '--title', `[${t.code}] ${t.title}. Spec: design_handoffs/design_handoff_dozor/${t.doc}`, '--agent', t.agent, '--priority', t.priority,
    '--owns', t.owns.join(','), '--acceptance', t.acceptance.join(';')];
  if (t.deps.length > 0) args.push('--deps', t.deps.map((d) => ids.get(d)).join(','));
  console.log(`${t.code} -> ${id}  ${t.priority}  ${t.agent}  ${t.title}`);
  if (!write) continue;
  const run = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (run.status !== 0) process.exit(run.status ?? 1);
}
