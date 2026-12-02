// Test code, entry point of a child process: `accumulate-child.ts <shape> <answers>`. Parses many answers in a row in one process,
// every one with strings that were not there before, and prints how many were accepted and the longest single parse. What V8 keeps
// of one answer makes the next one slower when the strings collide, so one answer per process can never show it.
import { integerLike } from '../data-shared/testing/hostile-cases.ts';
import { parseBoundedJson, type JsonBounds } from './bounded-json.ts';

const [, , shape = '', answers = ''] = process.argv;
// the bounds of the checker for 499 queues
const BOUNDS: JsonBounds = { strings: 4064, values: 4064, objects: 508, arrays: 8, depth: 8 };
const BODY_BYTES = 2 * 1024 * 1024;

let counter = 0;

// An object whose keys are all of this length and differ at the end only.
function longKeys(length: number): string {
  const members: string[] = [];
  for (let bytes = 0; bytes + length + 8 < BODY_BYTES; bytes += length + 5) {
    counter += 1;
    members.push(`"${String(counter).padStart(length, 'x')}":0`);
  }
  return `{${members.join(',')}}`;
}

function body(): string {
  if (shape === 'integers') {
    counter += 1;
    // a different residue every time: new strings, the same low bits
    return `[${integerLike(45_000).replaceAll('"1', `"${(counter % 9) + 1}`)}]`;
  }
  if (shape === 'integer keys') {
    counter += 1;
    return `{${integerLike(45_000, ':0').replaceAll('"1', `"${(counter % 9) + 1}`)}}`;
  }
  return longKeys(Number(shape));
}

let longest = 0;
let accepted = 0;
for (let answer = 0; answer < Number(answers); answer += 1) {
  const bytes = Buffer.from(body());
  const started = performance.now();
  const result = parseBoundedJson(bytes, BOUNDS);
  longest = Math.max(longest, performance.now() - started);
  if (result.ok) accepted += 1;
}
process.stdout.write(`${accepted} ${Math.round(longest)}\n`);
