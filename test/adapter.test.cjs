'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdapter, BUILTINS } = require('../extension/src/adapter.cjs');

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
// Debug fakes: a workspace in a real directory (reached via a symlink too), VS Code's
// breakpoint API and DAP sessions answering customRequest from canned replies.
async function debugFixture(t) {
  const fs = require('node:fs/promises'); const os = require('node:os'); const path = require('node:path');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vs-control-debug-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'real'); const alias = path.join(root, 'alias');
  await fs.mkdir(dir); await fs.symlink(dir, alias);
  await fs.writeFile(path.join(dir, 'app.js'), 'let total = 6;\n');
  const listeners = {}; const breakpoints = []; let next = 0;
  const uri = fsPath => ({ scheme: 'file', fsPath, toString: () => `file://${fsPath}` });
  const Position = class { constructor(line, character) { Object.assign(this, { line, character }); } };
  const Location = class { constructor(u, position) { this.uri = u; this.range = { start: position }; } };
  const { adapter, vscode } = fixture({
    workspace: { isTrusted: true, workspaceFolders: [{ uri: uri(dir) }], getConfiguration: () => ({ get: (key, fallback) => fallback }) },
    Uri: { file: uri }, Position, Location,
    SourceBreakpoint: class { constructor(location, enabled, condition) { Object.assign(this, { id: `b${++next}`, location, enabled, condition }); } },
    debug: {
      activeDebugSession: undefined, get breakpoints() { return [...breakpoints]; },
      addBreakpoints: async list => { breakpoints.push(...list); },
      removeBreakpoints: async list => list.forEach(b => breakpoints.splice(breakpoints.indexOf(b), 1)),
      onDidStartDebugSession: fn => { listeners.start = fn; return { dispose() {} }; },
      onDidTerminateDebugSession: fn => { listeners.end = fn; return { dispose() {} }; }
    }
  });
  const call = async (tool, args) => JSON.parse((await adapter.call(tool, args, new AbortController().signal)).content[0].text);
  const rejects = (tool, args, pattern) => assert.rejects(adapter.call(tool, args, new AbortController().signal), pattern);
  const session = (id, replies, extra = {}) => {
    const requests = [];
    return { id, name: `Launch ${id}`, type: 'node', ...extra, requests, customRequest: async (command, body) => { requests.push([command, body]); return typeof replies[command] === 'function' ? replies[command](body) : replies[command]; } };
  };
  return { adapter, vscode, call, rejects, session, listeners, breakpoints, dir, alias, path, uri, Position, Location };
}
test('vscode_debug keeps its definition from main; new debug tools carry their own permission hints', async () => {
  assert.deepEqual(BUILTINS.find(d => d.name === 'vscode_debug'), {
    name: 'vscode_debug', description: 'List named launch configurations and current debug session; start a configured session or stop the active session. Start returning true means started, not successful program execution.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'start', 'stop'] }, name: { type: 'string' }, folder: { type: 'string' } }, required: ['action'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  });
  const hints = name => BUILTINS.find(d => d.name === name).annotations;
  assert.deepEqual(hints('vscode_debug_inspect'), { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  for (const name of ['vscode_breakpoints', 'vscode_debug_evaluate']) assert.deepEqual(hints(name), { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  const { adapter } = fixture();
  await assert.rejects(adapter.call('vscode_debug', { action: 'evaluate' }, new AbortController().signal), /Unsupported arguments.action/);
  await assert.rejects(adapter.call('vscode_debug', { action: 'list', expression: '1' }, new AbortController().signal), /Unknown arguments.expression/);
});
test('breakpoints: set marks bridge ownership and never duplicates; remove needs an id or a path and line', async t => {
  const f = await debugFixture(t);
  const file = f.path.join(f.dir, 'app.js');
  assert.deepEqual(await f.call('vscode_breakpoints', { action: 'set', path: 'app.js', line: 0, condition: 'total > 1' }),
    { id: 'b1', enabled: true, condition: 'total > 1', kind: 'source', uri: `file://${file}`, line: 0, column: 0, createdByBridge: true, note: 'Requested position; binding is not verified.' });
  const again = await f.call('vscode_breakpoints', { action: 'set', path: file, line: 0, condition: 'total > 5' });
  assert.deepEqual([again.id, again.condition, again.existing, again.note], ['b1', 'total > 1', true, 'A breakpoint already exists at this position; it was not changed.']);
  assert.equal(f.breakpoints.length, 1);
  // A user's breakpoint set through the symlinked folder path is the same position.
  f.breakpoints.push({ id: 'user', enabled: true, location: new f.Location(f.uri(f.path.join(f.alias, 'app.js')), new f.Position(3, 0)) },
    { id: 'fn', enabled: true, functionName: 'run' }, { id: 'data', enabled: true, label: 'total', dataId: 'd1' });
  const existing = await f.call('vscode_breakpoints', { action: 'set', path: 'app.js', line: 3 });
  assert.deepEqual([existing.id, existing.existing, existing.createdByBridge], ['user', true, false]);
  assert.equal(f.breakpoints.length, 4);
  assert.deepEqual((await f.call('vscode_debug_inspect', { action: 'breakpoints' })).breakpoints.map(b => [b.id, b.kind, b.createdByBridge, b.functionName || b.label]),
    [['b1', 'source', true, undefined], ['user', 'source', false, undefined], ['fn', 'function', false, 'run'], ['data', 'data', false, 'total']]);
  await f.rejects('vscode_breakpoints', { action: 'set', path: 'app.js' }, /set needs a path and a zero-based line/);
  await f.rejects('vscode_breakpoints', { action: 'set', path: '/etc/hosts', line: 0 }, /inside an open workspace/);
  await f.rejects('vscode_breakpoints', { action: 'remove' }, /remove needs an id, or a path and a zero-based line/);
  await f.rejects('vscode_breakpoints', { action: 'remove', path: 'app.js' }, /remove needs an id, or a path and a zero-based line/);
  await f.rejects('vscode_breakpoints', { action: 'remove', id: 'missing' }, /Unknown breakpoint id/);
  assert.equal(f.breakpoints.length, 4);
  assert.deepEqual((await f.call('vscode_breakpoints', { action: 'remove', id: 'b1' })).removed.map(b => [b.id, b.createdByBridge]), [['b1', true]]);
  assert.deepEqual((await f.call('vscode_breakpoints', { action: 'remove', path: 'app.js', line: 3 })).removed.map(b => [b.id, b.createdByBridge]), [['user', false]]);
  assert.deepEqual(f.breakpoints.map(b => b.id), ['fn', 'data']);
});
test('debug inspection and evaluate use DAP on the active or a pinned session, zero-based', async t => {
  const f = await debugFixture(t);
  const file = f.path.join(f.dir, 'app.js');
  await f.rejects('vscode_debug_inspect', { action: 'stack' }, /No active debug session/);
  await f.rejects('vscode_debug_evaluate', { expression: '1' }, /No active debug session/);
  const a = f.session('a', {
    threads: { threads: [{ id: 1, name: 'main' }] },
    stackTrace: { totalFrames: 3, stackFrames: [
      { id: 7, name: 'run', source: { path: file, name: 'app.js' }, line: 2, column: 3 },
      { id: 8, name: '--- await ---', line: 0, column: 0, presentationHint: 'label' },
      { id: 9, name: 'listOnTimeout', source: { name: 'node:internal/timers', sourceReference: 4 }, line: 5, column: 1 }] },
    scopes: { scopes: [{ name: 'Local', variablesReference: 11, expensive: true }, { name: 'Global', variablesReference: 12, expensive: true }] },
    variables: { variables: [{ name: 'total', value: '6', type: 'number', variablesReference: 0 }] },
    evaluate: { result: '12', type: 'number', variablesReference: 0 }
  });
  f.listeners.start(a); f.vscode.debug.activeDebugSession = a;
  const stack = await f.call('vscode_debug_inspect', { action: 'stack' });
  assert.deepEqual(stack.session, { id: 'a', name: 'Launch a', type: 'node' });
  assert.deepEqual(stack.sessions.map(s => s.id), ['a']);
  assert.deepEqual([stack.total, stack.truncated, stack.threads[0].totalFrames, stack.threads[0].truncated], [1, false, 3, false]);
  assert.deepEqual(stack.threads[0].frames, [
    { id: 7, name: 'run', path: file, source: 'app.js', line: 1, column: 2 },
    { id: 8, name: '--- await ---', line: null, column: null, presentationHint: 'label' },
    { id: 9, name: 'listOnTimeout', source: 'node:internal/timers', line: 4, column: 0 }]);
  const scopes = await f.call('vscode_debug_inspect', { action: 'variables', frameId: 7 });
  assert.deepEqual(scopes.scopes.map(s => [s.name, s.expensive, s.variables?.[0].value, s.total]), [['Local', true, '6', 1], ['Global', true, undefined, undefined]]);
  assert.deepEqual([scopes.total, scopes.truncated], [2, false]);
  assert.deepEqual(await f.call('vscode_debug_inspect', { action: 'variables', variablesReference: 11 }),
    { session: stack.session, variables: [{ name: 'total', value: '6', type: 'number', variablesReference: 0 }], total: 1, truncated: false });
  await f.rejects('vscode_debug_inspect', { action: 'variables' }, /frameId/);
  assert.equal((await f.call('vscode_debug_evaluate', { expression: 'total * 2', frameId: 7 })).result, '12');
  assert.deepEqual(a.requests.at(-1), ['evaluate', { expression: 'total * 2', frameId: 7, context: 'repl' }]);
  // A child session that is not focused in the UI is reachable only through its sessionId.
  const b = f.session('b', { threads: { threads: [] }, evaluate: { result: '"child"', type: 'string' } }, { parentSession: a });
  f.listeners.start(b);
  const before = a.requests.length;
  const pinned = await f.call('vscode_debug_inspect', { action: 'stack', sessionId: 'b' });
  assert.deepEqual(pinned.session, { id: 'b', name: 'Launch b', type: 'node', parentId: 'a' });
  assert.deepEqual(pinned.threads, []);
  assert.match(pinned.note, /No threads in this session.*sessionId of a child session/);
  assert.deepEqual(pinned.sessions.map(s => [s.id, s.parentId]), [['a', undefined], ['b', 'a']]);
  assert.equal((await f.call('vscode_debug_evaluate', { expression: 'name', sessionId: 'b' })).session.id, 'b');
  assert.deepEqual([a.requests.length, b.requests.map(r => r[0])], [before, ['threads', 'evaluate']]);
  await f.rejects('vscode_debug_inspect', { action: 'stack', sessionId: 'nope' }, /Unknown or ended debug session/);
  f.listeners.end(b);
  await f.rejects('vscode_debug_evaluate', { expression: '1', sessionId: 'b' }, /Unknown or ended debug session/);
  // The active session may predate the bridge's listeners.
  f.vscode.debug.activeDebugSession = f.session('early', { threads: { threads: [] } });
  assert.equal((await f.call('vscode_debug_inspect', { action: 'stack', sessionId: 'early' })).session.id, 'early');
});
test('debug inspection reports total and truncated for threads, frames, scopes and variables', async t => {
  const f = await debugFixture(t);
  const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const frames = many(20, index => ({ id: index, name: `f${index}`, line: 1, column: 1 }));
  f.vscode.debug.activeDebugSession = f.session('t', {
    threads: { threads: many(25, index => ({ id: index + 1, name: `t${index + 1}` })) },
    stackTrace: ({ threadId }) => {
      if (threadId === 2) throw new Error('Thread is not paused');
      return threadId === 1 ? { totalFrames: 30, stackFrames: frames } : threadId === 3 ? { totalFrames: 2, stackFrames: frames.slice(0, 2) } : { stackFrames: frames };
    },
    scopes: { scopes: many(12, index => ({ name: `s${index}`, variablesReference: index + 1, expensive: true })) },
    variables: { variables: many(250, index => ({ name: `v${index}`, value: String(index), variablesReference: 0 })) }
  });
  const stack = await f.call('vscode_debug_inspect', { action: 'stack' });
  assert.deepEqual([stack.threads.length, stack.total, stack.truncated], [20, 25, true]);
  assert.deepEqual(stack.threads.slice(0, 4).map(thread => [thread.totalFrames, thread.truncated, thread.frames?.length, thread.paused]),
    [[30, true, 20, undefined], [undefined, undefined, undefined, false], [2, false, 2, undefined], [undefined, true, 20, undefined]]);
  assert.equal(stack.threads[1].note, 'Thread is not paused');
  const scopes = await f.call('vscode_debug_inspect', { action: 'variables', frameId: 0 });
  assert.deepEqual([scopes.scopes.length, scopes.total, scopes.truncated], [10, 12, true]);
  assert.deepEqual([scopes.scopes[0].variables.length, scopes.scopes[0].total, scopes.scopes[0].truncated, scopes.scopes[1].variables], [200, 250, true, undefined]);
  const variables = await f.call('vscode_debug_inspect', { action: 'variables', variablesReference: 1 });
  assert.deepEqual([variables.variables.length, variables.total, variables.truncated], [200, 250, true]);
});
