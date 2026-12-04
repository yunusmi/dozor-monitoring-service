// ESLint flat config of the monorepo: typescript-eslint (type-aware) plus the react plugins for the React packages.
// The config is found from the package directory upwards.
//
// What lint does NOT see: .astro files (no astro parser/plugin is approved; `astro check` type-checks them, see apps/status),
// and .mdx. JavaScript files are linted without type information.
import { builtinModules } from 'node:module';
import path from 'node:path';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

const nodeBuiltins = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const literal = (node) => {
  if (node?.type === 'Literal') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return undefined;
};

// ---- packages/core isolation (custom rule) --------------------------------------------------------------------------------
// Core is pure domain logic that also runs in the browser, so in every file under packages/core/src:
//  1. relative imports are resolved against the file (`./../x`, `./a/../../x` included) and must stay inside the own domain
//     directory (src/<domain>) or go to src/time; product code never imports test files;
//  2. package imports are forbidden (core has no dependencies, `@dozor/*` included); only tests may import `node:` built-ins;
//  3. dynamic `import()` needs a string literal (checked like a static import);
//  4. product code uses no host globals: process (also aliased or destructured), globalThis, require, Buffer, fetch,
//     WebSocket, XMLHttpRequest, performance and the timers. Time and I/O come in as arguments;
//  5. core tests are named *.test.ts (the runner of core ignores *.spec.*), and inline eslint comments are disabled.
const coreSrc = path.join(import.meta.dirname, 'packages', 'core', 'src');
const hostGlobals = new Set([
  'process',
  'global',
  'globalThis',
  'require',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'Buffer',
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'performance',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'clearImmediate',
  'queueMicrotask',
]);

const coreIsolation = {
  meta: { type: 'problem', schema: [], messages: { bad: '{{message}}' } },
  create(context) {
    const file = path.normalize(context.filename);
    const isTest = testFile.test(file);
    const fromSrc = path.relative(coreSrc, path.dirname(file)).split(path.sep);
    const ownDomain = fromSrc[0] === '' ? null : fromSrc[0];
    const report = (node, message) => context.report({ node, messageId: 'bad', data: { message } });

    function checkSpecifier(node, spec) {
      if (typeof spec !== 'string') return;
      if (spec.startsWith('.')) {
        const target = path.relative(coreSrc, path.resolve(path.dirname(file), spec)).split(path.sep);
        if (target[0] === '..') return report(node, `'${spec}' leaves packages/core/src.`);
        const top = target[0];
        if (!(top === 'time' || (ownDomain === null ? target.length === 1 : top === ownDomain))) {
          return report(node, `'${spec}': a core domain must not import another domain (only src/time is shared).`);
        }
        if (!isTest && testFile.test(spec)) return report(node, `'${spec}': product code must not import test files.`);
        return undefined;
      }
      if (/^[a-zA-Z]:|^\//.test(spec)) return report(node, `'${spec}': absolute paths are forbidden in core.`);
      if (spec.startsWith('node:') || nodeBuiltins.has(spec)) {
        if (!isTest) report(node, `'${spec}': no Node.js built-ins in core product code (tests only).`);
        return undefined;
      }
      return report(node, `'${spec}': core has no dependencies (packages and @dozor/* are forbidden, use relative imports).`);
    }

    function checkDynamic(node, argument) {
      const spec = literal(argument);
      if (spec === undefined) return report(node, 'Dynamic import/require needs a string literal in core.');
      return checkSpecifier(node, spec);
    }

    return {
      Program(node) {
        if (/\.spec\.[cm]?[jt]sx?$/.test(file))
          report(node, 'Core tests are named *.test.ts (the core runner ignores *.spec.*).');
      },
      ImportDeclaration: (node) => checkSpecifier(node, node.source.value),
      ExportAllDeclaration: (node) => checkSpecifier(node, node.source.value),
      ExportNamedDeclaration: (node) => node.source && checkSpecifier(node, node.source.value),
      ImportExpression: (node) => checkDynamic(node, node.source),
      TSImportType: (node) => checkSpecifier(node, node.argument?.literal?.value ?? node.argument?.value),
      TSExternalModuleReference: (node) => checkSpecifier(node, literal(node.expression)),
      CallExpression(node) {
        if (isTest && node.callee.type === 'Identifier' && node.callee.name === 'require') checkDynamic(node, node.arguments[0]);
      },
      'Program:exit'() {
        if (isTest) return;
        const globalScope = context.sourceCode.scopeManager.globalScope;
        if (!globalScope) return;
        const references = [...globalScope.through];
        for (const variable of globalScope.variables) if (variable.defs.length === 0) references.push(...variable.references);
        for (const reference of references) {
          if (hostGlobals.has(reference.identifier.name)) {
            report(
              reference.identifier,
              `'${reference.identifier.name}': host globals are forbidden in core product code (pass time and I/O in).`,
            );
          }
        }
      },
    };
  },
};

// ---- Nest constructor injection (apps/api) ----------------------------------------------------------------------------------
// emitDecoratorMetadata is off, so a constructor parameter without an explicit @Inject(Token) is injected as undefined.
// Applies to every decorated or abstract class (aliased and namespaced decorators included); @Optional() alone is not enough.
const decoratorName = (decorator) => {
  let node = decorator.expression;
  if (node.type === 'CallExpression') node = node.callee;
  if (node.type === 'MemberExpression') return node.property.name ?? '';
  return node.name ?? '';
};

const nestInject = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      missing: 'Constructor parameters of Nest classes need an explicit @Inject(Token) (emitDecoratorMetadata is off).',
    },
  },
  create(context) {
    const check = (node) => {
      if (!(node.decorators?.length > 0 || node.abstract === true)) return;
      const constructor = node.body.body.find((member) => member.type === 'MethodDefinition' && member.kind === 'constructor');
      if (!constructor) return;
      for (const param of constructor.value.params) {
        const decorators = [
          ...(param.decorators ?? []),
          ...(param.parameter?.decorators ?? []),
          ...(param.left?.decorators ?? []),
        ];
        if (!decorators.some((decorator) => decoratorName(decorator).startsWith('Inject')))
          context.report({ node: param, messageId: 'missing' });
      }
    };
    return { ClassDeclaration: check, ClassExpression: check };
  },
};

