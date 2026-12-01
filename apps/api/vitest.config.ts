import { mergeConfig } from 'vitest/config';
import base from '../../vitest.workspace.ts';

// TypeScript decorators (experimentalDecorators from tsconfig.json) are compiled by the transformer of Vite.
export default mergeConfig(base, {});
