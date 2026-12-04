// Typecheck of an Astro app: `astro check` that is red unless it really ran (T-180).
// `astro check` prints "[ERROR] [check] The @astrojs/check and typescript packages are required..." and still exits 0 when
// @astrojs/check cannot be loaded, so a plain `astro check` in a script can be green while checking nothing.
// Green only when astro exits 0, prints no [ERROR] line, and its summary says `Result (N files)` with N > 0 and `- 0 errors`.
// stdin is closed (no install prompt can wait for an answer); the output is streamed through unchanged.
// Usage: node scripts/astro-check.mjs [astro check options]
// The same file lives in apps/site/scripts and apps/status/scripts: keep the copies identical.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Colour codes (ESC [ ... letter), built from a string so the pattern holds no control character literal.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

/** Decides whether a finished `astro check` run proves the app type-checks. Returns the reasons it does not (empty: green). */
export function verdict(code, signal, output) {
  const text = output.replace(ANSI, '').replace(/\r\n?/g, '\n');
  const problems = [];
  if (signal) problems.push(`astro check was killed by ${signal}`);
  else if (code !== 0) problems.push(`astro check exited with ${code}`);
  if (/\[ERROR\]/.test(text)) problems.push('astro check printed an [ERROR] line');
  const result = /^Result \((\d+) files?\):[^\S\n]*\n-[^\S\n]*(\d+) errors?\b/m.exec(text);
  if (!result) problems.push('astro check printed no "Result (N files)" summary with an error count');
  else {
    if (Number(result[1]) === 0) problems.push('astro check checked 0 files');
    if (Number(result[2]) !== 0) problems.push(`astro check reported ${result[2]} error(s)`);
  }
  return problems;
}

function astroBin() {
  const require = createRequire(path.join(process.cwd(), 'package.json'));
  const manifest = require.resolve('astro/package.json');
  const { bin } = require(manifest);
  return path.join(path.dirname(manifest), typeof bin === 'string' ? bin : bin.astro);
}

function main() {
  // Red until astro has finished and its output is proven.
  process.exitCode = 1;
  let output = '';
  const child = spawn(process.execPath, [astroBin(), 'check', ...process.argv.slice(2)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CI: process.env.CI ?? '1' },
  });
  const tee = (stream, sink) => {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      output += chunk;
      sink.write(chunk);
    });
  };
  tee(child.stdout, process.stdout);
  tee(child.stderr, process.stderr);
  child.on('error', (error) => {
    console.error(`astro-check: cannot start astro check: ${error.message}`);
  });
  child.on('close', (code, signal) => {
    const problems = verdict(code, signal, output);
    for (const p of problems) console.error(`astro-check: ${p}`);
    if (problems.length === 0) process.exitCode = 0;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
