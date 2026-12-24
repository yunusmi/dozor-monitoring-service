// The limits of a body in pieces as node:http hands them over. How many pieces a server can cause depends on Node (one per
// HTTP chunk up to 26.13.1 at least, one per socket read from 26.15.1 on), so the limit itself is tested here without a
// server; what a server in one-byte chunks gets is asserted strictly for the Node that runs the test (T-366, T-473).
import { request as httpRequest } from 'node:http';
import type net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BodyLimit, MAX_CHUNKS, httpGet } from './http.ts';
import { inScope } from './scope.ts';
import { listen, loopback, onRequest } from './testing/server.ts';
import type { TestServer } from './testing/server.ts';

const yes = (): boolean => true;
const no = (): boolean => false;

/** Whether this Node is `minimum` or later; parts that are missing or not numbers count as 0. */
function atLeast(version: string, minimum: readonly number[]): boolean {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10));
  for (const [i, wanted] of minimum.entries()) {
    const have = parts[i];
    const part = have === undefined || Number.isNaN(have) ? 0 : have;
    if (part !== wanted) return part > wanted;
  }
  return true;
}

/**
 * Whether the parser of node:http joins the body of one socket read into one 'data' event. Seen: Node 22 and 26.13.1 do not
 * (26.13.1 on Linux in CI run 51552734432, T-473), 26.15.1 does on Windows and on Linux. Not the platform but the release
 * decides; the release between them that changed it is not known here, so the line is the minimum of "engines" (26.15.1),
 * below which nothing is supported or tested in CI.
 */
const JOINS_READS = atLeast(process.versions.node, [26, 15, 1]);

describe('the version line of the parser', () => {
  it('compares every part as a number', () => {
    expect(atLeast('26.15.1', [26, 15, 1])).toBe(true);
    expect(atLeast('26.15.0', [26, 15, 1])).toBe(false);
    expect(atLeast('26.13.1', [26, 15, 1])).toBe(false);
    expect(atLeast('26.9.9', [26, 15, 1])).toBe(false);
    expect(atLeast('26.100.0', [26, 15, 1])).toBe(true);
    expect(atLeast('27.0.0', [26, 15, 1])).toBe(true);
    expect(atLeast('22.24.0', [26, 15, 1])).toBe(false);
    // malformed parts fail closed: they count as 0, never as "later"
    expect(atLeast('26.x.1', [26, 15, 1])).toBe(false);
    expect(atLeast('26', [26, 15, 1])).toBe(false);
  });
});

const servers: TestServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});
/** A loopback server that answers every request with `answer`. */
async function serve(answer: (socket: net.Socket) => void): Promise<number> {
  const server = await listen((socket) => onRequest(socket, () => answer(socket)));
  servers.push(server);
  return server.port;
}
const get = (port: number, maxBodyBytes: number, timeoutMs = 3000) =>
  inScope({ timeoutMs, approve: loopback().approve }, (scope) =>
    httpGet(scope, { url: new URL(`http://http.test:${port}/`), tls: { ca: null }, headers: {}, maxBodyBytes, begins: yes }),
  );

describe('a body in pieces', () => {
  it('exactly at the limit of pieces is read, one piece more is a wrong answer', () => {
    const body = new BodyLimit(MAX_CHUNKS + 10, yes);
    const one = Buffer.from('a');
    for (let i = 0; i < MAX_CHUNKS; i += 1) expect(body.add(one)).toBeNull();
    expect(body.bytes().length).toBe(MAX_CHUNKS);
    // the beginning of the right answer makes no difference: many pieces are never a limit of the checker
    expect(body.add(one)).toMatchObject({ code: 'bad_response', params: { what: 'chunks' } });
  });

  it('empty pieces count as pieces', () => {
    const body = new BodyLimit(10, yes);
    for (let i = 0; i < MAX_CHUNKS; i += 1) body.add(Buffer.alloc(0));
    expect(body.add(Buffer.alloc(0))).toMatchObject({ code: 'bad_response', params: { what: 'chunks' } });
  });

  it('exactly at the limit of bytes is read, one byte more is cut there', () => {
    const body = new BodyLimit(10, yes);
    expect(body.add(Buffer.from('12345'))).toBeNull();
    expect(body.add(Buffer.from('67890'))).toBeNull();
    expect(body.bytes().toString()).toBe('1234567890');
    expect(body.add(Buffer.from('x'))).toMatchObject({ code: 'too_large', params: { max_bytes: 10 } });
    expect(body.bytes().toString()).toBe('1234567890');
  });

  it('over the limit of bytes: too large for the right answer, a wrong answer for anything else', () => {
    const seen: string[] = [];
    const right = new BodyLimit(4, (start) => {
      seen.push(start.toString());
      return true;
    });
    expect(right.add(Buffer.from('abcdef'))).toMatchObject({ code: 'too_large', params: { max_bytes: 4 } });
    // the question is asked about the bytes up to the limit, the part that fits is kept
    expect(seen).toEqual(['abcd']);
    expect(new BodyLimit(4, no).add(Buffer.from('abcdef'))).toMatchObject({ code: 'bad_response', params: { what: 'size' } });
  });

  it('a piece over both limits is a limit of bytes', () => {
    const body = new BodyLimit(MAX_CHUNKS, no);
    for (let i = 0; i < MAX_CHUNKS; i += 1) body.add(Buffer.from('a'));
    expect(body.add(Buffer.from('b'))).toMatchObject({ code: 'bad_response', params: { what: 'size' } });
  });
});

