// Messages between the worker process and an isolated check thread (structured clone over the thread's port).
//
//   thread -> parent  { type: 'ready' }                      once, after the thread has loaded its code
//   parent -> thread  { type: 'run', id, task }              one at a time per thread
//   thread -> parent  { type: 'result', id, value }          the handler's answer
//                     { type: 'failed', id }                 the handler threw (described by nothing: it may quote a target)
// A thread that dies, hangs or runs out of memory answers nothing: the pool sees the exit, its timer or the error event.
import { isMainThread, parentPort } from 'node:worker_threads';

export interface RunMessage {
  readonly type: 'run';
  readonly id: number;
  readonly task: unknown;
}

export type ThreadMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'result'; readonly id: number; readonly value: unknown }
  | { readonly type: 'failed'; readonly id: number };

export function isThreadMessage(value: unknown): value is ThreadMessage {
  if (typeof value !== 'object' || value === null || !('type' in value)) return false;
  if (value.type === 'ready') return true;
  return (value.type === 'result' || value.type === 'failed') && 'id' in value && typeof value.id === 'number';
}

const isRunMessage = (value: unknown): value is RunMessage =>
  typeof value === 'object' && value !== null && 'type' in value && value.type === 'run' && 'id' in value && typeof value.id === 'number';

/** Serves runs in a check thread: the entry of a thread calls this once with its handler. */
export function serveThread(handle: (task: unknown, signal: AbortSignal) => Promise<unknown>): void {
  const port = parentPort;
  if (isMainThread || port === null) throw new Error('serveThread runs only inside a check thread');
  port.on('message', (message: unknown) => {
    if (!isRunMessage(message)) return;
    // The parent ends the thread when the run is over its time: nothing here aborts, the signal only satisfies the checkers' API.
    const signal = new AbortController().signal;
    handle(message.task, signal).then(
      (value) => port.postMessage({ type: 'result', id: message.id, value } satisfies ThreadMessage),
      () => port.postMessage({ type: 'failed', id: message.id } satisfies ThreadMessage),
    );
  });
  port.postMessage({ type: 'ready' } satisfies ThreadMessage);
}
