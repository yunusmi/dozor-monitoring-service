// CSRF strategy is an EXPLICIT option of the client, there is no default.
// - fetch-metadata: what the Dozor API checks (Q-46, T-374; apps/api/src/modules/auth/http.ts assertCookieRequestAllowed). An unsafe
//   request with the session cookie must say `Sec-Fetch-Site: same-origin`, or, from a browser without it, an `Origin` naming the host
//   of the API. The BROWSER sets both on a same-origin fetch and a page cannot forge them, so the client adds nothing and needs no
//   cookie; it only has to call the API on its own origin (`baseUrl` `/api/v1`, the dev server proxies it). A cross-origin base URL
//   would be refused by the server with 403 `forbidden`.
// - double-submit: the server sets a readable cookie; the client copies it into a header on every unsafe request.
// - custom-header: a constant non-simple header (cannot be sent cross-site without a CORS preflight) plus SameSite cookies.
// - none: the server does not need a token from the client (SameSite=Strict only). Chosen on purpose, never by omission.

export type CsrfStrategy =
  | { readonly strategy: 'fetch-metadata' }
  | { readonly strategy: 'double-submit'; readonly cookieName: string; readonly headerName: string }
  | { readonly strategy: 'custom-header'; readonly headerName: string; readonly value: string }
  | { readonly strategy: 'none' };

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isSafeMethod(method: string): boolean {
  return SAFE_METHODS.has(method.toUpperCase());
}

export function readCookie(cookieString: string, name: string): string | undefined {
  for (const part of cookieString.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

export class MissingCsrfTokenError extends Error {
  constructor(cookieName: string) {
    super(`CSRF cookie "${cookieName}" is missing: the unsafe request is not sent`);
    this.name = 'MissingCsrfTokenError';
  }
}

/** Header to add to an unsafe request, or nothing. A missing token FAILS CLOSED: the request is not sent without it. */
export function csrfHeaders(csrf: CsrfStrategy, method: string, cookieString: string): Record<string, string> {
  if (isSafeMethod(method) || csrf.strategy === 'none' || csrf.strategy === 'fetch-metadata') return {};
  if (csrf.strategy === 'custom-header') return { [csrf.headerName]: csrf.value };
  const token = readCookie(cookieString, csrf.cookieName);
  if (token === undefined || token === '') throw new MissingCsrfTokenError(csrf.cookieName);
  return { [csrf.headerName]: token };
}
