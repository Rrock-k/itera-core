'use strict';

const transport = globalThis.IteraBoundaryTransport;
if (!transport) throw new Error('Boundary transport was not loaded.');

const tasksUi = globalThis.IteraTasksUi;
if (!tasksUi) throw new Error('Shared Tasks UI was not loaded.');

const telegramMode = location.pathname === '/telegram/tasks';
if (telegramMode) document.body?.classList.add('telegram-tasks-page');
let telegramWebApp = null;
const tasksApiPath = telegramMode ? '/api/telegram/tasks' : '/api/operator/tasks';

const taskCreateMount = document.getElementById('taskCreateMount');
if (!taskCreateMount) throw new Error('Shared task create mount was not found.');
taskCreateMount.innerHTML = tasksUi.taskCreateFormHtml();
const taskCreateHome = taskCreateMount.parentElement;

function restoreTaskCreateMount() {
  if (taskCreateHome && taskCreateMount.parentElement !== taskCreateHome) taskCreateHome.append(taskCreateMount);
}

function mountTaskCreateForm(queueId = state.taskCreateQueueId) {
  const id = String(queueId || '').trim();
  if (!id) return false;
  const slot = [...nodes.tasksBox.querySelectorAll('[data-task-create-slot]')]
    .find((node) => String(node.dataset.taskCreateSlot || '') === id);
  if (!slot) return false;
  slot.append(taskCreateMount);
  nodes.taskCreateQueueSelect.value = id;
  nodes.taskForm.hidden = false;
  return true;
}

const state = {
  workspaces: [],
  workspaceId: '',
  queues: [],
  taskQueueId: '',
  tasks: [],
  view: 'tasks',
  settingsOpen: false,
  taskArchiveOpen: false,
  taskArchiveSort: 'newest',
  taskCreateQueueId: '',
  collapsedTaskQueueIds: new Set(),
  loading: false,
  saving: false,
  workspaceSaving: false,
  folderLoading: false,
  folderPath: '',
  savingId: '',
  activeTaskId: '',
  detailView: null,
  detailReturnFocus: null,
  draggedTaskId: '',
  draggedTaskQueueId: '',
  pollTimer: null,
  telegramUser: null,
  telegramAccess: [],
  telegramAccessSaving: false,
  previewSaving: false,
  threads: [],
  threadDetail: null,
  activeThreadId: '',
  threadComposingNew: false,
  threadLoading: false,
  threadSaving: false
};

const nodes = {
  workspaceSelect: document.getElementById('workspaceSelect'),
  viewSwitcher: document.getElementById('viewSwitcher'),
  viewButtons: [...document.querySelectorAll('[data-view]')],
  settingsPanel: document.getElementById('settingsPanel'),
  settingsButton: document.getElementById('settingsButton'),
  settingsCloseButton: document.getElementById('settingsCloseButton'),
  tasksPanel: document.getElementById('tasksPanel'),
  taskQueueSelect: document.getElementById('taskQueueSelect'),
  taskQueueRenameButton: document.getElementById('taskQueueRenameButton'),
  taskQueueDeleteButton: document.getElementById('taskQueueDeleteButton'),
  workspaceAddButton: document.getElementById('workspaceAddButton'),
  previewPublicField: document.getElementById('previewPublicField'),
  previewPublicToggle: document.getElementById('previewPublicToggle'),
  workspaceForm: document.getElementById('workspaceForm'),
  workspaceNameInput: document.getElementById('workspaceNameInput'),
  workspaceIdInput: document.getElementById('workspaceIdInput'),
  workspaceRootInput: document.getElementById('workspaceRootInput'),
  workspaceBrowseButton: document.getElementById('workspaceBrowseButton'),
  workspaceFolderPicker: document.getElementById('workspaceFolderPicker'),
  workspaceFolderPath: document.getElementById('workspaceFolderPath'),
  workspaceFolderList: document.getElementById('workspaceFolderList'),
  workspaceFolderUpButton: document.getElementById('workspaceFolderUpButton'),
  workspaceFolderUseButton: document.getElementById('workspaceFolderUseButton'),
  workspaceRuntimeSelect: document.getElementById('workspaceRuntimeSelect'),
  workspaceAddStatus: document.getElementById('workspaceAddStatus'),
  workspaceCancelButton: document.getElementById('workspaceCancelButton'),
  workspaceSubmitButton: document.getElementById('workspaceSubmitButton'),
  pageMeta: document.getElementById('pageMeta'),
  tasksMeta: document.getElementById('tasksMeta'),
  tasksBox: document.getElementById('tasksBox'),
  taskForm: document.getElementById('taskCreateForm'),
  taskCreateQueueSelect: document.getElementById('taskCreateQueueSelect'),
  taskTitleInput: document.getElementById('taskTitleInput'),
  taskNotesInput: document.getElementById('taskNotesInput'),
  taskCreateStatus: document.getElementById('taskCreateStatus'),
  taskCancelButton: document.getElementById('taskCancelButton'),
  taskAddLaterButton: document.getElementById('taskAddLaterButton'),
  taskAddNextButton: document.getElementById('taskAddNextButton'),
  refreshButton: document.getElementById('refreshButton'),
  telegramAccessPanel: document.getElementById('telegramAccessPanel'),
  telegramAccessForm: document.getElementById('telegramAccessForm'),
  telegramAccessInput: document.getElementById('telegramAccessInput'),
  telegramAccessGrantButton: document.getElementById('telegramAccessGrantButton'),
  telegramAccessList: document.getElementById('telegramAccessList'),
  threadsPanel: document.getElementById('threadsPanel'),
  threadsMeta: document.getElementById('threadsMeta'),
  threadsList: document.getElementById('threadsList'),
  threadConversation: document.getElementById('threadConversation'),
  threadTitle: document.getElementById('threadTitle'),
  threadTaskLink: document.getElementById('threadTaskLink'),
  threadMessages: document.getElementById('threadMessages'),
  threadForm: document.getElementById('threadForm'),
  threadInput: document.getElementById('threadInput'),
  threadSendButton: document.getElementById('threadSendButton'),
  threadNewButton: document.getElementById('threadNewButton'),
  threadPrepareButton: document.getElementById('threadPrepareButton'),
  threadAcceptButton: document.getElementById('threadAcceptButton'),
  threadBackButton: document.getElementById('threadBackButton'),
  threadEmptyState: document.getElementById('threadEmptyState'),
  errorToast: document.getElementById('errorToast')
};

if (telegramMode) {
  if (nodes.workspaceAddButton) nodes.workspaceAddButton.hidden = true;
  if (nodes.previewPublicField) nodes.previewPublicField.hidden = true;
  if (nodes.workspaceForm) nodes.workspaceForm.hidden = true;
  if (nodes.telegramAccessPanel) nodes.telegramAccessPanel.hidden = true;
  if (nodes.threadsPanel) nodes.threadsPanel.hidden = true;
  if (nodes.viewSwitcher) nodes.viewSwitcher.hidden = true;
  if (nodes.settingsButton) nodes.settingsButton.hidden = true;
  if (nodes.settingsPanel) nodes.settingsPanel.hidden = true;
} else if (nodes.telegramAccessPanel) {
  nodes.telegramAccessPanel.hidden = false;
}

