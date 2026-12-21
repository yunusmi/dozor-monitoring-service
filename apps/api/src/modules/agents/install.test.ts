// The install commands with and without the consent to discovery (T-412), and the shell safety of every value placed in them.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type AgentInstallSettings, DEFAULT_ALLOW_CIDRS, installCommands, installSettingsFrom, PLACEHOLDER_INSTALL, shellWord } from './install.ts';

/** A real image: the placeholders `<registry>` and `<version>` are meant to be replaced by hand and are not shell words. */
const SETTINGS: AgentInstallSettings = { image: 'r.example/agent:1.2.3', download: 'https://r.example/agent' };

/**
 * The words of ONE simple command of a POSIX shell, as bash splits them: single quotes, double quotes, a backslash and a
 * backslash-newline continuation. Anything that would make the line more than one plain command (an unquoted `;`, `&`, `|`,
 * redirection, a subshell, a command substitution, a glob, braces, a comment, a bare new line, any `$` but `$PWD`) throws: such a
 * line is not inert.
 */
function words(line: string): string[] {
  const out: string[] = [];
  let word = '';
  let inWord = false;
  const end = (): void => {
    if (inWord) out.push(word);
    word = '';
    inWord = false;
  };
  for (let i = 0; i < line.length; ) {
    const c = line[i] ?? '';
    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      if (close < 0) throw new Error(`unclosed quote at ${String(i)}`);
      word += line.slice(i + 1, close);
      inWord = true;
      i = close + 1;
    } else if (c === '"') {
      const close = line.indexOf('"', i + 1);
      if (close < 0) throw new Error(`unclosed double quote at ${String(i)}`);
      const body = line.slice(i + 1, close);
      if (/[`\\!]/.test(body) || /\$(?!PWD\/)/.test(body)) throw new Error(`expansion inside double quotes: ${body}`);
      word += body;
      inWord = true;
      i = close + 1;
    } else if (c === '\\') {
      if (line[i + 1] === '\n') i += 2;
      else {
        word += line[i + 1] ?? '';
        inWord = true;
        i += 2;
      }
    } else if (c === ' ' || c === '\t') {
      end();
      i += 1;
    } else if (c === '$') {
      if (!line.startsWith('$PWD/', i)) throw new Error(`unquoted expansion at ${String(i)}`);
      word += '$PWD/';
      inWord = true;
      i += 5;
    } else if (/[\n;&|<>()`*?[\]{}~#!]/.test(c)) {
      throw new Error(`unquoted ${JSON.stringify(c)} at ${String(i)}`);
    } else {
      word += c;
      inWord = true;
      i += 1;
    }
  }
  end();
  return out;
}

const lines = (text: string): string[] => text.split('\n');
/** The run command of each way: docker run (from its line on), helm install (from its line on), the binary's last line. */
function runs(commands: { docker: string; helm: string; binary: string }): { docker: string[]; helm: string[]; binary: string[] } {
  const from = (text: string, start: string): string => {
    const all = lines(text);
    return all.slice(all.findIndex((l) => l.startsWith(start))).join('\n');
  };
  return {
    docker: words(from(commands.docker, 'docker run')),
    helm: words(from(commands.helm, 'helm install')),
    binary: words(lines(commands.binary).at(-1) ?? ''),
  };
}
const envOf = (binary: string[]): Record<string, string> =>
  Object.fromEntries(binary.filter((w) => /^[A-Z_]+=/.test(w)).map((w) => [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)]));
const dockerEnv = (docker: string[]): Record<string, string> =>
  Object.fromEntries(docker.flatMap((w, i) => (docker[i - 1] === '-e' ? [[w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)]] : [])));
const helmSets = (helm: string[]): string[] => helm.flatMap((w, i) => (helm[i - 1] === '--set' ? [w] : []));

