#!/usr/bin/env node
// PreToolUse guard of the agent harness.
//
// Reads the hook JSON from stdin and decides via lib/policy.mjs:
//   deny  → reason on stderr, exit 2 (blocks in every permission mode);
//   ask   → JSON permissionDecision "ask" on stdout, exit 0;
//   allow → silence, exit 0 (the regular permission rules apply afterwards).
// Any guard error → exit 2 (fail-closed), including an invalid .claude/harness.config.json.
// This is a heuristic, not a sandbox: it protects against agent mistakes.

// "Ask" rules that exist because the guard cannot see what will run or whether its own checks are switched off.
// Without a human to ask they are denials: letting them through would void every deny rule.
const UNVERIFIABLE = new Set(['G-INDIRECT', 'G-HARNESS-ENV', 'G-GIT-CONFIG']);

import { commitClaims, evaluate } from './lib/policy.mjs';
import { loadConfig } from './lib/config.mjs';

function deny(reason) {
  process.stderr.write(`Blocked by guard: ${reason}\n`);
  process.exit(2);
}

// The call is let through: the worktree claims it needs are written now (never for a denied or prompted call).
function pass(result) {
  const failed = commitClaims(result.claims);
  if (failed) deny(`[G-WORKTREE] ${failed}`);
  process.exit(0);
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('end', () => {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    deny('[G-FAIL] invalid JSON on the hook input');
  }
  let config;
  try {
    config = loadConfig({ projectDir: process.env.CLAUDE_PROJECT_DIR }).config;
  } catch (err) {
    deny(`[G-FAIL] invalid harness config (${err && err.message ? err.message : err})`);
  }
  let result;
  try {
    result = evaluate(input, { projectDir: process.env.CLAUDE_PROJECT_DIR, config });
  } catch (err) {
    deny(`[G-FAIL] internal guard error (${err && err.message ? err.message : err})`);
  }
  if (result.decision === 'deny') deny(`[${result.rule}] ${result.reason}`);
  // guard.askMode = "allow": the owner opted out of confirmations, every other "ask" passes silently.
  // Exception: subagents still may not rewrite the harness itself (denied, never a prompt).
  if (result.decision === 'ask' && config.guard.askMode === 'allow') {
    const harness = result.rules.find((r) => r === 'G-HARNESS' || r === 'G-HARNESS-ENV');
    if (harness && input.agent_id) deny(`[${harness}] Subagents may not change the harness (${result.reason})`);
    const blind = result.rules.find((r) => UNVERIFIABLE.has(r));
    if (blind) deny(`[${blind}] the guard cannot verify this command, and confirmations are switched off (guard.askMode "allow"): write it without eval, piped shells, computed program names and harness overrides`);
    pass(result);
  }
  // In auto mode an "ask" from a hook is decided by a classifier, not a human; in dontAsk it is a silent denial.
  // Wherever a human is not guaranteed, an ask becomes a denial.
  // Exception: editing the harness from the main session (no agent_id) stays an ask — in auto mode the
  // auto-mode classifier evaluates it; subagents in auto/dontAsk are denied.
  const harnessByOrchestrator = result.rule === 'G-HARNESS' && !(input && input.agent_id);
  if (result.decision === 'ask' && !harnessByOrchestrator && ['auto', 'dontAsk', 'bypassPermissions'].includes(input && input.permission_mode)) {
    deny(
      `[${result.rule}] ${result.reason}. Mode "${input.permission_mode}" does not guarantee confirmation by a human — ` +
        'ask the project owner to run the command or to switch the mode to default.',
    );
  }
  if (result.decision === 'ask') {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: `[${result.rule}] ${result.reason}`,
        },
      }),
    );
    process.exit(0);
  }
  pass(result);
});
