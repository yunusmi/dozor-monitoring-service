// Usage (from packages/openapi):
//   node --experimental-strip-types src/write/cli.ts --audience public --out <file>   write the document
import { argv, exit, stderr, stdout } from 'node:process';
import { parseAudience, writeDocument } from './index.ts';

function main(args: readonly string[]): void {
  const value = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const out = value('--out');
  if (out === undefined) throw new Error('--out <file> is required');
  stdout.write(`${writeDocument(parseAudience(value('--audience')), out)}\n`);
}

try {
  main(argv.slice(2));
} catch (e) {
  stderr.write(`${e instanceof Error ? e.message : 'failed'}\n`);
  exit(1);
}