describe('the test splitter itself', () => {
  it('splits like a shell and refuses what is not one plain command', () => {
    expect(words("a 'b c' d\\ e \"f\" 'it'\\''s' ''")).toEqual(['a', 'b c', 'd e', 'f', "it's", '']);
    expect(words('x \\\n  y')).toEqual(['x', 'y']);
    for (const bad of ['a; b', 'a && b', 'a | b', 'a > f', '$(id)', '`id`', 'a\nb', 'x={a,b}', '"$HOME"', '$HOME', "'open", '# c', 'a*']) {
      expect(() => words(bad), bad).toThrow();
    }
  });
});

describe('install commands without the consent', () => {
  const commands = installCommands('ru', 'acme-dc-1', SETTINGS);
  it('leave discovery off in every way and keep the default networks', () => {
    for (const text of Object.values(commands)) expect(text).not.toMatch(/discovery/i);
    expect(installCommands('ru', 'acme-dc-1', SETTINGS, null)).toEqual(commands);
    const { docker, helm, binary } = runs(commands);
    expect(dockerEnv(docker)).toMatchObject({ DOZOR_REGION: 'ru', DOZOR_TOKEN_FILE: '/run/secrets/dozor_token', DOZOR_ALLOW_CIDRS: '10.0.0.0/8,192.168.0.0/16', AGENT_NAME: 'acme-dc-1' });
    expect(Object.keys(dockerEnv(docker))).not.toContain('DOZOR_DISCOVERY');
    expect(helmSets(helm)).toContain('allowCidrs={10.0.0.0/8,192.168.0.0/16}');
    expect(envOf(binary)).toEqual({ DOZOR_REGION: 'ru', DOZOR_TOKEN_FILE: '$PWD/dozor-agent.token', DOZOR_ALLOW_CIDRS: '10.0.0.0/8,192.168.0.0/16', AGENT_NAME: 'acme-dc-1' });
    expect(DEFAULT_ALLOW_CIDRS).toEqual(['10.0.0.0/8', '192.168.0.0/16']);
  });

  it('never carry a token; the placeholders stay until the registry is decided', () => {
    for (const text of Object.values(commands)) expect(text).not.toContain('dz_agent_');
    const placeholders = installCommands('ru', 'a', PLACEHOLDER_INSTALL, ['10.0.4.0/24']);
    expect(placeholders.docker).toContain('<registry>/agent:<version>');
    expect(placeholders.docker).toContain('-e DOZOR_DISCOVERY_CIDRS=10.0.4.0/24 \\');
    expect(placeholders.helm).toContain("--set 'discovery.cidrs={10.0.4.0/24}' \\");
  });
});

