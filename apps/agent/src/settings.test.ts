import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLogger } from './log/log.ts';
import { main } from './main.ts';
import { loadSettings, SettingsError } from './settings.ts';

export const TOKEN = `dz_agent_${'A1b2C3d4E5'.repeat(4)}abcdefghi`;

const io = (files: Record<string, string> = {}) => ({
  readFile: (path: string) => {
    const content = files[path];
    if (content === undefined) throw new Error('ENOENT');
    return Buffer.from(content);
  },
  hostname: () => 'host-1',
});

const env = (extra: Record<string, string> = {}): Record<string, string | undefined> => ({
  DOZOR_REGION: 'ru',
  DOZOR_TOKEN: TOKEN,
  DOZOR_ALLOW_CIDRS: '10.0.0.0/8, 192.168.1.0/24',
  ...extra,
});

describe('settings', () => {
  it('connects to the gateway of the region and takes the token out of the environment', () => {
    const vars = env();
    const settings = loadSettings(vars, io());
    expect(settings.url).toBe('wss://ru.dozor.dev/agent');
    expect(settings.url).not.toContain(TOKEN);
    expect(settings.token.expose()).toBe(TOKEN);
    expect(vars.DOZOR_TOKEN).toBeUndefined();
    expect(JSON.stringify(settings)).not.toContain(TOKEN);
    expect(settings.allowCidrs).toEqual(['10.0.0.0/8', '192.168.1.0/24']);
    expect(settings.discovery).toBeNull();
    expect(settings.name).toBe('host-1');
  });

  it('removes the token from the environment even when another setting is wrong', () => {
    const vars = env({ DOZOR_ALLOW_CIDRS: '' });
    expect(() => loadSettings(vars, io())).toThrow(SettingsError);
    expect(vars.DOZOR_TOKEN).toBeUndefined();
  });

  it('reads the token from a file once', () => {
    const vars = env({ DOZOR_TOKEN: '', DOZOR_TOKEN_FILE: '/run/secrets/t' });
    expect(loadSettings(vars, io({ '/run/secrets/t': `${TOKEN}\n` })).token.expose()).toBe(TOKEN);
  });

  it('accepts an https origin only, never credentials or a path', () => {
    expect(loadSettings(env({ DOZOR_REGION: '', DOZOR_URL: 'https://dozor.example:8443' }), io()).url).toBe('wss://dozor.example:8443/agent');
    for (const url of ['http://dozor.example', 'https://u:p@dozor.example', 'https://dozor.example/x', 'https://dozor.example/?t=1']) {
      expect(() => loadSettings(env({ DOZOR_REGION: '', DOZOR_URL: url }), io())).toThrow(SettingsError);
    }
    expect(() => loadSettings(env({ DOZOR_URL: 'https://dozor.example' }), io())).toThrow(SettingsError);
  });

  it('refuses a token that is not an agent token, and never names it in the error', () => {
    try {
      loadSettings(env({ DOZOR_TOKEN: 'dz_ci_secretsecret' }), io());
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('secretsecret');
    }
  });

  it('allows discovery only with the explicit word and bounded networks', () => {
    expect(loadSettings(env({ DOZOR_DISCOVERY: 'consent', DOZOR_DISCOVERY_CIDRS: '10.0.4.0/24' }), io()).discovery).toEqual({ cidrs: ['10.0.4.0/24'] });
    expect(() => loadSettings(env({ DOZOR_DISCOVERY: 'true', DOZOR_DISCOVERY_CIDRS: '10.0.4.0/24' }), io())).toThrow(SettingsError);
    expect(() => loadSettings(env({ DOZOR_DISCOVERY: 'consent' }), io())).toThrow(SettingsError);
    expect(() => loadSettings(env({ DOZOR_DISCOVERY: 'consent', DOZOR_DISCOVERY_CIDRS: '10.0.0.0/16' }), io())).toThrow(SettingsError);
  });
});

describe('logs', () => {
  it('are JSON lines, redacted by packages/crypto, and never hold a secret the agent knows', () => {
    const lines: string[] = [];
    const log = createLogger({ sink: (line) => lines.push(line), secrets: () => [TOKEN, 'pg-pass-123'], now: () => 0 });
    log.info('test.event', { check_id: 'c1', password: 'hunter22', note: `Bearer ${TOKEN}`, other: 'x pg-pass-123 y' });
    log.debug('hidden', {});
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(record.event).toBe('test.event');
    expect(record.level).toBe('info');
    expect(record.check_id).toBe('c1');
    expect(lines[0]).not.toContain(TOKEN);
    expect(lines[0]).not.toContain('hunter22');
    expect(lines[0]).not.toContain('pg-pass-123');
  });
});

describe('main', () => {
  const run = (argv: string[], vars: Record<string, string | undefined>) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main({ argv, env: vars, out: (l) => out.push(l), err: (l) => err.push(l), onSignal: () => undefined, exit: () => undefined });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('prints help and the version without connecting', () => {
    const help = run(['--help'], {});
    expect(help.code).toBe(0);
    expect(help.out).toContain('DOZOR_DISCOVERY');
    expect(run(['--version'], {}).code).toBe(0);
  });

  it('ends with 2 and the name of the variable when a setting is wrong, never printing the token', () => {
    const bad = run([], { DOZOR_TOKEN: TOKEN, DOZOR_REGION: 'mars', DOZOR_ALLOW_CIDRS: '10.0.0.0/8' });
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('DOZOR_REGION');
    expect(bad.err + bad.out).not.toContain(TOKEN);
  });
});

describe('outgoing connections only', () => {
  it('no product source opens a listening socket', () => {
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith('.ts') && !entry.name.includes('.test.') && !path.includes('testing')) files.push(path);
      }
    };
    walk(import.meta.dirname);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/createServer|\.listen\(|WebSocketServer|createSocket\(|bind\(/);
    }
  });
});