const anchoredIgnores = ['dist', 'coverage', '.turbo', '.astro'].flatMap((dir) => [
  `${dir}/**`,
  `apps/*/${dir}/**`,
  `packages/*/${dir}/**`,
]);

const sequelizeModelSyntax = {
  selector: "ClassDeclaration[superClass.name='Model'] > ClassBody > PropertyDefinition[static=false][declare=false]",
  message: 'Sequelize model attributes must be declared with `declare` (useDefineForClassFields would shadow them).',
};

const baseConfigs = tseslint.config(
  { ignores: ['**/node_modules/**', ...anchoredIgnores, 'design_handoffs/**', '.claude/**'] },

  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // Sequelize models: a class field without `declare` is (re)defined by the constructor and shadows the model attribute.
      'no-restricted-syntax': [
        'error',
        sequelizeModelSyntax,
      ],
    },
  },

  // Plain JavaScript (config files, scripts) is not part of a tsconfig: no type information.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);

const coreConfig = {
  files: ['packages/core/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
  linterOptions: { noInlineConfig: true },
  plugins: { dozor: { rules: { 'core-isolation': coreIsolation } } },
  rules: { 'dozor/core-isolation': 'error' },
};

// Product code of core (not tests): no ES2023 array methods (the browser target lacks them) and no Intl.DateTimeFormat /
// toLocale*String outside src/time. Tests may use Intl as an oracle. The property rule matches any receiver, so `.with(` is also
// flagged on non-arrays. noInlineConfig is on, so the time exemption is a separate later block (B), not an ignore of block A.
// Rule options REPLACE the base list, so the base Sequelize selector is spread into every no-restricted-syntax here.
const es2023Methods = ['toReversed', 'toSorted', 'toSpliced', 'findLast', 'findLastIndex', 'with'];
const es2023Restrictions = es2023Methods.map((property) => ({
  property,
  message: `'${property}' is ES2023: not available in the browser target of core, use a copy plus the older method.`,
}));
const intlMessage = 'Date/time formatting (Intl.DateTimeFormat, toLocale*String) only in packages/core/src/time.';
const coreFiles = ['packages/core/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'];
const coreTestGlobs = ['**/*.test.*', '**/*.spec.*'];

// Block A: all core product code.
const coreProductConfig = {
  files: coreFiles,
  ignores: coreTestGlobs,
  rules: {
    'no-restricted-properties': [
      'error',
      ...es2023Restrictions,
      { object: 'Intl', property: 'DateTimeFormat', message: intlMessage },
      ...['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'].map((property) => ({ property, message: intlMessage })),
    ],
    'no-restricted-syntax': [
      'error',
      sequelizeModelSyntax,
      {
        selector: "VariableDeclarator[init.name='Intl'], MemberExpression[object.name='globalThis'][property.name='Intl']",
        message: 'Do not alias, destructure or reach Intl through globalThis outside packages/core/src/time.',
      },
    ],
  },
};

// Block B (after A): src/time may use Intl; the ES2023 ban still applies. slo/day.ts (line 78) still builds
// Intl.DateTimeFormat itself: TEMPORARY exemption, follow-up T-134 (move it into src/time and drop it here).
const coreTimeConfig = {
  files: ['packages/core/src/time/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}', 'packages/core/src/slo/day.ts'],
  ignores: coreTestGlobs,
  rules: {
    'no-restricted-properties': ['error', ...es2023Restrictions],
    'no-restricted-syntax': ['error', sequelizeModelSyntax],
  },
};

// Core tests: no-floating-promises stays on; only the node:test runner calls (their promise is owned by the runner) are known safe,
// so an un-awaited assert.rejects(...) is still reported.
const coreTestConfig = {
  files: ['packages/core/src/**/*.test.{ts,mts,cts}'],
  rules: {
    '@typescript-eslint/no-floating-promises': [
      'error',
      {
        allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite'] }],
      },
    ],
  },
};

const nestConfig = {
  files: ['apps/api/**/*.{ts,mts,cts}'],
  plugins: { dozor: { rules: { 'nest-inject': nestInject } } },
  rules: { 'dozor/nest-inject': 'error' },
};

// React rules only from the approved plugins (eslint-plugin-react, eslint-plugin-react-hooks).
const reactConfig = {
  files: ['apps/web/**/*.{ts,tsx}', 'apps/admin/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
  plugins: { react, 'react-hooks': reactHooks },
  settings: { react: { version: '19' } },
  rules: {
    'react-hooks/rules-of-hooks': 'error',
    'react-hooks/exhaustive-deps': 'error',
    'react/jsx-key': 'error',
    'react/no-danger': 'error',
    'react/jsx-no-target-blank': 'error',
    'react/no-unstable-nested-components': 'error',
  },
};

// ---- Sequelize models (packages/database/src/models/**) -----------------------------------------------------------------------
// useDefineForClassFields (ES2023) makes a class field shadow the model attribute (reads return undefined), so a model must be
// `class X extends Model<...>` (Model imported from 'sequelize' without alias) with `declare` fields only. Aliases, `s.Model`,
// intermediate bases, mixins, class expressions, constructors (parameter properties) and any other class are refused here.
export const modelFields = {
  meta: { type: 'problem', schema: [], messages: { bad: '{{message}}' } },
  create(context) {
    let modelName = null;
    const report = (node, message) => context.report({ node, messageId: 'bad', data: { message } });
    function checkClass(node) {
      if (node.type === 'ClassExpression')
        return report(node, 'Model classes must be class declarations (no class expressions).');
      const base = node.superClass;
      if (!base || base.type !== 'Identifier' || modelName === null || base.name !== modelName) {
        return report(
          node,
          "Every class in models/ must be `class X extends Model` with Model imported from 'sequelize' (no alias, base class or mixin).",
        );
      }
      for (const member of node.body.body) {
        if (member.type === 'MethodDefinition' && member.kind === 'constructor')
          report(member, 'A model has no constructor (parameter properties would shadow attributes).');
        else if (
          (member.type === 'PropertyDefinition' || member.type === 'AccessorProperty') &&
          !member.static &&
          member.declare !== true
        ) {
          report(member, 'Model attributes must be declared with `declare` (useDefineForClassFields would shadow them).');
        }
      }
      return undefined;
    }
    return {
      ImportDeclaration(node) {
        if (node.source.value !== 'sequelize') return;
        for (const specifier of node.specifiers) {
          if (specifier.type === 'ImportSpecifier' && specifier.imported.name === 'Model' && specifier.local.name === 'Model')
            modelName = 'Model';
        }
      },
      ClassDeclaration: checkClass,
      ClassExpression: checkClass,
    };
  },
};

export const modelsConfig = {
  files: ['packages/database/src/models/**/*.{ts,tsx,mts,cts,js,mjs,cjs}'],
  linterOptions: { noInlineConfig: true },
  plugins: { dozor: { rules: { 'model-fields': modelFields } } },
  rules: { 'dozor/model-fields': 'error' },
};

// ---- sequelize-cli files (CommonJS, no type information) -------------------------------------------------------------------------
// migrations/ and seeders/ are .cjs (the guard in vitest.workspace.ts refuses anything else): at least undefined variables fail.
const nodeCjsGlobals = Object.fromEntries(
  ['require', 'module', 'exports', '__dirname', '__filename', 'console', 'process', 'Buffer', 'setTimeout', 'clearTimeout'].map(
    (name) => [name, 'readonly'],
  ),
);
export const migrationsConfig = {
  files: ['packages/*/migrations/**/*.cjs', 'packages/*/seeders/**/*.cjs'],
  linterOptions: { noInlineConfig: true },
  languageOptions: { sourceType: 'commonjs', globals: nodeCjsGlobals },
  rules: { 'no-undef': 'error', 'no-unused-vars': ['error', { args: 'none' }] },
};

export default [...baseConfigs, coreConfig, coreProductConfig, coreTimeConfig, coreTestConfig, nestConfig, reactConfig, modelsConfig, migrationsConfig];
