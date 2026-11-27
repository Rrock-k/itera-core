'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildContextManifestText,
  createReportQueue,
  inlineFileFallbackText,
  mergeBatch,
  mergeBatchForGoogleAiMode,
  mergeBatchText,
  REPORT_QUEUE_KEY
} = require('../report-queue');

function memoryStorage() {
  const data = {};
  return {
    data,
    storageGet: async (keys) => {
      const out = {};
      for (const key of keys) out[key] = data[key];
      return out;
    },
    storageSet: async (value) => Object.assign(data, value)
  };
}

function queueWithClock() {
  const storage = memoryStorage();
  let ts = 1_000_000;
  const queue = createReportQueue({ ...storage, now: () => ts });
  return { queue, storage, tick: (ms) => { ts += ms; }, nowValue: () => ts };
}

test('enqueues FIFO, claims batch, delivers, and dedupes recently delivered', async () => {
  const { queue, tick } = queueWithClock();

  await queue.enqueue({ id: 'r1', kind: 'update_report', text: 'REPORT ONE' });
  tick(10);
  await queue.enqueue({ id: 'r2', kind: 'update_report', text: 'REPORT TWO' });

  const batch = await queue.claimBatch();
  assert.deepEqual(batch.items.map((item) => item.id), ['r1', 'r2']);
  assert.ok(batch.items.every((item) => item.status === 'sending'));

  await queue.markDelivered(['r1', 'r2']);
  const state = await queue.state();
  assert.equal(state.queued, 0);
  assert.equal(state.delivered, 2);

  const dup = await queue.enqueue({ id: 'r1', kind: 'update_report', text: 'REPORT ONE AGAIN' });
  assert.equal(dup.skipped, true);
  assert.equal(dup.reason, 'recently-delivered');

  tick(11 * 60 * 1000);
  const later = await queue.enqueue({ id: 'r1', kind: 'update_report', text: 'REPORT ONE AGAIN' });
  assert.equal(later.enqueued, true);
});

test('delivered reports stay in activity history instead of being pruned', async () => {
  const { queue, storage, tick } = queueWithClock();

  for (let index = 0; index < 150; index += 1) {
    await queue.enqueue({ id: `delivered-${index}`, kind: 'update_report', text: `REPORT ${index}` });
    tick(1);
  }

  const batch = await queue.claimBatch();
  await queue.markDelivered(batch.items.map((item) => item.id));
  tick(25 * 60 * 60 * 1000);
  await queue.enqueue({ id: 'fresh', kind: 'update_report', text: 'FRESH REPORT' });

  const items = storage.data[REPORT_QUEUE_KEY] || [];
  assert.equal(items.filter((item) => item.status === 'delivered').length, 150);
  assert.ok(items.some((item) => item.id === 'delivered-0' && item.text === 'REPORT 0'));
  assert.ok(items.some((item) => item.id === 'delivered-149' && item.text === 'REPORT 149'));
});

test('same-id queued report is refreshed in place, keeping FIFO position', async () => {
  const { queue, tick } = queueWithClock();

  await queue.enqueue({ id: 'a', text: 'A v1' });
  tick(5);
  await queue.enqueue({ id: 'b', text: 'B v1' });
  tick(5);
  const updated = await queue.enqueue({ id: 'a', text: 'A v2' });
  assert.equal(updated.updated, true);

  const batch = await queue.claimBatch();
  assert.deepEqual(batch.items.map((item) => item.id), ['a', 'b']);
  assert.equal(batch.items[0].text, 'A v2');
});

test('context manifest lists files with sizes and pull instructions', () => {
  const text = buildContextManifestText({
    requestId: '023-snapshot',
    files: [
      { path: 'js/EventBus.js', size: 2150 },
      { path: 'index.html', size: 1229 }
    ],
    totalChars: 120000
  });
  assert.ok(text.startsWith('ITERA_CONTEXT_MANIFEST_V1'));
  assert.ok(text.includes('requestId: 023-snapshot'));
  assert.ok(text.includes('- js/EventBus.js (2.1 KB)'));
  assert.ok(text.includes('- index.html (1.2 KB)'));
  assert.ok(text.includes('ITERA_CONTEXT_REQUEST_V1'));
  assert.ok(text.endsWith('END_ITERA_CONTEXT_MANIFEST'));
});

