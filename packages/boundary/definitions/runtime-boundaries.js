'use strict';

const { defineBoundary } = require('../index');

function component(id, label, kind, description, does = [], not = []) {
  return { id, label, kind, description, does, not };
}

const C = {
  user: component(
    'user',
    'User',
    'human/operator',
    'Человек, который управляет проектом через extension UI и читает результат работы агента.',
    ['выбирает проект и сессию', 'пишет сообщения в Activity', 'создаёт задачи и идеи', 'принимает ручные решения', 'читает отчёты, ошибки и preview state'],
    ['не хранит состояние продукта', 'не исполняет protocol-команды', 'не является агентом'],
  ),
  llmChat: component(
    'llm-provider-chat',
    'LLM/provider chat',
    'browser/provider',
    'Чат провайдера, где агент генерирует ответы и command blocks.',
    ['показывает сообщения пользователя и агента', 'содержит protocol blocks', 'остаётся границей конкретной provider-сессии', 'показывает состояние генерации'],
    ['не хранит состояние продукта', 'не выбирает проект сам', 'не является доверенным executor'],
  ),
  sidepanel: component(
    'extension-sidepanel',
    'Sidepanel UI',
    'extension UI',
    'Тонкий интерфейс extension-next для Activity, Tasks, Auto, System и настроек Gate.',
    ['показывает server-owned state', 'отправляет пользовательские намерения background-контроллеру', 'держит только draft и временное UI-state', 'открывает серверную Architecture page'],
    ['не обращается к Gate напрямую', 'не читает provider DOM', 'не исполняет команды', 'не хранит durable product state'],
  ),
  content: component(
    'extension-content',
    'Content script',
    'provider DOM adapter',
    'Изолированный адаптер страницы провайдера: наблюдает чат и работает с composer.',
    ['определяет provider session', 'детектит завершённые V2 command blocks', 'читает generating state', 'вставляет текст и файлы в composer', 'подтверждает доставку по needles'],
    ['не обращается к Gate', 'не владеет automation loop', 'не хранит задачи и Activity'],
  ),
  background: component(
    'extension-background',
    'Extension background',
    'browser controller / service worker',
    'Главный extension-next controller между Sidepanel, Content script и Server / Gate.',
    ['владеет Auto loop и controller lease', 'маршрутизирует extension messages', 'вызывает Gate через boundary transport', 'держит Activity WebSocket', 'координирует delivery'],
    ['не рендерит UI', 'не манипулирует provider DOM напрямую', 'не хранит durable product state'],
  ),
  bridge: component(
    'webcontainer-offscreen',
    'WebContainer offscreen controller',
    'browser runtime controller',
    'Offscreen document extension-next, который держит singleton Gate-origin iframe и связывает его с background.',
    ['создаёт и переиспользует Gate-origin iframe', 'передаёт generation command и sources через postMessage', 'возвращает runtime state в background через chrome.runtime'],
    ['не хранит durable runtime state', 'не обращается к Store', 'не исполняет проектный код'],
  ),
  webcontainer: component(
    'webcontainer-host',
    'WebContainer host',
    'browser runner target',
    'Gate-origin iframe, который boot-ит WebContainer API, mount-ит sources и запускает preview process.',
    ['boot-ит WebContainer API', 'mount-ит переданные sources', 'запускает configured process', 'возвращает state, preview URL и bounded logs'],
    ['не является backend', 'не хранит durable product state', 'не выбирает workspace или runtime target'],
  ),
  server: component(
    'server-gate',
    'Server / Gate',
    'backend/source of truth',
    'Главный backend и source of truth продукта. Один Gate API авторизует extension-запросы, хранит durable state и маршрутизирует работу в runner.',
    ['проекты', 'provider sessions и bindings', 'задачи и идеи', 'команды, история и отчёты', 'activity/messages', 'artifact library', 'runtime settings', 'маршрутизация preview/apply/context/terminal в runners'],
    ['не рендерит extension UI', 'не хранит временный frontend cache', 'не исполняет arbitrary shell внутри server process', 'не заменяет DockerRunner/WebContainerRunner'],
  ),
  storage: component(
    'storage',
    'Storage',
    'persistence',
    'Долговременное состояние продукта.',
    ['записи базы данных', 'артефакты', 'история', 'аудит', 'snapshots/exports'],
    ['не исполняет код'],
  ),
  orchestrator: component(
    'runtime-orchestrator',
    'Runtime Orchestrator',
    'lifecycle layer',
    'Один Gate-owned lifecycle layer, который выбирает ровно один driver по workspace.runner.mode.',
    ['нормализует itera.runtime.v1', 'маршрутизирует status/ensure/start/stop/restart', 'выдаёт preview', 'выполняет afterApply', 'маршрутизирует browser claim/report'],
    ['не делает fallback между target', 'не хранит второй runtime state вне Gate Store'],
  ),
  webDriver: component(
    'webcontainer-driver',
    'WebContainer driver',
    'runtime driver',
    'Gate-owned driver, который хранит desired/observed runtime record и generation commands для browser host.',
    ['хранит desired state и generation', 'выдаёт bounded sources и runtime config через claim', 'валидирует generation и command id в report', 'нормализует preview URL, logs и state'],
    ['не запускает WebContainer внутри сервера', 'не хранит runtime state в extension'],
  ),
  dockerDriver: component(
    'docker-driver',
    'Docker driver',
    'runtime driver',
    'Серверный driver для контейнерного runtime.',
    ['запрашивает container runtime', 'связывает runner URL и projectId', 'маршрутизирует preview/status/logs'],
    ['не даёт агенту доступ к docker.sock'],
  ),
  container: component(
    'container-runner',
    'Container runner',
    'runner target',
    'Изолированный runner проекта в контейнере.',
    ['читает файлы проекта', 'пишет файлы через разрешённый контракт', 'запускает preview', 'возвращает логи и статус'],
    ['не хранит задачи, идеи, историю и library'],
  )
};