function showError(error) {
  const message = tasksUi.compactText(error?.message || error || 'Unknown error.', 500);
  nodes.errorToast.textContent = message;
  nodes.errorToast.hidden = false;
  clearTimeout(showError.timer);
  showError.timer = setTimeout(() => {
    nodes.errorToast.hidden = true;
  }, 6500);
}

async function initializeTelegramWebApp() {
  if (!telegramMode) return;

  if (!globalThis.Telegram?.WebApp) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://telegram.org/js/telegram-web-app.js';
      script.async = true;
      script.addEventListener('load', resolve, { once: true });
      script.addEventListener('error', () => reject(new Error('Could not load Telegram WebApp SDK.')), { once: true });
      document.head.append(script);
    });
  }

  telegramWebApp = globalThis.Telegram?.WebApp || null;
  if (!telegramWebApp) throw new Error('Open this page from the configured Telegram bot.');
  telegramWebApp.ready?.();
  telegramWebApp.expand?.();
}

async function request(pathname, options = {}) {
  const headers = options.body === undefined ? {} : { 'Content-Type': 'application/json' };
  if (telegramMode) {
    const initData = String(telegramWebApp?.initData || '').trim();
    if (!initData) throw new Error('Open this page from the configured Telegram bot.');
    headers['X-Telegram-Init-Data'] = initData;
  }

  const response = await transport.http(pathname, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.error?.message || data.error || `HTTP ${response.status}`);
  }
  return data;
}

function renderTelegramAccess() {
  if (telegramMode || !nodes.telegramAccessList) return;
  nodes.telegramAccessGrantButton.disabled = state.telegramAccessSaving || !state.workspaceId;
  nodes.telegramAccessInput.disabled = state.telegramAccessSaving || !state.workspaceId;
  if (!state.workspaceId) {
    nodes.telegramAccessList.innerHTML = '<span class="telegram-access-empty">Select a project.</span>';
    return;
  }
  nodes.telegramAccessList.innerHTML = state.telegramAccess.length
    ? state.telegramAccess.map((record) => (
        '<span class="telegram-access-item">'
        + '<code>' + tasksUi.escapeHtml(record.telegramUserId) + '</code>'
        + '<button type="button" data-telegram-access-revoke="' + tasksUi.escapeHtml(record.telegramUserId) + '">Revoke</button>'
        + '</span>'
      )).join('')
    : '<span class="telegram-access-empty">No users granted.</span>';
}

async function loadTelegramAccess() {
  if (telegramMode || !state.workspaceId) {
    state.telegramAccess = [];
    renderTelegramAccess();
    return;
  }
  const query = new URLSearchParams({ workspaceId: state.workspaceId });
  const data = await request('/api/operator/telegram-project-access?' + query.toString());
  state.telegramAccess = Array.isArray(data.records) ? data.records : [];
  renderTelegramAccess();
}

async function mutateTelegramAccess(op, telegramUserId) {
  if (telegramMode || state.telegramAccessSaving) return;
  if (!state.workspaceId) throw new Error('Project is not selected.');
  const userId = String(telegramUserId || '').trim();
  if (!/^\d+$/.test(userId)) throw new Error('Telegram user ID must be numeric.');
  state.telegramAccessSaving = true;
  renderTelegramAccess();
  try {
    const data = await request('/api/operator/telegram-project-access', {
      method: 'POST',
      body: { workspaceId: state.workspaceId, op, telegramUserId: userId }
    });
    state.telegramAccess = Array.isArray(data.records) ? data.records : [];
    if (op === 'grant') nodes.telegramAccessForm.reset();
  } finally {
    state.telegramAccessSaving = false;
    renderTelegramAccess();
  }
}

function workspaceLabel(workspace = {}) {
  const id = String(workspace.id || '').trim();
  const name = String(workspace.name || workspace.label || id).trim();
  return name && name !== id ? `${name} · ${id}` : id;
}

function taskQueueLabel(queue = {}) {
  return tasksUi.taskQueueLabel(queue);
}

function selectedTaskQueue() {
  const taskQueueId = String(state.taskQueueId || '').trim();
  return state.queues.find((queue) => String(queue?.id || '').trim() === taskQueueId) || null;
}

function syncTaskQueueActions() {
  const queue = selectedTaskQueue();
  const mutable = Boolean(queue && queue.system !== true && String(queue.id || '').trim() !== 'main');
  if (nodes.taskQueueRenameButton) nodes.taskQueueRenameButton.disabled = state.saving || state.loading || !mutable;
  if (nodes.taskQueueDeleteButton) nodes.taskQueueDeleteButton.disabled = state.saving || state.loading || !mutable;
}

function requestedWorkspaceId() {
  return String(new URL(location.href).searchParams.get('workspace') || '').trim();
}

function requestedTaskQueueId() {
  const params = new URL(location.href).searchParams;
  return String(params.get('queue') || params.get('taskQueueId') || '').trim();
}

function requestedView() {
  const view = String(new URL(location.href).searchParams.get('view') || '').trim().toLowerCase();
  return view === 'threads' ? 'threads' : 'tasks';
}

function updateLocation(workspaceId, taskQueueId = '', view = state.view) {
  const url = new URL(location.href);
  if (workspaceId) url.searchParams.set('workspace', workspaceId);
  else url.searchParams.delete('workspace');
  if (taskQueueId) url.searchParams.set('queue', taskQueueId);
  else url.searchParams.delete('queue');
  if (!telegramMode && view === 'threads') url.searchParams.set('view', 'threads');
  else url.searchParams.delete('view');
  url.searchParams.delete('taskQueueId');
  history.replaceState(null, '', url);
}

