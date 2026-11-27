'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { EDIT_OP_FIELDS, EDIT_OP_TYPES, applyEditOperations } = require('../src/editor-tools');
const { ProjectRegistry } = require('../src/config');
const { WorkspaceRegistry } = require('../src/workspace-registry');
const { Store } = require('./test-store');
const { ChangeValidator } = require('../src/validator');
const { ChangeEngine } = require('../src/engine');
const { handleRequest } = require('../src/server');
const { sha256, writeJsonAtomic } = require('../src/util');

class MockResponse extends Writable {
  constructor() {
    super();
    this.headers = new Map();
    this.statusCode = null;
    this.body = '';
  }

  setHeader(name, value) {
    this.headers.set(String(name).toLowerCase(), value);
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  _write(chunk, encoding, callback) {
    this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    callback();
  }
}

function makeJsonRequest(method, pathname, body) {
  const request = new Readable({
    read() {
      if (body === undefined) this.push(null);
      else {
        this.push(JSON.stringify(body));
        this.push(null);
      }
    }
  });
  request.method = method;
  request.url = pathname;
  request.headers = {
    host: '127.0.0.1:17373',
    authorization: 'Bearer test',
    'content-type': 'application/json'
  };
  return request;
}

async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return { response, payload: JSON.parse(response.body) };
}

function createFakeRunnerClient(initialFiles = {}) {
  const files = new Map(Object.entries(initialFiles));
  const calls = [];
  return {
    files,
    calls,
    async fileRead(workspace, relativePath) {
      calls.push(['fileRead', workspace.id, relativePath]);
      if (!files.has(relativePath)) {
        return { exists: false, content: '', hash: null, bytes: 0, mode: null };
      }
      const content = files.get(relativePath);
      return {
        exists: true,
        content,
        hash: sha256(content),
        bytes: Buffer.byteLength(content, 'utf8'),
        mode: 0o644,
      };
    },
    async fileWrite(workspace, relativePath, content) {
      calls.push(['fileWrite', workspace.id, relativePath, content]);
      files.set(relativePath, content);
    },
    async fileDelete(workspace, relativePath) {
      calls.push(['fileDelete', workspace.id, relativePath]);
      files.delete(relativePath);
    },
  };
}

function createUnavailableRunnerClient(code = 'RUNNER_REQUEST_UNREACHABLE') {
  const calls = [];
  return {
    calls,
    async fileRead(workspace, relativePath) {
      calls.push(['fileRead', workspace.id, relativePath]);
      const error = new Error('runner unavailable');
      error.code = code;
      throw error;
    },
  };
}

async function makeDirectEditRuntime({ runnerClient, hostContent = 'host value must not be used\n' } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-direct-edit-'));
  const projectRoot = path.join(dir, 'project');
  const dataRoot = path.join(dir, 'data');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.writeFile(path.join(projectRoot, 'a.txt'), hostContent);

  const projectsPath = path.join(dir, 'projects.json');
  const workspacesPath = path.join(dir, 'workspaces.json');
  await writeJsonAtomic(projectsPath, {
    projects: [{ id: 'itera', root: projectRoot, allowed: ['**/*'], denied: [], validators: [], git: false }]
  });
  await writeJsonAtomic(workspacesPath, {
    protocolProject: 'itera',
    root: projectRoot,
    workspaces: [{
      id: 'itera-core',
      root: '.',
      allowed: ['**/*'],
      denied: [],
      validators: [],
      git: false,
      runner: {
        mode: 'container',
        container: { name: 'itera-project-itera-core', workdir: '/project' },
        http: { url: 'http://itera-project-itera-core:17374' }
      }
    }]
  });

  const registry = await new ProjectRegistry(projectsPath).load();
  const workspaceRegistry = await new WorkspaceRegistry(workspacesPath).load();
  const store = await new Store(dataRoot).init();
  const engine = new ChangeEngine({
    registry,
    workspaceRegistry,
    store,
    validator: new ChangeValidator(),
    runnerClient,
  });
  const binding = { providerId: 'chatgpt', sessionKey: 's1', workspaceId: 'itera-core' };
  const runtime = {
    registry,
    workspaceRegistry,
    store,
    engine,
    runnerClient,
    runtimeOrchestrator: {
      async afterApply() { return null; }
    },
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    sessionBindings: {
      list: () => [binding],
      resolve: ({ providerId, provider, sessionKey }) => ((providerId || provider) === 'chatgpt' && sessionKey === 's1' ? binding : null)
    }
  };

  return { runtime, projectRoot, dataRoot, runnerClient };
}