test('same-id refresh replaces files and confirm needles along with the text', async () => {
  const { queue, tick } = queueWithClock();

  await queue.enqueue({
    id: 'ctx',
    text: 'CTX v1',
    files: [{ fileName: 'snapshot-v1.zip', content: 'old' }],
    confirmNeedles: ['requestId: v1']
  });
  tick(5);
  const updated = await queue.enqueue({
    id: 'ctx',
    text: 'CTX v2',
    files: [{ fileName: 'snapshot-v2.zip', content: 'new' }],
    confirmNeedles: ['requestId: v2']
  });
  assert.equal(updated.updated, true);

  const batch = await queue.claimBatch();
  assert.equal(batch.items[0].text, 'CTX v2');
  assert.deepEqual(batch.items[0].files.map((file) => file.name), ['snapshot-v2.zip']);
  assert.equal(batch.items[0].files[0].content, 'new');
  assert.deepEqual(batch.items[0].confirmNeedles, ['requestId: v2']);
});

test('failed delivery returns items to queued and keeps them retryable', async () => {
  const { queue } = queueWithClock();

  await queue.enqueue({ id: 'x', text: 'X' });
  const batch = await queue.claimBatch();
  await queue.markFailed(batch.items.map((item) => item.id), 'composer busy');

  const state = await queue.state();
  assert.equal(state.queued, 1);
  assert.equal(state.items[0].lastError, 'composer busy');
  assert.equal(state.items[0].attempts, 1);

  const retry = await queue.claimBatch();
  assert.equal(retry.items.length, 1);
  assert.equal(retry.items[0].attempts, 2);
  assert.equal(retry.items[0].lastError, null);
});

test('recovers reports stuck in sending after a crash', async () => {
  const { queue, tick } = queueWithClock();

  await queue.enqueue({ id: 's', text: 'S' });
  await queue.claimBatch();

  const early = await queue.recoverStuckSending();
  assert.equal(early.recovered, 0);

  tick(4 * 60 * 1000);
  const late = await queue.recoverStuckSending();
  assert.equal(late.recovered, 1);
  const state = await queue.state();
  assert.equal(state.queued, 1);
});

test('recovers failed sending reports without waiting for crash timeout', async () => {
  const { queue, storage } = queueWithClock();

  await queue.enqueue({ id: 'failed-send', text: 'S' });
  const batch = await queue.claimBatch();
  await queue.markFailed(batch.items.map((item) => item.id), 'confirmation timeout');
  await queue.claimBatch();

  const stateBefore = await queue.state();
  assert.equal(stateBefore.sending, 1);

  storage.data[REPORT_QUEUE_KEY][0].lastError = 'legacy sending error';

  const recovered = await queue.recoverStuckSending();
  assert.equal(recovered.recovered, 1);

  const state = await queue.state();
  assert.equal(state.queued, 1);
  assert.match(state.items[0].lastError, /recovered-from-failed-sending/);
});

test('user notes are never deduped and lead the merged message', async () => {
  const { queue, tick } = queueWithClock();

  await queue.enqueue({ id: 'rep', kind: 'update_report', text: 'ITERA_UPDATE_REPORT_V1\nstatus: failed\nEND_ITERA_UPDATE_REPORT' });
  tick(3);
  await queue.enqueueUserNote('сначала почини тесты');
  tick(3);
  await queue.enqueueUserNote('сначала почини тесты');

  const batch = await queue.claimBatch();
  assert.equal(batch.items.length, 3);

  const merged = mergeBatchText(batch.items);
  assert.ok(merged.startsWith('ITERA_USER_NOTE_V1'));
  assert.ok(merged.includes('сначала почини тесты'));
  assert.ok(merged.indexOf('ITERA_USER_NOTE_V1') < merged.indexOf('ITERA_UPDATE_REPORT_V1'));
  assert.equal(merged.match(/сначала почини тесты/g).length, 2);
});