function setView(view = 'tasks', options = {}) {
  const nextView = !telegramMode && String(view || '').toLowerCase() === 'threads' ? 'threads' : 'tasks';
  state.view = nextView;
  nodes.tasksPanel.hidden = nextView !== 'tasks';
  if (nodes.threadsPanel) nodes.threadsPanel.hidden = telegramMode || nextView !== 'threads';
  nodes.viewButtons.forEach((button) => {
    const active = button.dataset.view === nextView;
    button.classList.toggle('is-active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  document.body.classList.toggle('is-threads-view', nextView === 'threads');
  updateLocation(state.workspaceId, state.taskQueueId, nextView);
  if (nextView === 'threads') {
    loadThreads().catch(showError);
    if (options.focus === true) nodes.threadNewButton?.focus();
  } else if (options.focus === true) {
    nodes.tasksBox?.focus?.();
  }
}

function setSettingsOpen(open) {
  if (telegramMode || !nodes.settingsPanel || !nodes.settingsButton) return;
  state.settingsOpen = open === true;
  nodes.settingsPanel.hidden = !state.settingsOpen;
  nodes.settingsButton.setAttribute('aria-expanded', state.settingsOpen ? 'true' : 'false');
  nodes.settingsButton.textContent = state.settingsOpen ? 'Close' : 'Settings';
  if (state.settingsOpen) setTimeout(() => nodes.taskQueueSelect?.focus(), 0);
}

function statePanel(title, description, tone = 'muted') {
  return [
    `<div class="state-panel is-${tasksUi.escapeHtml(tone)}">`,
    '<div class="state-content">',
    `<strong class="state-title">${tasksUi.escapeHtml(title)}</strong>`,
    `<p class="state-description">${tasksUi.escapeHtml(description)}</p>`,
    '</div>',
    '</div>'
  ].join('');
}

function setCreateOpen(open, queueId = state.taskCreateQueueId) {
  const visible = open === true;
  const nextQueueId = String(queueId || '').trim();
  state.taskCreateQueueId = visible ? nextQueueId : '';
  if (visible && !state.taskCreateQueueId) return;
  if (visible) state.collapsedTaskQueueIds.delete(state.taskCreateQueueId);
  else {
    nodes.taskForm.reset();
    nodes.taskForm.hidden = true;
    restoreTaskCreateMount();
    setCreateStatus('');
  }
  renderTasks();
  if (visible) setTimeout(() => nodes.taskTitleInput.focus(), 0);
}

function setCreateStatus(text = '', tone = '') {
  nodes.taskCreateStatus.textContent = String(text || '');
  nodes.taskCreateStatus.className = ['task-create-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function syncPreviewPublicToggle() {
  if (!nodes.previewPublicToggle) return;
  const workspace = state.workspaces.find((item) => String(item?.id || '') === state.workspaceId) || null;
  const containerRuntime = workspace?.runtimeTarget === 'container';
  nodes.previewPublicToggle.checked = workspace?.previewPublic === true;
  nodes.previewPublicToggle.disabled = telegramMode || !workspace || !containerRuntime || state.previewSaving || state.workspaceSaving;
  if (nodes.previewPublicField) {
    nodes.previewPublicField.title = containerRuntime
      ? 'Expose this project through the Gate public origin.'
      : 'Public preview is available only for container runtimes.';
  }
}

async function updatePreviewPublic() {
  if (telegramMode || state.previewSaving || !state.workspaceId) return;
  const previewPublic = nodes.previewPublicToggle.checked === true;
  state.previewSaving = true;
  syncPreviewPublicToggle();
  try {
    const data = await request('/api/operator/workspaces', {
      method: 'PATCH',
      body: { workspaceId: state.workspaceId, previewPublic }
    });
    state.workspaces = Array.isArray(data.workspaces) ? data.workspaces : state.workspaces;
  } catch (error) {
    nodes.previewPublicToggle.checked = !previewPublic;
    throw error;
  } finally {
    state.previewSaving = false;
    syncPreviewPublicToggle();
  }
}

function setWorkspaceStatus(text = '', tone = '') {
  nodes.workspaceAddStatus.textContent = String(text || '');
  nodes.workspaceAddStatus.className = ['workspace-add-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function setWorkspaceFormOpen(open) {
  if (!nodes.workspaceForm || !nodes.workspaceAddButton) return;
  const visible = open === true;
  nodes.workspaceForm.hidden = !visible;
  nodes.workspaceAddButton.textContent = visible ? 'Close' : 'Add folder';
  nodes.workspaceAddButton.setAttribute('aria-expanded', visible ? 'true' : 'false');
  if (visible) setTimeout(() => nodes.workspaceNameInput.focus(), 0);
  else {
    setWorkspaceStatus('');
    setWorkspaceFolderPickerOpen(false);
  }
}

function setWorkspaceFolderPickerOpen(open) {
  if (!nodes.workspaceFolderPicker || !nodes.workspaceBrowseButton) return;
  const visible = open === true;
  nodes.workspaceFolderPicker.hidden = !visible;
  nodes.workspaceBrowseButton.setAttribute('aria-expanded', visible ? 'true' : 'false');
}

function workspaceFolderState(title, description = '') {
  return [
    '<div class="workspace-folder-state">',
    `<strong>${tasksUi.escapeHtml(title)}</strong>`,
    description ? `<span>${tasksUi.escapeHtml(description)}</span>` : '',
    '</div>'
  ].join('');
}

async function loadWorkspaceFolders(folderPath = '') {
  if (state.folderLoading) return;
  state.folderLoading = true;
  nodes.workspaceBrowseButton.disabled = true;
  nodes.workspaceFolderUpButton.disabled = true;
  nodes.workspaceFolderUseButton.disabled = true;
  nodes.workspaceFolderList.innerHTML = workspaceFolderState('Loading folders…');

  try {
    const requestedPath = String(folderPath || '').trim();
    const query = requestedPath
      ? `?${new URLSearchParams({ path: requestedPath }).toString()}`
      : '';
    const data = await request(`/api/operator/folders${query}`);
    state.folderPath = String(data.path || '').trim();
    nodes.workspaceFolderPath.textContent = state.folderPath;
    nodes.workspaceFolderUpButton.dataset.path = String(data.parentPath || '');

    const directories = Array.isArray(data.directories) ? data.directories : [];
    nodes.workspaceFolderList.innerHTML = directories.length
      ? directories.map((directory) => (
          `<button type="button" class="workspace-folder-item" data-folder-path="${tasksUi.escapeHtml(directory.path)}">` +
          `<span aria-hidden="true">›</span>${tasksUi.escapeHtml(directory.name)}` +
          '</button>'
        )).join('')
      : workspaceFolderState('No subfolders', 'You can select the current folder.');
  } finally {
    state.folderLoading = false;
    nodes.workspaceBrowseButton.disabled = state.workspaceSaving;
    nodes.workspaceFolderUpButton.disabled = state.workspaceSaving || !nodes.workspaceFolderUpButton.dataset.path;
    nodes.workspaceFolderUseButton.disabled = state.workspaceSaving || !state.folderPath;
  }
}

function useWorkspaceFolder() {
  if (!state.folderPath) return;
  nodes.workspaceRootInput.value = state.folderPath;
  if (!String(nodes.workspaceNameInput.value || '').trim()) {
    const suggestedName = state.folderPath.split(/[\\/]/).filter(Boolean).at(-1) || '';
    nodes.workspaceNameInput.value = suggestedName;
  }
  setWorkspaceFolderPickerOpen(false);
  nodes.workspaceRootInput.focus();
}

function setWorkspaceSaving(saving) {
  state.workspaceSaving = saving === true;
  [
    nodes.workspaceSelect,
    nodes.workspaceAddButton,
    nodes.workspaceNameInput,
    nodes.workspaceIdInput,
    nodes.workspaceRootInput,
    nodes.workspaceBrowseButton,
    nodes.workspaceFolderUpButton,
    nodes.workspaceFolderUseButton,
    nodes.workspaceRuntimeSelect,
    nodes.workspaceCancelButton,
    nodes.workspaceSubmitButton
  ].forEach((node) => {
    if (node) node.disabled = state.workspaceSaving;
  });
  if (!state.workspaceSaving) nodes.workspaceSelect.disabled = state.workspaces.length === 0;
  syncPreviewPublicToggle();
}

async function registerWorkspace() {
  if (state.workspaceSaving) return;
  const name = String(nodes.workspaceNameInput.value || '').trim();
  const id = String(nodes.workspaceIdInput.value || '').trim();
  const rootPath = String(nodes.workspaceRootInput.value || '').trim();
  const runtimeMode = String(nodes.workspaceRuntimeSelect.value || 'container').trim();

  if (!name) {
    setWorkspaceStatus('Add a project name.', 'error');
    nodes.workspaceNameInput.focus();
    return;
  }
  if (!rootPath) {
    setWorkspaceStatus('Add an absolute server path.', 'error');
    nodes.workspaceRootInput.focus();
    return;
  }

  setWorkspaceSaving(true);
  setWorkspaceStatus('Registering…');
  let data;
  try {
    data = await request('/api/operator/workspaces', {
      method: 'POST',
      body: {
        name,
        ...(id ? { id } : {}),
        rootPath,
        runner: { mode: runtimeMode }
      }
    });
    applyWorkspaceData({
      workspaces: data.workspaces,
      workspaceId: data.workspace?.id,
      queues: [],
      taskQueueId: '',
      allItems: []
    });
    state.tasks = [];
    renderTasks();
    nodes.workspaceForm.reset();
    nodes.workspaceRuntimeSelect.value = 'container';
    state.folderPath = '';
    setWorkspaceFolderPickerOpen(false);
    setWorkspaceStatus('Workspace ready.', 'success');
  } finally {
    setWorkspaceSaving(false);
  }

  await loadTasks().catch(showError);
}

function setSaving(saving, taskId = '') {
  state.saving = saving === true;
  state.savingId = state.saving ? String(taskId || '') : '';
  [
    nodes.workspaceSelect,
    nodes.taskQueueSelect,
    nodes.taskCreateQueueSelect,
    nodes.taskTitleInput,
    nodes.taskNotesInput,
    nodes.taskCancelButton,
    nodes.taskAddLaterButton,
    nodes.taskAddNextButton
  ].forEach((node) => {
    if (node) node.disabled = state.saving;
  });
  syncTaskQueueActions();
}

function renderTasks() {
  const telegramIdentity = state.telegramUser
    ? state.telegramUser.username
      ? `@${state.telegramUser.username}`
      : [state.telegramUser.firstName, state.telegramUser.lastName].filter(Boolean).join(' ') || `Telegram ${state.telegramUser.id}`
    : '';
  nodes.pageMeta.textContent = state.workspaceId
    ? `${state.workspaceId} · ${telegramIdentity || 'Gate-owned project queue'}`
    : telegramIdentity || 'Gate-owned project queue';

  restoreTaskCreateMount();

  if (!state.workspaceId) {
    nodes.tasksMeta.textContent = 'No project selected';
    nodes.tasksBox.innerHTML = statePanel('No project', 'Create or select a project to add tasks.');
    return;
  }

  const view = tasksUi.taskQueuesView(state.queues, state.tasks, {
    selectedQueueId: state.taskQueueId,
    collapsedQueueIds: state.collapsedTaskQueueIds,
    createQueueId: state.taskCreateQueueId,
    mutationBusy: state.saving,
    busyId: state.savingId,
    archiveOpen: state.taskArchiveOpen,
    archiveSort: state.taskArchiveSort,
    selectable: true,
    selectionDisabled: state.saving || state.loading,
    selectedLabel: 'Current',
    selectLabel: 'Use',
    emptyLabel: 'No tasks in this queue'
  });
  nodes.tasksMeta.textContent = view.meta;
  nodes.tasksBox.innerHTML = view.html || statePanel('No tasks yet', 'New project tasks will appear here.');

  if (state.taskCreateQueueId) mountTaskCreateForm(state.taskCreateQueueId);
}

function applyWorkspaceData(data = {}) {
  if (Array.isArray(data.workspaces)) state.workspaces = data.workspaces;
  if (data.workspaceId !== undefined) state.workspaceId = String(data.workspaceId || '').trim();
  if (Array.isArray(data.queues)) state.queues = data.queues;
  if (data.taskQueueId !== undefined) state.taskQueueId = String(data.taskQueueId || '').trim();
  if (Array.isArray(data.allItems)) state.tasks = data.allItems;
  state.telegramUser = data.telegramUser && typeof data.telegramUser === 'object'
    ? data.telegramUser
    : state.telegramUser;

  nodes.workspaceSelect.innerHTML = state.workspaces.length
    ? state.workspaces.map((workspace) => (
        `<option value="${tasksUi.escapeHtml(workspace.id)}">${tasksUi.escapeHtml(workspaceLabel(workspace))}</option>`
      )).join('')
    : '<option value="">No projects</option>';
  nodes.workspaceSelect.value = state.workspaceId;
  nodes.workspaceSelect.disabled = state.workspaces.length === 0;
  syncPreviewPublicToggle();

  const queueOptions = tasksUi.taskQueueOptions(state.queues, state.taskQueueId);
  nodes.taskQueueSelect.innerHTML = queueOptions;
  nodes.taskQueueSelect.value = state.taskQueueId;
  nodes.taskQueueSelect.disabled = state.queues.length === 0;
  nodes.taskCreateQueueSelect.value = state.taskCreateQueueId || state.taskQueueId;
  nodes.taskCreateQueueSelect.disabled = state.queues.length === 0;
  syncTaskQueueActions();
  updateLocation(state.workspaceId, state.taskQueueId);
}

async function loadTasks(options = {}) {
  if (!state.workspaceId || state.loading || state.saving || state.workspaceSaving) return;
  state.loading = true;
  nodes.refreshButton.disabled = true;
  syncTaskQueueActions();
  nodes.tasksMeta.textContent = 'Loading the project roadmap…';
  try {
    const query = new URLSearchParams({ workspaceId: state.workspaceId });
    if (state.taskQueueId) query.set('taskQueueId', state.taskQueueId);
    const data = await request(`${tasksApiPath}?${query.toString()}`);
    applyWorkspaceData(data);
    renderTasks();
    if (options.focusTitle === true) nodes.taskTitleInput.focus();
  } finally {
    state.loading = false;
    nodes.refreshButton.disabled = false;
    syncTaskQueueActions();
  }
}

async function loadInitialTasks() {
  const params = new URLSearchParams();
  const requested = requestedWorkspaceId();
  const requestedQueue = requestedTaskQueueId();
  if (requested) params.set('workspaceId', requested);
  if (requestedQueue) params.set('taskQueueId', requestedQueue);
  const query = params.size ? `?${params.toString()}` : '';
  applyWorkspaceData(await request(`${tasksApiPath}${query}`));
  setView(state.view);
  renderTasks();
  renderThreads();
}

function threadById(id = '') {
  const threadId = String(id || '').trim();
  return state.threads.find((thread) => String(thread?.id || '') === threadId) || null;
}

function threadMessageHtml(message = {}) {
  const role = String(message.role || 'user').trim().toLowerCase() === 'agent' ? 'agent' : 'user';
  const stateLabel = String(message.state || '').trim();
  const meta = [role === 'agent' ? 'Agent' : 'You', stateLabel].filter(Boolean).join(' · ');
  return [
    `<article class="thread-message is-${role}">`,
    `<small>${tasksUi.escapeHtml(meta)}</small>`,
    `<div>${tasksUi.escapeHtml(message.text || '').replace(/\n/g, '<br>')}</div>`,
    '</article>'
  ].join('');
}

function renderThreads() {
  if (telegramMode || !nodes.threadsPanel) return;
  nodes.threadsMeta.textContent = state.workspaceId
    ? `${state.threads.length} thread${state.threads.length === 1 ? '' : 's'} · Gate-owned`
    : 'No project selected';
  nodes.threadNewButton.disabled = state.threadSaving || !state.workspaceId;

  if (!state.workspaceId) {
    nodes.threadsList.innerHTML = statePanel('No project', 'Select a project to open Threads.');
    nodes.threadConversation.hidden = true;
    return;
  }

  nodes.threadsList.innerHTML = state.threads.length
    ? state.threads.map((thread) => {
        const active = thread.id === state.activeThreadId && !state.threadComposingNew;
        const latest = tasksUi.compactText(thread.latestMessage?.text || 'No messages yet', 90);
        const badges = [
          thread.unreadCount ? `<span>${Number(thread.unreadCount)} unread</span>` : '',
          thread.contextRef?.kind === 'task' ? `<span>${tasksUi.escapeHtml(thread.contextRef.id)}</span>` : '',
          thread.pendingMessageId ? '<span>Waiting</span>' : ''
        ].filter(Boolean).join('');
        return [
          `<button type="button" class="thread-list-item${active ? ' is-active' : ''}" data-thread-open="${tasksUi.escapeHtml(thread.id)}">`,
          `<strong>${tasksUi.escapeHtml(thread.title || 'Untitled thread')}</strong>`,
          `<small>${tasksUi.escapeHtml(latest)}</small>`,
          badges ? `<span class="thread-list-badges">${badges}</span>` : '',
          '</button>'
        ].join('');
      }).join('')
    : statePanel('No threads yet', 'Start a project conversation with the agent.');

  const detail = state.threadDetail;
  const composing = state.threadComposingNew;
  const conversationOpen = composing || Boolean(state.activeThreadId);
  const layout = nodes.threadsPanel?.querySelector('.threads-layout');
  layout?.classList.toggle('has-conversation', conversationOpen);
  if (nodes.threadEmptyState) nodes.threadEmptyState.hidden = conversationOpen;
  if (!conversationOpen) {
    nodes.threadConversation.hidden = true;
    return;
  }

  nodes.threadConversation.hidden = false;
  nodes.threadTitle.textContent = composing
    ? 'New thread'
    : detail?.thread?.title || threadById(state.activeThreadId)?.title || 'Thread';
  nodes.threadTaskLink.textContent = detail?.thread?.contextRef?.kind === 'task'
    ? `Task ${detail.thread.contextRef.id}`
    : '';
  nodes.threadMessages.innerHTML = composing
    ? statePanel('New thread', 'The first message creates the Thread in Gate.')
    : detail
      ? detail.messages.map(threadMessageHtml).join('')
      : statePanel('Loading thread…', 'Reading messages from Gate.');

  const pending = Boolean(detail?.thread?.pendingMessageId);
  const accepted = detail?.thread?.contextRef?.kind === 'task';
  const hasDraft = Boolean(detail?.thread?.taskDraft);
  nodes.threadPrepareButton.hidden = composing || accepted;
  nodes.threadPrepareButton.disabled = state.threadSaving || pending || !detail;
  nodes.threadAcceptButton.hidden = composing || accepted || !hasDraft;
  nodes.threadAcceptButton.disabled = state.threadSaving || pending || !hasDraft;
  nodes.threadInput.disabled = state.threadSaving || pending;
  nodes.threadSendButton.disabled = state.threadSaving || pending;
  nodes.threadInput.placeholder = pending
    ? 'Waiting for the agent reply…'
    : composing
      ? 'Start a new Thread'
      : 'Continue this Thread';
}

async function loadThreadDetail(threadId = state.activeThreadId) {
  const id = String(threadId || '').trim();
  if (telegramMode || !state.workspaceId || !id) return;
  const query = new URLSearchParams({ workspaceId: state.workspaceId, threadId: id });
  const data = await request(`/api/operator/threads?${query.toString()}`);
  if (state.activeThreadId !== id || state.threadComposingNew) return;
  state.threadDetail = {
    thread: data.thread,
    messages: Array.isArray(data.messages) ? data.messages : []
  };
  renderThreads();
}

async function loadThreads() {
  if (telegramMode || !state.workspaceId || state.threadLoading || state.threadSaving) return;
  state.threadLoading = true;
  try {
    const query = new URLSearchParams({ workspaceId: state.workspaceId });
    const data = await request(`/api/operator/threads?${query.toString()}`);
    state.threads = Array.isArray(data.items) ? data.items : [];
    if (state.activeThreadId && !threadById(state.activeThreadId)) {
      state.activeThreadId = '';
      state.threadDetail = null;
    }
    renderThreads();
    if (state.activeThreadId && !state.threadComposingNew) {
      await loadThreadDetail(state.activeThreadId);
    }
  } finally {
    state.threadLoading = false;
  }
}

async function openThread(threadId = '') {
  const id = String(threadId || '').trim();
  if (!id) return;
  state.activeThreadId = id;
  state.threadComposingNew = false;
  state.threadDetail = null;
  renderThreads();
  await loadThreadDetail(id);
  nodes.threadInput.focus();
}

function startNewThread() {
  if (!state.workspaceId || state.threadSaving) return;
  state.activeThreadId = '';
  state.threadDetail = null;
  state.threadComposingNew = true;
  nodes.threadForm.reset();
  renderThreads();
  nodes.threadInput.focus();
}

async function mutateThread(action, extra = {}) {
  if (telegramMode || state.threadSaving) return;
  if (!state.workspaceId) throw new Error('Project is not selected.');
  state.threadSaving = true;
  renderThreads();
  try {
    const data = await request('/api/operator/threads', {
      method: 'POST',
      body: {
        workspaceId: state.workspaceId,
        action,
        ...(state.activeThreadId ? { threadId: state.activeThreadId } : {}),
        ...extra
      }
    });
    const nextThreadId = String(data.thread?.id || state.activeThreadId || '').trim();
    if (Array.isArray(data.allItems)) {
      state.tasks = data.allItems;
      if (Array.isArray(data.queues)) state.queues = data.queues;
      renderTasks();
    }
    if (nextThreadId) {
      state.activeThreadId = nextThreadId;
      state.threadComposingNew = false;
    }
    nodes.threadForm.reset();
  } finally {
    state.threadSaving = false;
  }
  await loadThreads();
}

async function mutateTaskQueue(action = '') {
  if (state.saving) return;
  if (!state.workspaceId) throw new Error('Project is not selected.');
  const queue = selectedTaskQueue();
  if (!queue || queue.system === true || String(queue.id || '').trim() === 'main') {
    throw new Error('The Main task queue cannot be edited or deleted.');
  }

  const queueAction = String(action || '').trim().toLowerCase();
  const name = String(queue.name || queue.id || '').trim();
  let nextName = '';
  if (queueAction === 'rename') {
    const input = prompt('Queue name', name);
    if (input === null) return;
    nextName = String(input || '').trim();
    if (!nextName) throw new Error('Task queue name is required.');
    if (nextName === name) return;
  } else if (queueAction === 'delete') {
    const taskCount = Math.max(0, Number(queue.taskCount || 0) || 0);
    const sessionCount = Math.max(0, Number(queue.sessionCount || 0) || 0);
    const detail = [
      taskCount ? `${taskCount} task${taskCount === 1 ? '' : 's'}` : '',
      sessionCount ? `${sessionCount} session${sessionCount === 1 ? '' : 's'}` : ''
    ].filter(Boolean).join(' and ');
    if (!confirm(`Delete “${name}”?${detail ? ` Its ${detail} will move to Main.` : ''}`)) return;
  } else {
    throw new Error('Unknown task queue action.');
  }

  setSaving(true);
  try {
    const data = await request(tasksApiPath, {
      method: 'POST',
      body: {
        workspaceId: state.workspaceId,
        queueAction,
        taskQueueId: queue.id,
        ...(queueAction === 'rename' ? { name: nextName } : {})
      }
    });
    applyWorkspaceData(data);
    closeTaskDetail();
    renderTasks();
  } finally {
    setSaving(false);
  }
}

async function createTask(placement = 'later') {
  if (state.saving) return;
  const title = String(nodes.taskTitleInput.value || '').trim();
  const userNotes = String(nodes.taskNotesInput.value || '').trim();
  const taskQueueId = String(state.taskCreateQueueId || nodes.taskCreateQueueSelect.value || state.taskQueueId || '').trim();
  if (!title) {
    setCreateStatus('Add a task title.', 'error');
    nodes.taskTitleInput.focus();
    return;
  }
  if (!state.workspaceId) throw new Error('Project is not selected.');
  if (!taskQueueId) throw new Error('Task queue is not selected.');

  const queueTasks = state.tasks.filter((task) => String(task.queueId || 'main').trim() === taskQueueId);
  const op = {
    op: 'create',
    title,
    userNotes,
    status: 'todo',
    origin: 'user',
    ...(placement === 'next'
      ? { index: tasksUi.currentTaskQueueIndex(queueTasks) + 1 }
      : {})
  };

  setSaving(true);
  setCreateStatus('Saving…');
  try {
    const data = await request(tasksApiPath, {
      method: 'POST',
      body: { workspaceId: state.workspaceId, taskQueueId, ops: [op] }
    });
    state.tasks = Array.isArray(data.allItems) ? data.allItems : state.tasks;
    if (Array.isArray(data.queues)) state.queues = data.queues;
    nodes.taskForm.reset();
    setCreateOpen(false);
    renderTasks();
  } finally {
    setSaving(false);
  }
}
function taskById(id = '') {
  const taskId = String(id || '').trim();
  return state.tasks.find((task) => String(task?.id || '') === taskId) || null;
}

async function mutateTask(op = {}, requestedQueueId = '') {
  if (state.saving) return { ok: false, error: 'Another task change is still being saved.' };
  if (!state.workspaceId) throw new Error('Project is not selected.');

  const id = String(op.id || '').trim();
  const existing = id ? taskById(id) : null;
  const taskQueueId = String(requestedQueueId || existing?.queueId || state.taskQueueId || 'main').trim() || 'main';
  setSaving(true, id);
  renderTasks();
  try {
    const data = await request(tasksApiPath, {
      method: 'POST',
      body: { workspaceId: state.workspaceId, taskQueueId, ops: [op] }
    });
    if (Number(data.failedCount || 0) > 0) {
      const failed = (Array.isArray(data.results) ? data.results : []).find((item) => item?.ok === false);
      throw new Error(failed?.error || 'Task change failed.');
    }
    state.tasks = Array.isArray(data.allItems) ? data.allItems : state.tasks;
    if (Array.isArray(data.queues)) state.queues = data.queues;
    renderTasks();
    if (state.activeTaskId) {
      const current = taskById(state.activeTaskId);
      if (current) renderTaskDetail(current);
      else closeTaskDetail();
    }
    return data;
  } finally {
    setSaving(false);
    renderTasks();
  }
}

function closeTaskDetail() {
  state.activeTaskId = '';
  if (state.detailView) state.detailView.hidden = true;
  const focus = state.detailReturnFocus;
  state.detailReturnFocus = null;
  if (focus?.isConnected) focus.focus();
}

function ensureTaskDetailView() {
  if (state.detailView) return state.detailView;

  const view = document.createElement('section');
  view.className = 'detail-view task-detail-view';
  view.hidden = true;
  view.setAttribute('aria-label', 'Task details');
  view.innerHTML = [
    '<header class="detail-header task-detail-header">',
    '<button class="detail-back task-detail-back" type="button" aria-label="Back to Tasks" title="Back">‹</button>',
    '<div class="detail-heading task-detail-heading">',
    '<strong data-task-detail-title>Task</strong>',
    '<small data-task-detail-subtitle>Gate-owned project task</small>',
    '</div>',
    '<button class="detail-action task-detail-delete" type="button" data-task-detail-delete>Delete</button>',
    '</header>',
    '<div class="detail-body task-detail-body" data-task-detail-body></div>'
  ].join('');
  document.body.append(view);
  state.detailView = view;

  view.querySelector('.task-detail-back')?.addEventListener('click', closeTaskDetail);
  view.querySelector('[data-task-detail-delete]')?.addEventListener('click', async (event) => {
    const task = taskById(state.activeTaskId);
    if (!task || !confirm(`Delete “${task.title || 'this task'}”?`)) return;
    event.currentTarget.disabled = true;
    try {
      await mutateTask({ op: 'delete', id: task.id });
      closeTaskDetail();
    } catch (error) {
      showError(error);
      event.currentTarget.disabled = false;
    }
  });

  view.addEventListener('submit', async (event) => {
    const form = event.target?.closest?.('[data-task-detail-form]');
    if (!form) return;
    event.preventDefault();
    const id = state.activeTaskId;
    const title = String(form.elements.title?.value || '').trim();
    if (!id || !title) {
      form.elements.title?.focus();
      return;
    }

    [...form.elements].forEach((control) => {
      control.disabled = true;
    });
    try {
      await mutateTask({
        op: 'update',
        id,
        title,
        userNotes: String(form.elements.userNotes?.value || '').trim(),
        status: String(form.elements.status?.value || 'todo')
      });
      closeTaskDetail();
    } catch (error) {
      showError(error);
      const current = taskById(id);
      if (current) renderTaskDetail(current);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.detailView?.hidden === false) closeTaskDetail();
  });

  return view;
}

function renderTaskDetail(task = {}) {
  const view = ensureTaskDetailView();
  const body = view.querySelector('[data-task-detail-body]');
  const title = String(task.title || 'Untitled task').trim();
  const status = tasksUi.normalizeTaskStatus(task.status);
  const origin = String(task.origin || '').toLowerCase() === 'user' ? 'Human' : 'Agent';

  view.querySelector('[data-task-detail-title]').textContent = title;
  view.querySelector('[data-task-detail-subtitle]').textContent = [task.id, status, task.updatedAt || task.createdAt || '']
    .filter(Boolean)
    .join(' · ');
  body.innerHTML = [
    '<form class="card task-detail-form" data-task-detail-form>',
    '<label>Title',
    `<input name="title" value="${tasksUi.escapeHtml(title)}" autocomplete="off" spellcheck="false">`,
    '</label>',
    '<label>Created by',
    `<input name="origin" value="${tasksUi.escapeHtml(origin)}" readonly>`,
    '</label>',
    '<label>User notes',
    `<textarea name="userNotes" rows="7" placeholder="User context or completion criteria" spellcheck="false">${tasksUi.escapeHtml(task.userNotes || '')}</textarea>`,
    '</label>',
    '<label>Agent notes',
    `<textarea name="agentNotes" rows="7" placeholder="No agent notes yet" readonly>${tasksUi.escapeHtml(task.agentNotes || '')}</textarea>`,
    '</label>',
    '<label>Status',
    `<select name="status">${tasksUi.taskStatusOptions(status)}</select>`,
    '</label>',
    '<div class="task-detail-actions">',
    '<button type="button" data-task-detail-cancel>Cancel</button>',
    '<button type="submit" class="is-primary">Save</button>',
    '</div>',
    '</form>'
  ].join('');
  body.querySelector('[data-task-detail-cancel]')?.addEventListener('click', closeTaskDetail);
}

async function openTaskDetail(id = '') {
  const task = taskById(id);
  if (!task) throw new Error('Task was not found.');
  const view = ensureTaskDetailView();
  state.detailReturnFocus = document.activeElement;
  state.activeTaskId = String(task.id || '');
  renderTaskDetail(task);
  view.hidden = false;
  view.querySelector('.task-detail-back')?.focus();
  await mutateTask({ op: 'mark_seen', id: task.id });
}

function clearTaskDragState() {
  state.draggedTaskId = '';
  state.draggedTaskQueueId = '';
  nodes.tasksBox.classList.remove('drag-active');
  nodes.tasksBox.querySelectorAll('.task-item.dragging, .task-item.drop-target').forEach((item) => {
    item.classList.remove('dragging', 'drop-target');
  });
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(async () => {
    if (document.visibilityState === 'visible') {
      const tasksRequest = state.workspaceId ? loadTasks() : loadInitialTasks();
      await Promise.all([tasksRequest, loadThreads()]).catch(showError);
    }
    schedulePoll();
  }, 2500);
}

if (!telegramMode) {
  nodes.viewButtons.forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.view, { focus: true }));
  });

  nodes.settingsButton?.addEventListener('click', () => {
    setSettingsOpen(!state.settingsOpen);
  });

  nodes.settingsCloseButton?.addEventListener('click', () => {
    setSettingsOpen(false);
    nodes.settingsButton?.focus();
  });

  nodes.threadBackButton?.addEventListener('click', () => {
    state.activeThreadId = '';
    state.threadDetail = null;
    state.threadComposingNew = false;
    renderThreads();
    nodes.threadNewButton?.focus();
  });

  nodes.workspaceAddButton?.addEventListener('click', () => {
    setWorkspaceFormOpen(nodes.workspaceForm.hidden);
  });

  nodes.previewPublicToggle?.addEventListener('change', () => {
    updatePreviewPublic().catch(showError);
  });

  nodes.workspaceBrowseButton?.addEventListener('click', () => {
    const opening = nodes.workspaceFolderPicker.hidden;
    setWorkspaceFolderPickerOpen(opening);
    if (opening) loadWorkspaceFolders(nodes.workspaceRootInput.value).catch(showError);
  });

  nodes.workspaceFolderUpButton?.addEventListener('click', () => {
    loadWorkspaceFolders(nodes.workspaceFolderUpButton.dataset.path).catch(showError);
  });

  nodes.workspaceFolderUseButton?.addEventListener('click', useWorkspaceFolder);

  nodes.workspaceFolderList?.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-folder-path]');
    if (!button) return;
    loadWorkspaceFolders(button.dataset.folderPath).catch(showError);
  });

  nodes.workspaceCancelButton?.addEventListener('click', () => {
    nodes.workspaceForm.reset();
    state.folderPath = '';
    setWorkspaceFormOpen(false);
  });

  nodes.workspaceForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    registerWorkspace().catch(showError);
  });

  nodes.threadNewButton?.addEventListener('click', startNewThread);

  nodes.threadsList?.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-thread-open]');
    if (!button) return;
    openThread(button.dataset.threadOpen).catch(showError);
  });

  nodes.threadForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = String(nodes.threadInput.value || '').trim();
    if (!text) {
      nodes.threadInput.focus();
      return;
    }
    mutateThread(state.threadComposingNew ? 'create' : 'append', { text }).catch(showError);
  });

  nodes.threadPrepareButton?.addEventListener('click', () => {
    mutateThread('prepare-task').catch(showError);
  });

  nodes.threadAcceptButton?.addEventListener('click', () => {
    mutateThread('accept-task', { taskQueueId: state.taskQueueId }).catch(showError);
  });
}