test('applyEditOperations replaces exact unique text', () => {
  const result = applyEditOperations('hello old world\n', [{ op: 'replace_text', old: 'old', new: 'new' }]);
  assert.equal(result.content, 'hello new world\n');
  assert.equal(result.changed, true);
  assert.equal(result.results[0].matchCount, 1);
});

test('applyEditOperations rejects ambiguous exact text by default', () => {
  assert.throws(
    () => applyEditOperations('x\nx\n', [{ op: 'replace_text', old: 'x', new: 'y' }]),
    /matched 2 times/
  );
});

// «matched 3 times» не говорит, какое из совпадений агент имел в виду. Номера
// строк — единственное, по чему он может сделать old уникальным.
test('exact-match failures carry the line numbers of the matches', () => {
  assert.throws(
    () => applyEditOperations('a\nneedle\nb\nneedle\nc\nneedle\n', [{ op: 'replace_text', old: 'needle', new: 'x' }]),
    (error) => {
      assert.equal(error.code, 'OLD_STRING_NOT_UNIQUE');
      assert.equal(error.details.matchCount, 3);
      assert.deepEqual(error.details.matchLines, [2, 4, 6]);
      assert.match(error.message, /set replaceAll: true/);
      assert.doesNotMatch(error.message, /replace_all/);
      return true;
    }
  );

  assert.throws(
    () => applyEditOperations('a\nanchor\nb\nanchor\n', [{ op: 'insert_after', anchor: 'anchor', text: 'x' }]),
    (error) => {
      assert.equal(error.code, 'ANCHOR_NOT_UNIQUE');
      assert.deepEqual(error.details.matchLines, [2, 4]);
      return true;
    }
  );

  // Совпадений нет — вместо номеров агент получает похожие строки с номерами.
  assert.throws(
    () => applyEditOperations('#!/usr/bin/env node\nconst value = 1;\n', [{ op: 'replace_text', old: 'const  value = 1;', new: 'x' }]),
    (error) => {
      assert.equal(error.code, 'OLD_STRING_NOT_FOUND');
      assert.deepEqual(error.details.matchLines, []);
      assert.deepEqual(error.details.nearby, [{ line: 2, text: 'const value = 1;' }]);
      return true;
    }
  );
});

test('applyEditOperations inserts after a unique anchor', () => {
  const result = applyEditOperations('a\nb\n', [{ op: 'insert_after', anchor: 'a\n', text: 'inserted\n' }]);
  assert.equal(result.content, 'a\ninserted\nb\n');
});

// Формат edit-ops ровно один. Алиасы (type, old_string, find, replace…) когда-то
// принимал исполнитель, но не принимал валидатор на границе команды, и агент
// получал взаимоисключающие требования от двух парсеров одного формата.
test('edit ops accept exactly one field spelling', () => {
  const aliases = [
    { type: 'replace_text', old_string: 'a', new_string: 'b' },
    { op: 'replace_text', old_string: 'a', new_string: 'b' },
    { op: 'replace_text', find: 'a', replace: 'b' },
    { op: 'replace_text', oldString: 'a', newString: 'b' },
    { op: 'str_replace', old: 'a', new: 'b' },
    { op: 'insert', anchor: 'a', text: 'b' }
  ];
  for (const raw of aliases) {
    assert.throws(
      () => applyEditOperations('a\n', [raw]),
      (error) => {
        assert.ok(['EDIT_UNSUPPORTED_OP', 'EDIT_BAD_TEXT_FIELD'].includes(error.code), JSON.stringify(raw));
        return true;
      },
      JSON.stringify(raw)
    );
  }

  assert.equal(applyEditOperations('a\n', [{ op: 'replace_text', old: 'a', new: 'b' }]).content, 'b\n');
  assert.equal(applyEditOperations('a\na\n', [{ op: 'delete_text', old: 'a\n', replaceAll: true }]).content, '');
  assert.equal(applyEditOperations('a\n', [{ op: 'insert_before', anchor: 'a', text: 'z' }]).content, 'za\n');
});

