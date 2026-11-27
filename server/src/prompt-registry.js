'use strict';

// Единственный источник правды для всех инструкций, которые получают агенты.
// Никакой текст инструкций не должен жить в extension/* или host/*:
// они — тонкие исполнители состояния и команд Gate.
//
// Модель:
//   БЛОК   = минимальная единица текста (identity, next_id, file_tree, ...).
//            providedBy: 'gate' — рендерится здесь; 'extension' — runtime-слот,
//            который заполняет расширение доставочным/UI-состоянием; durable state живёт на сервере.
//   ПАКЕТ  = случай доставки (boot / state / error / reference / environment):
//            упорядоченный список блоков + бюджет символов.
//
// Принцип содержимого (решение Кирилла, 2026-07-05): максимально коротко и
// сжато передавать полный смысл; не объяснять всё подряд — ситуативные и
// справочные знания живут в глубоких слоях (error-пакет, include: environment,
// include: agent_instruction), а не в бутстрапе.

const crypto = require('node:crypto');

const { createWorkspaceFilesPort, createWebContainerGateSnapshotFilesPort } = require('./runner-adapter');
const { pendingIdeaMessages } = require('./idea-operations');
const { projectSkillMentionIds } = require('./project-skills');
const { normalizeTaskQueueId } = require('./task-operations');
const { HttpError } = require('./util');

const CONTRACT_VERSION = 'v15';

const TREE_DEPTH = 2;
const TREE_MAX_LINES = 40;
const NEXT_ID_SCAN_LIMIT = 1000;
const PROJECT_CONTEXT_RECORD_ID = 'project-context';

const COMMAND_DELIVERY_CONTRACT = 'Протокол-команды помещай только в финальный ответ: extension сканирует только финальное сообщение assistant. Команда в reasoning, analysis, черновике, commentary или промежуточном сообщении невидима для Gate и не будет выполнена.';
const TASK_BLOCKING_CONTRACT = 'Если активную задачу нельзя продолжить сейчас, переведи её через tasks/update с op: block в blocked; blocked-задачи не вызывают idle reminders. Для продолжения используй op: start.';
const TASK_USER_NOTES_CONTRACT = 'В задачах title — краткое имя, а userNotes — пользовательское задание, требования и ожидаемый результат. Выполняй задачу по userNotes, не по догадкам из title.';
const NEXT_TASK_NOTES_LIMIT = 4000;

// AGENTS.md привязанного воркспейса — per-project инструкции агента (аналог
// AGENTS.md/CLAUDE.md в Codex/Claude Code): входит в boot/reference, читается
// заново на каждой delivery-границе и повторяется по Gate-owned cadence.
const AGENTS_MD_PATH = 'AGENTS.md';
const AGENTS_MD_MAX_CHARS = 3000;

function promptWorkspaceFiles(workspace, { runnerClient = null, store = null } = {}) {
  if (workspace?.runner?.mode === 'container' && !runnerClient) {
    throw new HttpError(500, 'Runner client is not configured.', undefined, 'RUNNER_CLIENT_MISSING');
  }
  return createWorkspaceFilesPort({ workspace, runnerClient, store });
}

async function loadAgentsMd(workspace, runnerClient, store = null) {
  try {
    const snapshotFiles = await createWebContainerGateSnapshotFilesPort({ workspace, store });
    const files = snapshotFiles || promptWorkspaceFiles(workspace, { runnerClient, store });
    const raw = String((await files.read(AGENTS_MD_PATH))?.content || '').trim();
    if (!raw) return { text: '', hash: null, available: false };
    const text = raw.length > AGENTS_MD_MAX_CHARS
      ? `${raw.slice(0, AGENTS_MD_MAX_CHARS)}\n\n[AGENTS.md обрезан: держи его короче ${AGENTS_MD_MAX_CHARS} символов]`
      : raw;
    return {
      text,
      hash: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
      available: true
    };
  } catch (error) {
    // «Нет файла» и «runtime недоступен» здесь равнозначны: boot обязан
    // собираться и без инструкций проекта. Но причина должна быть видна.
    console.warn(`[prompt-registry] AGENTS.md read failed for ${workspace?.id || '(unknown)'}:`, error?.message || error);
    return { text: '', hash: null, available: false };
  }
}

function agentsMdUpdateText(agentsMd = {}, reason = 'changed') {
  const text = String(agentsMd.text || '').trim();
  if (!text) return '';
  const intro = reason === 'periodic'
    ? 'Напоминание: актуальные инструкции проекта (AGENTS.md):'
    : reason === 'initial'
      ? 'Актуальные инструкции проекта (AGENTS.md):'
      : 'Инструкции проекта (AGENTS.md) обновились. Актуальная версия:';
  return [
    'ITERA_PROJECT_INSTRUCTIONS_V1',
    intro,
    text,
    'END_ITERA_PROJECT_INSTRUCTIONS'
  ].join('\n');
}

function projectContextRecord(records = []) {
  const items = (Array.isArray(records) ? records : [])
    .filter((record) => record && typeof record === 'object' && !Array.isArray(record));
  return items.find((record) => String(record.id || '').trim() === PROJECT_CONTEXT_RECORD_ID) || items[0] || null;
}

function projectPendingIdeaMessages(ideas = [], limit = 3) {
  const result = [];
  for (const idea of Array.isArray(ideas) ? ideas : []) {
    for (const message of pendingIdeaMessages(idea)) {
      const text = String(message?.text || '').trim();
      if (!text) continue;
      result.push({
        ideaId: String(idea.id || '').trim() || null,
        messageId: String(message.id || '').trim() || null,
        title: String(idea.title || idea.name || 'Idea').trim().slice(0, 160),
        message: text.slice(0, 320)
      });
      if (result.length >= limit) return result;
    }
  }
  return result;
}