describe('install commands with the consent', () => {
  const cidrs = ['10.0.4.0/24', '192.168.1.0/28'];
  const commands = installCommands('eu', 'acme-dc-1', SETTINGS, cidrs);

  it('docker: DOZOR_DISCOVERY=consent and exactly the networks given, as one word each', () => {
    const env = dockerEnv(runs(commands).docker);
    expect(env['DOZOR_DISCOVERY']).toBe('consent');
    expect(env['DOZOR_DISCOVERY_CIDRS']).toBe('10.0.4.0/24,192.168.1.0/28');
    expect(env['DOZOR_ALLOW_CIDRS']).toBe('10.0.0.0/8,192.168.0.0/16');
    expect(env['DOZOR_REGION']).toBe('eu');
  });

  it('helm: discovery.consent=true and discovery.cidrs as a list the chart joins', () => {
    const sets = helmSets(runs(commands).helm);
    expect(sets).toContain('discovery.consent=true');
    expect(sets).toContain('discovery.cidrs={10.0.4.0/24,192.168.1.0/28}');
    expect(sets).toContain('region=eu');
  });

  it('binary: the same variables in its environment', () => {
    expect(envOf(runs(commands).binary)).toMatchObject({ DOZOR_DISCOVERY: 'consent', DOZOR_DISCOVERY_CIDRS: '10.0.4.0/24,192.168.1.0/28' });
  });

  it('a network outside the defaults is appended to the allow list exactly, never its whole range', () => {
    const exact = runs(installCommands('ru', 'a', SETTINGS, ['172.16.4.0/24', '100.64.1.0/30', '10.1.0.0/24', '172.16.4.0/24']));
    const allow = '10.0.0.0/8,192.168.0.0/16,172.16.4.0/24,100.64.1.0/30';
    expect(dockerEnv(exact.docker)['DOZOR_ALLOW_CIDRS']).toBe(allow);
    expect(envOf(exact.binary)['DOZOR_ALLOW_CIDRS']).toBe(allow);
    expect(helmSets(exact.helm)).toContain(`allowCidrs={${allow}}`);
    for (const text of Object.values(installCommands('ru', 'a', SETTINGS, ['172.16.4.0/24', '100.64.1.0/30']))) {
      expect(text).not.toContain('172.16.0.0/12');
      expect(text).not.toContain('100.64.0.0/10');
    }
  });

  it('everything inside the defaults: the allow list stays the defaults', () => {
    const inside = runs(installCommands('ru', 'a', SETTINGS, ['10.0.4.0/24', '192.168.1.0/28', '10.0.0.0/22']));
    expect(dockerEnv(inside.docker)['DOZOR_ALLOW_CIDRS']).toBe('10.0.0.0/8,192.168.0.0/16');
    expect(helmSets(inside.helm)).toContain('allowCidrs={10.0.0.0/8,192.168.0.0/16}');
  });

  it('the allow list edge: 98 networks outside the defaults make 100 and are given, 99 throw', () => {
    const outside = (n: number): string[] => Array.from({ length: n }, (_, i) => `172.16.0.${String(i)}/32`);
    const at = runs(installCommands('ru', 'a', SETTINGS, outside(98)));
    expect(dockerEnv(at.docker)['DOZOR_ALLOW_CIDRS']?.split(',')).toHaveLength(100);
    expect(envOf(at.binary)['DOZOR_ALLOW_CIDRS']?.split(',')).toEqual([...DEFAULT_ALLOW_CIDRS, ...outside(98)]);
    expect(() => installCommands('ru', 'a', SETTINGS, outside(99))).toThrow(RangeError);
    // inside the defaults they do not count
    expect(() => installCommands('ru', 'a', SETTINGS, [...outside(98), '10.0.4.0/30'])).not.toThrow();
  });

  it('every line of every way is plain words (the splitter accepts the whole run command)', () => {
    expect(() => runs(commands)).not.toThrow();
  });
});

describe('a list the contract refuses never reaches a command', () => {
  const slash30s = (count: number): string[] => Array.from({ length: count }, (_, i) => `10.0.${String(Math.floor(i / 64))}.${String((i % 64) * 4)}/30`);
  it.each([
    ['empty', []],
    ['public', ['8.8.8.0/24']],
    ['public next to private', ['10.0.4.0/24', '1.1.1.0/24']],
    ['host bits', ['10.0.4.1/24']],
    ['IPv6', ['fd00::/64']],
    ['too large', ['10.0.0.0/16']],
    ['4097 addresses', ['10.0.0.0/20', '10.1.0.0/32']],
    ['101 networks', slash30s(101)],
    ['command substitution', ['$(reboot)']],
    ['quote break', ["10.0.4.0/24' ; rm -rf ~ ; '"]],
    ['separator', ['10.0.4.0/24;id']],
    ['new line', ['10.0.4.0/24\nid']],
    ['two in one entry', ['10.0.4.0/24,8.8.8.0/24']],
    ['helm list break', ['10.0.4.0/24},image.repository=evil{']],
    ['padding', [' 10.0.4.0/24']],
  ])('%s: throws', (_name, cidrs) => {
    expect(() => installCommands('ru', 'a', SETTINGS, cidrs)).toThrow(RangeError);
  });

  it('exactly at the limits it is given', () => {
    expect(() => installCommands('ru', 'a', SETTINGS, ['10.0.0.0/20'])).not.toThrow();
    expect(() => installCommands('ru', 'a', SETTINGS, slash30s(100))).not.toThrow();
    expect(dockerEnv(runs(installCommands('ru', 'a', SETTINGS, slash30s(100))).docker)['DOZOR_DISCOVERY_CIDRS']).toBe(slash30s(100).join(','));
  });

  it('a region that is not one of the two words throws (it comes from a row, it is never trusted into a command)', () => {
    for (const region of ['ru; id', 'mars', '']) {
      // the type allows only ru and eu; the row may not
      expect(() => installCommands(region as 'ru', 'a', SETTINGS)).toThrow(RangeError);
    }
  });
});

