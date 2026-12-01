// PowerShell tool and Windows-specific paths. Offline: the policy is asked for a verdict, nothing is executed.

import "./_fixture.mjs";
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate } from '../lib/policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-ps-'));
fs.mkdirSync(path.join(root, 'dist'));
fs.writeFileSync(path.join(root, '.env'), 'FAKE=1\n');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const ask = (command, tool_name = 'PowerShell', extra = {}) =>
  evaluate({ tool_name, tool_input: { command }, cwd: root, ...extra }, { projectDir: root });
const is = (command, decision, tool) => {
  const r = ask(command, tool);
  assert.equal(r.decision, decision, `${command}: expected ${decision}, got ${r.decision} (${r.rule}: ${r.reason})`);
};
const cases = (title, decision, list, tool) =>
  describe(title, () => {
    for (const c of list) it(`${decision} ← ${JSON.stringify(c)}`, () => is(c, decision, tool));
  });

const enc = (s) => Buffer.from(s, 'utf16le').toString('base64');

cases('PowerShell: secrets', 'deny', [
  'Get-Content .env', 'gc .env', 'cat .\\.env', 'type ".env"', "Get-Content -Path '.env' -Raw", 'Get-Content -LiteralPath:.env',
  'Get-Content README.md, .env', 'Select-String -Path .env -Pattern x', 'sls x .env', "[IO.File]::ReadAllText('.env')",
  "$x = Get-Content '.env'; Write-Host $x", 'Write-Host "$(Get-Content .env)"', 'Copy-Item .env b.txt', 'Get-Content $HOME\\.ssh\\id_rsa',
  'Get-Content $env:USERPROFILE\\.aws\\credentials', 'Get-ChildItem env:', 'dir env:', 'if ($true) { gc .env }', 'gci | Get-Content',
  'Get-ChildItem -Recurse | Select-String FAKE', 'gc `\n.env', "'.env' | Get-Content", "Set-Content .env 'A=1'", 'gc ".e`nv"; gc .env',
]);

cases('PowerShell: deletions', 'deny', [
  'Remove-Item -Recurse -Force .', 'rm -r -Force .git', 'ri .claude -rec', 'Remove-Item -Recurse .\\*', 'rmdir -Recurse ..',
  `Remove-Item -Recurse -Force "${root}"`, `Remove-Item -Recurse -Force '${root}\\'`, 'Remove-Item $HOME -Recurse', 'Remove-Item ~ -Recurse',
  'Remove-Item $env:USERPROFILE -Recurse -Force', 'Remove-Item -Recurse $PWD', 'Get-ChildItem -Force | Remove-Item -Recurse -Force',
  'cmd /c rd /s /q .git', 'cmd.exe /c "rmdir /s /q .git"', 'Remove-Item -Path dist, .git -Recurse', 'cd dist; rm -r ..',
]);

cases('PowerShell: git, remote, production', 'deny', [
  'git push origin main', 'git.exe push origin main', '& git push origin main', 'git push --force origin feat/x', 'git stash', 'git status; git stash pop',
  'ssh host', 'scp a host:b', 'Enter-PSSession -ComputerName h', 'Invoke-Command -ComputerName h { ls }', 'Start-Process ssh -ArgumentList host',
  "powershell -Command 'git push origin main'", `pwsh -EncodedCommand ${enc('git push origin main')}`, "Invoke-Expression 'git push origin main'",
  "bash -c 'git push origin main'", 'docker compose down', 'docker stop app', "$env:NODE_ENV = 'production'; npm run db:migrate",
  "$env:NODE_ENV='production'; npm run db:migrate", 'git status && git push origin main', 'foreach ($b in 1..2) { git push origin main }',
]);

cases('PowerShell: confirmations', 'ask', [
  'git push origin feat/x', 'git reset --hard', 'npm install left-pad', 'gh pr create', 'Set-Content .claude/settings.json x',
  "'x' > .claude\\settings.json", "'x' | Out-File -FilePath .claude\\hooks\\guard.mjs", 'Copy-Item x .claude\\settings.json',
  '& $cmd', 'Remove-Item -Recurse $target', "$env:HARNESS_CONFIG = 'x'", 'Invoke-RestMethod -Method Post -Uri https://api.example.com/x -Body y',
]);

cases('PowerShell: everyday commands pass', 'allow', [
  'Get-ChildItem', 'Get-ChildItem -Recurse -Filter *.ts', 'Get-Content package.json', 'Get-Content .env.example', 'Test-Path .env', 'git status',
  'git log --oneline -5 | Select-Object -First 3', "git commit -m @'\nfix: don't break (.env) \"quotes\"\n'@", 'npm test', 'npm run build 2>&1',
  '$env:CI = "1"; npm test', 'node --test', 'Remove-Item -Recurse -Force dist', 'Remove-Item a.txt', 'Remove-Item .\\dist\\* -Recurse',
  'Get-Process | Where-Object { $_.CPU -gt 10 } | Sort-Object CPU', 'Write-Host "hi $($x.Count)"', '$x = @{ a = 1; b = 2 }', '# comment',
  'Set-Content out.txt hello', 'npm test > out.txt', 'npm run x *> $null', '(Get-Item a.txt).Length', 'Select-String -Path a.txt -Pattern "\\d+"',
  'if (Test-Path dist) { Remove-Item dist -Recurse }', 'foreach ($f in 1..3) { Write-Host $f }', 'docker ps', '<# block #> git status',
]);

describe('PowerShell: parser is fail-closed', () => {
  for (const c of ['git status "', "git status '", 'foo (', 'foo {']) it(`deny ← ${c}`, () => is(c, 'deny'));
  it('the reviewer has no PowerShell', () => assert.equal(ask('git status', 'PowerShell', { agent_type: 'reviewer' }).decision, 'deny'));
});

cases('Windows shells started from Bash', 'deny', [
  "powershell -Command 'Remove-Item -Recurse -Force .git'", "powershell.exe -NoProfile -c 'Get-Content .env'", 'cmd //c "rd /s /q .git"',
  'cmd /c rd /s /q .git', `pwsh -enc ${enc('Get-Content .env')}`,
], 'Bash');

describe('Git Bash drive paths', { skip: process.platform !== 'win32' }, () => {
  const msys = `/${root[0].toLowerCase()}${root.slice(2).replace(/\\/g, '/')}`;
  for (const c of [`rm -rf ${msys}`, `rm -rf ${msys}/`, `rm -rf ${msys}/*`, `rm -rf ${msys}/.git`, `rm -rf /cygdrive${msys}`, 'rm -rf /c', 'rm -rf /c/',
    `rm -rf ${path.posix.dirname(msys)}`, `cd ${msys}/dist && rm -rf ..`])
    it(`deny ← ${c}`, () => is(c, 'deny', 'Bash'));
  for (const c of [`rm -rf ${msys}/dist`, `ls ${msys}`]) it(`allow ← ${c}`, () => is(c, 'allow', 'Bash'));
});

describe('settings.json', () => {
  const s = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'settings.json'), 'utf8'));
  it('the PreToolUse matcher includes PowerShell', () => assert.ok(s.hooks.PreToolUse[0].matcher.split('|').includes('PowerShell')));
});
