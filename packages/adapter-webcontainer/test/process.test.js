import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebContainerProcessPort } from '../src/index.js';
import { mockContainer, streamFromChunks, writableSink } from './helpers.js';

test('exec собирает WebContainer output и код выхода', async () => {
  const calls = [];
  const container = mockContainer({
    spawn(command, args, opts) {
      calls.push({ command, args, opts });
      return {
        output: streamFromChunks(['hello ', 'world\n']),
        input: writableSink(),
        exit: Promise.resolve(0),
        kill() {}
      };
    }
  });
  const process = createWebContainerProcessPort({ container });
  const result = await process.exec('node', ['script.js'], { cwd: 'app', env: { PORT: 5173 } });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'hello world\n');
  assert.equal(result.stderr, '');
  assert.equal(result.timedOut, false);
  assert.equal(calls[0].opts.cwd, '/app');
  assert.equal(calls[0].opts.env.PORT, '5173');
});

test('terminal подписывает output/onExit и пишет stdin', async () => {
  let written = '';
  const container = mockContainer({
    spawn() {
      return {
        output: streamFromChunks(['ready\n']),
        input: writableSink((chunk) => {
          written += chunk;
        }),
        exit: Promise.resolve(7),
        kill() {}
      };
    }
  });
  const process = createWebContainerProcessPort({ container });
  const terminal = await process.terminal('npm', ['run', 'dev']);
  let output = '';
  terminal.onData((chunk) => {
    output += chunk;
  });
  const exit = await new Promise((resolve) => terminal.onExit(resolve));
  terminal.write('q\n');

  assert.equal(output, 'ready\n');
  assert.equal(exit.code, 7);
  assert.equal(written, 'q\n');
});
