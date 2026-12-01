// ESLint flat config of the monorepo: typescript-eslint, type-aware. The config is found from the package directory upwards.
// React rules: eslint-plugin-react(-hooks) are not in docs/DEPENDENCIES.md, so only typescript-eslint rules apply (JSX is parsed).
import { builtinModules } from 'node:module';
import tseslint from 'typescript-eslint';

const nodeBuiltins = builtinModules.filter((name) => !name.startsWith('_'));

const baseConfigs = tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/.turbo/**',
      '**/.astro/**',
      'design_handoffs/**',
      '.claude/**',
    ],
  },

  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
    },
  },

  // Plain JavaScript (config files, scripts) is not part of a tsconfig: no type information.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);

// packages/core: pure domain logic.
//  1. no `node:` built-ins outside tests (the code also runs in the browser);
//  2. a domain (src/<domain>) does not import other domains; src/time is the only shared one;
//  3. nothing outside src and no `@dozor/core/<other domain>` by package name.
// `no-restricted-imports` replaces its options per file, so every depth gets one complete object (product code, then tests).
const coreSrc = 'packages/core/src';
const domainMessage = 'A core domain must not import another domain (only src/time is shared).';

function domainPatterns(depth) {
  // A file `depth` directories below src (src/<domain>/... ): `../` x depth is src itself, i.e. the other domains.
  const toSrc = '../'.repeat(depth);
  return [
    { group: [`${toSrc}*`, `!${toSrc}time`, `!${toSrc}time/**`], message: domainMessage },
    { group: [`${toSrc}../**`], message: 'A core domain must not import files outside src.' },
    { group: ['@dozor/core/*', '!@dozor/core/time'], message: domainMessage },
  ];
}

const nodeRestriction = {
  paths: nodeBuiltins.map((name) => ({
    name,
    message: 'No Node.js built-ins in core product code (use them in *.test.ts only).',
  })),
  patterns: [{ group: ['node:*'], message: 'No node: imports in core product code (use them in *.test.ts only).' }],
};

const coreConfigs = [];
for (let depth = 1; depth <= 4; depth += 1) {
  const dirs = '*/'.repeat(depth);
  coreConfigs.push({
    files: [`${coreSrc}/${dirs}*.ts`],
    ignores: [`${coreSrc}/${dirs}*.test.ts`],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: nodeRestriction.paths, patterns: [...nodeRestriction.patterns, ...domainPatterns(depth)] },
      ],
    },
  });
  coreConfigs.push({
    files: [`${coreSrc}/${dirs}*.test.ts`],
    rules: { 'no-restricted-imports': ['error', { patterns: domainPatterns(depth) }] },
  });
}

export default [...baseConfigs, ...coreConfigs];
