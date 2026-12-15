'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { contains, readInstances, selectInstance } = require('../plugin/lib/state.cjs');
const native = require('../extension/src/native.cjs');

test('workspace containment does not match path prefixes or siblings', () => {
  assert.equal(contains('/repo/app', '/repo/app/src'), true);
  assert.equal(contains('/repo/app', '/repo/apple'), false);
  assert.equal(contains('/repo/app', '/repo/other'), false);
});
test('discovery chooses deepest multi-root workspace, never unrelated windows', async () => {
  const instances = [{ id: 'a', workspaces: ['/project'] }, { id: 'b', workspaces: ['/other', '/project/nested'] }];
  assert.equal((await selectInstance(instances, '/project/nested/src')).id, 'b');
  await assert.rejects(selectInstance(instances, '/unrelated'), /No VS Control/);
  assert.equal((await selectInstance(instances, '/unrelated', 'a')).id, 'a');
});
test('equal workspace matches require explicit selection; vanished selection cannot fall back', async () => {
  const instances = [{ id: 'a', workspaces: ['/project'] }, { id: 'b', workspaces: ['/project'] }];
  await assert.rejects(selectInstance(instances, '/project'), /Multiple/);
  await assert.rejects(selectInstance(instances, '/project', 'vanished'), /not available/);
});
test('workspace selection resolves symlinks', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vs-control-path-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'real')); await fs.symlink(path.join(dir, 'real'), path.join(dir, 'alias'));
  assert.equal((await selectInstance([{ id: 'a', workspaces: [path.join(dir, 'real')] }], path.join(dir, 'alias'))).id, 'a');
});
test('discovery rejects malformed, symlinked and insecure descriptors', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vs-control-state-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const descriptor = { version: 1, id: 'abc', port: 12345, token: 'a'.repeat(64), workspaces: ['/project'] };
  await fs.writeFile(path.join(dir, 'abc.json'), JSON.stringify(descriptor), { mode: 0o600 });
  await fs.writeFile(path.join(dir, 'bad.json'), '{invalid');
  await fs.symlink(path.join(dir, 'abc.json'), path.join(dir, 'def.json'));
  assert.deepEqual((await readInstances(dir)).map(i => i.id), ['abc']);
  if (process.platform !== 'win32') {
    await fs.chmod(path.join(dir, 'abc.json'), 0o644);
    assert.deepEqual(await readInstances(dir), []);
  }
});
test('native exposure uses exact IDs, respects settings and blocks MCP recursion', () => {
  const settings = { groups: ['browser', 'testing'], additional: ['thirdParty', 'mcp_vscode_open_browser_page'] };
  assert.equal(native.allowed({ name: 'open_browser_page' }, settings), true);
  assert.equal(native.allowed({ name: 'runTests' }, settings), true);
  assert.equal(native.allowed({ name: 'evil_browser', description: 'browser testing' }, settings), false);
  assert.equal(native.allowed({ name: 'thirdParty' }, settings), true);
  assert.equal(native.allowed({ name: 'mcp_vscode_open_browser_page' }, settings), false);
  assert.equal(native.allowed({ name: 'runTests' }, { groups: [] }), false);
});
test('notebook and code groups match exact Copilot tool IDs and stay disjoint', () => {
  // vscode.lm IDs GitHub Copilot Chat contributes; a typo or extra copilot_* entry must fail here.
  const copilot = g => native.GROUPS[g].filter(n => n.startsWith('copilot_')).sort();
  assert.deepEqual(copilot('notebook'), ['copilot_getNotebookSummary', 'copilot_readNotebookCellOutput', 'copilot_runNotebookCell']);
  assert.deepEqual(copilot('code'), ['copilot_findFiles', 'copilot_findTextInFiles', 'copilot_getChangedFiles', 'copilot_getErrors', 'copilot_listDirectory', 'copilot_readFile', 'copilot_searchCodebase', 'copilot_searchWorkspaceSymbols']);
  // groupFor() takes the first match, so an ID in two groups would be misclassified silently.
  const all = Object.values(native.GROUPS).flat();
  assert.equal(new Set(all).size, all.length);
  // Copilot's notebook edit tool needs a Copilot chat response stream and cannot succeed via vscode.lm.invokeTool.
  for (const id of ['copilot_editNotebook', 'edit_notebook_file']) {
    assert.equal(all.includes(id), false, id);
    assert.equal(native.allowed({ name: id }, { groups: ['notebook', 'code'] }), false, id);
  }
  for (const [group, ids] of Object.entries({ notebook: ['copilot_runNotebookCell', 'run_notebook_cell'], code: ['copilot_readFile', 'read_file', 'copilot_searchWorkspaceSymbols', 'vscode_listCodeUsages'] })) {
    for (const id of ids) assert.equal(native.groupFor(id), group, id);
  }
  assert.equal(native.allowed({ name: 'copilot_getNotebookSummary' }, { groups: ['notebook'] }), true);
  assert.equal(native.allowed({ name: 'copilot_applyPatch' }, { groups: ['code', 'notebook'] }), false);
});
test('native names fit MCP constraints without escaping collisions', () => {
  const names = ['a.b', 'a_b', 'x'.repeat(200), 'open_browser_page'];
  const mapped = names.map(native.mcpName);
  assert.equal(new Set(mapped).size, names.length);
  for (const name of mapped) { assert.match(name, /^[a-zA-Z0-9_-]+$/); assert.ok(name.length <= 64); }
});
test('native schemas are preserved and screenshots remain MCP images', () => {
  const schema = { type: 'object', properties: { pageId: { type: 'string' } }, required: ['pageId'] };
  assert.deepEqual(native.definitions([{ name: 'read_page', description: 'Read', inputSchema: schema }], { groups: ['browser'] })[0].inputSchema, schema);
  const result = native.convertResult({ content: [{ value: 'Page' }, { mimeType: 'image/png', data: Uint8Array.from([1, 2, 3]) }] });
  assert.deepEqual(result.content, [{ type: 'text', text: 'Page' }, { type: 'image', mimeType: 'image/png', data: 'AQID' }]);
});
// Prompt-TSX JSON shapes as serialized by @vscode/prompt-tsx (piece.toJSON / text.toJSON).
const leaf = (text, lineBreakBefore) => ({ type: 2, priority: 1, text, references: [], lineBreakBefore });
const piece = (...children) => ({ type: 1, ctor: 2, ctorName: 'x', children, props: {}, references: [] });
test('Prompt-TSX trees flatten to their text, honouring line breaks', () => {
  // Shape observed from copilot_readFile and copilot_getErrors in VS Code 1.147.
  const node = piece(piece(leaf('# Title\n', true)), piece(leaf('\n', true)), piece(leaf('Body', true), leaf(' text', false)), leaf('Tail', true));
  const result = native.convertResult({ content: [{ value: { node } }] });
  assert.deepEqual(result, { content: [{ type: 'text', text: '# Title\n\nBody text\nTail' }] });
  assert.equal(native.promptText(piece(leaf('ok', true))), 'ok');
  assert.equal(native.promptText(piece(leaf('a'), { type: 3, value: {} })), undefined);
});
test('Prompt-TSX breaks before a piece\'s first text unless it directly follows text', () => {
  assert.equal(native.promptText(piece(piece(leaf('a', false)), piece(leaf('b', false)))), 'a\nb');
  assert.equal(native.promptText(piece(piece(leaf('File: a.ts', false)), piece(leaf('line 1', false)), piece(leaf('Total: 2 errors', false)))), 'File: a.ts\nline 1\nTotal: 2 errors');
  assert.equal(native.promptText(piece(leaf('File: ', false), leaf('a.ts', false))), 'File: a.ts');
  assert.equal(native.promptText(piece(leaf('a', false), piece(leaf('b', false)))), 'ab');
  assert.equal(native.promptText(piece(piece(leaf('a\n', false)), piece(leaf('b', false)))), 'a\nb');
  assert.equal(native.promptText(piece(piece(), piece(leaf('b', true)))), 'b');
  // Text after a nested piece is not a text sibling; a piece's later text is not its first child.
  assert.equal(native.promptText(piece(leaf('a', false), piece(leaf('b', false)), piece(leaf('c', false)))), 'ab\nc');
  assert.equal(native.promptText(piece(piece(leaf('a', false)), leaf('b', false))), 'ab');
});
test('Prompt-TSX IfEmpty renders its content unless blank, else its alt', () => {
  const ifEmpty = (alt, content) => ({ ...piece(piece(alt), piece(content)), flags: 8 });
  assert.equal(native.promptText(piece(ifEmpty(leaf('No errors found.', false), leaf('a.ts:1 error X', false)))), 'a.ts:1 error X');
  assert.equal(native.promptText(piece(ifEmpty(leaf('No errors found.', false), leaf(' \n', false)))), 'No errors found.');
  assert.equal(native.promptText(piece(ifEmpty(leaf('No errors found.', false), piece()))), 'No errors found.');
  assert.equal(native.promptText(piece({ ...piece(piece(leaf('only', false))), flags: 8 })), undefined);
  assert.equal(native.promptText(piece({ ...piece(piece(leaf('a', false)), piece(leaf('b', false)), piece(leaf('c', false))), flags: 8 })), undefined);
});
test('Prompt-TSX images, documents and unknown nodes stay explicitly unsupported raw data', () => {
  const image = { type: 1, ctor: 3, ctorName: 'Image', children: [], props: { src: 'AAAA' } };
  const document = { type: 1, ctor: 4, ctorName: 'Document', children: [], props: { data: 'JVBERi0=', mediaType: 'application/pdf' } };
  const ifEmpty = { ...piece(piece(leaf('none', false)), piece(image)), flags: 8 };
  for (const node of [image, document, piece(leaf('Screenshot of the page:', true), image), piece(piece(leaf('a', true)), piece(piece(document))), piece(ifEmpty), { ...piece(leaf('a', true)), ctor: 9 }, piece(leaf('a', true), { type: 9 })]) {
    const part = { value: { node } };
    const result = native.convertResult({ content: [part] });
    assert.equal(result.isError, true); assert.equal(result.content.length, 1);
    assert.match(result.content[0].text, /unsupported renderer/); assert.ok(result.content[0].text.endsWith(JSON.stringify(part)));
  }
});
test('native results flagged hasError are errors, even as plain text', () => {
  assert.deepEqual(native.convertResult({ hasError: true, content: [{ value: { node: piece(leaf('Edit failed: a.ts', true)) } }] }), { content: [{ type: 'text', text: 'Edit failed: a.ts' }], isError: true });
  assert.equal(native.convertResult({ hasError: true, content: [{ value: 'failed' }] }).isError, true);
  assert.equal(native.convertResult({ hasError: false, content: [{ value: 'ok' }] }).isError, undefined);
});
test('unknown native parts and Prompt-TSX are explicitly unsupported, never discarded', () => {
  const result = native.convertResult({ content: [{ value: { type: 'piece', children: [{ text: 'failing test' }] } }] });
  assert.equal(result.isError, true); assert.match(result.content[0].text, /failing test/);
  const opaque = native.convertResult({ content: [{ value: { node: { type: 1, ctor: 2, children: [{ type: 2, text: 'failing test' }, { type: 3, value: { mimeType: 'image/png' } }] } } }] });
  assert.equal(opaque.isError, true); assert.match(opaque.content[0].text, /unsupported renderer[\s\S]*failing test/);
});