nodes.workspaceSelect.addEventListener('change', async () => {
  state.workspaceId = String(nodes.workspaceSelect.value || '').trim();
  syncPreviewPublicToggle();
  state.queues = [];
  state.taskQueueId = '';
  state.tasks = [];
  state.telegramAccess = [];
  state.threads = [];
  state.threadDetail = null;
  state.activeThreadId = '';
  state.threadComposingNew = false;
  renderTelegramAccess();
  renderThreads();
  nodes.taskQueueSelect.innerHTML = '<option value="">Loading…</option>';
  nodes.taskQueueSelect.disabled = true;
  closeTaskDetail();
  updateLocation(state.workspaceId, '');
  renderTasks();
  await Promise.all([loadTasks(), loadTelegramAccess(), loadThreads()]).catch(showError);
});

nodes.taskQueueSelect.addEventListener('change', () => {
  state.taskQueueId = String(nodes.taskQueueSelect.value || '').trim();
  nodes.taskCreateQueueSelect.value = state.taskQueueId;
  closeTaskDetail();
  updateLocation(state.workspaceId, state.taskQueueId);
  renderTasks();
});

nodes.taskQueueRenameButton?.addEventListener('click', () => {
  mutateTaskQueue('rename').catch(showError);
});

nodes.taskQueueDeleteButton?.addEventListener('click', () => {
  mutateTaskQueue('delete').catch(showError);
});

