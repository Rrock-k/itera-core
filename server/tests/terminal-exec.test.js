'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { handleRequest } = require('../src/server');

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.body = '';
  }

  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = value;
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  _write(chunk, _encoding, callback) {
    this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    callback();
  }
}

function makeRequest(method, pathname, body) {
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

function makeRuntime() {
  const events = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-terminal-exec-'));
  const binding = { providerId: 'chatgpt', sessionKey: 'chat-1', workspaceId: 'itera-core' };

  return {
    auth: {
      assertAuthorized() {},
      isAuthorized() { return true; },
      isPaired: true
    },
    workspaceRegistry: {
      get: (workspaceId) => ({
        id: workspaceId,
        workspaceId,
        runner: {
          mode: 'container',
          http: { url: 'http://runner.test' }
        }
      })
    },
    runnerClient: {
      async startTerminalJob(_workspace, request = {}) {
        assert.equal(request.requestId, 'terminal-exec-audit');
        assert.equal(request.command, 'node');
        assert.deepEqual(request.args, ['-e', 'console.log("ok")']);
        assert.equal(request.cwd, 'server');
        assert.equal(request.stdin, 'input');
        assert.equal(request.timeoutMs, 5000);
        return {
          created: true,
          reused: false,
          job: {
            requestId: request.requestId,
            executionId: 'terminal-test-execution',
            state: 'completed',
            command: request.command,
            args: request.args,
            cwd: request.cwd,
            timeoutMs: request.timeoutMs,
            result: { code: 0, timedOut: false }
          }
        };
      },
      async terminalJobStatus(_workspace, executionId) {
        assert.equal(executionId, 'terminal-test-execution');
        return {
          requestId: 'terminal-exec-audit',
          executionId,
          state: 'completed',
          command: 'node',
          args: ['-e', 'console.log("ok")'],
          cwd: 'server',
          timeoutMs: 5000,
          result: {
            code: 0,
            timedOut: false,
            stdoutPreview: 'ok',
            stderrPreview: '',
            stdoutChars: 3,
            stderrChars: 0,
            stdoutBytes: 3,
            stderrBytes: 0,
            stdoutTruncated: false,
            stderrTruncated: false
          }
        };
      },
      async terminalJobOutput(_workspace, executionId, stream) {
        assert.equal(executionId, 'terminal-test-execution');
        return stream === 'stdout' ? 'ok\n' : '';
      }
    },
    sessionBindings: {
      resolve: ({ provider, providerId, sessionKey }) => {
        const key = `${provider || providerId}:${sessionKey}`;
        return key === 'chatgpt:chat-1' ? binding : null;
      }
    },
    store: {
      dataDir,
      async emit(type, payload) {
        const event = { id: events.length + 1, type, payload, workspaceId: payload?.workspaceId || null, at: new Date().toISOString() };
        events.push(event);
        return event;
      }
    },
    events
  };
}

async function json(runtime, request) {
  const response = new MockResponse();
  await handleRequest(runtime, request, response);
  return { response, payload: JSON.parse(response.body) };
}

test('terminal exec returns and audits only bounded runner metadata', async () => {
  const runtime = makeRuntime();
  const result = await json(runtime, makeRequest('POST', '/api/terminal/exec', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    requestId: 'terminal-exec-audit',
    command: 'node',
    args: ['-e', 'console.log("ok")'],
    cwd: 'server',
    stdin: 'input',
    timeoutMs: 5000
  }));

  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.workspaceId, 'itera-core');
  assert.equal(result.payload.command, 'node');
  assert.deepEqual(result.payload.args, ['-e', 'console.log("ok")']);
  assert.equal(result.payload.success, true);
  assert.equal(result.payload.executionId, 'terminal-test-execution');
  assert.equal(result.payload.result.stdoutPreview, 'ok');
  assert.equal(result.payload.result.stdoutChars, 3);
  assert.equal(result.payload.result.stdoutTruncated, false);
  assert.equal(result.payload.result.stdout, undefined);
  assert.equal(result.payload.outputAttachment, undefined);

  assert.deepEqual(runtime.events.map((event) => event.type), ['terminal.exec.started', 'terminal.exec.finished']);
  const [started, finished] = runtime.events;
  assert.equal(started.payload.workspaceId, 'itera-core');
  assert.equal(started.payload.command, 'node');
  assert.deepEqual(started.payload.args, ['-e', 'console.log("ok")']);
  assert.equal(started.payload.cwd, 'server');
  assert.equal(started.payload.stdin, 'input');
  assert.equal(started.payload.timeoutMs, 5000);
  assert.equal(started.payload.session.providerId, 'chatgpt');
  assert.equal(finished.payload.startedEventId, started.id);
  assert.equal(finished.payload.success, true);
  assert.equal(finished.payload.executionId, 'terminal-test-execution');
  assert.equal(finished.payload.result.stdoutPreview, 'ok');
  assert.equal(finished.payload.result.stderrPreview, '');
  assert.equal(finished.payload.result.stdoutChars, 3);
  assert.equal(finished.payload.result.stderrChars, 0);
  assert.equal(finished.payload.result.stdout, undefined);
  assert.equal(finished.payload.result.stderr, undefined);
  assert.equal(finished.payload.result.code, 0);
  assert.equal(finished.payload.outputAttachment, undefined);
});