function members(group, names, direction = 'bidirectional') {
  return Object.fromEntries(names.map((name) => [name, { group, direction, description: name }]));
}

function merge(...objects) {
  return Object.assign({}, ...objects);
}

module.exports = [
  defineBoundary({
    id: 'user-sidepanel',
    title: 'User ↔ Sidepanel UI',
    from: C.user,
    to: C.sidepanel,
    transports: ['extension-ui'],
    evidence: ['extension-next/sidepanel.html', 'extension-next/sidepanel.js'],
    methods: merge(
      members('User → Sidepanel', ['написать Activity message', 'создать или изменить task', 'переставить task', 'включить или выключить Auto', 'изменить Gate settings', 'открыть Architecture'], 'user->sidepanel'),
      members('Sidepanel → User', ['показать Activity', 'показать task queue', 'показать Auto и session state', 'показать Gate health', 'показать ошибку и delivery state'], 'sidepanel->user')
    )
  }),

  defineBoundary({
    id: 'llm-chat-content',
    title: 'LLM/provider chat ↔ Content script',
    from: C.llmChat,
    to: C.content,
    transports: ['provider-dom'],
    evidence: ['extension-next/content.js'],
    methods: merge(
      members('Chat → Content', ['прочитать завершённый V2 command block', 'определить provider session key', 'прочитать generating state', 'просканировать видимый chat text'], 'chat->content'),
      members('Content → Chat', ['заполнить composer', 'прикрепить delivery files', 'нажать Send', 'подтвердить доставку по needles'], 'content->chat')
    )
  }),

  defineBoundary({
    id: 'sidepanel-background',
    title: 'Sidepanel UI ↔ Extension background',
    from: C.sidepanel,
    to: C.background,
    transports: ['chrome-runtime', 'boundary-transport'],
    evidence: ['extension-next/sidepanel.js', 'extension-next/background.js'],
    coverage: {
      methodSendSources: ['extension-next/sidepanel.js'],
      methodReceiveSources: ['extension-next/background.js'],
      eventSendSources: ['extension-next/background.js'],
      eventReceiveSources: ['extension-next/sidepanel.js']
    },
    methods: members('Sidepanel/extension → Background', [
      'ITERA_NEXT_ACTIVE_STATE',
      'ITERA_NEXT_ACTIVITY_INSPECT',
      'ITERA_NEXT_ACTIVITY_LOAD_MORE',
      'ITERA_NEXT_ACTIVITY_SEND_AGAIN',
      'ITERA_NEXT_ACTIVITY_STATE',
      'ITERA_NEXT_ARTIFACTS',
      'ITERA_NEXT_ARTIFACT_FILE',
      'ITERA_NEXT_ATTACH_ACTIVITY_FILES',
      'ITERA_NEXT_AUTOMATION_PLUGINS',
      'ITERA_NEXT_AUTO_STATE',
      'ITERA_NEXT_BIND_SESSION',
      'ITERA_NEXT_BROWSER_TABS',
      'ITERA_NEXT_CANCEL_THREAD_MESSAGE',
      'ITERA_NEXT_CLOSE_BROWSER_TABS',
      'ITERA_NEXT_CREATE_PROJECT',
      'ITERA_NEXT_CREATE_TASK_QUEUE',
      'ITERA_NEXT_GATE_HEALTH',
      'ITERA_NEXT_GET_SETTINGS',
      'ITERA_NEXT_IDEAS',
      'ITERA_NEXT_IMPORT_COMMAND',
      'ITERA_NEXT_MARK_THREAD_REPLY_READ',
      'ITERA_NEXT_MOVE_TASK_TO_QUEUE',
      'ITERA_NEXT_MUTATE_ARTIFACTS',
      'ITERA_NEXT_MUTATE_IDEAS',
      'ITERA_NEXT_MUTATE_RELOAD_JOB',
      'ITERA_NEXT_MUTATE_TASKS',
      'ITERA_NEXT_MUTATE_THREAD',
      'ITERA_NEXT_OPEN_PROJECT_SESSION',
      'ITERA_NEXT_OPEN_RUNTIME_PREVIEW',
      'ITERA_NEXT_PAIR_AUTO',
      'ITERA_NEXT_PAIR_CODE',
      'ITERA_NEXT_PENDING_DELIVERIES',
      'ITERA_NEXT_PROJECTS',
      'ITERA_NEXT_RELOAD_JOBS',
      'ITERA_NEXT_RESTART_GATE',
      'ITERA_NEXT_RUNTIME',
      'ITERA_NEXT_RUNTIME_ACTION',
      'ITERA_NEXT_SAVE_SETTINGS',
      'ITERA_NEXT_SEND_PROJECT_PROMPT',
      'ITERA_NEXT_SET_AUTOMATION_PLUGIN',
      'ITERA_NEXT_SET_SESSION_AUTO',
      'ITERA_NEXT_SET_TASK_QUEUE',
      'ITERA_NEXT_GUIDANCE',
      'ITERA_NEXT_MUTATE_GUIDANCE',
      'ITERA_NEXT_SKILLS',
      'ITERA_NEXT_TASKS',
      'ITERA_NEXT_TASK_ATTACHMENT',
      'ITERA_NEXT_THREAD',
      'ITERA_NEXT_THREADS',
      'ITERA_NEXT_THREAD_ATTACHMENT',
    ], 'sidepanel->background'),
    events: members('Background → Sidepanel', [
      'ITERA_NEXT_ACTIVE_TAB_CHANGED'
    ], 'background->sidepanel')
  }),

  defineBoundary({
    id: 'content-background',
    title: 'Content script ↔ Extension background',
    from: C.content,
    to: C.background,
    transports: ['chrome-runtime', 'chrome-tabs', 'boundary-transport'],
    evidence: ['extension-next/content.js', 'extension-next/background.js'],
    coverage: {
      methodSendSources: ['extension-next/background.js'],
      methodReceiveSources: ['extension-next/content.js'],
      eventSendSources: ['extension-next/content.js'],
      eventReceiveSources: ['extension-next/background.js']
    },
    methods: members('Background → Content', [
      'ITERA_NEXT_PING',
      'ITERA_NEXT_PROVIDER_STATE',
      'ITERA_NEXT_SCAN',
      'ITERA_NEXT_EVAL_SNAPSHOT',
      'ITERA_NEXT_ATTACH_FILES',
      'ITERA_NEXT_DELIVER_TEXT'
    ], 'background->content'),
    events: members('Content → Background', [
      'ITERA_NEXT_PROVIDER_STATE_CHANGED',
      'ITERA_NEXT_COMMAND_BLOCKS_DETECTED',
      'ITERA_NEXT_BROWSER_COMMAND_BLOCKS_DETECTED'
    ], 'content->background')
  }),

  defineBoundary({
    id: 'server-storage',
    title: 'Server / Gate ↔ Storage',
    from: C.server,
    to: C.storage,
    transports: ['database', 'object-storage'],
    evidence: ['server/src/store.js'],
    methods: merge(
      members('Server → Storage', ['сохранить проект', 'сохранить session binding', 'сохранить task/idea', 'сохранить command/result/response', 'сохранить user message', 'сохранить artifact/export', 'сохранить audit event'], 'server->storage'),
      members('Storage → Server', ['загрузить проект', 'загрузить binding', 'загрузить task queue', 'загрузить историю команд', 'загрузить activity', 'загрузить artifact/library', 'загрузить runtime settings'], 'storage->server')
    )
  }),

  defineBoundary({
    id: 'server-orchestrator',
    title: 'Server / Gate ↔ Runtime Orchestrator',
    from: C.server,
    to: C.orchestrator,
    transports: ['internal-call'],
    evidence: ['server/src/server.js', 'server/src/runtime-orchestrator.js'],
    methods: members('Server → Orchestrator', [
      'status(workspaceId)',
      'ensure(workspaceId)',
      'start(workspaceId)',
      'stop(workspaceId)',
      'restart(workspaceId)',
      'preview(workspaceId, path)',
      'afterApply(workspaceId)',
      'claim(workspaceId, clientId)',
      'report(workspaceId, report)'
    ], 'server->orchestrator')
  }),

  defineBoundary({
    id: 'orchestrator-container',
    title: 'Runtime Orchestrator ↔ Container driver',
    from: C.orchestrator,
    to: C.dockerDriver,
    transports: ['internal-call'],
    evidence: ['server/src/runtime-orchestrator.js', 'server/src/project-runner-client.js'],
    methods: merge(
      members('Orchestrator → Container driver', ['status', 'ensure', 'start', 'stop', 'restart', 'preview', 'afterApply'], 'orchestrator->driver'),
      members('Container driver → Orchestrator', ['itera.runtime.v1 state', 'preview response bytes', 'structured afterApply result'], 'driver->orchestrator')
    )
  }),

  defineBoundary({
    id: 'container-driver-runner',
    title: 'Container driver ↔ Container runner',
    from: C.dockerDriver,
    to: C.container,
    transports: ['runner-http'],
    evidence: [
      'server/src/project-runner-client.js',
      'server/src/project-runner.js',
      'server/src/compose-runners.js'
    ],
    methods: merge(
      members('Container driver → Runner', ['health', 'context', 'snapshot', 'files', 'git', 'terminal', 'app lifecycle', 'preview'], 'driver->runner'),
      members('Runner → Container driver', ['structured result', 'preview bytes', 'health', 'logs/status'], 'runner->driver')
    )
  }),

  defineBoundary({
    id: 'orchestrator-webcontainer',
    title: 'Runtime Orchestrator ↔ WebContainer driver',
    from: C.orchestrator,
    to: C.webDriver,
    transports: ['internal-call'],
    evidence: ['server/src/runtime-orchestrator.js', 'server/src/webcontainer-operation-broker.js'],
    methods: merge(
      members('Orchestrator → WebContainer driver', ['status', 'ensure', 'start', 'stop', 'restart', 'afterApply', 'claim', 'report'], 'orchestrator->driver'),
      members('WebContainer driver → Orchestrator', ['itera.runtime.v1 state', 'generation command and sources', 'validated browser observation'], 'driver->orchestrator')
    )
  }),

  defineBoundary({
    id: 'background-webcontainer-offscreen',
    title: 'Extension background ↔ WebContainer offscreen controller',
    from: C.background,
    to: C.bridge,
    transports: ['chrome-runtime', 'boundary-transport'],
    evidence: ['extension-next/background.js', 'extension-next/webcontainer-offscreen.js'],
    coverage: {
      methodLiteralSources: ['extension-next/background.js', 'extension-next/webcontainer-offscreen.js'],
      eventLiteralSources: ['extension-next/background.js', 'extension-next/webcontainer-offscreen.js']
    },
    methods: members('Background → Offscreen', ['ITERA_NEXT_WEBCONTAINER_FRAME_COMMAND'], 'background->offscreen'),
    events: members('Offscreen → Background', ['ITERA_NEXT_WEBCONTAINER_FRAME_STATE'], 'offscreen->background')
  }),

  defineBoundary({
    id: 'offscreen-webcontainer-host',
    title: 'WebContainer offscreen controller ↔ WebContainer host',
    from: C.bridge,
    to: C.webcontainer,
    transports: ['iframe', 'window-message', 'boundary-transport'],
    evidence: ['extension-next/webcontainer-offscreen.js', 'extension-next/webcontainer-host.js'],
    coverage: {
      methodLiteralSources: ['extension-next/webcontainer-offscreen.js', 'extension-next/webcontainer-host.js'],
      eventLiteralSources: ['extension-next/webcontainer-offscreen.js', 'extension-next/webcontainer-host.js']
    },
    methods: members('Offscreen → Host', ['ITERA_WEBCONTAINER_HOST_COMMAND_V1'], 'offscreen->host'),
    events: merge(
      members('Host → Offscreen envelope', ['ITERA_WEBCONTAINER_HOST_EVENT_V1'], 'host->offscreen'),
      members('Host runtime events', ['host-ready', 'starting', 'ready', 'stopped', 'failed'], 'host->offscreen')
    )
  })
];