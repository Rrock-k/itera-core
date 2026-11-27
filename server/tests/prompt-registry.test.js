'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceRegistry } = require('../src/workspace-registry');
const {
  OPERATION_KIND,
  createWebContainerOperationBroker
} = require('../src/webcontainer-operation-broker');
const { writeJsonAtomic } = require('../src/util');
const {
  COMMANDS,
  COMMAND_IDS,
  PACKS,
  BLOCKS,
  buildFileTree,
  buildPackContext,
  errorExplainText,
  nextCommandIdFromChanges,
  projectReminderText,
  projectStateFromRecords,
  promptMapModel,
  renderPack,
  workspaceCapabilities
} = require('../src/prompt-registry');

async function tempRegistry({ withFiles = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-prompts-'));
  const root = path.join(dir, 'project');
  const workspaceRoot = path.join(root, 'workspaces/demo');
  await fs.mkdir(workspaceRoot, { recursive: true });
  if (withFiles) {
    await fs.writeFile(path.join(workspaceRoot, 'game.js'), 'let x = 1;\n');
    await fs.mkdir(path.join(workspaceRoot, 'docs'), { recursive: true });
    await fs.writeFile(path.join(workspaceRoot, 'docs', 'notes.md'), '# notes\n');
    await fs.mkdir(path.join(workspaceRoot, 'node_modules', 'x'), { recursive: true });
  }
  const configPath = path.join(dir, 'workspaces.json');
  await writeJsonAtomic(configPath, {
    protocolProject: 'itera',
    root,
    workspaces: [
      {
        id: 'demo',
        name: 'Demo',
        root: 'workspaces/demo',
        allowed: ['**/*'],
        denied: ['node_modules/**', '*.png'],
        git: { enabled: true, commitPrefix: 'demo' }
      }
    ]
  });
  return new WorkspaceRegistry(configPath).load();
}

function treeRunnerClient(tree, calls = []) {
  return {
    async fileList(workspace, opts) {
      calls.push({ workspace, opts });
      return tree;
    }
  };
}

function fixtureTree() {
  return {
    text: ['docs/', 'game.js'].join('\n'),
    entries: [
      { path: 'docs', type: 'dir' },
      { path: 'docs/notes.md', type: 'file' },
      { path: 'game.js', type: 'file' }
    ],
    empty: false,
    unavailable: false,
    truncated: false,
    depth: 2
  };
}

function memoryOperationStore() {
  const kinds = new Map();

  function key(workspaceId, kind) {
    return `${workspaceId}:${kind}`;
  }

  function records(workspaceId, kind) {
    const value = kinds.get(key(workspaceId, kind));
    return value ? [...value.values()] : [];
  }

  return {
    records,
    async listChanges() {
      return [];
    },
    async listRecords(workspaceId, kind) {
      return records(workspaceId, kind);
    },
    async patchRecords(workspaceId, kind, patch = {}) {
      const mapKey = key(workspaceId, kind);
      const current = kinds.get(mapKey) || new Map();
      for (const id of patch.removeIds || []) current.delete(id);
      for (const item of patch.upsert || []) current.set(item.id, { ...item });
      kinds.set(mapKey, current);
      return [...current.values()];
    },
    async claimRecord(workspaceId, kind, id, options = {}) {
      const mapKey = key(workspaceId, kind);
      const current = kinds.get(mapKey) || new Map();
      const existing = current.get(id);
      if (!existing || existing[options.expectedField] !== options.expectedValue) return null;
      const next = { ...existing, ...options.record, id, workspaceId, kind };
      current.set(id, next);
      kinds.set(mapKey, current);
      return next;
    }
  };
}

async function waitForOperationCount(store, workspaceId, count, limit = 100) {
  for (let attempt = 0; attempt < limit; attempt += 1) {
    const operations = store.records(workspaceId, OPERATION_KIND);
    if (operations.length >= count) return operations;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Expected ${count} WebContainer operations.`);
}

test('boot pack renders tree, next id, and inert command templates within budget', async () => {
  const workspaceRegistry = await tempRegistry();
  const calls = [];
  const runnerClient = treeRunnerClient(fixtureTree(), calls);
  const store = {
    listChanges: async () => [{ payloadId: '041-fix-things' }, { payloadId: '007-old' }, { payloadId: 'no-prefix' }]
  };
  const ctx = await buildPackContext({ workspaceRegistry, store, workspaceId: 'demo', runnerClient });
  const boot = renderPack('boot', ctx);

  assert.equal(boot.workspaceId, 'demo');
  assert.equal(boot.overBudget, false);
  assert.match(boot.text, /проекта «demo»/);
  assert.match(boot.text, /server-side project\/workspace «demo»/);
  assert.match(boot.text, /Следующий свободный id команды: 042/);
  assert.match(boot.text, /game\.js/);
  assert.match(boot.text, /docs\//);
  assert.doesNotMatch(boot.text, /node_modules/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].workspace.id, 'demo');
  assert.deepEqual(calls[0].opts.denied, ['node_modules/**', '*.png']);
  // Примеры обязаны быть шаблонами: только NNN-ids и placeholder-пути.
  assert.doesNotMatch(boot.text, /^id: \d/m);
  assert.match(boot.text, /"id": "NNN-edit-short-purpose"/);
  assert.doesNotMatch(boot.text, /"project":/);
  assert.doesNotMatch(boot.text, /project: itera/);
  assert.match(boot.text, /Порядок полей: id, kind, action, payload/);
  assert.match(boot.text, /payload\.command — один executable token/);
  assert.match(boot.text, /command: "\/bin\/sh", args: \["-lc", "\.\.\."\]/);
  assert.match(boot.text, /relative\/path\.ext/);
  assert.match(boot.text, /ITERA_V2_COMMAND/);
  assert.match(boot.text, /Протокол-команды помещай только в финальный ответ/);
  assert.match(boot.text, /extension сканирует только финальное сообщение assistant/);
  assert.match(boot.text, /Команда в reasoning, analysis, черновике, commentary или промежуточном сообщении невидима для Gate/);
  assert.match(boot.text, /несколько независимых top-level команд/);
  assert.match(boot.text, /сразу ответить в Thread и запустить terminal\/exec/);
  assert.match(boot.text, /context\/attach/);
  assert.match(boot.text, /Полные задачи текущей очереди: context\/request с payload\.include: \["task_queue"\]/);
  assert.match(boot.text, /Ответ содержит полный userNotes/);
  assert.match(boot.text, /не ищи tasks\/read или tasks\/list/);
  assert.match(boot.text, /workspace-relative пути в payload\.paths/);
  assert.match(boot.text, /исходные файлы настоящими вложениями без преобразования/);
  assert.match(boot.text, /Каждая команда — внутри отдельного fenced-блока/);
  assert.doesNotMatch(boot.text, /Вся команда — внутри ОДНОГО fenced-блока/);
  assert.doesNotMatch(boot.text, /ITERA_CONTEXT_REQUEST_V1/);
  assert.doesNotMatch(boot.text, /ITERA_EDIT_V1/);
  assert.doesNotMatch(boot.text, /ITERA_UPDATE_V1/);
  assert.doesNotMatch(boot.text, /ITERA_TASKS_UPDATE_V1/);
  assert.doesNotMatch(boot.text, /ITERA_TERMINAL_V1/);
});

test('unavailable runner tree is reported as unavailable, not as an empty project', async () => {
  const workspaceRegistry = await tempRegistry();
  const workspace = workspaceRegistry.get('demo');
  await fs.rm(workspace.root, { recursive: true, force: true });
  const runnerClient = treeRunnerClient({
    text: '',
    entries: [],
    empty: false,
    unavailable: true,
    depth: 2
  });
  const tree = await buildFileTree(workspace, { runnerClient });
  assert.equal(tree.unavailable, true);
  assert.equal(tree.empty, false);

  const ctx = await buildPackContext({ workspaceRegistry, store: null, workspaceId: 'demo', runnerClient });
  const boot = renderPack('boot', ctx);
  assert.match(boot.text, /недоступна/);
  assert.doesNotMatch(boot.text, /проект новый/);
});

test('empty WebContainer tree is rendered from Gate snapshot without host filesystem or browser fallback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-prompts-webcontainer-'));
  await fs.writeFile(path.join(dir, 'host-only.txt'), 'must not appear in browser tree\n');
  const workspace = {
    id: 'browser',
    label: 'Browser',
    root: dir,
    denied: [],
    maxFileBytes: 1024 * 1024,
    git: { enabled: false, commitPrefix: 'browser' },
    runner: { mode: 'webcontainer' }
  };
  const workspaceRegistry = {
    get(id) {
      assert.equal(id, 'browser');
      return workspace;
    }
  };
  const store = memoryOperationStore();

  const ctx = await buildPackContext({ workspaceRegistry, store, workspaceId: 'browser' });
  const boot = renderPack('boot', ctx);

  assert.equal(ctx.tree.empty, true);
  assert.equal(ctx.tree.unavailable, false);
  assert.match(boot.text, /пусто — проект новый/);
  assert.doesNotMatch(boot.text, /недоступна/);
  assert.doesNotMatch(boot.text, /host-only\.txt/);
  assert.deepEqual(store.records('browser', OPERATION_KIND), []);
});

test('pack context survives unreachable runner while building start prompt', async () => {
  const workspaceRegistry = await tempRegistry();
  const error = new Error('Runner request failed: fetch failed.');
  error.code = 'RUNNER_REQUEST_UNREACHABLE';
  error.status = 502;
  const runnerClient = {
    async fileList() {
      throw error;
    }
  };

  const ctx = await buildPackContext({ workspaceRegistry, store: null, workspaceId: 'demo', runnerClient });
  const boot = renderPack('boot', ctx);

  assert.equal(ctx.tree.unavailable, true);
  assert.equal(ctx.tree.empty, false);
  assert.equal(ctx.tree.errorCode, 'RUNNER_REQUEST_UNREACHABLE');
  assert.match(boot.text, /недоступна/);
  assert.doesNotMatch(boot.text, /проект новый/);
});

test('pack context requires a runner client instead of falling back to host files', async () => {
  const workspaceRegistry = await tempRegistry();
  await assert.rejects(
    () => buildPackContext({ workspaceRegistry, store: null, workspaceId: 'demo' }),
    (error) => error.code === 'RUNNER_CLIENT_MISSING'
  );
});

test('next command id falls back to 001 and unknown pack fails loudly', async () => {
  assert.equal(nextCommandIdFromChanges([]), 1);
  const workspaceRegistry = await tempRegistry();
  const ctx = await buildPackContext({
    workspaceRegistry,
    store: null,
    workspaceId: 'demo',
    runnerClient: treeRunnerClient(fixtureTree())
  });
  assert.match(renderPack('boot', ctx).text, /001/);
  assert.throws(() => renderPack('state', ctx), /Unknown prompt pack: state/);
  assert.throws(() => renderPack('nope', ctx), /Unknown prompt pack: nope/);
});

test('browser tool prompt is local, separate from Gate V2 commands, and present in both main packs', () => {
  const block = BLOCKS.find((item) => item.id === 'browser_tool');
  assert.ok(block);
  const text = block.render({});
  assert.match(text, /локально в extension-next/);
  assert.match(text, /не проходит через Gate command ingest/);
  assert.match(text, /open, observe, click, type, screenshot/);
  assert.match(text, /screenshot дополнительно прикрепляет PNG/);
  assert.match(text, /ITERA_BROWSER_COMMAND/);
  assert.match(text, /END_ITERA_BROWSER_COMMAND/);
  assert.match(text, /ITERA_BROWSER_RESULT_V1/);
  assert.ok(PACKS.find((pack) => pack.id === 'boot')?.blocks.includes('browser_tool'));
  assert.ok(PACKS.find((pack) => pack.id === 'reference')?.blocks.includes('browser_tool'));
});

test('prompt distinguishes absent, local, and Arena-owned preview without inventing local setup', () => {
  const environment = BLOCKS.find((item) => item.id === 'environment');
  const referenceDetails = BLOCKS.find((item) => item.id === 'reference_details');
  assert.ok(environment);
  assert.ok(referenceDetails);

  const absent = workspaceCapabilities({
    id: 'absent',
    runner: { mode: 'container', app: { enabled: false } }
  });
  assert.equal(absent.previewState, 'none');
  const absentEnvironment = environment.render({ workspaceId: 'absent', capabilities: absent });
  assert.match(absentEnvironment, /запускаемого preview нет — не выдумывай его/);
  assert.match(absentEnvironment, /создай \.itera\/preview\.json и \.itera\/preview\.sh/);
  assert.match(
    referenceDetails.render({ contractVersion: 'test', capabilities: absent }),
    /Preview-контракт \(если проекту нужен живой сервер\): \.itera\/preview\.json/
  );

  const local = workspaceCapabilities({
    id: 'local',
    runner: { mode: 'container', app: { enabled: true } }
  });
  assert.equal(local.previewState, 'local');
  const localEnvironment = environment.render({ workspaceId: 'local', capabilities: local });
  assert.match(localEnvironment, /настроено запускаемое preview-приложение \(\.itera\/preview\.json\)/);
  assert.doesNotMatch(localEnvironment, /живое preview принадлежит Арене/);
  assert.match(localEnvironment, /edit\/apply или update\/apply/);
  assert.match(
    referenceDetails.render({ contractVersion: 'test', capabilities: local }),
    /Preview-контракт \(если проекту нужен живой сервер\): \.itera\/preview\.json/
  );
  assert.match(
    referenceDetails.render({ contractVersion: 'test', capabilities: local }),
    /все runtime-артефакты проекта/
  );
  assert.match(
    referenceDetails.render({ contractVersion: 'test', capabilities: local }),
    /live preview URL/
  );

  const arena = workspaceCapabilities({
    id: 'arena',
    runner: {
      mode: 'container',
      app: { enabled: false },
      preview: {
        owner: 'arena',
        previewUrl: 'https://preview.example.test/'
      }
    }
  });
  assert.equal(arena.previewState, 'arena');
  assert.equal(arena.previewUrl, 'https://preview.example.test/');
  const arenaEnvironment = environment.render({ workspaceId: 'arena', capabilities: arena });
  assert.match(arenaEnvironment, /живое preview принадлежит Арене/);
  assert.match(arenaEnvironment, /URL: https:\/\/preview\.example\.test\//);
  assert.match(arenaEnvironment, /локальный app запускать нельзя/);
  assert.match(arenaEnvironment, /preview обновляется автоматически после применения изменений/);
  assert.doesNotMatch(arenaEnvironment, /создай \.itera\/preview\.json/);

  const arenaReference = referenceDetails.render({ contractVersion: 'test', capabilities: arena });
  assert.match(arenaReference, /Делегированное preview: живое preview принадлежит Арене/);
  assert.match(arenaReference, /https:\/\/preview\.example\.test\//);
  assert.match(arenaReference, /обновление происходит автоматически после apply/);
  assert.doesNotMatch(arenaReference, /Preview-контракт \(если проекту нужен живой сервер\)/);
  assert.doesNotMatch(arenaReference, /создай \.itera\/preview\.json/);
});

test('prompt map model exposes every pack with rendered blocks and runtime slots', async () => {
  const workspaceRegistry = await tempRegistry();
  const ctx = await buildPackContext({
    workspaceRegistry,
    store: null,
    workspaceId: 'demo',
    runnerClient: treeRunnerClient(fixtureTree())
  });
  ctx.errorCommand = 'edit';
  ctx.errorReason = 'old-текст не найден';
  const model = promptMapModel(ctx);

  assert.equal(model.packs.length, PACKS.length);
  const boot = model.packs.find((pack) => pack.pack === 'boot');
  const slot = boot.blocks.find((block) => block.providedBy === 'extension');
  assert.ok(slot, 'boot pack declares an extension runtime slot');
  assert.equal(slot.text, null);
  assert.ok(slot.slotHint);
  const error = model.packs.find((pack) => pack.pack === 'error');
  assert.match(error.text, /old-текст не найден/);
  assert.match(error.text, /ITERA_V2_COMMAND/);
  assert.doesNotMatch(error.text, /ITERA_EDIT_V1/);
  assert.equal(model.commands.some((command) => command.id === 'delivery'), false);

  const threads = model.commands.find((command) => command.id === 'threads');
  assert.ok(threads, 'prompt map exposes the Threads command');
  assert.match(threads.purpose, /threads\/reply/);
  assert.match(threads.example, /"kind": "threads"/);
  assert.match(threads.example, /"action": "reply"/);
  assert.doesNotMatch(threads.example, /"project":/);

  const context = model.commands.find((command) => command.id === 'context');
  assert.ok(context, 'prompt map exposes the context command');
  assert.match(context.example, /"action": "request"/);
  assert.match(context.example, /"paths": \[/);
  assert.match(context.example, /path\/to\/file\.ext/);

  const terminal = model.commands.find((command) => command.id === 'terminal');
  assert.ok(terminal, 'prompt map exposes the terminal command');
  assert.match(terminal.example, /"command": "\/bin\/sh"/);
  assert.match(terminal.example, /"args": \[/);
  assert.match(terminal.example, /"-lc"/);
  assert.match(terminal.example, /pwd && node --version/);

  assert.match(boot.text, /threads\/reply/);
  const reference = model.packs.find((pack) => pack.pack === 'reference');
  assert.match(reference.text, /ITERA_THREAD_MESSAGE_V1 содержит полную историю, threadId и messageId; такой запрос приоритетен/);
  assert.match(reference.text, /payload\.threadId \+ payload\.replyToMessageId \+ payload\.text/);
  assert.match(reference.text, /payload\.command — один executable token/);
  assert.match(reference.text, /context\/attach: передай workspace-relative пути в payload\.paths/);
  assert.match(reference.text, /payload\.include: task_queue \| project_state \| agent_instruction \| environment \| file_tree/);
  assert.doesNotMatch(reference.text, /payload\.include: agent_instruction \| environment \| file_tree \| snapshot/);
  assert.match(reference.text, /command: "\/bin\/sh", args: \["-lc", "\.\.\."\]/);
  assert.match(reference.text, /ideas\/update ops: create, update, delete, move, message, reply, mark_seen/);
  assert.match(reference.text, /Reply requires op: reply \+ id Idea \+ replyToMessageId target user message \+ text/);
  assert.match(reference.text, /Ответ закрывает только этот target/);
  assert.match(reference.text, /messageId не используется как target или id agent reply/);
  assert.match(reference.text, /Ответь только на указанный user message/);
  assert.match(reference.text, /не закрывай другие сообщения/);
  assert.match(reference.text, /не пиши полный ответ вне reply-команды/);
  assert.match(reference.text, /После неё в том же ответе допустимы другие независимые команды/);
  assert.match(reference.text, /Протокол-команды помещай только в финальный ответ/);
  assert.match(reference.text, /несколько независимых top-level команд/);
  assert.match(reference.text, /ровно один ожидающий user turn/);
});

test('project state keeps one server-owned instruction and renders pending Idea messages', () => {
  const state = projectStateFromRecords({
    projectContext: [
      { id: 'other-context', instruction: 'Ignore this record.' },
      { id: 'project-context', instruction: 'Keep the architecture minimal.', updatedAt: '2026-07-12T20:00:00.000Z' }
    ],
    ideas: [
      {
        id: 'idea-pending',
        title: 'Delivery direction',
        messages: [{ id: 'message-pending', role: 'user', text: 'Which delivery path should be used?' }]
      },
      {
        id: 'idea-answered',
        title: 'Answered idea',
        messages: [
          { id: 'message-old', role: 'user', text: 'Old message?' },
          { id: 'reply-new', role: 'agent', text: 'Already answered.' }
        ]
      }
    ],
    tasks: [
      { id: 'task-doing', title: 'Current work', status: 'doing', origin: 'agent' },
      { id: 'task-background', title: 'Background validation', status: 'todo', origin: 'user' },
      { id: 'task-blocked', title: 'Waiting for user', status: 'blocked', origin: 'agent' },
      { id: 'task-done', title: 'Finished work', status: 'done', origin: 'agent' }
    ]
  });

  assert.equal(state.schema, 'itera.project-state.v2');
  assert.equal(state.instruction, 'Keep the architecture minimal.');
  assert.equal(state.updatedAt, '2026-07-12T20:00:00.000Z');
  assert.deepEqual(state.pendingIdeaMessages, [{
    ideaId: 'idea-pending',
    messageId: 'message-pending',
    title: 'Delivery direction',
    message: 'Which delivery path should be used?'
  }]);
  assert.deepEqual(state.currentTasks, [{
    id: 'task-doing',
    title: 'Current work',
    status: 'doing',
    origin: 'agent'
  }]);
  assert.deepEqual(state.backgroundTasks, [{
    id: 'task-background',
    title: 'Background validation',
    status: 'todo',
    origin: 'user'
  }]);

  const full = projectReminderText(state);
  assert.match(full, /^ITERA_PROJECT_REMINDER_V1/m);
  assert.match(full, /Keep the architecture minimal\./);
  assert.match(full, /Новые сообщения Ideas/);
  assert.match(full, /На каждый ответь отдельной ideas\/update командой/);
  assert.match(full, /idea-pending \/ message-pending — Delivery direction: Which delivery path should be used\?/);
  assert.match(full, /op: reply · id: idea-pending · replyToMessageId: message-pending/);
  assert.match(full, /Текущие задачи:/);
  assert.match(full, /task-doing — Current work/);
  assert.match(full, /Следующие задачи по очереди:/);
  assert.match(full, /task-background — Background validation/);
  assert.doesNotMatch(full, /title — краткое имя/);
  assert.doesNotMatch(full, /task-blocked|Waiting for user/);
  assert.match(full, /Команды Gate в процессе: нет\./);
  assert.match(full, /Последняя обработанная Gate-команда: нет\./);
  assert.match(full, /extension сканирует только финальное сообщение assistant/);
  assert.doesNotMatch(full, /переведи её через tasks\/update с op: block/);
  assert.match(full, /END_ITERA_PROJECT_REMINDER$/);

  const compact = projectReminderText(state, {
    includeInstruction: false,
    includeBackgroundTasks: false,
    lastProcessedCommand: { id: '5199-example', status: 'done' },
    activeCommands: [
      { id: '5200-running', status: 'running' },
      { id: '5201-queued', status: 'queued' }
    ],
    showBlockHint: true
  });
  assert.doesNotMatch(compact, /Keep the architecture minimal\./);
  assert.doesNotMatch(compact, /Следующие задачи по очереди:/);
  assert.match(compact, /Текущие задачи:/);
  assert.match(compact, /task-doing — Current work/);
  assert.match(compact, /idea-pending \/ message-pending — Delivery direction: Which delivery path should be used\?/);
  assert.match(compact, /replyToMessageId: message-pending/);
  assert.match(compact, /Команды Gate в процессе:/);
  assert.match(compact, /- 5200-running · running/);
  assert.match(compact, /- 5201-queued · queued/);
  assert.match(compact, /Последняя обработанная Gate-команда: 5199-example · done/);
  assert.match(compact, /переведи её через tasks\/update с op: block в blocked/);
  assert.match(compact, /Для продолжения используй op: start/);
});

test('project reminder exposes bounded userNotes previews for current and background tasks', () => {
  const longNotes = `Подался на вакансию https://example.com/role. ${'Дополнительный контекст для агента. '.repeat(20)}`;
  const state = projectStateFromRecords({
    tasks: [
      {
        id: 'task-doing-notes',
        title: 'Продолжить текущую работу',
        status: 'doing',
        userNotes: 'Сначала проверь существующий механизм.'
      },
      {
        id: 'task-background-notes',
        title: 'Обновить систему по заявке',
        status: 'todo',
        userNotes: longNotes
      }
    ]
  });

  assert.equal(state.currentTasks[0].userNotes, 'Сначала проверь существующий механизм.');
  assert.match(state.backgroundTasks[0].userNotes, /^Подался на вакансию https:\/\/example\.com\/role\./);
  assert.match(state.backgroundTasks[0].userNotes, /\[userNotes продолжаются — сначала context\/request с include: task_queue\]$/);

  const reminder = projectReminderText(state);
  assert.match(reminder, /title — краткое имя, а userNotes — пользовательское задание, требования и ожидаемый результат/);
  assert.match(reminder, /Выполняй задачу по userNotes, не по догадкам из title/);
  assert.match(reminder, /task-doing-notes — Продолжить текущую работу/);
  assert.match(reminder, /  userNotes: Сначала проверь существующий механизм\./);
  assert.match(reminder, /task-background-notes — Обновить систему по заявке/);
  assert.match(reminder, /https:\/\/example\.com\/role/);
  assert.match(reminder, /\[userNotes продолжаются — сначала context\/request с include: task_queue\]/);
  assert.equal(reminder.includes(longNotes), false);
});

test('project reminder expands the first next task notes when no task is current', () => {
  const userNotes = `USER-BEGIN\n\n${'u'.repeat(4300)}USER-END`;
  const agentNotes = `AGENT-BEGIN\n\n${'a'.repeat(4300)}AGENT-END`;
  const state = projectStateFromRecords({
    tasks: [
      {
        id: 'task-next-expanded',
        title: 'Следующая задача',
        status: 'todo',
        userNotes,
        agentNotes
      },
      {
        id: 'task-next-compact',
        title: 'Более поздняя задача',
        status: 'todo',
        userNotes: `SECOND-BEGIN ${'s'.repeat(600)}`,
        agentNotes: 'Не показывать в компактном reminder.'
      }
    ]
  });

  assert.match(state.backgroundTasks[0].userNotes, /^USER-BEGIN\n\n/);
  assert.match(state.backgroundTasks[0].userNotes, /\[userNotes продолжаются — сначала context\/request с include: task_queue\]$/);
  assert.match(state.backgroundTasks[0].agentNotes, /^AGENT-BEGIN\n\n/);
  assert.match(state.backgroundTasks[0].agentNotes, /\[agentNotes продолжаются — сначала context\/request с include: task_queue\]$/);
  assert.equal(state.backgroundTasks[1].agentNotes, undefined);
  assert.match(state.backgroundTasks[1].userNotes, /\[userNotes продолжаются — сначала context\/request с include: task_queue\]$/);

  const reminder = projectReminderText(state);
  assert.match(reminder, /userNotes: USER-BEGIN/);
  assert.match(reminder, /agentNotes: AGENT-BEGIN/);
  assert.doesNotMatch(reminder, /USER-END|AGENT-END|Не показывать в компактном reminder/);
});

test('project reminder asks the agent to start the next task only when no task is current', () => {
  const withoutCurrent = projectReminderText(projectStateFromRecords({
    tasks: [{ id: 'task-next', title: 'Next', status: 'todo' }]
  }));
  assert.match(withoutCurrent, /Перед работой отметь задачу начатой: tasks\/update с op: start\./);
  assert.match(withoutCurrent, /Следующие задачи по очереди:/);

  const withCurrent = projectReminderText(projectStateFromRecords({
    tasks: [
      { id: 'task-current', title: 'Current', status: 'doing' },
      { id: 'task-next', title: 'Next', status: 'todo' }
    ]
  }));
  assert.doesNotMatch(withCurrent, /Перед работой отметь задачу начатой/);
});

test('project reminder keeps next task notes compact while a current task exists', () => {
  const state = projectStateFromRecords({
    tasks: [
      { id: 'task-current', title: 'Current', status: 'doing' },
      {
        id: 'task-next',
        title: 'Next',
        status: 'todo',
        userNotes: 'x'.repeat(1000),
        agentNotes: 'Не должно попасть в reminder.'
      }
    ]
  });

  assert.match(state.backgroundTasks[0].userNotes, /\[userNotes продолжаются — сначала context\/request с include: task_queue\]$/);
  assert.equal(state.backgroundTasks[0].agentNotes, undefined);
  assert.doesNotMatch(projectReminderText(state), /Не должно попасть в reminder/);
});

test('project state keeps a later Idea message pending after an addressed reply to an earlier message', () => {
  const state = projectStateFromRecords({
    ideas: [{
      id: 'idea-race',
      title: 'Race condition',
      messages: [
        { id: 'message-a', role: 'user', text: 'First question' },
        { id: 'message-b', role: 'user', text: 'Second question' },
        { id: 'reply-a', role: 'agent', replyToMessageId: 'message-a', text: 'First answer' }
      ]
    }]
  });

  assert.deepEqual(state.pendingIdeaMessages, [{
    ideaId: 'idea-race',
    messageId: 'message-b',
    title: 'Race condition',
    message: 'Second question'
  }]);

  const reminder = projectReminderText(state);
  assert.doesNotMatch(reminder, /replyToMessageId: message-a/);
  assert.match(reminder, /idea-race \/ message-b — Race condition: Second question/);
  assert.match(reminder, /op: reply · id: idea-race · replyToMessageId: message-b/);
});

test('error pack does not show command template for validation failures', async () => {
  const workspaceRegistry = await tempRegistry();
  const ctx = await buildPackContext({
    workspaceRegistry,
    store: null,
    workspaceId: 'demo',
    runnerClient: treeRunnerClient(fixtureTree())
  });

  ctx.errorCommand = 'update';
  ctx.errorReason = 'Cannot apply because validation has failing checks: JavaScript syntax error in server/src/prompt-registry.js: Unterminated string constant (59:8)';

  const error = renderPack('error', ctx);

  assert.match(error.text, /validation has failing checks/);
  assert.match(error.text, /не ошибка формы протокол-команды/);
  assert.match(error.text, /Протокол-команды помещай только в финальный ответ/);
  assert.match(error.text, /невидима для Gate и не будет выполнена/);
  assert.doesNotMatch(error.text, /Правильный шаблон/);
  assert.doesNotMatch(error.text, /ITERA_UPDATE_V1/);
});
// Пакет error существовал давно, но расширение просит только pack=boot —
// разбор ошибки не доходил до агента ни разу. Теперь его встраивает в свои
// failure-отчёты Gate, и текст берётся из этого же блока, а не дублируется.
test('errorExplainText renders the same error block the pack does', async () => {
  const workspaceRegistry = await tempRegistry();
  const ctx = await buildPackContext({
    workspaceRegistry,
    store: null,
    workspaceId: 'demo',
    runnerClient: treeRunnerClient(fixtureTree())
  });
  ctx.errorCommand = 'edit';
  ctx.errorReason = 'old was not found in the current file.';

  assert.equal(
    errorExplainText({ errorCommand: 'edit', errorReason: 'old was not found in the current file.' }),
    renderPack('error', ctx).text
  );
});

test('errorExplainText without a known command still states the delivery contract', () => {
  const text = errorExplainText({ errorReason: 'Could not parse command JSON.' });

  assert.match(text, /Команда не применена: Could not parse command JSON\./);
  assert.match(text, /Протокол-команды помещай только в финальный ответ/);
  assert.match(text, /Отправь исправленную команду с НОВЫМ id\./);
  assert.doesNotMatch(text, /Правильный шаблон/);
});

// TRIGGERS описывают фактическую доставку. Утверждение «Расширение вместе с
// отчётом об ошибке» было ложным: расширение этот пакет никогда не запрашивало.
test('the error trigger and pack name Gate as the actual deliverer', () => {
  const { PACKS: packs, TRIGGERS } = require('../src/prompt-registry');
  const trigger = TRIGGERS.find((item) => item.id === 'error-report');
  const pack = packs.find((item) => item.id === 'error');

  assert.match(trigger.deliveredBy, /Gate/);
  assert.doesNotMatch(trigger.deliveredBy, /Расширение/);
  assert.match(pack.deliveredBy, /Gate/);
  assert.doesNotMatch(pack.deliveredBy, /Расширение вместе с отчётом/);
});

// PATH_NOT_ALLOWED — крупный кластер отказов, а границы путей агент узнавал
// только методом проб. Список allowed приходит из конфига воркспейса, поэтому
// и в boot, и в ошибке движка он один и тот же.
test('boot and environment carry the workspace allowlist from config', async () => {
  const workspaceRegistry = await tempRegistry();
  const runnerClient = treeRunnerClient(fixtureTree());
  const ctx = await buildPackContext({
    workspaceRegistry,
    store: null,
    workspaceId: 'demo',
    runnerClient
  });

  const workspace = workspaceRegistry.get('demo');
  assert.ok(workspace.allowed.length, 'the fixture workspace declares an allowlist');
  assert.deepEqual(ctx.capabilities.allowedPaths, workspace.allowed);

  const expected = `- allowed paths: ${workspace.allowed.join(', ')}`;
  for (const packId of ['boot', 'environment', 'reference']) {
    assert.ok(renderPack(packId, ctx).text.includes(expected), packId);
  }
  assert.equal(renderPack('boot', ctx).overBudget, false);
});

// Агент забывает про команды, которых не видит: за период аудита 1524 вызова
// terminal/exec против 3 snapshot — snapshot просто выпал из памяти. Меню
// печатается в каждом reminder и рендерится из того же списка команд, что и
// пакет COMMANDS с prompt-map, чтобы второй список не мог разойтись.
test('every project reminder menus the commands from the one command list', () => {
  const withTasks = projectReminderText(
    { currentTasks: [{ id: 'T-1', title: 'Ship it', status: 'doing' }], backgroundTasks: [] },
    { id: 'reminder-with-tasks' }
  );
  const withoutTasks = projectReminderText(
    { currentTasks: [], backgroundTasks: [] },
    { id: 'reminder-without-tasks' }
  );

  for (const reminder of [withTasks, withoutTasks]) {
    assert.match(reminder, /^ITERA_PROJECT_REMINDER_V1$/m);
    assert.match(reminder, /END_ITERA_PROJECT_REMINDER$/);
    const menu = reminder.split('\n').find((line) => line.startsWith('Команды: '));
    assert.ok(menu, 'reminder carries the command menu');
    const listed = menu.slice('Команды: '.length).split(' · ');
    assert.deepEqual(listed.map((entry) => entry.split('/')[0]), COMMAND_IDS);
    assert.deepEqual(listed, COMMANDS.map((command) => command.purpose.split(' ')[0]));
    assert.ok(listed.includes('snapshot/snapshot'));
    assert.ok(listed.includes('terminal/exec'));
    // Активные команды приходят вместе с меню, тоже независимо от задач.
    assert.match(reminder, /^Команды Gate в процессе/m);
  }

  // Полный project-state digest — только когда есть активные задачи.
  assert.match(withTasks, /Текущие задачи:/);
  assert.doesNotMatch(withoutTasks, /Текущие задачи:/);
});

test('the prompt-map command list and the reminder menu cannot drift apart', () => {
  const model = promptMapModel({ workspaceId: 'demo' });
  assert.deepEqual(model.commands.map((command) => command.id), COMMAND_IDS);

  const menu = projectReminderText({ currentTasks: [], backgroundTasks: [] }, {})
    .split('\n')
    .find((line) => line.startsWith('Команды: '));
  assert.deepEqual(
    menu.slice('Команды: '.length).split(' · ').map((entry) => entry.split('/')[0]),
    model.commands.map((command) => command.id)
  );
});