nodes.taskCancelButton.addEventListener('click', () => {
  nodes.taskForm.reset();
  setCreateOpen(false);
});

nodes.taskForm.addEventListener('submit', (event) => {
  event.preventDefault();
  createTask().catch(showError);
});

nodes.taskAddNextButton.addEventListener('click', () => {
  createTask('next').catch(showError);
});

nodes.taskNotesInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  nodes.taskForm.requestSubmit();
});

nodes.tasksBox.addEventListener('click', (event) => {
  const toggleButton = event.target?.closest?.('[data-task-queue-toggle]');
  if (toggleButton) {
    event.preventDefault();
    const queueId = String(toggleButton.dataset.taskQueueToggle || '').trim();
    if (state.collapsedTaskQueueIds.has(queueId)) state.collapsedTaskQueueIds.delete(queueId);
    else state.collapsedTaskQueueIds.add(queueId);
    renderTasks();
    return;
  }

  const addButton = event.target?.closest?.('[data-task-queue-add]');
  if (addButton) {
    event.preventDefault();
    const queueId = String(addButton.dataset.taskQueueAdd || '').trim();
    setCreateOpen(state.taskCreateQueueId !== queueId, queueId);
    return;
  }

  const queueButton = event.target?.closest?.('[data-task-queue-select]');
  if (queueButton) {
    state.taskQueueId = String(queueButton.dataset.taskQueueSelect || '').trim();
    nodes.taskQueueSelect.value = state.taskQueueId;
    syncTaskQueueActions();
    updateLocation(state.workspaceId, state.taskQueueId);
    renderTasks();
    return;
  }

  const button = event.target?.closest?.('[data-task-open]');
  if (!button) return;
  event.preventDefault();
  openTaskDetail(button.dataset.taskOpen)
    .catch(showError);
});

