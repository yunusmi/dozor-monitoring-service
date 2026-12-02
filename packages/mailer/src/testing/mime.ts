// Test-only: reads the raw message as a server received it.
export interface ParsedHeader {
  readonly name: string;
  readonly value: string;
}

export interface ParsedMessage {
  readonly headers: readonly ParsedHeader[];
  readonly body: string;
  /** Every header line of the top level, as sent, folded lines unfolded. */
  header(name: string): string[];
}

export function decodeWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_all, _charset: string, encoding: string, text: string) => {
      if (encoding.toUpperCase() === 'B') return Buffer.from(text, 'base64').toString('utf8');
      const bytes: number[] = [];
      for (let i = 0; i < text.length; i++) {
        const c = text.charAt(i);
        if (c === '_') bytes.push(0x20);
        else if (c === '=') {
          bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
          i += 2;
        } else bytes.push(c.charCodeAt(0));
      }
      return Buffer.from(bytes).toString('utf8');
    });
}

export function parseMessage(raw: string): ParsedMessage {
  const cut = raw.indexOf('\r\n\r\n');
  const head = cut === -1 ? raw : raw.slice(0, cut);
  const body = cut === -1 ? '' : raw.slice(cut + 4);
  const headers: ParsedHeader[] = [];
  for (const line of head.split('\r\n')) {
    if (/^[ \t]/.test(line) && headers.length > 0) {
      const last = headers.pop();
      if (last !== undefined) headers.push({ name: last.name, value: `${last.value} ${line.trim()}` });
      continue;
    }
    const colon = line.indexOf(':');
    headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1).trim() });
  }
  return {
    headers,
    body,
    header: (name) => headers.filter((h) => h.name.toLowerCase() === name.toLowerCase()).map((h) => h.value),
  };
}
