// PowerShell → simple commands, for the PreToolUse guard.
//
// Same contract as analyze() in shell.mjs: { segments, tooDeep }. Cmdlets, their aliases and cmd.exe built-ins are translated
// to the POSIX program the rules in policy.mjs already know (Get-Content → cat, Remove-Item -Recurse → rm -r ...),
// so there is one policy for both shells. Like shell.mjs this is a heuristic, not a sandbox.

import { analyze, base } from './shell.mjs';

const MAX_DEPTH = 8;

// cmdlet or alias → canonical cmdlet
const ALIASES = {
  gc: 'get-content', cat: 'get-content', type: 'get-content',
  ri: 'remove-item', rm: 'remove-item', del: 'remove-item', erase: 'remove-item', rd: 'remove-item', rmdir: 'remove-item',
  gci: 'get-childitem', ls: 'get-childitem', dir: 'get-childitem',
  sls: 'select-string', sc: 'set-content', ac: 'add-content', ni: 'new-item', clc: 'clear-content',
  cp: 'copy-item', copy: 'copy-item', cpi: 'copy-item', mv: 'move-item', move: 'move-item', mi: 'move-item',
  ren: 'rename-item', rni: 'rename-item', tee: 'tee-object',
  iwr: 'invoke-webrequest', irm: 'invoke-restmethod', curl: 'invoke-webrequest', wget: 'invoke-webrequest',
  iex: 'invoke-expression', saps: 'start-process', start: 'start-process',
  cd: 'set-location', sl: 'set-location', chdir: 'set-location', pushd: 'push-location',
  echo: 'write-output', write: 'write-output',
  etsn: 'enter-pssession', nsn: 'new-pssession', icm: 'invoke-command', gi: 'get-item',
  ipcsv: 'import-csv', fhx: 'format-hex',
};

// Parameters that take a value; everything else is treated as a switch (its "value" stays positional: conservative).
const VALUE_PARAMS = ['path', 'literalpath', 'destination', 'filter', 'include', 'exclude', 'pattern', 'value', 'erroraction',
  'encoding', 'totalcount', 'tail', 'itemtype', 'name', 'newname', 'target', 'method', 'body', 'uri', 'outfile', 'infile',
  'headers', 'contenttype', 'filepath', 'argumentlist', 'workingdirectory', 'computername', 'hostname', 'depth', 'inputobject',
  'delimiter', 'command'];
const SWITCHES = ['recurse', 'force', 'file', 'directory', 'hidden', 'raw', 'append', 'confirm', 'whatif', 'verbose'];

function paramName(raw) {
  const n = raw.toLowerCase();
  if (n === 'ea') return 'erroraction';
  if (VALUE_PARAMS.includes(n) || SWITCHES.includes(n)) return n;
  return SWITCHES.find((x) => x.startsWith(n)) ?? VALUE_PARAMS.find((x) => x.startsWith(n)) ?? n;
}

/** { params: Map(name → [values]), pos: [] } of a cmdlet call. */
function parseParams(rest) {
  const params = new Map();
  const pos = [];
  for (let i = 0; i < rest.length; i += 1) {
    const m = /^-([A-Za-z]\w*)(?::(.*))?$/s.exec(rest[i]);
    if (!m) {
      pos.push(rest[i]);
      continue;
    }
    const name = paramName(m[1]);
    const values = params.get(name) ?? [];
    if (m[2]) values.push(m[2]);
    else if (VALUE_PARAMS.includes(name) && i + 1 < rest.length) {
      values.push(rest[(i += 1)]);
      // `-Path a, b` is an array: the lexer emits "," as its own word
      while (rest[i + 1] === ',' && i + 2 < rest.length) values.push(rest[(i += 2)]);
    }
    params.set(name, values);
  }
  return { params, pos: pos.filter((x) => x !== ',') };
}