// Раньше неопознанный op молча проваливался в ветку insert_*, и агент видел
// «Supported fields: op, anchor, text» — список полей от угаданной операции.
test('an unknown or missing op names the operations, not fields of a guessed branch', () => {
  for (const raw of [{}, { op: '' }, { op: 'rewrite', old: 'a', new: 'b' }]) {
    assert.throws(
      () => applyEditOperations('a\n', [raw]),
      (error) => {
        assert.equal(error.code, 'EDIT_UNSUPPORTED_OP');
        assert.equal(error.message, 'payload.ops[0].op must be one of: replace_text, delete_text, insert_before, insert_after.');
        assert.doesNotMatch(error.message, /Supported fields/);
        return true;
      },
      JSON.stringify(raw)
    );
  }
});

test('the executor and the command validator share one field list per op type', () => {
  assert.deepEqual(Object.keys(EDIT_OP_FIELDS).sort(), [...EDIT_OP_TYPES].sort());
  assert.deepEqual(EDIT_OP_FIELDS.replace_text, ['op', 'old', 'new', 'replaceAll']);
  assert.deepEqual(EDIT_OP_FIELDS.delete_text, ['op', 'old', 'replaceAll']);
  assert.deepEqual(EDIT_OP_FIELDS.insert_before, ['op', 'anchor', 'text']);
  assert.deepEqual(EDIT_OP_FIELDS.insert_after, ['op', 'anchor', 'text']);
});

test('POST /api/editor/edit reads and writes workspace files through the runner', async () => {
  const runnerClient = createFakeRunnerClient({ 'a.txt': 'old value\n' });
  const { runtime, projectRoot, dataRoot } = await makeDirectEditRuntime({ runnerClient });

  const result = await json(runtime, makeJsonRequest('POST', '/api/editor/edit', {
    id: '126-direct-edit-api-test',
    project: 'itera',
    workspaceId: 'itera-core',
    providerId: 'chatgpt',
    sessionKey: 's1',
    path: 'a.txt',
    summary: 'direct edit test',
    ops: [{ op: 'replace_text', old: 'old value', new: 'new value' }]
  }));

  assert.equal(result.response.statusCode, 201);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.mode, 'direct-edit');
  assert.equal(result.payload.applied, true);
  assert.equal(result.payload.change.status, 'applied');
  assert.equal(runnerClient.files.get('a.txt'), 'new value\n');
  assert.equal(await fs.readFile(path.join(projectRoot, 'a.txt'), 'utf8'), 'host value must not be used\n');
  assert.ok(result.payload.change.backupId);
  assert.equal(await fs.readFile(path.join(dataRoot, 'backups', result.payload.change.backupId, 'files', 'a.txt'), 'utf8'), 'old value\n');
  assert.deepEqual(runnerClient.calls, [
    ['fileRead', 'itera-core', 'a.txt'],
    ['fileRead', 'itera-core', 'a.txt'],
    ['fileRead', 'itera-core', 'a.txt'],
    ['fileWrite', 'itera-core', 'a.txt', 'new value\n'],
  ]);
});

test('POST /api/editor/edit fails closed when the runner is unavailable', async () => {
  const runnerClient = createUnavailableRunnerClient();
  const { runtime, projectRoot } = await makeDirectEditRuntime({
    runnerClient,
    hostContent: 'old value\n',
  });

  await assert.rejects(
    () => json(runtime, makeJsonRequest('POST', '/api/editor/edit', {
      id: '127-direct-edit-runner-required',
      project: 'itera',
      workspaceId: 'itera-core',
      providerId: 'chatgpt',
      sessionKey: 's1',
      path: 'a.txt',
      summary: 'direct edit runner required',
      ops: [{ op: 'replace_text', old: 'old value', new: 'new value' }]
    })),
    (error) => error.code === 'RUNNER_REQUEST_UNREACHABLE'
  );

  assert.equal(await fs.readFile(path.join(projectRoot, 'a.txt'), 'utf8'), 'old value\n');
  assert.deepEqual(runnerClient.calls, [
    ['fileRead', 'itera-core', 'a.txt'],
  ]);
});