describe('the agent name stays one plain word whatever it is', () => {
  it.each(["dc 1; rm -rf /", "a'b", '$(id)', '`id`', 'a\nb', '../../x', '-', '', 'имя агента', 'x'.repeat(500)])('%j', (name) => {
    const { docker, helm, binary } = runs(installCommands('ru', name, SETTINGS, ['10.0.4.0/24']));
    const value = dockerEnv(docker)['AGENT_NAME'] ?? '';
    expect(value).toMatch(/^[A-Za-z0-9._-]{1,63}$/);
    expect(envOf(binary)['AGENT_NAME']).toBe(value);
    expect(helmSets(helm)).toContain(`agentName=${value}`);
  });
});

describe('shellWord', () => {
  it('leaves safe words alone and quotes anything else into one word that is the value itself', () => {
    expect(shellWord('10.0.4.0/24,10.0.5.0/24')).toBe('10.0.4.0/24,10.0.5.0/24');
    expect(shellWord('allowCidrs={10.0.0.0/8}')).toBe("'allowCidrs={10.0.0.0/8}'");
    for (const hostile of ["'; rm -rf / #", '$(reboot)', '`id`', 'a b', "it's", "''", '\\', 'a\nb', '{a,b}', '*', '!!', '~', '', '"$HOME"', "'\\''"]) {
      expect(words(shellWord(hostile)), JSON.stringify(hostile)).toEqual([hostile]);
    }
  });

  it('holds for many random strings of shell metacharacters (fixed seed)', () => {
    const alphabet = ` '"\\$\`;&|<>(){}[]*?~#!\n\t=,/.aZ09-`;
    let seed = 412;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let n = 0; n < 2000; n += 1) {
      const value = Array.from({ length: next() % 24 }, () => alphabet[next() % alphabet.length] ?? '').join('');
      expect(words(shellWord(value)), JSON.stringify(value)).toEqual([value]);
    }
  });
});

// ---- the same commands through a real bash (T-412 review): what bash makes of them, not what the splitter above thinks ----

/** bash itself: on Windows `bash` on the PATH may be the WSL launcher, so the one of Git for Windows is taken. Missing: the test fails. */
function findBash(): string {
  if (process.platform !== 'win32') return 'bash';
  const core = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  const found = join(core, '..', '..', '..', 'bin', 'bash.exe');
  if (!existsSync(found)) throw new Error(`no bash of Git for Windows at ${found}`);
  return found;
}

/** Runs `script` in bash without profile files and with globbing off; the NUL-separated output, split. Only printf ever runs. */
function bash(script: string): string[] {
  const out = spawnSync(findBash(), ['--noprofile', '--norc', '-c', `set -f\n${script}`], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', MSYS_NO_PATHCONV: '1' },
    timeout: 20_000,
  });
  if (out.error !== undefined) throw out.error;
  expect(out.stderr).toBe('');
  expect(out.status).toBe(0);
  return out.stdout.split('\0').slice(0, -1);
}
const ARGV = 'printf "%s\\0" "$@"';
const fromLine = (text: string, start: string): string => {
  const all = text.split('\n');
  return all.slice(all.findIndex((l) => l.startsWith(start))).join('\n');
};