test('terminal exec rejects a shell command line before runner dispatch', async () => {
  const runtime = makeRuntime();
  let dispatchCount = 0;
  runtime.runnerClient.startTerminalJob = async () => {
    dispatchCount += 1;
    throw new Error('runner must not receive an invalid command');
  };

  await assert.rejects(
    () => json(runtime, makeRequest('POST', '/api/terminal/exec', {
      providerId: 'chatgpt',
      sessionKey: 'chat-1',
      requestId: 'terminal-shell-line-rejected',
      command: 'pwd && node --version && npm --version',
      timeoutMs: 5000
    })),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'RUNNER_TERMINAL_COMMAND_INVALID');
      assert.match(error.message, /command "\/bin\/sh" with args/);
      return true;
    }
  );
  assert.equal(dispatchCount, 0);
});

test('terminal exec returns and audits a bounded head-tail summary without duplicating huge output', async () => {
  const runtime = makeRuntime();
  const hugeStdout = `HEAD-${'A'.repeat(69980)}-TAIL`;
  runtime.runnerClient.startTerminalJob = async (_workspace, request = {}) => ({
    created: true,
    reused: false,
    job: {
      requestId: request.requestId,
      executionId: 'terminal-huge-output-execution',
      state: 'completed',
      command: request.command,
      args: request.args,
      timeoutMs: request.timeoutMs,
      result: { code: 0, timedOut: false }
    }
  });
  const hugeStdoutPreview = `HEAD-${'A'.repeat(900)}\n[... ${hugeStdout.length - 1400} chars omitted; request terminal_output by executionId ...]\n${'A'.repeat(495)}-TAIL`;
  runtime.runnerClient.terminalJobStatus = async (_workspace, executionId) => ({
    requestId: 'terminal-exec-huge-output',
    executionId,
    state: 'completed',
    command: 'node',
    args: ['-e', 'console.log("ok")'],
    timeoutMs: 5000,
    result: {
      code: 0,
      timedOut: false,
      stdoutPreview: hugeStdoutPreview,
      stderrPreview: '',
      stdoutChars: hugeStdout.length,
      stderrChars: 0,
      stdoutBytes: Buffer.byteLength(hugeStdout),
      stderrBytes: 0,
      stdoutTruncated: true,
      stderrTruncated: false
    }
  });
  runtime.runnerClient.terminalJobOutput = async (_workspace, executionId, stream) => {
    assert.equal(executionId, 'terminal-huge-output-execution');
    return stream === 'stdout' ? hugeStdout : '';
  };

  const result = await json(runtime, makeRequest('POST', '/api/terminal/exec', {
    providerId: 'chatgpt',
    sessionKey: 'chat-1',
    requestId: 'terminal-exec-huge-output',
    command: 'node',
    args: ['-e', 'console.log("ok")'],
    timeoutMs: 5000
  }));

  assert.equal(result.response.statusCode, 200);
  assert.equal(result.payload.executionId, 'terminal-huge-output-execution');
  assert.equal(result.payload.result.stdoutTruncated, true);
  assert.equal(result.payload.result.stdoutChars, hugeStdout.length);
  assert.equal(result.payload.result.stdout, undefined);
  assert.match(result.payload.result.stdoutPreview, /HEAD-/);
  assert.match(result.payload.result.stdoutPreview, /-TAIL/);
  assert.match(result.payload.result.stdoutPreview, /chars omitted; request terminal_output by executionId/);
  assert.ok(result.payload.result.stdoutPreview.length < hugeStdout.length);
  assert.equal(result.payload.outputAttachment, undefined);
  assert.equal(fs.existsSync(path.join(runtime.store.dataDir, 'attachments', 'terminal')), false);

  const finished = runtime.events.find((event) => event.type === 'terminal.exec.finished');
  assert.equal(finished.payload.result.stdoutTruncated, true);
  assert.equal(finished.payload.result.stdoutChars, hugeStdout.length);
  assert.equal(finished.payload.result.stdout, undefined);
  assert.match(finished.payload.result.stdoutPreview, /HEAD-/);
  assert.match(finished.payload.result.stdoutPreview, /-TAIL/);
  assert.equal(finished.payload.outputAttachment, undefined);
  assert.equal(JSON.stringify(finished).includes(hugeStdout), false);
});