// The parser decides how a body ends, the headers cannot always tell: a later Transfer-Encoding undoes `chunked` for the
// parser (on Node 26 as on Node 22), while the headers still name `chunked`. The body then ends with the connection, and only
// the end of the socket (cutByClose) can tell it from a complete one.
describe('a body that the parser reads up to the end of the connection although the headers name chunked', () => {
  const page = 'node_load1 0.5\n';
  const undone = (later: string): string =>
    `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: ${later}\r\n\r\n`;

  it.each(['gzip', 'identity'])(
    'chunked, then %s: refused when the connection ends, half of a page is never complete',
    async (later) => {
      const port = await serve((s) => s.end(undone(later) + page));
      await expect(get(port, 1000)).rejects.toMatchObject({ code: 'bad_response', params: { what: 'framing' } });
    },
  );

  it('the headers are accepted: the body is read until the connection ends, not refused before it', async () => {
    // Refused by the headers, the answer would fail at once; here only the deadline ends the wait for the end of the body.
    const port = await serve((s) => s.write(undone('gzip') + page));
    await expect(get(port, 1000, 300)).rejects.toMatchObject({ code: 'timeout', params: { timeout_ms: 300 } });
  });

  it('chunked last is chunked: the same page framed is read', async () => {
    const framed = `HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n${page.length.toString(16)}\r\n${page}\r\n0\r\n\r\n`;
    const port = await serve((s) => s.end(framed));
    const answer = await get(port, 1000);
    expect(answer.status).toBe(200);
    expect(answer.body.toString()).toBe(page);
  });
});

// More one-byte chunks than the limit of pieces, all in one write of the server. Up to 26.13.1 at least each chunk is a piece
// and the limit ends the run; from 26.15.1 on the chunks of one socket read are one piece, the limit is not reached and the body is
// judged by its end. The expectation is that of this Node, never "either".
describe('one-byte chunks, strictly for the Node that runs the test', () => {
  const count = MAX_CHUNKS + 1;
  const head = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n';
  const chunks = '1\r\na\r\n'.repeat(count);

  it(`node:http ${JOINS_READS ? 'joins' : 'does not join'} the chunks of one socket read`, async () => {
    const small = 1000;
    const port = await serve((s) => s.end(`${head}${'1\r\na\r\n'.repeat(small)}0\r\n\r\n`));
    const pieces = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
        let seen = 0;
        res.on('data', () => (seen += 1));
        res.on('end', () => resolve(seen));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
    // 6 KB in one write arrive in one or a few reads
    if (JOINS_READS) expect(pieces).toBeLessThanOrEqual(10);
    else expect(pieces).toBe(small);
  });

  it('with the last chunk', async () => {
    const port = await serve((s) => s.end(`${head}${chunks}0\r\n\r\n`));
    if (JOINS_READS) {
      const answer = await get(port, count * 2);
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual(Buffer.alloc(count, 'a'));
    } else {
      await expect(get(port, count * 2)).rejects.toMatchObject({ code: 'bad_response', params: { what: 'chunks' } });
    }
  });

  it('without the last chunk', async () => {
    const port = await serve((s) => s.end(`${head}${chunks}`));
    const expected = JOINS_READS
      ? { code: 'connection_closed', params: {} }
      : { code: 'bad_response', params: { what: 'chunks' } };
    await expect(get(port, count * 2)).rejects.toMatchObject(expected);
  });
});