describe('a real bash', () => {
  const commands = installCommands('eu', 'acme $(printf INJECTED); x', SETTINGS, ['10.0.4.0/24', '172.16.4.0/30']);

  it('docker run: the arguments are the ones the splitter sees, the consent and the networks one word each', () => {
    const pwd = bash('printf "%s\\0" "$PWD"')[0] ?? '';
    const argv = bash(`docker() { ${ARGV}; }\n${fromLine(commands.docker, 'docker run')}`);
    expect(argv).toEqual(runs(commands).docker.slice(1).map((w) => w.replace('$PWD/', `${pwd}/`)));
    expect(argv).toContain('DOZOR_DISCOVERY=consent');
    expect(argv).toContain('DOZOR_DISCOVERY_CIDRS=10.0.4.0/24,172.16.4.0/30');
    expect(argv).toContain('DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.0.0/16,172.16.4.0/30');
    expect(argv).not.toContain('INJECTED');
  });

  it('helm install: the same, the lists in braces reach helm whole', () => {
    const argv = bash(`helm() { ${ARGV}; }\n${fromLine(commands.helm, 'helm install')}`);
    expect(argv).toEqual(runs(commands).helm.slice(1));
    expect(argv).toContain('discovery.cidrs={10.0.4.0/24,172.16.4.0/30}');
    expect(argv).toContain('allowCidrs={10.0.0.0/8,192.168.0.0/16,172.16.4.0/30}');
  });

  it('binary: the environment the agent starts with', () => {
    const line = (commands.binary.split('\n').at(-1) ?? '').replace('./dozor-agent-X.Y.Z.cjs', 'agent_env');
    const names = ['DOZOR_REGION', 'DOZOR_ALLOW_CIDRS', 'DOZOR_DISCOVERY', 'DOZOR_DISCOVERY_CIDRS', 'AGENT_NAME'];
    const values = bash(`agent_env() { printf "%s\\0" ${names.map((n) => `"$${n}"`).join(' ')}; }\n${line}`);
    expect(Object.fromEntries(names.map((n, i) => [n, values[i]]))).toEqual({
      DOZOR_REGION: 'eu',
      DOZOR_ALLOW_CIDRS: '10.0.0.0/8,192.168.0.0/16,172.16.4.0/30',
      DOZOR_DISCOVERY: 'consent',
      DOZOR_DISCOVERY_CIDRS: '10.0.4.0/24,172.16.4.0/30',
      AGENT_NAME: envOf(runs(commands).binary)['AGENT_NAME'],
    });
  });

  it('shellWord: a hostile value is one inert word to bash', () => {
    for (const hostile of ["'; printf INJECTED #", '$(printf INJECTED)', '`printf INJECTED`', 'a b', "it's", '\\', 'a\nb', '{a,b}', '*', '~', '', '"$HOME"', "'\\''", '!!']) {
      expect(bash(`printf "%s\\0" ${shellWord(hostile)}`), JSON.stringify(hostile)).toEqual([hostile]);
    }
  });
});

describe('the image of the commands', () => {
  it('only an OCI reference is taken from DOZOR_AGENT_IMAGE, anything else keeps the placeholder', () => {
    for (const ok of ['r.example/agent:1.2.3', 'registry.example:5000/dozor/agent:1.2.3', `r.example/agent@sha256:${'a'.repeat(64)}`, 'agent_x-1.2']) {
      expect(installSettingsFrom({ DOZOR_AGENT_IMAGE: ok }).image, ok).toBe(ok);
    }
    for (const bad of ['r.example/agent:1;id', 'r.example/agent:$(id)', 'a b', 'r/agent:`id`', "r/a'b", 'r/a|b', 'r/a&b', 'r/a>b', 'r/a{b}', 'r/a\nb', '', 'x'.repeat(301)]) {
      expect(installSettingsFrom({ DOZOR_AGENT_IMAGE: bad }).image, JSON.stringify(bad)).toBe(PLACEHOLDER_INSTALL.image);
    }
    expect(installSettingsFrom({}).image).toBe(PLACEHOLDER_INSTALL.image);
    // the download URL sits only in a comment line: printable ASCII on one line
    expect(installSettingsFrom({ DOZOR_AGENT_DOWNLOAD: 'https://r.example/agent?x=1&y=2' }).download).toBe('https://r.example/agent?x=1&y=2');
    expect(installSettingsFrom({ DOZOR_AGENT_DOWNLOAD: 'https://r.example/a\nid' }).download).toBe(PLACEHOLDER_INSTALL.download);
  });
});
