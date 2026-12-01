import { mergeConfig } from 'vitest/config';
import base from '../../vitest.workspace.ts';

export default mergeConfig(base, { test: { environment: 'jsdom' } });