test('batch files are collected, deduped, and declared in the manifest', async () => {
  const { queue } = queueWithClock();

  await queue.enqueue({
    id: 'ctx',
    kind: 'context_report',
    text: 'ITERA_CONTEXT_ATTACHMENT_V1\nrequestId: ctx-1\nEND_ITERA_CONTEXT_ATTACHMENT',
    files: [{ name: 'ctx-1.txt', content: 'context body' }]
  });
  await queue.enqueue({
    id: 'snap',
    kind: 'context_report',
    text: 'snapshot report',
    files: [
      { name: 'snapshot.zip', contentBase64: 'UEsDBA==', mimeType: 'application/zip' },
      { name: 'ctx-1.txt', content: 'duplicate name, dropped' }
    ]
  });
  await queue.enqueueUserNote('внимание, сначала прочитай контекст');

  const batch = await queue.claimBatch();
  const merged = mergeBatch(batch.items);

  assert.equal(merged.files.length, 2);
  assert.deepEqual(merged.files.map((file) => file.name), ['ctx-1.txt', 'snapshot.zip']);
  assert.equal(merged.files[0].content, 'context body');
  assert.ok(merged.text.startsWith('ITERA_USER_NOTE_V1'));
  assert.ok(merged.text.includes('ITERA_BATCH_ATTACHMENTS_V1'));
  assert.ok(merged.text.includes('count: 2'));
  assert.ok(merged.text.includes('file2: snapshot.zip'));

  const inline = inlineFileFallbackText(merged.files);
  assert.ok(inline.includes('ITERA_INLINE_FILE_V1'));
  assert.ok(inline.includes('name: ctx-1.txt'));
  assert.ok(inline.includes('context body'));
  assert.ok(!inline.includes('snapshot.zip'), 'binary files without text content are not inlined');
});

test('google ai mode batch keeps composer text as markers and moves reports to pdf', () => {
  const merged = mergeBatchForGoogleAiMode([
    {
      id: 'terminal:1239-terminal-check-flat-route-edit-state',
      kind: 'terminal_report',
      text: [
        'ITERA_TERMINAL_REPORT_V1',
        'id: 1239-terminal-check-flat-route-edit-state',
        'status: ok',
        'END_ITERA_TERMINAL_REPORT'
      ].join('\n')
    },
    {
      id: 'user_note:1',
      kind: 'user_note',
      text: 'please keep going'
    },
    {
      id: 'edit-report|bad-edit-command-1d5e7455',
      kind: 'edit_report',
      text: [
        '```text',
        'ITERA_EDIT_REPORT_V1',
        'id: bad-edit-command-1d5e7455',
        'status: failed',
        'END_ITERA_EDIT_REPORT',
        '```'
      ].join('\n')
    }
  ]);

  assert.equal(merged.text, [
    'ITERA_TERMINAL_REPORT_V1 1239-terminal-check-flat-route-edit-state',
    'ITERA_USER_NOTE_V1',
    'ITERA_EDIT_REPORT_V1 bad-edit-command-1d5e7455'
  ].join('\n'));
  assert.equal(merged.googlePdfMode, true);
  assert.deepEqual(merged.confirmNeedles, merged.text.split('\n'));
  assert.equal(merged.files.length, 1);
  assert.match(merged.files[0].name, /^itera-report-batch-[a-f0-9]+\.pdf$/);
  assert.equal(merged.files[0].mimeType, 'application/pdf');
  assert.match(merged.files[0].contentBase64, /^JVBERi/);
});

test('google ai mode converts report attachments to pdf files only', () => {
  const merged = mergeBatchForGoogleAiMode([
    {
      id: 'context:project:ctx-1',
      kind: 'context_report',
      text: [
        'ITERA_CONTEXT_ATTACHMENT_V1',
        'requestId: ctx-1',
        'END_ITERA_CONTEXT_ATTACHMENT'
      ].join('\n'),
      files: [
        { name: 'context.txt', content: 'context body' },
        { name: 'snapshot.zip', contentBase64: 'UEsDBA==', mimeType: 'application/zip', size: 4 }
      ]
    }
  ]);

  assert.equal(merged.text, 'ITERA_CONTEXT_ATTACHMENT_V1 ctx-1');
  assert.equal(merged.files.length, 3);
  assert.ok(merged.files.every((file) => file.name.endsWith('.pdf')));
  assert.ok(merged.files.every((file) => file.mimeType === 'application/pdf'));
  assert.ok(merged.files.every((file) => file.contentBase64));
  assert.ok(merged.files.some((file) => file.name === 'context.pdf'));
  assert.ok(merged.files.some((file) => file.name === 'snapshot.pdf'));
});