nodes.tasksBox.addEventListener('toggle', (event) => {
  const archive = event.target?.closest?.('.task-archive');
  if (!archive) return;
  state.taskArchiveOpen = archive.open === true;
}, true);

nodes.tasksBox.addEventListener('change', (event) => {
  const select = event.target?.closest?.('[data-task-archive-sort]');
  if (!select) return;
  state.taskArchiveSort = tasksUi.normalizeArchiveSort(select.value);
  renderTasks();
});

nodes.tasksBox.addEventListener('dragstart', (event) => {
  const item = event.target?.closest?.('.task-item[data-task-draggable="true"]');
  const id = String(item?.dataset.taskId || '').trim();
  if (!id || state.saving) {
    event.preventDefault();
    return;
  }
  state.draggedTaskId = id;
  state.draggedTaskQueueId = String(item.closest('[data-task-queue-id]')?.dataset.taskQueueId || '').trim();
  nodes.tasksBox.classList.add('drag-active');
  item.classList.add('dragging');
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
  }
});

nodes.tasksBox.addEventListener('dragover', (event) => {
  if (!state.draggedTaskId) return;
  const item = event.target?.closest?.('.task-item[data-task-draggable="true"]');
  const queueId = String(item?.closest('[data-task-queue-id]')?.dataset.taskQueueId || '').trim();
  if (!item || item.dataset.taskId === state.draggedTaskId || queueId !== state.draggedTaskQueueId) return;
  event.preventDefault();
  nodes.tasksBox.querySelectorAll('.task-item.drop-target').forEach((target) => target.classList.remove('drop-target'));
  item.classList.add('drop-target');
});