/** `$env:USERPROFILE\x` and `${HOME}` → `$HOME/x`, backslashes → slashes, provider prefix dropped. */
function normPath(word) {
  return String(word)
    .replace(/^(Microsoft\.PowerShell\.Core\\)?FileSystem::/i, '')
    .replace(/^\$\{?(env:USERPROFILE|env:HOME|HOME)\}?(?=$|[\\/])/i, '$HOME')
    .replace(/^\$\{?PWD\}?(?=$|[\\/])/i, '$PWD')
    .replace(/\\/g, '/');
}

const EXPR = /^[$[@{('"]|^\d|^-|^!/;

/** Lexes `s` from `i` up to `closer`, emitting segments; returns the index after the closer. */
function parse(s, start, closer, out, depth) {
  if (depth > MAX_DEPTH) {
    out.tooDeep = true;
    return s.length;
  }
  let i = start;
  let word = null;
  let quoted = false;
  let words = [];
  let redirects = [];
  let pipedFrom = false;
  let prev = null;
  let redir = null;
  let call = false;

  const pushWord = () => {
    if (word === null) return;
    if (redir) {
      redirects.push({ op: redir, fd: null, target: normPath(word) });
      redir = null;
    } else words.push({ value: word, quoted });
    word = null;
    quoted = false;
  };
  const flush = (nextPiped) => {
    pushWord();
    redir = null;
    let seg = null;
    if (words.length || redirects.length) seg = emit(words, redirects, pipedFrom, prev, call, out, depth);
    prev = nextPiped ? seg : null;
    words = [];
    redirects = [];
    pipedFrom = nextPiped;
    call = false;
  };
  const sub = (from, close, text) => {
    const next = parse(s, from, close, out, depth + 1);
    word = (word ?? '') + text;
    return next;
  };

  while (i < s.length) {
    const c = s[i];
    if (closer && c === closer) {
      flush(false);
      return i + 1;
    }
    if (c === '`') {
      if (s[i + 1] === '\n' || (s[i + 1] === '\r' && s[i + 2] === '\n')) {
        pushWord();
        i += s[i + 1] === '\n' ? 2 : 3;
      } else {
        word = (word ?? '') + (s[i + 1] ?? '');
        i += 2;
      }
    } else if (c === '<' && s[i + 1] === '#') {
      const e = s.indexOf('#>', i);
      i = e < 0 ? s.length : e + 2;
    } else if (c === '#' && word === null) {
      while (i < s.length && s[i] !== '\n') i += 1;
    } else if (c === '@' && (s[i + 1] === "'" || s[i + 1] === '"') && /^[ \t]*\r?\n/.test(s.slice(i + 2))) {
      // here-string: ends with '@ / "@ at the start of a line
      const q = s[i + 1];
      const bodyStart = s.indexOf('\n', i) + 1;
      const e = s.startsWith(`${q}@`, bodyStart) ? bodyStart : s.indexOf(`\n${q}@`, bodyStart - 1);
      if (e < 0) {
        out.tooDeep = true;
        return s.length;
      }
      const body = s.slice(bodyStart, Math.max(bodyStart, e));
      if (q === '"') substitutions(body, out, depth);
      word = (word ?? '') + body;
      quoted = true;
      i = (e === bodyStart ? e : e + 1) + 2;
    } else if (c === "'") {
      word ??= '';
      if (word === '') quoted = true;
      i += 1;
      for (;;) {
        if (i >= s.length) {
          out.tooDeep = true;
          return i;
        }
        if (s[i] === "'" && s[i + 1] === "'") {
          word += "'";
          i += 2;
        } else if (s[i] === "'") break;
        else word += s[i++];
      }
      i += 1;
    } else if (c === '"') {
      word ??= '';
      if (word === '') quoted = true;
      i += 1;
      for (;;) {
        if (i >= s.length) {
          out.tooDeep = true;
          return i;
        }
        if (s[i] === '`') {
          word += s[i + 1] === 'n' ? '\n' : s[i + 1] === 't' ? '\t' : (s[i + 1] ?? '');
          i += 2;
        } else if (s[i] === '"' && s[i + 1] === '"') {
          word += '"';
          i += 2;
        } else if (s[i] === '"') break;
        else if (s[i] === '$' && s[i + 1] === '(') i = sub(i + 2, ')', '$(...)');
        else word += s[i++];
      }
      i += 1;
    } else if (c === '$' && s[i + 1] === '{') {
      const e = s.indexOf('}', i);
      const end = e < 0 ? s.length : e + 1;
      word = `${word ?? ''}$${s.slice(i + 2, end).replace(/\}$/, '')}`;
      i = end;
    } else if ((c === '$' || c === '@') && s[i + 1] === '(') i = sub(i + 2, ')', '$(...)');
    else if (c === '(') i = sub(i + 1, ')', '$(...)');
    else if (c === '@' && s[i + 1] === '{') i = sub(i + 2, '}', '@{...}');
    else if (c === '{') {
      pushWord();
      i = sub(i + 1, '}', '{...}');
      pushWord();
    } else if (c === ' ' || c === '\t' || c === '\r') {
      pushWord();
      i += 1;
    } else if (c === '\n' || c === ';') {
      flush(false);
      i += 1;
    } else if (c === ',') {
      pushWord();
      words.push({ value: ',', quoted: false });
      i += 1;
    } else if (c === '|') {
      flush(s[i + 1] !== '|');
      i += s[i + 1] === '|' ? 2 : 1;
    } else if (c === '&') {
      if (s[i + 1] === '&') {
        flush(false);
        i += 2;
      } else {
        pushWord();
        if (!words.length) call = true;
        i += 1;
      }
    } else if (c === '>') {
      if (word !== null && /^[\d*]$/.test(word)) word = null;
      pushWord();
      redir = '>';
      i += 1;
      if (s[i] === '>') {
        redir = '>>';
        i += 1;
      }
      if (s[i] === '&') {
        // 2>&1 duplicates a stream
        redir = null;
        i += 1;
        while (/\d/.test(s[i] ?? '')) i += 1;
      }
    } else {
      word = (word ?? '') + c;
      i += 1;
    }
  }
  if (closer) out.tooDeep = true;
  flush(false);
  return i;
}

/** `$(...)` inside an expandable here-string. */
function substitutions(text, out, depth) {
  for (let k = text.indexOf('$('); k >= 0; k = text.indexOf('$(', k)) k = parse(text, k + 2, ')', out, depth + 1);
}

function nested(text, out, depth) {
  parse(String(text), 0, null, out, depth + 1);
}

function emit(rawWords, redirects, pipedFrom, prev, call, out, depth) {
  let words = rawWords.slice();
  // `. .\script.ps1` (dot sourcing) runs its argument like `&`
  if (words.length > 1 && words[0].value === '.' && !words[0].quoted) {
    words = words.slice(1);
    call = true;
  }
  // `$x = cmd ...` → cmd; `$env:X = 'v'` → export X=v
  const extra = [];
  if (words.length && /^\$[\w:]+$/.test(words[0].value) && !words[0].quoted && !call) {
    const glued = words[1] && /^[+]?=$/.test(words[1].value);
    if (glued) {
      const env = /^\$env:(\w+)$/i.exec(words[0].value);
      if (env) extra.push(['export', `${env[1]}=${words[2]?.value ?? ''}`]);
      words = words.slice(2);
    }
  } else if (words.length && !words[0].quoted && !call) {
    const m = /^\$(env:)?(\w+)[+]?=(.*)$/is.exec(words[0].value);
    if (m) {
      if (m[1]) extra.push(['export', `${m[2]}=${m[3]}`]);
      words = m[3] ? [{ value: m[3], quoted: words[0].quoted }, ...words.slice(1)] : words.slice(1);
    }
  }
  const make = (argv, more = {}) => {
    const seg = {
      argv, assigns: [], redirects: [], heredocs: [], pipedFrom, wrappers: [], shellFromPipe: false, dynamicCode: false,
      evalUsed: false, viaXargs: false, replacedName: false, expression: false, depth, ...more,
    };
    out.segments.push(seg);
    return seg;
  };
  for (const e of extra) make(e);
  if (!words.length) return redirects.length ? make([], { redirects }) : null;
  // Expression statements (`$x.Foo`, `[IO.File]::...`, a bare string): no program is started, but the words are still scanned.
  if (!call && (words[0].quoted || EXPR.test(words[0].value)))
    return make(words.map((w) => w.value).filter((x) => x !== ','), { redirects, expression: true });
  return command(words.map((w) => w.value), { redirects, pipedFrom, prev, make, out, depth });
}

function command(argv, ctx) {
  const { redirects, pipedFrom, prev, make, out, depth } = ctx;
  const rawName = argv[0].replace(/\\/g, '/');
  const isExe = /\.(exe|cmd|bat|ps1)$/i.test(rawName);
  const b = base(rawName.replace(/\.(cmd|bat)$/i, ''));
  const rest = argv.slice(1);
  const add = (a, more) => make(a, { redirects, ...more });

  if (b === 'powershell' || b === 'pwsh') {
    add([b]);
    expandPowerShell(rest, out, depth);
    return null;
  }
  if (b === 'cmd') {
    add([b]);
    expandCmd(rest, out, depth);
    return null;
  }
  if (['bash', 'sh', 'zsh', 'wsl'].includes(b)) {
    const k = rest.findIndex((x) => /^-[a-z]*c$/.test(x));
    const script = k >= 0 ? rest[k + 1] : b === 'wsl' ? rest.filter((x) => x !== '-e' && x !== '--').join(' ') : null;
    if (script) {
      const r = analyze(script, depth + 1);
      out.segments.push(...r.segments);
      out.tooDeep ||= r.tooDeep;
    }
    return add([b, ...(script ? [] : rest)], { shellFromPipe: pipedFrom && !script });
  }

  const name = isExe ? b : (ALIASES[b] ?? b);
  const { params, pos } = parseParams(rest);
  const val = (...names) => names.flatMap((n) => params.get(n) ?? []);
  const paths = [...val('path', 'literalpath'), ...pos].map(normPath);
  const recurse = params.has('recurse') || rest.some((x) => /^\/s$/i.test(x)) || (isPosixRm(b) && rest.some((x) => /^-(rf|fr)$/i.test(x)));
  const listing = prev && prev.listing ? prev : null;

  switch (name) {
    case 'remove-item': {
      // `/s`, `/q`, `/f` are cmd.exe switches (rd /s /q dir), not paths
      let targets = paths.filter((x) => !/^\/[sqf]$/i.test(x));
      // `Get-ChildItem dir | Remove-Item -Recurse` deletes the content of dir
      if (!targets.length && pipedFrom) targets = listing && !listing.filtered ? listing.targets : ['$_'];
      return add(['rm', ...(recurse ? ['-r'] : []), ...targets]);
    }
    case 'get-childitem':
    case 'get-item': {
      if (paths.some((x) => /^env:/i.test(x))) return add(['printenv']);
      const seg = add(['ls', ...paths]);
      seg.listing = true;
      seg.targets = paths.length ? paths : ['.'];
      seg.filtered = params.has('filter') || params.has('include') || params.has('exclude') || paths.some((x) => /[*?]\.\w/.test(x));
      return seg;
    }
    case 'get-content':
    case 'select-string':
    case 'import-csv':
    case 'format-hex': {
      if (paths.some((x) => /^env:/i.test(x))) return add(['printenv']);
      // the first positional of Select-String is the pattern, unless -Pattern is given
      const files = name !== 'select-string' ? paths
        : [...val('path', 'literalpath'), ...(params.has('pattern') ? pos : pos.slice(1))].map(normPath);
      // a listing piped into a reader reads every file in it
      if (!files.length && listing && !listing.filtered) return add(['grep', '-r', 'x', ...listing.targets]);
      if (!files.length && listing) return add(['cat', ...listing.targets.filter((x) => /[*?]/.test(x))]);
      // a bare string piped into a reader: `'.env' | Get-Content`
      if (!files.length && prev) return add(['cat', ...prev.argv.map(normPath)]);
      return add(['cat', ...files]);
    }
    case 'set-content':
    case 'add-content':
    case 'out-file':
    case 'tee-object':
    case 'clear-content':
    case 'new-item': {
      const explicit = val('path', 'literalpath', 'filepath', 'name');
      return add(['tee', ...(explicit.length ? explicit : pos.slice(0, 1)).map(normPath)]);
    }
    case 'copy-item':
    case 'move-item':
    case 'rename-item': {
      const src = [...val('path', 'literalpath')];
      const dst = [...val('destination', 'newname')];
      return add([name === 'copy-item' ? 'cp' : 'mv', ...[...src, ...pos, ...dst].map(normPath)]);
    }
    case 'set-location':
    case 'push-location':
      return add(['cd', ...paths.slice(0, 1)]);
    case 'write-output':
    case 'write-host':
    case 'write-verbose':
    case 'write-warning':
    case 'write-error':
      return add(['echo', ...rest]);
    case 'test-path':
    case 'resolve-path':
      return add(['test', ...paths]);
    case 'invoke-webrequest':
    case 'invoke-restmethod': {
      const a = ['curl', ...rest];
      if (val('method').length) a.push('-X', val('method')[0]);
      if (params.has('body') || params.has('infile')) a.push('-d', 'body');
      for (const f of val('outfile')) a.push('-o', normPath(f));
      return add(a);
    }
    case 'invoke-expression': {
      for (const x of [...val('command'), ...pos]) if (!/^\$/.test(x)) nested(x, out, depth);
      return add(['eval', ...rest], { evalUsed: true });
    }
    case 'start-process': {
      const prog = val('filepath')[0] ?? pos[0];
      if (!prog) return add([b, ...rest]);
      const args = [...val('argumentlist'), ...(params.has('filepath') ? pos : pos.slice(1))].flatMap((x) => x.split(/\s+/).filter(Boolean));
      return command([prog, ...args], ctx);
    }
    case 'invoke-command':
      if (params.has('computername') || params.has('hostname')) return add(['ssh', ...rest]);
      return add([b, ...rest]);
    case 'enter-pssession':
    case 'new-pssession':
      return add(['ssh', ...rest]);
    default:
      return add([b, ...rest.filter((x) => x !== ',').map((x) => x.replace(/^\$\{?(env:USERPROFILE|env:HOME|HOME)\}?(?=[\\/]|$)/i, '$HOME'))]);
  }
}

const isPosixRm = (b) => b === 'rm' || b === 'rmdir';

function expandPowerShell(rest, out, depth) {
  for (let i = 0; i < rest.length; i += 1) {
    const m = /^[-/](\w+)$/.exec(rest[i]);
    const p = m ? m[1].toLowerCase() : null;
    if (p && 'encodedcommand'.startsWith(p) && p !== '') {
      nested(Buffer.from(rest[i + 1] ?? '', 'base64').toString('utf16le'), out, depth);
      return;
    }
    if (p && 'command'.startsWith(p)) {
      nested(rest.slice(i + 1).join(' '), out, depth);
      return;
    }
    if (p && 'file'.startsWith(p)) return;
    if (p && /^(ex|ep|executionpolicy|w|windowstyle|version|inputformat|outputformat|wd|workingdirectory)/.test(p)) i += 1;
    else if (!p) {
      nested(rest.slice(i).join(' '), out, depth);
      return;
    }
  }
}

function expandCmd(rest, out, depth) {
  const k = rest.findIndex((x) => /^\/{1,2}[ck]$/i.test(x));
  if (k >= 0) nested(rest.slice(k + 1).map((x) => x.replace(/^\/\//, '/')).join(' '), out, depth);
}

/** Splits a PowerShell command into simple commands. */
export function analyzePowerShell(command, depth = 0) {
  const out = { segments: [], tooDeep: false };
  parse(String(command ?? ''), 0, null, out, depth);
  return out;
}

/** Segments hidden inside `powershell -Command ...` / `cmd /c ...` started from bash. */
export function expandWindowsShell(argv, depth = 0) {
  const out = { segments: [], tooDeep: false };
  const b = base(argv[0] ?? '');
  if (b === 'powershell' || b === 'pwsh') expandPowerShell(argv.slice(1), out, depth);
  else if (b === 'cmd') expandCmd(argv.slice(1), out, depth);
  return out;
}
