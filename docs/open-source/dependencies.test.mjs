import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const workspace = (dir) => createRequire(new URL('../../' + dir + '/package.json', import.meta.url));

test('Sequelize still materializes UUID defaults without a database connection', () => {
  const { DataTypes, Utils } = workspace('packages/database')('sequelize');
  for (const version of [1, 4]) {
    const value = Utils.toDefaultValue(new DataTypes['UUIDV' + version]());
    assert.match(value, new RegExp('^[a-f0-9]{8}-[a-f0-9]{4}-' + version + '[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'));
  }
});

for (const app of ['site', 'status']) {
  test(app + ' can inline descendant and attribute selectors through Astro and SVGO', () => {
    const astro = createRequire(workspace('apps/' + app).resolve('astro/package.json'));
    const { optimize } = astro('svgo');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><style>g > path[data-icon="ok"] { fill: red }</style>' +
      '<g><path data-icon="ok" d="M0 0h8v8z"/><path data-icon="other" d="M0 0h2v2z"/></g></svg>';
    const { data } = optimize(svg, { plugins: ['inlineStyles'] });
    const paths = data.match(/<path[^>]+>/g);
    assert.equal(paths.length, 2);
    assert.match(paths[0], /fill:\s*red/);
    assert.doesNotMatch(paths[1], /fill/);
  });
}

test('migration CLI formatter resolves globs and scoped editor settings', () => {
  const cli = createRequire(workspace('packages/database').resolve('sequelize-cli/package.json'));
  const formatter = createRequire(cli.resolve('js-beautify'));
  const glob = formatter('glob');
  assert.equal(glob.hasMagic('*.mjs'), true);
  assert.deepEqual(glob.globSync('dependencies.*.mjs', { cwd: import.meta.dirname }), ['dependencies.test.mjs']);
  const settings = formatter('editorconfig').parseFromFilesSync(import.meta.filename, [
    { name: import.meta.dirname + '/.editorconfig', contents: Buffer.from('root = true\n[*.mjs]\nindent_size = 2\n') },
  ]);
  assert.equal(settings.indent_size, 2);
});