nodes.tasksBox.addEventListener('drop', (event) => {
  if (!state.draggedTaskId) return;
  const item = event.target?.closest?.('.task-item[data-task-draggable="true"]');
  const targetId = String(item?.dataset.taskId || '').trim();
  const queueId = String(item?.closest('[data-task-queue-id]')?.dataset.taskQueueId || '').trim();
  if (!targetId || targetId === state.draggedTaskId || queueId !== state.draggedTaskQueueId) {
    clearTaskDragState();
    return;
  }
  event.preventDefault();
  const rect = item.getBoundingClientRect();
  const after = event.clientY > rect.top + rect.height / 2;
  const sourceId = state.draggedTaskId;
  const sourceQueueId = state.draggedTaskQueueId;
  clearTaskDragState();
  mutateTask({
    op: 'move',
    id: sourceId,
    ...(after ? { after: targetId } : { before: targetId })
  }, sourceQueueId).catch(showError);
});

nodes.tasksBox.addEventListener('dragend', clearTaskDragState);

nodes.telegramAccessForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  mutateTelegramAccess('grant', nodes.telegramAccessInput.value).catch(showError);
});

nodes.telegramAccessList?.addEventListener('click', (event) => {
  const button = event.target?.closest?.('[data-telegram-access-revoke]');
  if (!button) return;
  mutateTelegramAccess('revoke', button.dataset.telegramAccessRevoke).catch(showError);
});

nodes.refreshButton.addEventListener('click', () => {
  Promise.all([loadTasks(), loadTelegramAccess()]).catch(showError);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    Promise.all([loadTasks(), loadThreads()]).catch(showError);
  }
});

(async () => {
  const requestedPageView = telegramMode ? 'tasks' : requestedView();

  try {
    await initializeTelegramWebApp();
    state.view = requestedPageView;
    await loadInitialTasks();
  } catch (error) {
    showError(error);
    nodes.tasksMeta.textContent = 'Tasks unavailable';
    nodes.tasksBox.innerHTML = statePanel('Could not connect to Gate', error.message || 'Unknown error.', 'error');
  } finally {
    schedulePoll();
  }

  if (state.workspaceId) {
    Promise.all([loadTelegramAccess(), loadThreads()]).catch(showError);
  }
})();