function projectTaskNotesPreview(task = {}, field = 'userNotes', limit = 240, options = {}) {
  const source = String(task?.[field] || '').replace(/\r\n/g, '\n').trim();
  if (!source) return '';
  const text = options.preserveLines === true
    ? source.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    : source.replace(/\s+/g, ' ');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit).trimEnd()}… [${field} продолжаются — сначала context/request с include: task_queue]`;
}

function projectTaskUserNotesPreview(task = {}, limit = 240, options = {}) {
  return projectTaskNotesPreview(task, 'userNotes', limit, options);
}

function projectTaskAgentNotesPreview(task = {}, limit = NEXT_TASK_NOTES_LIMIT, options = {}) {
  return projectTaskNotesPreview(task, 'agentNotes', limit, options);
}

function projectTaskSkillIds(task = {}) {
  return projectSkillMentionIds([
    task?.title,
    task?.userNotes
  ]);
}

function projectCurrentTasks(tasks = [], limit = 3) {
  return (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task && String(task.status || '').toLowerCase() === 'doing')
    .slice(0, limit)
    .map((task) => {
      const userNotes = projectTaskUserNotesPreview(task);
      const skillIds = projectTaskSkillIds(task);
      return {
        id: String(task.id || '').trim() || null,
        title: String(task.title || task.name || '').trim().slice(0, 200),
        status: 'doing',
        origin: String(task.origin || 'agent').trim().toLowerCase(),
        ...(userNotes ? { userNotes } : {}),
        ...(skillIds.length ? { skillIds } : {})
      };
    });
}

function projectBackgroundTasks(tasks = [], limit = 4, options = {}) {
  return (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task && !['doing', 'blocked', 'done', 'parked'].includes(String(task.status || 'todo').toLowerCase()))
    .slice(0, limit)
    .map((task, index) => {
      const expanded = options.expandFirst === true && index === 0;
      const userNotes = projectTaskUserNotesPreview(
        task,
        expanded ? NEXT_TASK_NOTES_LIMIT : 240,
        { preserveLines: expanded }
      );
      const agentNotes = expanded
        ? projectTaskAgentNotesPreview(task, NEXT_TASK_NOTES_LIMIT, { preserveLines: true })
        : '';
      const skillIds = projectTaskSkillIds(task);
      return {
        id: String(task.id || '').trim() || null,
        title: String(task.title || task.name || '').trim().slice(0, 200),
        status: String(task.status || 'todo').trim().toLowerCase(),
        origin: String(task.origin || 'agent').trim().toLowerCase(),
        ...(userNotes ? { userNotes } : {}),
        ...(agentNotes ? { agentNotes } : {}),
        ...(skillIds.length ? { skillIds } : {})
      };
    });
}

function projectStateFromRecords({ projectContext = [], tasks = [], ideas = [], taskQueueId = null } = {}) {
  const context = projectContextRecord(projectContext);
  const instruction = String(context?.instruction || context?.text || context?.prompt || '').trim().slice(0, 1200);
  const pendingIdeaMessages = projectPendingIdeaMessages(ideas);
  const queueTasks = taskQueueId
    ? (Array.isArray(tasks) ? tasks : []).filter((task) => normalizeTaskQueueId(task?.queueId) === normalizeTaskQueueId(taskQueueId))
    : tasks;
  const currentTasks = projectCurrentTasks(queueTasks);
  const backgroundTasks = projectBackgroundTasks(queueTasks, 4, {
    expandFirst: currentTasks.length === 0
  });
  return {
    schema: 'itera.project-state.v2',
    taskQueueId: taskQueueId ? normalizeTaskQueueId(taskQueueId) : null,
    instruction,
    pendingIdeaMessages,
    currentTasks,
    backgroundTasks,
    hasContent: Boolean(instruction || pendingIdeaMessages.length || currentTasks.length || backgroundTasks.length),
    updatedAt: context?.updatedAt || null
  };
}

async function loadProjectState(store, workspaceId, options = {}) {
  if (!store || typeof store.listRecords !== 'function') {
    return projectStateFromRecords({ taskQueueId: options.taskQueueId || null });
  }
  const [projectContext, tasks, ideas] = await Promise.all([
    store.listRecords(workspaceId, 'project_context').catch(() => []),
    store.listRecords(workspaceId, 'task').catch(() => []),
    store.listRecords(workspaceId, 'idea').catch(() => [])
  ]);
  return projectStateFromRecords({ projectContext, tasks, ideas, taskQueueId: options.taskQueueId || null });
}

function projectTaskNoteLine(label = '', value = '') {
  const text = String(value || '').trim();
  if (!text) return '';
  return `  ${label}: ${text.replace(/\n/g, '\n    ')}`;
}

function projectStateDigestText(state = {}, options = {}) {
  const includeInstruction = options.includeInstruction !== false;
  const includeIdeaMessages = options.includeIdeaMessages !== false;
  const includeCurrentTasks = options.includeCurrentTasks !== false;
  const includeBackgroundTasks = options.includeBackgroundTasks !== false;
  const parts = [];
  if (includeInstruction && state.instruction) parts.push(state.instruction);
  if (includeIdeaMessages && Array.isArray(state.pendingIdeaMessages) && state.pendingIdeaMessages.length) {
    parts.push([
      'Новые сообщения Ideas — это приоритетные вопросы. На каждый ответь отдельной ideas/update командой с точными id и не закрывай другие сообщения:',
      ...state.pendingIdeaMessages.map((item) => [
        `- ${item.ideaId || 'idea'} / ${item.messageId || 'message'} — ${item.title}: ${item.message}`,
        `  op: reply · id: ${item.ideaId || 'idea'} · replyToMessageId: ${item.messageId || 'message'}`
      ].join('\n'))
    ].join('\n'));
  }
  const hasTaskNotes = (
    includeCurrentTasks && Array.isArray(state.currentTasks) && state.currentTasks.some((item) => item?.userNotes || item?.agentNotes)
  ) || (
    includeBackgroundTasks && Array.isArray(state.backgroundTasks) && state.backgroundTasks.some((item) => item?.userNotes || item?.agentNotes)
  );
  if (hasTaskNotes) parts.push(TASK_USER_NOTES_CONTRACT);
  if (includeCurrentTasks && Array.isArray(state.currentTasks) && state.currentTasks.length) {
    parts.push([
      'Текущие задачи:',
      ...state.currentTasks.map((item) => [
        `- ${item.id || 'task'} — ${item.title}`,
        projectTaskNoteLine('userNotes', item.userNotes),
        projectTaskNoteLine('agentNotes', item.agentNotes)
      ].filter(Boolean).join('\n'))
    ].join('\n'));
  }
  if (includeBackgroundTasks && Array.isArray(state.backgroundTasks) && state.backgroundTasks.length) {
    const hasCurrentTask = Array.isArray(state.currentTasks) && state.currentTasks.length > 0;
    parts.push([
      hasCurrentTask ? '' : 'Перед работой отметь задачу начатой: tasks/update с op: start.',
      'Следующие задачи по очереди:',
      ...state.backgroundTasks.map((item) => [
        `- ${item.id || 'task'} — ${item.title}`,
        projectTaskNoteLine('userNotes', item.userNotes),
        projectTaskNoteLine('agentNotes', item.agentNotes)
      ].filter(Boolean).join('\n'))
    ].filter(Boolean).join('\n'));
  }
  return parts.join('\n\n').trim();
}

// `options.id` stamps a unique line into the block. Standalone idle reminders
// need it: delivery confirmation matches needles against the chat text, and
// without a per-reminder token every reminder looks "already delivered" because
// the generic markers are still in the transcript from an earlier one.
function projectReminderText(state = {}, options = {}) {
  // Полный project-state digest есть только когда есть активные задачи, но сам
  // reminder приходит всегда: меню команд и список активных команд нужны агенту
  // ровно тогда, когда задач нет и он свободен взять что-то сам.
  const body = projectStateDigestText(state, options);
  const id = String(options.id || '').trim();
  const command = options.lastProcessedCommand && typeof options.lastProcessedCommand === 'object'
    ? options.lastProcessedCommand
    : null;
  const commandId = String(command?.id || command?.commandId || '').trim().slice(0, 240);
  const commandStatus = String(command?.status || command?.executionStatus || '').trim().slice(0, 40);
  const commandLine = commandId
    ? `Последняя обработанная Gate-команда: ${commandId}${commandStatus ? ` · ${commandStatus}` : ''}`
    : 'Последняя обработанная Gate-команда: нет.';
  const activeCommands = (Array.isArray(options.activeCommands) ? options.activeCommands : [])
    .map((activeCommand) => ({
      id: String(activeCommand?.id || activeCommand?.commandId || '').trim().slice(0, 240),
      status: String(activeCommand?.status || activeCommand?.executionStatus || '').trim().slice(0, 40)
    }))
    .filter((activeCommand) => activeCommand.id);
  const activeCommandLines = activeCommands.length
    ? [
        'Команды Gate в процессе:',
        ...activeCommands.map((activeCommand) => (
          `- ${activeCommand.id}${activeCommand.status ? ` · ${activeCommand.status}` : ''}`
        ))
      ]
    : ['Команды Gate в процессе: нет.'];
  return [
    'ITERA_PROJECT_REMINDER_V1',
    ...(id ? [`id: ${id}`] : []),
    ...(body ? [body, ''] : []),
    commandMenuText(),
    ...activeCommandLines,
    commandLine,
    COMMAND_DELIVERY_CONTRACT,
    ...(options.showBlockHint === true ? [TASK_BLOCKING_CONTRACT] : []),
    'END_ITERA_PROJECT_REMINDER'
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Команды протокола: ОДИН канонический синтаксис на команду.
// ---------------------------------------------------------------------------

function pad3(value) {
  return String(Math.max(1, Number(value) || 1)).padStart(3, '0');
}

// Все примеры — заведомо неисполняемые шаблоны: id начинается с literal
// «NNN» и placeholder-пути ('path/to/file.ext' / 'relative/path.ext') — эти
// строки фильтруются placeholder-гвардами расширения, чтобы сканер не
// исполнил пример прямо из инструкции. Агент обязан заменить NNN и пути.
const EXAMPLE_ID_PREFIX = 'NNN';
const TERMINAL_EXEC_CONTRACT = '- terminal/exec: payload.command — один executable token; аргументы передавай в payload.args. Для shell-синтаксиса используй command: "/bin/sh", args: ["-lc", "..."].';
const CONTEXT_ATTACH_CONTRACT = '- context/attach: передай workspace-relative пути в payload.paths; Gate доставит исходные файлы настоящими вложениями без преобразования содержимого.';

// Единственный список команд протокола. Всё, что перечисляет команды —
// prompt-map, пакет COMMANDS, строка-меню в reminder — читает его отсюда,
// чтобы второй список не мог разойтись с первым.
const COMMAND_ACTIONS = {
  context: 'request',
  snapshot: 'snapshot',
  edit: 'apply',
  update: 'apply',
  tasks: 'update',
  ideas: 'update',
  threads: 'reply',
  terminal: 'exec'
};
const COMMAND_IDS = Object.keys(COMMAND_ACTIONS);

// Одна строка на весь список: агент забывает, что команда существует, если её
// не видно (1524 terminal/exec против 3 snapshot за период аудита).
function commandMenuText() {
  return `Команды: ${COMMAND_IDS.map((id) => `${id}/${COMMAND_ACTIONS[id]}`).join(' · ')}`;
}

function commandById(id) {
  const action = COMMAND_ACTIONS[id];
  if (!action) return null;
  const marker = ['ITERA', 'V2', 'COMMAND'].join('_');
  const endMarker = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  return {
    id,
    marker,
    endMarker,
    purpose: `${id}/${action} через единый V2 envelope`,
    example() {
      return [
        marker,
        JSON.stringify({
          id: `${EXAMPLE_ID_PREFIX}-${id}-short-purpose`,
          kind: id,
          action,
          payload: id === 'terminal'
            ? {
                summary: 'Run a shell command with explicit argv',
                command: '/bin/sh',
                args: ['-lc', 'pwd && node --version']
              }
            : id === 'context'
              ? {
                  summary: 'Read workspace context',
                  paths: ['path/to/file.ext']
                }
              : { summary: `Describe the ${id} operation` }
        }, null, 2),
        endMarker
      ].join('\n');
    }
  };
}

function errorReasonLooksLikeValidationFailure(reason = '') {
  const text = String(reason || '').toLowerCase();
  return (
    text.includes('validation has failing checks') ||
    text.includes('cannot apply because validation') ||
    text.includes('javascript syntax error in ') ||
    text.includes('syntax error in ') ||
    text.includes('failing checks')
  );
}

// ---------------------------------------------------------------------------
// Динамический контекст воркспейса (дерево, следующий id, capabilities).
// ---------------------------------------------------------------------------

async function buildFileTree(workspace, { depth = TREE_DEPTH, maxLines = TREE_MAX_LINES, runnerClient, store = null } = {}) {
  const files = promptWorkspaceFiles(workspace, { runnerClient, store });
  const requestedDepth = Math.max(1, Math.min(6, Number(depth) || TREE_DEPTH));
  const requestedMaxLines = Math.max(1, Math.min(400, Number(maxLines) || TREE_MAX_LINES));
  const workspaceTree = await files.list({
    depth: requestedDepth,
    maxLines: requestedMaxLines,
    denied: Array.isArray(workspace.denied) ? workspace.denied : [],
  });
  const entries = Array.isArray(workspaceTree?.entries) ? workspaceTree.entries : [];
  const firstFile = entries.find((entry) => entry?.type === 'file')?.path || null;

  // «Не смог прочитать» и «пусто» — принципиально разные ответы: пустое дерево
  // однажды уже убедило агента, что живой проект новый, и он перезаписал его.
  return {
    text: typeof workspaceTree?.text === 'string' ? workspaceTree.text : '',
    entries,
    empty: workspaceTree?.empty === true,
    unavailable: workspaceTree?.unavailable === true,
    truncated: workspaceTree?.truncated === true,
    depth: Number(workspaceTree?.depth) || requestedDepth,
    sampleFile: firstFile
  };
}

function unavailableFileTreeFromError(error, { depth = TREE_DEPTH } = {}) {
  const message = String(error?.message || 'Runner tree is unavailable.');
  return {
    text: '',
    entries: [],
    empty: false,
    unavailable: true,
    truncated: false,
    depth: Math.max(1, Math.min(6, Number(depth) || TREE_DEPTH)),
    sampleFile: null,
    errorCode: error?.code || null,
    errorMessage: message
  };
}

function shouldFailPromptPackForTreeError(error) {
  const code = String(error?.code || '');
  if (code === 'RUNNER_CLIENT_MISSING') return true;
  if (code.startsWith('RUNNER_')) return false;
  if ([502, 503, 504].includes(Number(error?.status))) return false;
  return true;
}

async function buildPromptPackFileTree(workspace, { depth = TREE_DEPTH, maxLines = TREE_MAX_LINES, runnerClient, store = null } = {}) {
  const requestedDepth = Math.max(1, Math.min(6, Number(depth) || TREE_DEPTH));
  const requestedMaxLines = Math.max(1, Math.min(400, Number(maxLines) || TREE_MAX_LINES));
  const snapshotFiles = await createWebContainerGateSnapshotFilesPort({ workspace, store });
  if (snapshotFiles) {
    const tree = await snapshotFiles.list({
      depth: requestedDepth,
      maxLines: requestedMaxLines,
      denied: Array.isArray(workspace.denied) ? workspace.denied : []
    });
    const entries = Array.isArray(tree?.entries) ? tree.entries : [];
    return {
      text: typeof tree?.text === 'string' ? tree.text : '',
      entries,
      empty: tree?.empty === true,
      unavailable: false,
      truncated: tree?.truncated === true,
      depth: Number(tree?.depth) || requestedDepth,
      sampleFile: entries.find((entry) => entry?.type === 'file')?.path || null
    };
  }

  try {
    return await buildFileTree(workspace, {
      depth: requestedDepth,
      maxLines: requestedMaxLines,
      runnerClient,
      store
    });
  } catch (error) {
    if (shouldFailPromptPackForTreeError(error)) throw error;
    return unavailableFileTreeFromError(error, { depth: requestedDepth });
  }
}

function nextCommandIdFromChanges(records = []) {
  let max = 0;
  for (const record of records) {
    const match = /^(\d{1,5})[-_]/.exec(String(record?.payloadId || '').trim());
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

function workspaceCapabilities(workspace = {}) {
  const runner = workspace.runner || {};
  const app = runner.container || runner.app ? runner.app || {} : {};
  const preview = runner.preview && typeof runner.preview === 'object' ? runner.preview : {};
  const previewOwner = String(preview.owner || '').trim().toLowerCase();
  const previewState = previewOwner === 'arena'
    ? 'arena'
    : app.enabled === true
      ? 'local'
      : 'none';
  return {
    runnerMode: runner.mode || 'container',
    previewState,
    previewUrl: previewState === 'arena' ? String(preview.previewUrl || '').trim() || null : null,
    commitPrefix: workspace.git?.commitPrefix || workspace.id,
    gitEnabled: workspace.git?.enabled === true,
    maxFileBytes: workspace.maxFileBytes || null,
    // Тот же allowed из конфига воркспейса, что цитирует PATH_NOT_ALLOWED.
    // Без него агент узнавал границы путей только методом отказов.
    allowedPaths: Array.isArray(workspace.allowed) ? workspace.allowed.filter(Boolean) : []
  };
}

// Собирает всё динамическое, что нужно рендерам, за один проход.
async function buildPackContext({ workspaceRegistry, store, workspaceId, taskQueueId = null, treeDepth, treeMaxLines, runnerClient }) {
  const workspace = workspaceRegistry.get(workspaceId);
  const [tree, changes, projectState, agentsMd] = await Promise.all([
    buildPromptPackFileTree(workspace, {
      depth: Math.max(1, Math.min(6, Number(treeDepth) || TREE_DEPTH)),
      maxLines: Math.max(TREE_MAX_LINES, Math.min(400, Number(treeMaxLines) || TREE_MAX_LINES)),
      runnerClient,
      store
    }),
    store
      ? store.listChanges({ workspaceId: workspace.id, limit: NEXT_ID_SCAN_LIMIT }).catch(() => [])
      : Promise.resolve([]),
    loadProjectState(store, workspace.id, { taskQueueId }),
    loadAgentsMd(workspace, runnerClient, store)
  ]);
  return {
    contractVersion: CONTRACT_VERSION,
    workspaceId: workspace.id,
    workspaceName: workspace.label || workspace.id,
    taskQueueId: taskQueueId ? normalizeTaskQueueId(taskQueueId) : null,
    tree,
    sampleFile: tree.sampleFile,
    nextCommandId: nextCommandIdFromChanges(changes),
    capabilities: workspaceCapabilities(workspace),
    projectState,
    agentsMd
  };
}

// ---------------------------------------------------------------------------
// Блоки.
// ---------------------------------------------------------------------------

const BLOCKS = [
  {
    id: 'identity',
    title: 'Кто ты и как работаешь',
    layer: 'core',
    providedBy: 'gate',
    dynamic: false,
    render(ctx) {
      return [
        `Ты — агент проекта «${ctx.workspaceId}» на платформе itera (contract ${ctx.contractVersion}).`,
        'Extension — frontend. Server/Gate — backend и source of truth. Файлы проекта меняются ТОЛЬКО протокол-командами в fenced-блоках.'
      ].join('\n');
    }
  },
  {
    id: 'addressing',
    title: 'Адресация',
    layer: 'core',
    providedBy: 'gate',
    dynamic: true,
    render(ctx) {
      return [
        `Твой проект = server-side project/workspace «${ctx.workspaceId}»; адресация зафиксирована серверной привязкой этого чата, сменить её из чата нельзя.`,
        'Пути пиши от корня активного проекта.'
      ].join('\n');
    }
  },
  {
    id: 'next_id',
    title: 'Следующий id команды',
    layer: 'session',
    providedBy: 'gate',
    dynamic: true,
    render(ctx) {
      return `Следующий свободный id команды: ${pad3(ctx.nextCommandId)} (величина динамическая: каждая твоя команда +1; если в чате уже встречался больший — продолжай от него).`;
    }
  },
  {
    id: 'file_tree',
    title: 'Структура воркспейса',
    layer: 'session',
    providedBy: 'gate',
    dynamic: true,
    render(ctx) {
      if (ctx.tree?.unavailable) {
        return 'Структура воркспейса сейчас недоступна (ошибка чтения). НЕ считай проект пустым: запроси include: file_tree или конкретные файлы прежде чем что-то создавать.';
      }
      const depth = ctx.tree?.depth || TREE_DEPTH;
      if (ctx.tree?.empty) return `Структура воркспейса (глубина ${depth}): пусто — проект новый.`;
      return [`Структура воркспейса (глубина ${depth}, полнее — include: file_tree):`, ctx.tree?.text || ''].join('\n');
    }
  },
  {
    id: 'commands',
    title: 'Команды протокола',
    layer: 'core',
    providedBy: 'gate',
    dynamic: true,
    render(ctx) {
      const fence = String.fromCharCode(96).repeat(3);
      const startMarker = ['ITERA', 'V2', 'COMMAND'].join('_');
      const endMarker = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
      const example = {
        id: `${EXAMPLE_ID_PREFIX}-edit-short-purpose`,
        kind: 'edit',
        action: 'apply',
        payload: {
          summary: 'Describe the user-visible change',
          path: 'relative/path.ext',
          ops: [
            {
              op: 'replace_text',
              old: 'exact current text',
              new: 'replacement text'
            }
          ]
        }
      };
      return [
        `Используй только ${startMarker}. Следующий свободный номер: ${pad3(ctx.nextCommandId)}.`,
        COMMAND_DELIVERY_CONTRACT,
        'В одном ответе можно и нужно отправлять несколько независимых top-level команд: каждая в отдельном fenced-блоке и с уникальным id. Например, сразу ответить в Thread и запустить terminal/exec.',
        'Не растягивай независимые действия на несколько ходов. Перед каждой командой одной фразой объясни, что проверяешь или меняешь и зачем.',
        'Порядок полей: id, kind, action, payload.',
        'В payload первым ставь короткий человеческий summary, затем path/paths и технические детали.',
        '',
        fence + 'text',
        startMarker,
        JSON.stringify(example, null, 2),
        endMarker,
        fence,
        '',
        'Полные задачи текущей очереди: context/request с payload.include: ["task_queue"]. Ответ содержит полный userNotes; не ищи tasks/read или tasks/list.',
        'Поддерживаются: context/request, context/attach, snapshot/snapshot, edit/apply, update/apply, tasks/update, ideas/update, threads/reply, terminal/exec.'
      ].join('\n');
    }
  },
  {
    id: 'browser_tool',
    title: 'Локальный browser tool',
    layer: 'core',
    providedBy: 'gate',
    dynamic: false,
    render() {
      const fence = String.fromCharCode(96).repeat(3);
      const example = {
        id: 'NNN-browser-open',
        action: 'open',
        url: 'https://example.com/'
      };
      return [
        'Browser tool выполняется локально в extension-next и не проходит через Gate command ingest.',
        'Поддерживаемые действия: open, observe, click, type, screenshot.',
        'Помещай каждый вызов только в финальный ответ отдельным fenced-блоком:',
        '',
        fence + 'text',
        'ITERA_BROWSER_COMMAND',
        JSON.stringify(example, null, 2),
        'END_ITERA_BROWSER_COMMAND',
        fence,
        '',
        'observe: {id, action:"observe"}. click: {id, action:"click", revision, handle}. type: {id, action:"type", revision, handle, text}. screenshot: {id, action:"screenshot"}.',
        'После исполнения extension отправляет ITERA_BROWSER_RESULT_V1 в этот же чат. screenshot дополнительно прикрепляет PNG текущего viewport browser target. Для click/type используй только handles и revision из последнего observe.'
      ].join('\n');
    }
  },
  {
    id: 'rules',
    title: 'Правила',
    layer: 'core',
    providedBy: 'gate',
    dynamic: false,
    render() {
      return [
        'Правила:',
        '- Каждая команда — внутри отдельного fenced-блока (```text); за один ответ допустимо несколько таких блоков. Если в содержимом файла есть ``` — внешний fence из 4+ бэктиков.',
        '- id уникален; не отправляй одну команду дважды; при failed — исправь и отправь с НОВЫМ id.',
        '- edit/apply: payload.ops[].old должен посимвольно совпадать с текущим файлом — если файл не виден в контексте, сначала запроси его.',
        '- update/apply использует payload.changePackage с полным содержимым файлов; patch и unified hunks запрещены; для маленьких правок предпочитай edit/apply.',
        TERMINAL_EXEC_CONTRACT,
        CONTEXT_ATTACH_CONTRACT,
        `- ${TASK_BLOCKING_CONTRACT}`,
        '- Не выдумывай файлы и превью: чего нет в дереве/контексте — сначала запроси.'
      ].join('\n');
    }
  },
  {
    id: 'deeper_layers',
    title: 'Глубокие слои',
    layer: 'core',
    providedBy: 'gate',
    dynamic: false,
    render() {
      return 'Глубже по запросу (context request c include:): agent_instruction — полная инструкция · environment — среда/возможности воркспейса · file_tree — дерево глубже · snapshot — весь проект архивом.';
    }
  },
  {
    id: 'agents_md',
    title: 'Инструкции проекта (AGENTS.md)',
    layer: 'session',
    providedBy: 'gate',
    dynamic: true,
    render(ctx) {
      const text = String(ctx.agentsMd?.text || '').trim();
      if (!text) return '';
      return ['Инструкции проекта (AGENTS.md):', text].join('\n');
    }
  },
  {
    id: 'session_course',
    title: 'Курс сессии (initial prompt/tasks)',
    layer: 'runtime',
    providedBy: 'extension',
    dynamic: true,
    slotHint: 'Расширение доставляет initial prompt и initial tasks из Gate, если они заданы.'
  },
  {
    id: 'error_explain',
    title: 'Разбор ошибки',
    layer: 'situational',
    providedBy: 'gate',
    dynamic: true,
    render(ctx) {
      const reason = String(ctx.errorReason || '').trim();
      const command = commandById(ctx.errorCommand);
      const validationFailure = errorReasonLooksLikeValidationFailure(reason);
      const parts = [reason ? `Команда не применена: ${reason}` : 'Команда не применена.'];
      if (command && !validationFailure) {
        parts.push('', `Правильный шаблон ${command.marker}:`, '```text', command.example(ctx, 0), '```');
      }
      if (validationFailure) {
        parts.push('', 'Это не ошибка формы протокол-команды: команда распознана, но изменение не прошло validation/apply checks. Исправь содержимое изменения, а не шаблон команды.');
      }
      parts.push(
        '',
        COMMAND_DELIVERY_CONTRACT,
        'Отправь исправленную команду с НОВЫМ id.'
      );
      return parts.join('\n');
    }
  },
  {
    id: 'environment',
    title: 'Среда воркспейса',
    layer: 'situational',
    providedBy: 'gate',
    dynamic: true,
    render(ctx) {
      const caps = ctx.capabilities || {};
      const previewDescription = caps.previewState === 'arena'
        ? ` · живое preview принадлежит Арене${caps.previewUrl ? ` · URL: ${caps.previewUrl}` : ''} · локальный app запускать нельзя; preview обновляется автоматически после применения изменений`
        : caps.previewState === 'local'
          ? ' · настроено запускаемое preview-приложение (.itera/preview.json)'
          : ' · запускаемого preview нет — не выдумывай его; статический preview открывается оператором через сервер';
      const lines = [
        `Среда проекта «${ctx.workspaceId}»:`,
        '- backend: Server/Gate is source of truth; extension is frontend only',
        `- runner: ${caps.runnerMode}${previewDescription}`,
        `- workspace: изменения применяются автоматически${caps.maxFileBytes ? ` · лимит файла ${Math.round(caps.maxFileBytes / 1024)}KB` : ''}`,
        ...(caps.allowedPaths?.length ? [`- allowed paths: ${caps.allowedPaths.join(', ')}`] : []),
        '- Gate выполняет команды последовательно в пределах workspace и обновляет preview после фактического изменения файлов; для изменения исходников используй edit/apply или update/apply, а не terminal/exec — это сохраняет автоматический restart; коммитов в ветку Gate не делает — коммитить свою работу твоя обязанность',
        '- рабочее дерево страхуется теневыми снапшотами в refs/itera/snapshots/<workspace>/<epochMs>: они переживают stash/checkout/reset, но это страховка, а не замена коммита'
      ];
      if (caps.previewState === 'none') {
        lines.push('- если проекту нужно живое preview: создай .itera/preview.json и .itera/preview.sh (скрипт слушает 0.0.0.0:$PORT, foreground); подробнее — include: agent_instruction');
      }
      return lines.join('\n');
    }
  },
  {
    id: 'reference_details',
    title: 'Справочник (полная инструкция)',
    layer: 'reference',
    providedBy: 'gate',
    dynamic: true,
    render(ctx) {
      return [
        'Детали протокола:',
        '- Архитектура: Browser Extension frontend → Server/Gate control plane → Runner Manager → DockerRunner/WebContainerRunner. Server is source of truth; extension is not backend.',
        '- Все действия используют единый ITERA_V2_COMMAND envelope. Один ответ может содержать несколько независимых top-level команд; каждая получает свой fenced-блок и уникальный id.',
        '- context/request: payload.paths — список файлов; payload.include: task_queue | project_state | agent_instruction | environment | file_tree. Для полного текста задач используй task_queue без paths.',
        '- context/attach: payload.paths — список оригинальных файлов workspace, которые Gate доставит в разговор настоящими вложениями.',
        '- edit/apply ops: replace_text (old→new), insert_before / insert_after (anchor + text), delete_text (old). Несколько ops допустимы в payload.ops.',
        '- update/apply: payload.changePackage имеет schema itera.change.v1 и changes с режимами write/create/delete/replace; patch и unified hunks запрещены.',
        '- tasks/update ops: start, block, complete, update, park, create, move. Task notes: userNotes is user-owned, agentNotes is agent-owned, appendAgentNotes appends an agent entry with a blank-line separator.',
        '- ideas/update ops: create, update, delete, move, message, reply, mark_seen. Reply requires op: reply + id Idea + replyToMessageId target user message + text. Ответ закрывает только этот target; messageId не используется как target или id agent reply.',
        '- Threads — отдельный Gate-owned линейный диалог. ITERA_THREAD_MESSAGE_V1 содержит полную историю, threadId и messageId; такой запрос приоритетен.',
        '- threads/reply: payload.threadId + payload.replyToMessageId + payload.text. Ответь только на указанный user message; не закрывай другие сообщения и не пиши полный ответ вне reply-команды. После неё в том же ответе допустимы другие независимые команды, например terminal/exec или tasks/update.',
        '- В одном Thread допустим ровно один ожидающий user turn. Следующий follow-up пользователь отправляет только после agent reply.',
        TERMINAL_EXEC_CONTRACT,
        '- Отчёты системы: ITERA_*_REPORT_V1 после каждой команды; status applied — успех; failed/conflict — читай reason и повторяй с новым id.',
        '- Read-only режим: если отчёт говорит read-only — правки временно запрещены оператором; работай с контекстом и планами.',
        ctx.capabilities?.previewState === 'arena'
          ? `- Делегированное preview: живое preview принадлежит Арене${ctx.capabilities.previewUrl ? ` и доступно по ${ctx.capabilities.previewUrl}` : ''}; локальный app не запускай и отдельную preview-конфигурацию не создавай; обновление происходит автоматически после apply.`
          : '- Preview-контракт (если проекту нужен живой сервер): .itera/preview.json {enabled, script, port, readyPath, restart: after-apply, autoStart} + .itera/preview.sh. Скрипт — единственная publishing boundary: сначала собирает все runtime-артефакты проекта, затем запускает сервер в foreground на 0.0.0:$PORT. Изменяй исходники через edit/apply или update/apply, чтобы Gate выполнил restart; задача не готова без restart и проверки live preview URL — локальный build или commit не proof. Не хардкодь фреймворк-команды за другой воркспейс.',
        `- Версия контракта: ${ctx.contractVersion}. Если инструкция в чате старее — запроси include: agent_instruction.`
      ].join('\n');
    }
  }
];

function blockById(id) {
  return BLOCKS.find((block) => block.id === id) || null;
}

// Единственный рендерер разбора ошибки. Пакет error существует давно, но его
// запрашивала только страница оператора: расширение просит только pack=boot,
// поэтому агент разбор никогда не видел. Теперь тот же блок встраивает в свои
// failure-отчёты Gate — текст один, дублировать его в server.js нечего.
// Нужен только errorReason и errorCommand: example() статичен и ctx не читает.
function errorExplainText({ errorReason = '', errorCommand = '' } = {}) {
  return String(renderBlock(blockById('error_explain'), { errorReason, errorCommand }) || '').trim();
}

// ---------------------------------------------------------------------------
// Пакеты: случай доставки → состав.
// ---------------------------------------------------------------------------

const PACKS = [
  {
    id: 'boot',
    title: 'Boot — старт сессии',
    when: 'Один раз: расширение открывает новый чат или чат впервые привязан к воркспейсу.',
    deliveredBy: 'Расширение вставляет первым сообщением в чат.',
    budgetChars: 9000,
    // environment попал в boot из-за PATH_NOT_ALLOWED: границы путей агент
    // узнавал только методом отказов. Единственный владелец списка — этот блок,
    // второго рендера allowed/denied в реестре нет.
    blocks: ['identity', 'addressing', 'next_id', 'file_tree', 'commands', 'browser_tool', 'rules', 'agents_md', 'environment', 'deeper_layers', 'session_course']
  },
  {
    id: 'error',
    title: 'Error — разбор ошибки',
    when: 'Ситуативно: команда агента не распарсилась или не применилась.',
    deliveredBy: 'Gate встраивает в failure-отчёт; HTTP-пакет остаётся для страницы оператора.',
    budgetChars: 1800,
    blocks: ['error_explain']
  },
  {
    id: 'environment',
    title: 'Environment — среда по запросу',
    when: 'По запросу агента: include: environment в context request.',
    deliveredBy: 'Gate как секция context response.',
    budgetChars: 1200,
    blocks: ['environment']
  },
  {
    id: 'file_tree',
    title: 'File tree — дерево по запросу',
    when: 'По запросу агента: include: file_tree в context request (параметр depth, до 6).',
    deliveredBy: 'Gate как секция context response.',
    budgetChars: 8000,
    blocks: ['file_tree']
  },
  {
    id: 'reference',
    title: 'Reference — полная инструкция',
    when: 'По запросу агента (include: agent_instruction) или вручную из попапа.',
    deliveredBy: 'Gate как секция context response / попап.',
    budgetChars: 10000,
    blocks: ['identity', 'addressing', 'commands', 'browser_tool', 'rules', 'agents_md', 'environment', 'reference_details']
  }
];

// ---------------------------------------------------------------------------
// Триггеры: ЕДИНАЯ таблица «когда и почему контекст уходит агенту».
// Каждая запись в prompt_deliveries ссылается на trigger.id как причину.
// ---------------------------------------------------------------------------

const TRIGGERS = [
  {
    id: 'session-start',
    title: 'Новая сессия',
    when: 'Расширение открывает новый чат или чат впервые привязан к воркспейсу.',
    delivers: ['boot'],
    deliveredBy: 'Расширение первым сообщением в чат.'
  },
  {
    id: 'agent-idle',
    title: 'Агент простаивает',
    when: 'Gate видит завершённую работу, отсутствие pending delivery и runtime activity, а все live controllers подтверждают idle дольше заданного порога.',
    delivers: ['reminder'],
    deliveredBy: 'Gate атомарно создаёт session-scoped reminder Activity; extension только забирает обычную delivery.'
  },
  {
    id: 'command-report',
    title: 'Каждый отчёт',
    when: 'После каждой команды агента (claim доставки отчёта).',
    delivers: ['reminder'],
    cadence: { firstFull: true, fullEveryN: 8 },
    deliveredBy: 'Gate пришивает reminder к отчёту.'
  },
  {
    id: 'agents-md-changed',
    title: 'AGENTS.md актуализируется',
    when: 'При ближайшей delivery, если сессия ещё не видела AGENTS.md, его hash изменился или прошло 10 deliveries без повторения.',
    delivers: ['agents_md'],
    cadence: { fullEveryN: 10 },
    deliveredBy: 'Gate читает файл из canonical workspace и дошивает полный текст к delivery.'
  },
  {
    id: 'contract-version-changed',
    title: 'Обновились инструкции платформы',
    when: 'contractVersion последней полной инструкции сессии отстал от реестра (проверка при каждом отчёте).',
    delivers: ['reference'],
    deliveredBy: 'Gate дошивает свежий reference к отчёту.'
  },
  {
    id: 'error-report',
    title: 'Ошибка команды',
    when: 'Команда агента не распарсилась или не применилась.',
    delivers: ['error'],
    deliveredBy: 'Gate встраивает разбор прямо в failure-отчёт команды.'
  },
  {
    id: 'preview-failed',
    title: 'Превью упало после правки',
    when: 'После apply превью-рестарт вышел до готовности (observed.state=failed) с generation новее уже доставленного этой сессии.',
    delivers: ['error'],
    deliveredBy: 'Gate дошивает падение + хвост лога к отчёту; дедуп по previewFailedGeneration в трейсе доставки.'
  },
  {
    id: 'agent-request',
    title: 'Агент запросил сам',
    when: 'context request с include: agent_instruction | environment | file_tree.',
    delivers: ['reference', 'environment', 'file_tree'],
    deliveredBy: 'Gate секцией context response.'
  }
];

function triggerById(id) {
  return TRIGGERS.find((trigger) => trigger.id === id) || null;
}

// Каденс reminder'а: полный на первой доставке и каждой N-й, иначе урезанный.
function reminderPeriodicForOrdinal(ordinal) {
  const cadence = triggerById('command-report')?.cadence || {};
  const every = Math.max(1, Number(cadence.fullEveryN) || 8);
  const safeOrdinal = Math.max(1, Number(ordinal) || 1);
  return (cadence.firstFull !== false && safeOrdinal === 1) || safeOrdinal % every === 0;
}

function packById(id) {
  return PACKS.find((pack) => pack.id === id) || null;
}

// ---------------------------------------------------------------------------
// Рендер.
// ---------------------------------------------------------------------------

function renderBlock(block, ctx) {
  if (block.providedBy === 'extension') {
    return null; // runtime-слот: заполняет расширение
  }
  const text = String(block.render(ctx) || '').trim();
  return text || null;
}

function renderPack(packId, ctx) {
  const pack = packById(packId);
  if (!pack) throw new Error(`Unknown prompt pack: ${packId}. Supported: ${PACKS.map((item) => item.id).join(', ')}`);

  const blocks = [];
  const textParts = [];
  for (const blockId of pack.blocks) {
    const block = blockById(blockId);
    if (!block) continue;
    const text = renderBlock(block, ctx);
    blocks.push({
      id: block.id,
      title: block.title,
      layer: block.layer,
      providedBy: block.providedBy,
      dynamic: block.dynamic === true,
      slotHint: block.slotHint || null,
      chars: text ? text.length : 0,
      text
    });
    if (text) textParts.push(text);
  }

  const text = textParts.join('\n\n');
  return {
    ok: true,
    pack: pack.id,
    title: pack.title,
    contractVersion: ctx.contractVersion || CONTRACT_VERSION,
    workspaceId: ctx.workspaceId || null,
    budgetChars: pack.budgetChars,
    chars: text.length,
    overBudget: text.length > pack.budgetChars,
    blocks,
    text
  };
}

// Модель для страницы prompt-map: реестр как есть + отрендеренные превью.
function promptMapModel(ctx) {
  return {
    ok: true,
    contractVersion: CONTRACT_VERSION,
    generatedAt: new Date().toISOString(),
    workspaceId: ctx.workspaceId || null,
    source: 'server/src/prompt-registry.js',
    commands: COMMAND_IDS.map(commandById).map((command) => ({
      id: command.id,
      marker: command.marker,
      endMarker: command.endMarker,
      purpose: command.purpose,
      example: command.example(ctx, 0)
    })),
    blocks: BLOCKS.map((block) => ({
      id: block.id,
      title: block.title,
      layer: block.layer,
      providedBy: block.providedBy,
      dynamic: block.dynamic === true,
      slotHint: block.slotHint || null,
      usedBy: PACKS.filter((pack) => pack.blocks.includes(block.id)).map((pack) => pack.id)
    })),
    packs: PACKS.map((pack) => renderPack(pack.id, ctx)).map((rendered, index) => ({
      ...rendered,
      when: PACKS[index].when,
      deliveredBy: PACKS[index].deliveredBy
    })),
    triggers: TRIGGERS
  };
}

module.exports = {
  CONTRACT_VERSION,
  COMMAND_DELIVERY_CONTRACT,
  TASK_BLOCKING_CONTRACT,
  COMMAND_IDS,
  COMMANDS: COMMAND_IDS.map(commandById),
  BLOCKS,
  PACKS,
  TRIGGERS,
  agentsMdUpdateText,
  buildFileTree,
  buildPackContext,
  commandById,
  errorExplainText,
  loadAgentsMd,
  loadProjectState,
  projectReminderText,
  projectStateDigestText,
  projectStateFromRecords,
  nextCommandIdFromChanges,
  packById,
  promptMapModel,
  reminderPeriodicForOrdinal,
  renderPack,
  triggerById,
  workspaceCapabilities
};
