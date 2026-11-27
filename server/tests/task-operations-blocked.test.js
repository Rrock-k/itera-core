'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyTaskOperations } = require('../src/task-operations');

test('tasks support blocking and reopening without archiving', () => {
  const now = '2026-07-24T14:20:00.000Z';
  const blocked = applyTaskOperations({
    tasks: [{ id: 'IT-001', title: 'Wait for user', status: 'doing', origin: 'agent' }],
    ops: [{ op: 'block', id: 'IT-001' }],
    now
  });

  assert.equal(blocked.failedCount, 0);
  assert.equal(blocked.tasks[0].status, 'blocked');
  assert.equal(blocked.tasks[0].archivedAt, null);

  const reopened = applyTaskOperations({
    tasks: blocked.tasks,
    ops: [{ op: 'reopen', id: 'IT-001' }],
    now: '2026-07-24T14:21:00.000Z'
  });

  assert.equal(reopened.failedCount, 0);
  assert.equal(reopened.tasks[0].status, 'todo');
  assert.equal(reopened.tasks[0].archivedAt, null);
});


test('starting a task makes it the only current task in the queue', () => {
  const result = applyTaskOperations({
    tasks: [
      { id: 'IT-001', title: 'Previous current', status: 'doing', origin: 'agent' },
      { id: 'IT-002', title: 'Take this task', status: 'todo', origin: 'agent' },
      { id: 'IT-003', title: 'Later task', status: 'todo', origin: 'user' }
    ],
    ops: [{ op: 'start', id: 'IT-002' }],
    now: '2026-08-04T15:00:00.000Z'
  });

  assert.equal(result.failedCount, 0);
  assert.equal(result.tasks.find((task) => task.id === 'IT-001').status, 'todo');
  assert.equal(result.tasks.find((task) => task.id === 'IT-002').status, 'doing');
  assert.equal(result.tasks.filter((task) => task.status === 'doing').length, 1);
});
