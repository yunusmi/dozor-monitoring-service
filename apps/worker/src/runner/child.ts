// Entry of an isolated check thread. It knows the checkers and nothing else: no database, no key, no broker, an empty environment.
// Production runs the bundled copy (dist/check-child.cjs, built next to dist/main.cjs); dev and tests run this file.
import type { CheckTask } from '../checks/task.ts';
import { executeTask } from '../checks/execute.ts';
import { serveThread } from './protocol.ts';

serveThread((task, signal) => executeTask(task as CheckTask, signal));
