// Build-time CSP of the operator panel. The page has NO inline script, so scripts come from the own origin only: no hash, no 'unsafe-inline'.
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>[\s\S]*?<\/script>/i;

/** A meta element cannot carry frame-ancestors, so only the header form has it. */
export function buildCsp(forHeader: boolean): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    ...(forHeader ? ["frame-ancestors 'none'"] : []),
  ].join('; ');
}

/** Throws when the document has an inline (no src) script. */
export function assertNoInlineScript(html: string): void {
  if (INLINE_SCRIPT.test(html)) throw new Error('CSP: index.html of the admin app must not contain an inline script');
}
