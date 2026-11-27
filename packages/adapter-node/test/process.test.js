import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { PORT_SPECS } from '@itera/core';
import { createNodeProcessPort } from '../src/index.js';

const NODE = process.execPath;
const proc = createNodeProcessPort({ root: os.tmpdir() });

test('ProcessPort реализует все методы контракта', () => {
  for (const method of PORT_SPECS.process) {
    assert.equal(typeof proc[method], 'function', `process.${method}`);
  }
});

test('exec возвращает stdout и код выхода', async () => {
  const ok = await proc.exec(NODE, ['-e', 'process.stdout.write("hi")']);
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, 'hi');
  assert.equal(ok.timedOut, false);

  const bad = await proc.exec(NODE, ['-e', 'process.exit(3)']);
  assert.equal(bad.code, 3);
});

test('exec прокидывает stdin', async () => {
  const res = await proc.exec(
    NODE,
    ['-e', 'process.stdin.on("data",d=>process.stdout.write("got:"+d))'],
    { stdin: 'ping' }
  );
  assert.match(res.stdout, /got:ping/);
});

test('exec помечает таймаут', async () => {
  const res = await proc.exec(NODE, ['-e', 'setTimeout(()=>{}, 10000)'], { timeoutMs: 200 });
  assert.equal(res.timedOut, true);
  assert.equal(res.code, -1);
});

test('terminal стримит вывод и сообщает о выходе', async () => {
  const handle = await proc.terminal(NODE, ['-e', 'process.stdout.write("a");process.stdout.write("b")']);
  assert.equal(typeof handle.pid, 'number');
  const chunks = [];
  handle.onData((chunk) => chunks.push(chunk));
  const code = await new Promise((resolve) => handle.onExit(({ code }) => resolve(code)));
  assert.equal(code, 0);
  assert.equal(chunks.join(''), 'ab');
});
