'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdapter } = require('../extension/src/adapter.cjs');

function fixture(overrides = {}) {
  let cancelled = false;
  let options;
  const vscode = {
    version: 'test', workspace: { isTrusted: true, workspaceFolders: [], getConfiguration: () => ({ get: (key, fallback) => fallback }) },
    lm: { tools: [{ name: 'read_page', description: 'Read page', inputSchema: { type: 'object' } }], invokeTool: async (name, opts) => { options = opts; return { content: [{ value: 'actual page' }] }; } },
    tasks: {}, window: {},
    CancellationTokenSource: class { token = {}; cancel() { cancelled = true; } dispose() {} },
    ...overrides
  };
  return { adapter: createAdapter(vscode), vscode, options: () => options, cancelled: () => cancelled };
}
test('native invocation uses documented undefined chat token', async () => {
  const f = fixture();
  const result = await f.adapter.call('vscode_invoke_tool', { name: 'read_page', input: { pageId: '123' } }, new AbortController().signal);
  assert.equal(result.content[0].text, 'actual page');
  assert.deepEqual(f.options(), { input: { pageId: '123' }, toolInvocationToken: undefined });
});
test('bridge never dispatches unexposed native tools or arbitrary commands', async () => {
  const { adapter } = fixture();
  await assert.rejects(adapter.call('vscode_invoke_tool', { name: 'arbitrary_shell' }, new AbortController().signal), /not enabled/);
  await assert.rejects(adapter.call('vscode_command', { command: 'workbench.action.installExtension' }, new AbortController().signal), /not permitted/);
});
test('built-in schemas reject wrong types, negative positions and unknown options', async () => {
  const { adapter } = fixture();
  for (const args of [{ path: '/file', line: -1 }, { path: 3 }, { path: '/file', unknown: true }]) {
    await assert.rejects(adapter.call('vscode_open_file', args, new AbortController().signal));
  }
});
test('adapter independently rejects untrusted workspaces and cancellation', async () => {
  const { adapter, vscode } = fixture();
  const controller = new AbortController(); controller.abort();
  await assert.rejects(adapter.call('vscode_capabilities', {}, controller.signal), /Cancelled/);
  vscode.workspace.isTrusted = false;
  await assert.rejects(adapter.call('vscode_capabilities', {}, new AbortController().signal), /not trusted/);
});
const r = (a, b, c, d) => ({ start: { line: a, character: b }, end: { line: c, character: d } });
const at = (a, b, c, d) => ({ start: { line: a, column: b }, end: { line: c, column: d } });
async function symbols(t) {
  const fs = require('node:fs/promises'); const os = require('node:os'); const path = require('node:path');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vs-control-symbols-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'app.js'), 'function greet() {}\ngreet();\n');
  const uri = fsPath => ({ fsPath, toString: () => `file://${fsPath}` });
  const executed = []; const replies = {};
  const { adapter } = fixture({
    workspace: { isTrusted: true, workspaceFolders: [{ uri: uri(dir) }], getConfiguration: () => ({ get: (key, fallback) => fallback }), openTextDocument: async () => ({}) },
    Uri: { file: uri }, SymbolKind: { 1: 'Module', 11: 'Function' },
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
    commands: { executeCommand: async (command, ...rest) => { executed.push([command, ...rest]); return replies[command]; } }
  });
  const call = async args => JSON.parse((await adapter.call('vscode_symbols', args, new AbortController().signal)).content[0].text);
  const file = uri(path.join(dir, 'app.js'));
  return { adapter, call, executed, replies, file, other: uri(path.join(dir, 'lib.js')), item: { name: 'greet', kind: 11, detail: '', uri: file, selectionRange: r(0, 9, 0, 14) } };
}
test('language features map provider results to zero-based JSON', async t => {
  const { adapter, call, executed, replies, file, other, item } = await symbols(t);
  Object.assign(replies, {
    'vscode.executeHoverProvider': [{ contents: [''], range: r(0, 9, 0, 14) }, { contents: [{ value: '```ts\nfunction greet(): void\n```' }, 'plain', ''], range: r(0, 9, 0, 14) }],
    'vscode.executeCodeActionProvider': [{ title: 'Add JSDoc', kind: { value: 'refactor' }, edit: { entries: () => [[file, [{ range: r(0, 0, 0, 0), newText: '/** */\n' }]]] } }, { title: 'Run', command: 'my.command' }],
    'vscode.prepareCallHierarchy': [item],
    'vscode.provideIncomingCalls': [{ from: { ...item, name: '(module)', kind: 1, uri: other, selectionRange: r(0, 0, 0, 0) }, fromRanges: [r(3, 0, 3, 5)] }],
    'vscode.provideOutgoingCalls': [{ to: { ...item, name: 'helper', uri: other, selectionRange: r(40, 9, 40, 15) }, fromRanges: [r(6, 2, 6, 8)] }],
    'vscode.executeWorkspaceSymbolProvider': [{ name: 'greet', kind: 11, containerName: '', location: { uri: file, range: r(0, 9, 0, 14) } }],
    'vscode.executeImplementationProvider': [{ targetUri: file, targetSelectionRange: r(0, 9, 0, 14) }]
  });
  assert.deepEqual(await call({ path: 'app.js', kind: 'hover', line: 0, column: 10 }), [{ contents: ['```ts\nfunction greet(): void\n```', 'plain'], range: at(0, 9, 0, 14) }]);
  // Listing does not resolve but keeps edits the provider supplied; resolveEdits and only are forwarded to the provider.
  const jsdoc = { title: 'Add JSDoc', kind: 'refactor', edits: [{ uri: file.toString(), range: at(0, 0, 0, 0), newText: '/** */\n' }] };
  assert.deepEqual(await call({ path: 'app.js', kind: 'codeActions', line: 0, column: 0, endLine: 0, endColumn: 5 }), { actions: [jsdoc, { title: 'Run', command: 'my.command' }], total: 2, truncated: false });
  assert.equal(JSON.stringify(executed.at(-1).slice(2)), JSON.stringify([{ start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, null, 0]));
  const resolved = await call({ path: 'app.js', kind: 'codeActions', line: 0, column: 0, only: 'refactor', resolveEdits: true });
  assert.deepEqual(resolved.actions[0], jsdoc);
  assert.deepEqual(executed.at(-1).slice(3), ['refactor', 50]);
  // Call sites belong to the caller: c.from for callers, the queried item for callees.
  const callers = await call({ path: 'app.js', kind: 'callers', line: 0, column: 10 });
  assert.equal(callers[0].symbol.kind, 'Function'); assert.equal(callers[0].calls[0].name, '(module)');
  assert.deepEqual(callers[0].calls[0].callSites, { uri: other.toString(), ranges: [at(3, 0, 3, 5)] }); assert.equal(callers[0].total, 1); assert.equal(callers[0].truncated, false);
  const callees = await call({ path: 'app.js', kind: 'callees', line: 0, column: 10 });
  assert.equal(callees[0].calls[0].uri, other.toString()); assert.equal(callees[0].calls[0].range.start.line, 40);
  assert.deepEqual(callees[0].calls[0].callSites, { uri: file.toString(), ranges: [at(6, 2, 6, 8)] });
  const workspace = await call({ kind: 'workspace', query: 'greet' });
  assert.deepEqual(workspace, { symbols: [{ name: 'greet', kind: 'Function', uri: file.toString(), range: at(0, 9, 0, 14) }], total: 1, truncated: false });
  assert.equal((await call({ path: 'app.js', kind: 'implementation', line: 0, column: 10 }))[0].range.start.column, 9);
  await assert.rejects(adapter.call('vscode_symbols', { kind: 'workspace' }, new AbortController().signal), /needs a query/);
  await assert.rejects(adapter.call('vscode_symbols', { kind: 'hover' }, new AbortController().signal), /file path/);
});
test('language features report caps and empty results instead of hiding them', async t => {
  const { call, replies, file, item } = await symbols(t);
  const symbol = i => ({ name: `greet${i}`, kind: 11, location: { uri: file, range: r(i, 0, i, 5) } });
  replies['vscode.executeWorkspaceSymbolProvider'] = [];
  const empty = await call({ kind: 'workspace', query: 'missing' });
  assert.equal(empty.total, 0); assert.match(empty.note, /does not prove absence/);
  replies['vscode.executeWorkspaceSymbolProvider'] = Array.from({ length: 250 }, (_, i) => symbol(i));
  const many = await call({ kind: 'workspace', query: 'greet' });
  assert.equal(many.symbols.length, 200); assert.equal(many.total, 250); assert.equal(many.truncated, true); assert.match(many.note, /first 200.*not necessarily the true total/);
  const edits = [{ range: r(0, 0, 0, 0), newText: 'x'.repeat(2500) }, ...Array.from({ length: 119 }, (_, i) => ({ range: r(i, 0, i, 0), newText: ';' }))];
  replies['vscode.executeCodeActionProvider'] = [{ title: 'Big', kind: { value: 'quickfix' }, edit: { entries: () => [[file, edits]] } }, ...Array.from({ length: 59 }, (_, i) => ({ title: `Fix ${i}`, kind: { value: 'quickfix' } }))];
  const actions = await call({ path: 'app.js', kind: 'codeActions', line: 0, column: 0, resolveEdits: true });
  assert.equal(actions.actions.length, 50); assert.equal(actions.total, 60); assert.equal(actions.truncated, true);
  const big = actions.actions[0];
  assert.equal(big.edits.length, 100); assert.equal(big.editsTotal, 120); assert.equal(big.editsTruncated, true);
  assert.equal(big.edits[0].newText, 'x'.repeat(2000)); assert.equal(big.edits[0].newTextTruncated, true); assert.equal(big.edits[1].newTextTruncated, undefined);
  replies['vscode.prepareCallHierarchy'] = [item];
  replies['vscode.provideIncomingCalls'] = Array.from({ length: 250 }, (_, i) => ({ from: { ...item, name: `caller${i}` }, fromRanges: [r(i, 0, i, 5)] }));
  const [callers] = await call({ path: 'app.js', kind: 'callers', line: 0, column: 10 });
  assert.equal(callers.calls.length, 200); assert.equal(callers.total, 250); assert.equal(callers.truncated, true);
});