test('google ai mode indexes queued agent, debug, and task snapshots with explicit markers', () => {
  const merged = mergeBatchForGoogleAiMode([
    {
      id: 'agent_start_prompt:itera:1700000000000',
      kind: 'agent_start_prompt',
      text: [
        'Прочитай инструкцию ниже',
        '',
        '# itera LLM instruction',
        'Example only:',
        'ITERA_CONTEXT_REQUEST_V1 NNN-short-purpose',
        'id: NNN-short-purpose',
        'END_ITERA_CONTEXT_REQUEST'
      ].join('\n')
    },
    {
      id: 'auto-next-task:abc123',
      kind: 'auto_next_task',
      text: 'Auto work:\nБлижайшие задачи:\n1. Fix queue'
    },
    {
      id: 'debug_state:1700000000001',
      kind: 'debug_state',
      text: [
        'ITERA_DEBUG_STATE_V1',
        'generatedAt: 2026-07-07T10:00:00.000Z',
        'END_ITERA_DEBUG_STATE'
      ].join('\n')
    },
    {
      id: 'task_queue_snapshot:1700000000002',
      kind: 'task_queue_snapshot',
      text: [
        'ITERA_TASK_QUEUE_SNAPSHOT_V1',
        'generatedAt: 2026-07-07T10:01:00.000Z',
        'END_ITERA_TASK_QUEUE_SNAPSHOT'
      ].join('\n')
    }
  ]);

  assert.equal(merged.text, [
    'ITERA_AGENT_START_PROMPT_V1 itera:1700000000000',
    'ITERA_AUTO_NEXT_TASK_V1 abc123',
    'ITERA_DEBUG_STATE_V1 2026-07-07T10:00:00.000Z',
    'ITERA_TASK_QUEUE_SNAPSHOT_V1 2026-07-07T10:01:00.000Z'
  ].join('\n'));
  assert.ok(merged.files.every((file) => file.mimeType === 'application/pdf'));
});

test('claimBatch with a session filter never mixes chat sessions', async () => {
  const { queue } = queueWithClock();

  await queue.enqueue({ id: 'a1', text: 'A1', sessionKey: 'chatgpt:chatgpt.com/c/aaa' });
  await queue.enqueue({ id: 'b1', text: 'B1', sessionKey: 'chatgpt:chatgpt.com/c/bbb' });
  await queue.enqueue({ id: 'a2', text: 'A2', sessionKey: 'chatgpt:chatgpt.com/c/aaa' });
  await queue.enqueueUserNote('заметка без сессии');

  const batchA = await queue.claimBatch({ sessionKey: 'chatgpt:chatgpt.com/c/aaa' });
  assert.deepEqual(batchA.items.map((item) => item.id), ['a1', 'a2']);

  const batchNull = await queue.claimBatch({ sessionKey: null });
  assert.equal(batchNull.items.length, 1);
  assert.equal(batchNull.items[0].kind, 'user_note');

  const batchB = await queue.claimBatch({ sessionKey: 'chatgpt:chatgpt.com/c/bbb' });
  assert.deepEqual(batchB.items.map((item) => item.id), ['b1']);

  const state = await queue.state();
  assert.equal(state.queued, 0);
  assert.equal(state.sending, 4);
});

test('concurrent enqueues do not lose writes', async () => {
  const storage = memoryStorage();
  const queue = createReportQueue(storage);
  await Promise.all(Array.from({ length: 20 }, (_, i) => queue.enqueue({ id: `c${i}`, text: `C${i}` })));
  const state = await queue.state();
  assert.equal(state.queued, 20);
  assert.equal((storage.data[REPORT_QUEUE_KEY] || []).length, 20);
});
