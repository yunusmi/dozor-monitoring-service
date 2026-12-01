// One place where errors that the UI survives (a broken feature, a malformed event) are surfaced instead of swallowed.
// Default sink: the browser's reportError (window "error" event, visible in the console and in error monitoring).

export type ErrorSink = (error: unknown) => void;

function defaultSink(error: unknown): void {
  if (typeof globalThis.reportError === 'function') {
    globalThis.reportError(error);
    return;
  }
  setTimeout(() => {
    throw error;
  }, 0);
}

let sink: ErrorSink = defaultSink;

/** Replaces the sink (tests, error monitoring). Returns the previous one so that it can be restored. */
export function setErrorSink(next: ErrorSink): ErrorSink {
  const previous = sink;
  sink = next;
  return previous;
}

export function reportError(error: unknown): void {
  sink(error);
}
