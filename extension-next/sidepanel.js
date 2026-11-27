'use strict';

const transport = globalThis.IteraBoundaryTransport;

const SIDEPANEL_BOOT_START_MARK = 'itera:sidepanel:boot:start';
const SIDEPANEL_COMPOSER_READY_MARK = 'itera:sidepanel:composer-ready';
const SESSION_TRANSITION_START_MARK = 'itera:sidepanel:session-transition:start';
const ACTIVE_VIEW_REFRESH_START_MARK = 'itera:sidepanel:active-view-refresh:start';
let sidepanelComposerReadyMeasured = false;

function performanceMark(name = '') {
  try {
    performance.clearMarks(name);
    performance.mark(name);
  } catch {}
}

function performanceMeasure(name = '', startMark = '', endMark = '') {
  try {
    performance.clearMeasures(name);
    performance.measure(name, startMark, endMark);
    return performance.getEntriesByName(name).at(-1)?.duration ?? null;
  } catch {
    return null;
  }
}

performanceMark(SIDEPANEL_BOOT_START_MARK);

let lastSession = null;
let lastActivitySignature = '';
let lastActivityResult = { ok: true, activityRecords: [] };
const activityRecordSignatures = new Map();
const activityThreadDetails = new Map();
const activityThreadDetailRequests = new Map();
const activityThreadReplyOpen = new Set();
const activityReportDragCache = new Map();
const activityReportDragRequests = new Map();
const activityHandoffExcludedFiles = new Set();
let activityHandoffAttachState = null;
let activityContextMenu = null;
let activityDetailView = null;
let activityDetailRequestId = 0;
let activityDetailReturnFocus = null;
let activeActivityDetailTarget = null;
let activeActivityDetailResult = null;
let lastTasksSignature = '';
let lastSessionSignature = '';
let lastDeliverySignature = '';
let lastAutoSignature = '';
let lastRuntimeSignature = '';
let lastRuntimeResult = { ok: true, runtime: null };
let runtimeActionBusy = false;
let lastGateHealthSignature = '';
let lastSessionSpeedSignature = '';
let activityLoadMoreBusy = false;
let gateRestarting = false;
let gateRestartError = '';
const USER_MESSAGE_DRAFTS_KEY = 'iteraNextUserMessageDrafts';
const THREAD_DRAFTS_KEY = 'iteraNextThreadDrafts';
let activeUserMessageDraftKey = '';
let userMessageDraftSaveTimer = null;
let activeWorkspaceTab = 'activity';
let taskCreateBusy = false;
let taskQueueBusy = false;
let taskQueueCreateBusy = false;
let taskMutationBusy = false;
let taskMutationId = '';
let taskArchiveSort = 'newest';
let taskArchiveOpen = false;
let taskCreateQueueId = '';
const taskCollapsedQueueIds = new Set();
let taskDetailView = null;
let taskContextMenu = null;
let taskDetailReturnFocus = null;
let activeTaskDetailId = '';
let draggedTaskId = '';
let draggedTaskQueueId = '';
let taskDragDistance = 0;
let taskDropTargetId = '';
let taskDropQueueId = '';
let taskDropPosition = '';
let taskDropBusy = false;
let lastTasksResult = { ok: true, taskQueueId: 'main', queues: [], items: [], allItems: [] };
let lastProjectsSignature = '';
let lastProjectsResult = { ok: true, workspaces: [], bindings: [] };
let projectCreateBusy = false;
let openProjectId = '';
let lastIdeasSignature = '';
let lastIdeasResult = { ok: true, items: [] };
let ideaCreateBusy = false;
let ideaMutationBusy = false;
let ideasMarkSeenBusy = false;
let ideaSortMode = 'activity';
let lastThreadsSignature = '';
let lastThreadsResult = { ok: true, items: [], unreadCount: 0 };
let threadCreateBusy = false;
let threadMutationBusy = false;
let activeThreadId = '';
let activeThreadDetailResult = null;
let lastThreadDetailSignature = '';
let threadDetailView = null;
let threadDetailReturnFocus = null;
let threadDetailRequestId = 0;
let threadDraftSaveTimer = null;
let selectedThreadCreateFiles = [];
let selectedThreadReplyFiles = [];
let lastArtifactsSignature = '';
let lastArtifactsResult = { ok: true, items: [] };
let lastProjectSkillsResult = { ok: true, items: [] };
let lastGuidanceResult = {
  ok: true,
  agents: { path: 'AGENTS.md', exists: false, content: '', hash: null, bytes: 0 },
  skills: []
};
let guidanceSelection = 'agents';
let guidanceDraftDirty = false;
let guidanceDraftBaseHash = null;
let guidanceTemplateSkillId = '';
let guidanceMutationBusy = false;
let artifactCreateBusy = false;
let artifactMutationBusy = false;
let autoConfirmedValue = null;
let autoDesiredValue = null;
let autoSavePromise = null;
let autoSaveSession = null;
let sessionEpoch = 0;
let sessionSwitching = false;
let periodicRefreshPromise = null;
let userMessageSendBusy = false;
const MAX_USER_MESSAGE_FILES = 8;
const MAX_USER_MESSAGE_TOTAL_BYTES = 4 * 1024 * 1024;
const AGENT_THROUGHPUT_WINDOW_MS = 10 * 60 * 1000;
const AGENT_THROUGHPUT_SAMPLE_MS = 60 * 1000;
const SLOW_AGENT_COMMANDS_PER_WINDOW = 1;
let selectedUserMessageFiles = [];
let userMessageFileDragDepth = 0;
let lastActiveState = { ok: false, session: null, binding: null };
let unboundBindBusy = false;
let sidepanelWindowId = null;
let sidepanelWindowPromise = null;
let lastAutomationPluginSignature = '';
let automationPluginMutationBusy = '';
let browserTabMutationBusy = '';
let lastReloadJobsSignature = '';
let reloadJobBusy = false;

const taskCreateMount = document.getElementById('taskCreateMount');
if (!taskCreateMount) throw new Error('Shared task create mount was not found.');
taskCreateMount.innerHTML = globalThis.IteraTasksUi.taskCreateFormHtml();
const taskCreateHome = taskCreateMount.parentElement;

function restoreTaskCreateMount() {
  if (taskCreateHome && taskCreateMount.parentElement !== taskCreateHome) taskCreateHome.append(taskCreateMount);
}

function mountTaskCreateForm(queueId = taskCreateQueueId) {
  const id = String(queueId || '').trim();
  if (!id || !nodes.tasksBox) return false;
  const slot = [...nodes.tasksBox.querySelectorAll('[data-task-create-slot]')]
    .find((node) => String(node.dataset.taskCreateSlot || '') === id);
  if (!slot) return false;
  slot.append(taskCreateMount);
  nodes.taskCreateQueueSelect.value = id;
  nodes.taskCreateForm.hidden = false;
  return true;
}

const nodes = {
  subtitle: document.getElementById('subtitle'),
  projectSwitcherName: document.getElementById('projectSwitcherName'),
  shell: document.querySelector('.shell'),
  unboundPanel: document.getElementById('unboundPanel'),
  noAdapterPanel: document.getElementById('noAdapterPanel'),
  unboundDescription: document.getElementById('unboundDescription'),
  unboundProjectField: document.getElementById('unboundProjectField'),
  unboundProjectSelect: document.getElementById('unboundProjectSelect'),
  unboundBindButton: document.getElementById('unboundBindButton'),
  unboundStatus: document.getElementById('unboundStatus'),
  gateRestartBanner: document.getElementById('gateRestartBanner'),
  gateRestartMessage: document.getElementById('gateRestartMessage'),
  gateRestartButton: document.getElementById('gateRestartButton'),
  sessionSlowBanner: document.getElementById('sessionSlowBanner'),
  sessionSlowMessage: document.getElementById('sessionSlowMessage'),
  sessionSpeedBox: document.getElementById('sessionSpeedBox'),
  serverUrlInput: document.getElementById('serverUrlInput'),
  workspaceIdInput: document.getElementById('workspaceIdInput'),
  pairCodeInput: document.getElementById('pairCodeInput'),
  sessionBox: document.getElementById('sessionBox'),
  deliveryBox: document.getElementById('deliveryBox'),
  activityBox: document.getElementById('activityBox'),
  activityConnection: document.getElementById('activityConnection'),
  activityMeta: document.getElementById('activityMeta'),
  activityPagination: document.getElementById('activityPagination'),
  activityLoadMoreButton: document.getElementById('activityLoadMoreButton'),
  activityLoadMoreStatus: document.getElementById('activityLoadMoreStatus'),
  activityHandoffTray: document.getElementById('activityHandoffTray'),
  activityHandoffMeta: document.getElementById('activityHandoffMeta'),
  activityHandoffTargets: document.getElementById('activityHandoffTargets'),
  activityHandoffItems: document.getElementById('activityHandoffItems'),
  tasksBox: document.getElementById('tasksBox'),
  tasksMeta: document.getElementById('tasksMeta'),
  userMessageInput: document.getElementById('userMessageInput'),
  userMessageFiles: document.getElementById('userMessageFiles'),
  userMessageFileInput: document.getElementById('userMessageFileInput'),
  userMessageAttachButton: document.getElementById('userMessageAttachButton'),
  userMessageStatus: document.getElementById('userMessageStatus'),
  userMessageSendButton: document.getElementById('userMessageSendButton'),
  taskQueueCreateButton: document.getElementById('taskQueueCreateButton'),
  taskQueueCreateForm: document.getElementById('taskQueueCreateForm'),
  taskQueueNameInput: document.getElementById('taskQueueNameInput'),
  taskQueueCreateStatus: document.getElementById('taskQueueCreateStatus'),
  taskQueueCancelButton: document.getElementById('taskQueueCancelButton'),
  taskQueueAddButton: document.getElementById('taskQueueAddButton'),
  taskCreateForm: document.getElementById('taskCreateForm'),
  taskCreateQueueSelect: document.getElementById('taskCreateQueueSelect'),
  taskTitleInput: document.getElementById('taskTitleInput'),
  taskNotesInput: document.getElementById('taskNotesInput'),
  taskCreateStatus: document.getElementById('taskCreateStatus'),
  taskCancelButton: document.getElementById('taskCancelButton'),
  taskAddLaterButton: document.getElementById('taskAddLaterButton'),
  taskAddNextButton: document.getElementById('taskAddNextButton'),
  projectsBox: document.getElementById('projectsBox'),
  projectsMeta: document.getElementById('projectsMeta'),
  projectCreateButton: document.getElementById('projectCreateButton'),
  projectCreateForm: document.getElementById('projectCreateForm'),
  projectNameInput: document.getElementById('projectNameInput'),
  projectRuntimeSelect: document.getElementById('projectRuntimeSelect'),
  projectCreateStatus: document.getElementById('projectCreateStatus'),
  projectCancelButton: document.getElementById('projectCancelButton'),
  projectAddButton: document.getElementById('projectAddButton'),
  projectsButton: document.getElementById('projectsButton'),
  projectsBackButton: document.getElementById('projectsBackButton'),
  ideasBox: document.getElementById('ideasBox'),
  ideasMeta: document.getElementById('ideasMeta'),
  ideasUnreadCounter: document.getElementById('ideasUnreadCounter'),
  ideaSortSelect: document.getElementById('ideaSortSelect'),
  threadsBox: document.getElementById('threadsBox'),
  threadsMeta: document.getElementById('threadsMeta'),
  threadsUnreadCounter: document.getElementById('threadsUnreadCounter'),
  threadCreateButton: document.getElementById('threadCreateButton'),
  threadCreateForm: document.getElementById('threadCreateForm'),
  threadCreateInput: document.getElementById('threadCreateInput'),
  threadCreateFiles: document.getElementById('threadCreateFiles'),
  threadCreateFileInput: document.getElementById('threadCreateFileInput'),
  threadCreateAttachButton: document.getElementById('threadCreateAttachButton'),
  threadCreateStatus: document.getElementById('threadCreateStatus'),
  threadCreateCancelButton: document.getElementById('threadCreateCancelButton'),
  threadCreateSendButton: document.getElementById('threadCreateSendButton'),
  ideaCreateButton: document.getElementById('ideaCreateButton'),
  ideaCreateForm: document.getElementById('ideaCreateForm'),
  ideaTitleInput: document.getElementById('ideaTitleInput'),
  ideaTextInput: document.getElementById('ideaTextInput'),
  ideaCreateStatus: document.getElementById('ideaCreateStatus'),
  ideaCancelButton: document.getElementById('ideaCancelButton'),
  ideaAddButton: document.getElementById('ideaAddButton'),
  artifactsBox: document.getElementById('artifactsBox'),
  artifactsMeta: document.getElementById('artifactsMeta'),
  artifactCreateButton: document.getElementById('artifactCreateButton'),
  artifactCreateForm: document.getElementById('artifactCreateForm'),
  artifactTitleInput: document.getElementById('artifactTitleInput'),
  artifactSourceUrlInput: document.getElementById('artifactSourceUrlInput'),
  artifactFileInput: document.getElementById('artifactFileInput'),
  artifactCreateStatus: document.getElementById('artifactCreateStatus'),
  artifactCancelButton: document.getElementById('artifactCancelButton'),
  artifactAddButton: document.getElementById('artifactAddButton'),
  tasksTabButton: document.getElementById('tasksTabButton'),
  ideasTabButton: document.getElementById('ideasTabButton'),
  threadsTabButton: document.getElementById('threadsTabButton'),
  artifactsTabButton: document.getElementById('artifactsTabButton'),
  activityTabButton: document.getElementById('activityTabButton'),
  systemTabButton: document.getElementById('systemTabButton'),
  tasksPanel: document.getElementById('tasksPanel'),
  ideasPanel: document.getElementById('ideasPanel'),
  threadsPanel: document.getElementById('threadsPanel'),
  artifactsPanel: document.getElementById('artifactsPanel'),
  projectsPanel: document.getElementById('projectsPanel'),
  activityPanel: document.getElementById('activityPanel'),
  systemPanel: document.getElementById('systemPanel'),
  guidanceForm: document.getElementById('guidanceForm'),
  guidanceFileSelect: document.getElementById('guidanceFileSelect'),
  guidanceNewSkillButton: document.getElementById('guidanceNewSkillButton'),
  guidanceSkillIdField: document.getElementById('guidanceSkillIdField'),
  guidanceSkillIdInput: document.getElementById('guidanceSkillIdInput'),
  guidanceContentInput: document.getElementById('guidanceContentInput'),
  guidanceStatus: document.getElementById('guidanceStatus'),
  guidanceDeleteButton: document.getElementById('guidanceDeleteButton'),
  guidanceSaveButton: document.getElementById('guidanceSaveButton'),
  topMenu: document.querySelector('.top-menu'),
  automationPluginMenu: document.getElementById('automationPluginMenu'),
  autoBox: document.getElementById('autoBox'),
  runtimeBox: document.getElementById('runtimeBox'),
  runtimeActions: document.getElementById('runtimeActions'),
  runtimeOpenButton: document.getElementById('runtimeOpenButton'),
  reloadJobForm: document.getElementById('reloadJobForm'),
  reloadJobAtInput: document.getElementById('reloadJobAtInput'),
  reloadJobAddButton: document.getElementById('reloadJobAddButton'),
  reloadJobStatus: document.getElementById('reloadJobStatus'),
  reloadJobsBox: document.getElementById('reloadJobsBox'),
  logBox: document.getElementById('logBox'),
  autoEnabledInput: document.getElementById('autoEnabledInput'),
  saveSettingsButton: document.getElementById('saveSettingsButton'),
  pairButton: document.getElementById('pairButton'),
  pairAutoButton: document.getElementById('pairAutoButton'),
  startPromptButton: document.getElementById('startPromptButton'),
  tasksPageLink: document.getElementById('tasksPageLink'),
  architectureLink: document.getElementById('architectureLink'),
  promptMapLink: document.getElementById('promptMapLink')
};

// The resolved id was cached for the lifetime of the page with no way back. One
// bad answer — getCurrent() resolving while another window held focus, the panel
// surviving a window change — and every subsequent query targets the wrong
// window's active tab, which reads exactly like "no provider session" while Auto
// keeps working from its own all-windows sweep. Re-resolve whenever the panel
// becomes visible again; it is one cheap call against a wedge that otherwise
// needs an extension reload to clear.
function invalidateSidepanelWindowId() {
  sidepanelWindowId = null;
  sidepanelWindowPromise = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') invalidateSidepanelWindowId();
});
window.addEventListener('focus', invalidateSidepanelWindowId);

function resolveSidepanelWindowId() {
  if (sidepanelWindowId) return Promise.resolve(sidepanelWindowId);
  if (!sidepanelWindowPromise) {
    sidepanelWindowPromise = chrome.windows.getCurrent()
      .then((window) => {
        const windowId = Number(window?.id || 0) || null;
        if (!windowId) throw new Error('Sidepanel browser window could not be resolved.');
        sidepanelWindowId = windowId;
        return windowId;
      })
      .catch((error) => {
        sidepanelWindowPromise = null;
        throw error;
      });
  }
  return sidepanelWindowPromise;
}

async function message(type, payload = {}) {
  const windowId = await resolveSidepanelWindowId();
  return transport.runtimeMessage({ type, ...payload, windowId });
}

function pretty(value) {
  return JSON.stringify(value, null, 2);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function compactText(value, limit = 180) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function errorText(value) {
  if (!value) return '';
  if (typeof value === 'string') return compactText(value);
  return compactText(value.message || value.code || pretty(value));
}

function log(value, error = false) {
  nodes.logBox.textContent = typeof value === 'string' ? value : pretty(value);
  nodes.logBox.className = error ? 'err' : 'ok';
}

function userMessageDraftKey(session = lastSession) {
  const providerId = String(session?.providerId || session?.provider || '').trim();
  const sessionKey = String(session?.sessionKey || session?.key || '').trim();
  return providerId && sessionKey ? `${providerId}:${sessionKey}` : '';
}

async function userMessageDrafts() {
  const stored = await chrome.storage.local.get([USER_MESSAGE_DRAFTS_KEY]);
  const drafts = stored[USER_MESSAGE_DRAFTS_KEY];
  return drafts && typeof drafts === 'object' && !Array.isArray(drafts) ? drafts : {};
}

function scheduleUserMessageDraftSave() {
  clearTimeout(userMessageDraftSaveTimer);
  const key = userMessageDraftKey();
  const value = String(nodes.userMessageInput?.value || '');
  if (!key) return;

  userMessageDraftSaveTimer = setTimeout(async () => {
    const drafts = await userMessageDrafts();
    if (value) drafts[key] = value;
    else delete drafts[key];
    await chrome.storage.local.set({ [USER_MESSAGE_DRAFTS_KEY]: drafts });
  }, 120);
}

async function restoreUserMessageDraft(session = lastSession) {
  if (!nodes.userMessageInput) return;
  const key = userMessageDraftKey(session);
  if (key === activeUserMessageDraftKey) return;

  clearTimeout(userMessageDraftSaveTimer);
  if (activeUserMessageDraftKey) {
    const drafts = await userMessageDrafts();
    const current = String(nodes.userMessageInput.value || '');
    if (current) drafts[activeUserMessageDraftKey] = current;
    else delete drafts[activeUserMessageDraftKey];
    await chrome.storage.local.set({ [USER_MESSAGE_DRAFTS_KEY]: drafts });
  }

  activeUserMessageDraftKey = key;
  if (!key) {
    nodes.userMessageInput.value = '';
    setUserMessageStatus('');
    autosizeUserMessageInput();
    syncUserMessageComposerState();
    return;
  }

  const drafts = await userMessageDrafts();
  const draft = String(drafts[key] || '');
  nodes.userMessageInput.value = draft;
  setUserMessageStatus('');
  autosizeUserMessageInput();
  syncUserMessageComposerState();
}

async function clearUserMessageDraft() {
  const key = userMessageDraftKey();
  if (!key) return;
  clearTimeout(userMessageDraftSaveTimer);
  const drafts = await userMessageDrafts();
  delete drafts[key];
  await chrome.storage.local.set({ [USER_MESSAGE_DRAFTS_KEY]: drafts });
}

function threadDraftKey(threadId = 'new', session = lastSession) {
  const sessionKey = userMessageDraftKey(session);
  const target = String(threadId || 'new').trim() || 'new';
  return sessionKey ? `${sessionKey}:${target}` : '';
}

async function threadDrafts() {
  const stored = await chrome.storage.local.get([THREAD_DRAFTS_KEY]);
  const drafts = stored[THREAD_DRAFTS_KEY];
  return drafts && typeof drafts === 'object' && !Array.isArray(drafts) ? drafts : {};
}

async function threadDraftValue(threadId = 'new') {
  const key = threadDraftKey(threadId);
  if (!key) return '';
  return String((await threadDrafts())[key] || '');
}

function scheduleThreadDraftSave(threadId = 'new', value = '') {
  clearTimeout(threadDraftSaveTimer);
  const key = threadDraftKey(threadId);
  if (!key) return;
  const text = String(value || '');
  threadDraftSaveTimer = setTimeout(async () => {
    const drafts = await threadDrafts();
    if (text) drafts[key] = text;
    else delete drafts[key];
    await chrome.storage.local.set({ [THREAD_DRAFTS_KEY]: drafts });
  }, 120);
}

async function clearThreadDraft(threadId = 'new') {
  const key = threadDraftKey(threadId);
  if (!key) return;
  clearTimeout(threadDraftSaveTimer);
  const drafts = await threadDrafts();
  delete drafts[key];
  await chrome.storage.local.set({ [THREAD_DRAFTS_KEY]: drafts });
}

async function restoreThreadCreateDraft() {
  if (!nodes.threadCreateInput) return;
  nodes.threadCreateInput.value = await threadDraftValue('new');
}

function richPreviewHtml(value, limit = 1400) {
  const source = String(value ?? '').trim();
  if (!source) return '';
  const clipped = source.length > limit ? `${source.slice(0, limit)}…` : source;
  const fencePattern = /(`{3,})([^\n`]*)\n([\s\S]*?)\1/g;
  const parts = [];
  let cursor = 0;
  let match;

  function pushText(text) {
    const value = String(text || '').trim();
    if (!value) return;
    parts.push(`<div class="rich-preview-copy">${escapeHtml(value).replace(/\n/g, '<br>')}</div>`);
  }

  while ((match = fencePattern.exec(clipped))) {
    pushText(clipped.slice(cursor, match.index));
    const language = String(match[2] || '').trim();
    const code = String(match[3] || '').replace(/\s+$/, '');
    parts.push([
      '<div class="fenced-block">',
      language ? `<div class="fenced-block-label">${escapeHtml(language)}</div>` : '',
      `<pre><code>${escapeHtml(code)}</code></pre>`,
      '</div>'
    ].join(''));
    cursor = match.index + match[0].length;
  }

  pushText(clipped.slice(cursor));
  return parts.length ? `<div class="rich-preview">${parts.join('')}</div>` : '';
}

function formatUserMessageFileSize(bytes = 0) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function userMessageFileKind(file = {}) {
  const mimeType = String(file.type || '').toLowerCase();
  const extension = String(file.name || '').split('.').pop().toLowerCase();
  if (mimeType.startsWith('image/')) return 'IMG';
  if (mimeType.startsWith('video/')) return 'VID';
  if (mimeType === 'application/pdf' || extension === 'pdf') return 'PDF';
  if (mimeType.startsWith('text/') || ['txt', 'md', 'json', 'csv', 'log'].includes(extension)) return 'TXT';
  return 'FILE';
}

function userMessageHasContent() {
  return Boolean(String(nodes.userMessageInput?.value || '').trim() || selectedUserMessageFiles.length);
}

function autosizeComposerInput(input, minHeight = 44, maxHeight = 140) {
  if (!input) return;
  input.style.height = 'auto';
  const height = Math.max(minHeight, Math.min(maxHeight, input.scrollHeight || minHeight));
  input.style.height = `${height}px`;
  syncProjectSkillHighlight(input);
}

function userMessageInputNarrowWidth(input) {
  const composer = input?.closest?.('.chat-composer');
  if (!composer || composer.clientWidth <= 0) return 0;
  const style = getComputedStyle(composer);
  const horizontalPadding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const columnGap = parseFloat(style.columnGap) || 0;
  const attachWidth = nodes.userMessageAttachButton?.offsetWidth || 24;
  const sendWidth = nodes.userMessageSendButton?.offsetWidth || 24;
  return Math.max(0, composer.clientWidth - horizontalPadding - attachWidth - sendWidth - (columnGap * 2));
}

function userMessageNeedsOwnRow(input) {
  const value = String(input?.value || '');
  if (!value) return false;
  if (/[\r\n]/.test(value)) return true;

  const narrowWidth = userMessageInputNarrowWidth(input);
  if (!narrowWidth) return false;
  const previousWidth = input.style.width;
  const previousWhiteSpace = input.style.whiteSpace;
  input.style.width = `${narrowWidth}px`;
  input.style.whiteSpace = 'pre';
  const needsOwnRow = input.scrollWidth > input.clientWidth + 1;
  input.style.width = previousWidth;
  input.style.whiteSpace = previousWhiteSpace;
  return needsOwnRow;
}

function autosizeUserMessageInput() {
  const input = nodes.userMessageInput;
  if (!input) return;
  const ownRow = userMessageNeedsOwnRow(input);
  input.closest('.chat-composer')?.classList.toggle('is-multiline', ownRow);
  if (!ownRow) {
    input.style.height = '28px';
    syncProjectSkillHighlight(input);
    return;
  }
  autosizeComposerInput(input, 28, 140);
}

function syncUserMessageComposerState() {
  const composer = nodes.userMessageInput?.closest('.chat-composer');
  const ready = Boolean(lastSession) && !sessionSwitching && !userMessageSendBusy;
  const sendable = ready && userMessageHasContent();

  composer?.classList.toggle('is-sendable', sendable);
  composer?.classList.toggle('is-sending', userMessageSendBusy);
  nodes.userMessageSendButton?.classList.toggle('is-loading', userMessageSendBusy);

  if (nodes.userMessageInput) nodes.userMessageInput.disabled = !ready;
  if (nodes.userMessageSendButton) nodes.userMessageSendButton.disabled = !sendable;
  if (nodes.userMessageAttachButton) nodes.userMessageAttachButton.disabled = !ready;
  if (nodes.userMessageFileInput) nodes.userMessageFileInput.disabled = !ready;
}

function renderSelectedUserMessageFiles() {
  if (!nodes.userMessageFiles) return;
  const totalBytes = selectedUserMessageFiles.reduce((sum, file) => sum + Number(file.size || 0), 0);
  const cards = selectedUserMessageFiles.map((file, index) => [
    '<div class="chat-composer-file">',
    `<span class="chat-composer-file-icon" aria-hidden="true">${escapeHtml(userMessageFileKind(file))}</span>`,
    '<span class="chat-composer-file-copy">',
    `<span class="chat-composer-file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>`,
    `<small>${escapeHtml(formatUserMessageFileSize(file.size))}</small>`,
    '</span>',
    `<button class="chat-composer-file-remove" type="button" data-user-message-file-remove="${index}" aria-label="Remove ${escapeHtml(file.name)}" title="Remove">×</button>`,
    '</div>'
  ].join(''));
  const meta = selectedUserMessageFiles.length > 1
    ? `<div class="chat-composer-files-meta">${selectedUserMessageFiles.length} files · ${escapeHtml(formatUserMessageFileSize(totalBytes))} / 4 MB</div>`
    : '';

  nodes.userMessageFiles.hidden = selectedUserMessageFiles.length === 0;
  nodes.userMessageFiles.innerHTML = [...cards, meta].join('');
  syncUserMessageComposerState();
}

function clearSelectedUserMessageFiles() {
  selectedUserMessageFiles = [];
  if (nodes.userMessageFileInput) nodes.userMessageFileInput.value = '';
  renderSelectedUserMessageFiles();
}

function addSelectedUserMessageFiles(files = []) {
  const incoming = Array.from(files || []);
  const next = [...selectedUserMessageFiles];

  for (const file of incoming) {
    if (!(file instanceof File)) continue;
    if (next.some((item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)) continue;
    if (next.length >= MAX_USER_MESSAGE_FILES) throw new Error(`Attach up to ${MAX_USER_MESSAGE_FILES} files.`);
    if (file.size > MAX_USER_MESSAGE_TOTAL_BYTES) throw new Error(`${file.name} is larger than 4 MB.`);
    next.push(file);
  }

  const totalBytes = next.reduce((sum, file) => sum + Number(file.size || 0), 0);
  if (totalBytes > MAX_USER_MESSAGE_TOTAL_BYTES) throw new Error('Attachments must total 4 MB or less.');

  selectedUserMessageFiles = next;
  if (nodes.userMessageFileInput) nodes.userMessageFileInput.value = '';
  renderSelectedUserMessageFiles();
  setUserMessageStatus('');
}

function userMessageClipboardFiles(event = {}) {
  const directFiles = Array.from(event.clipboardData?.files || []);
  if (directFiles.length) return directFiles;

  const files = [];
  for (const item of Array.from(event.clipboardData?.items || [])) {
    if (item?.kind !== 'file') continue;
    const file = item.getAsFile?.();
    if (file) files.push(file);
  }
  return files;
}

function userMessageDragContainsFiles(event = {}) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}

function userMessageCanAcceptFiles() {
  return Boolean(lastSession) && !sessionSwitching && !userMessageSendBusy;
}

function clearUserMessageFileDragState() {
  userMessageFileDragDepth = 0;
  nodes.userMessageInput?.closest('.chat-composer')?.classList.remove('is-file-dragover');
}

async function userMessageFilePayload(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks = [];
  for (let index = 0; index < bytes.length; index += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(index, index + 0x8000)));
  }
  return {
    fileName: file.name,
    mimeType: file.type || 'application/octet-stream',
    contentBase64: btoa(chunks.join(''))
  };
}

function setUserMessageStatus(text, tone = '') {
  if (!nodes.userMessageStatus) return;
  nodes.userMessageStatus.textContent = String(text || '');
  nodes.userMessageStatus.className = ['chat-composer-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
  nodes.userMessageInput?.closest('.chat-composer')?.classList.toggle('has-error', tone === 'error');
}

function userMessageCommandEnvelope(text = '') {
  let value = String(text || '').trim();
  const fenced = value.match(/^```(?:text|json)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) value = String(fenced[1] || '').trim();
  const start = ['ITERA', 'V2', 'COMMAND'].join('_');
  const end = ['END', 'ITERA', 'V2', 'COMMAND'].join('_');
  const lines = value.split(/\r?\n/);
  return lines[0]?.trim() === start && lines.at(-1)?.trim() === end ? value : '';
}

async function createThreadFromActivityComposer() {
  const text = String(nodes.userMessageInput?.value || '').trim();
  const commandEnvelope = userMessageCommandEnvelope(text);
  if (!text && selectedUserMessageFiles.length === 0) {
    setUserMessageStatus('Write a message or attach a file', 'error');
    nodes.userMessageInput?.focus();
    return { ok: false, error: 'Composer input is empty.' };
  }
  if (commandEnvelope && selectedUserMessageFiles.length) {
    setUserMessageStatus('Run the command without attachments', 'error');
    return { ok: false, error: 'Command envelopes cannot include attachments.' };
  }
  if (userMessageSendBusy) return { ok: false, error: 'The composer is already sending.' };

  userMessageSendBusy = true;
  setUserMessageStatus(commandEnvelope ? 'Running command…' : 'Sending…', 'sending');
  syncUserMessageComposerState();

  try {
    const files = commandEnvelope
      ? []
      : await Promise.all(selectedUserMessageFiles.map(userMessageFilePayload));
    const result = commandEnvelope
      ? await message('ITERA_NEXT_IMPORT_COMMAND', {
          session: lastSession,
          rawText: commandEnvelope
        })
      : await message('ITERA_NEXT_MUTATE_THREAD', {
          session: lastSession,
          mutation: { action: 'create', text, files }
        });
    if (!result?.ok) {
      throw new Error(result?.error || (commandEnvelope ? 'Command was rejected.' : 'Thread was not created.'));
    }

    nodes.userMessageInput.value = '';
    clearSelectedUserMessageFiles();
    await clearUserMessageDraft();
    setUserMessageStatus('');
    autosizeUserMessageInput();

    await Promise.all([
      commandEnvelope ? Promise.resolve(null) : refreshThreads().catch(() => null),
      refreshPending().catch(() => null),
      refreshActivity().catch(() => null)
    ]);
    return result;
  } catch (error) {
    setUserMessageStatus(error.message || 'The composer action failed.', 'error');
    throw error;
  } finally {
    userMessageSendBusy = false;
    syncUserMessageComposerState();
    if (lastSession && !sessionSwitching) nodes.userMessageInput?.focus();
  }
}

async function run(label, fn) {
  try {
    log(`${label}…`);
    const result = await fn();
    log(result);
    return result;
  } catch (error) {
    const result = { ok: false, error: error.message };
    log(result, true);
    return result;
  }
}

function automationPluginRuntime(plugin = {}) {
  return String(plugin.runtime?.status || 'registered').trim().toLowerCase();
}

function renderAutomationPluginMenu(result = {}) {
  if (!nodes.automationPluginMenu) return result;
  const plugins = Array.isArray(result.plugins) ? result.plugins : [];
  const browserTabs = Array.isArray(result.browserTabs) ? result.browserTabs : [];
  const signature = JSON.stringify({ result, automationPluginMutationBusy, browserTabMutationBusy });
  if (signature === lastAutomationPluginSignature) return result;
  lastAutomationPluginSignature = signature;

  if (result.ok === false || result.error) {
    nodes.automationPluginMenu.innerHTML = `<small class="automation-plugin-error">${escapeHtml(errorText(result.error) || 'Plugins unavailable.')}</small>`;
    return result;
  }
  if (!plugins.length) {
    nodes.automationPluginMenu.innerHTML = '<small>No automation plugins installed.</small>';
    return result;
  }

  nodes.automationPluginMenu.innerHTML = plugins.map((plugin) => {
    const status = automationPluginRuntime(plugin);
    const enabled = status === 'started';
    const busy = automationPluginMutationBusy === plugin.id;
    const providers = Array.isArray(plugin.providerIds) ? plugin.providerIds.join(', ') : '';
    const browserManager = plugin.id === 'browser-tool-driver'
      ? [
          '<div class="browser-tab-manager">',
          '<div class="browser-tab-manager-head">',
          `<small>${browserTabs.length} open ${browserTabs.length === 1 ? 'tab' : 'tabs'}</small>`,
          browserTabs.length
            ? `<button type="button" data-browser-tabs-close-all${browserTabMutationBusy ? ' disabled' : ''}>${browserTabMutationBusy === 'all' ? 'Closing…' : 'Close all'}</button>`
            : '',
          '</div>',
          browserTabs.map((tab) => [
            '<div class="browser-tab-item">',
            '<div class="browser-tab-copy">',
            `<strong title="${escapeHtml(tab.title || tab.url)}">${escapeHtml(tab.title || 'Untitled')}</strong>`,
            `<small title="${escapeHtml(tab.url)}">${escapeHtml(tab.url)}</small>`,
            '</div>',
            `<button type="button" data-browser-tab-close="${escapeHtml(tab.id)}" aria-label="Close browser tab"${browserTabMutationBusy ? ' disabled' : ''}>${browserTabMutationBusy === String(tab.id) ? '…' : '×'}</button>`,
            '</div>'
          ].join('')).join(''),
          '</div>'
        ].join('')
      : '';
    return [
      `<div class="automation-plugin-item" data-automation-plugin-id="${escapeHtml(plugin.id)}">`,
      '<div class="automation-plugin-copy">',
      `<strong>${escapeHtml(plugin.label || plugin.id)}</strong>`,
      `<small>${escapeHtml([status, providers].filter(Boolean).join(' · '))}</small>`,
      '</div>',
      `<button type="button" data-automation-plugin-toggle="${escapeHtml(plugin.id)}" data-automation-plugin-permission-origins="${escapeHtml(JSON.stringify(Array.isArray(plugin.permissionOrigins) ? plugin.permissionOrigins : []))}" aria-pressed="${enabled ? 'true' : 'false'}"${busy ? ' disabled' : ''}>${busy ? '…' : enabled ? 'On' : 'Off'}</button>`,
      '</div>',
      browserManager
    ].join('');
  }).join('');
  return result;
}

async function refreshAutomationPluginMenu() {
  try {
    const [plugins, browser] = await Promise.all([
      message('ITERA_NEXT_AUTOMATION_PLUGINS'),
      message('ITERA_NEXT_BROWSER_TABS')
    ]);
    return renderAutomationPluginMenu({
      ...plugins,
      browserTabs: Array.isArray(browser?.tabs) ? browser.tabs : []
    });
  } catch (error) {
    return renderAutomationPluginMenu({ ok: false, error: error.message, plugins: [], browserTabs: [] });
  }
}

async function setAutomationPluginFromMenu(pluginId = '', enabled = true, permissionOrigins = []) {
  const id = String(pluginId || '').trim();
  const origins = [...new Set((Array.isArray(permissionOrigins) ? permissionOrigins : [])
    .map((origin) => String(origin || '').trim())
    .filter(Boolean))];
  if (!id || automationPluginMutationBusy) return { ok: false, error: 'Plugin change is already running.' };

  if (enabled === true && origins.length && chrome.permissions?.request) {
    await chrome.permissions.request({ origins }).catch(() => false);
  }

  automationPluginMutationBusy = id;
  lastAutomationPluginSignature = '';
  await refreshAutomationPluginMenu().catch(() => null);
  try {
    const result = await message('ITERA_NEXT_SET_AUTOMATION_PLUGIN', {
      pluginId: id,
      enabled
    });
    if (!result?.ok) throw new Error(result?.error || 'Automation plugin was not changed.');
    await refreshAfterActiveTabChange('automation-plugin-changed').catch(() => null);
    return result;
  } finally {
    automationPluginMutationBusy = '';
    lastAutomationPluginSignature = '';
    await refreshAutomationPluginMenu().catch(() => null);
  }
}

async function closeBrowserTabsFromMenu(tabIds = []) {
  if (browserTabMutationBusy) return { ok: false, error: 'Browser tab change is already running.' };
  const ids = [...new Set((Array.isArray(tabIds) ? tabIds : [])
    .map((tabId) => Number(tabId))
    .filter((tabId) => Number.isInteger(tabId) && tabId > 0))];

  browserTabMutationBusy = ids.length === 1 ? String(ids[0]) : 'all';
  lastAutomationPluginSignature = '';
  await refreshAutomationPluginMenu().catch(() => null);
  try {
    const result = await message('ITERA_NEXT_CLOSE_BROWSER_TABS', { tabIds: ids });
    if (!result?.ok) throw new Error(result?.error || 'Browser tabs were not closed.');
    return result;
  } finally {
    browserTabMutationBusy = '';
    lastAutomationPluginSignature = '';
    await refreshAutomationPluginMenu().catch(() => null);
  }
}

function stateBadge(label, tone = '') {
  if (!label) return '';
  return `<span class="state-badge ${escapeHtml(tone)}">${escapeHtml(label)}</span>`;
}

function statePanel(options = {}) {
  const tone = options.tone || 'muted';
  const badges = Array.isArray(options.badges) ? options.badges.filter(Boolean).join('') : '';
  const metrics = Array.isArray(options.metrics) ? options.metrics.filter(Boolean).join('') : '';

  return [
    '<div class="state-panel">',
    `<div class="state-icon is-${escapeHtml(tone)}" aria-hidden="true"></div>`,
    '<div class="state-content">',
    `<strong class="state-title" title="${escapeHtml(options.title || '')}">${escapeHtml(options.title || '')}</strong>`,
    options.description ? `<p class="state-description">${escapeHtml(options.description)}</p>` : '',
    badges ? `<div class="state-badges">${badges}</div>` : '',
    metrics ? `<div class="metric-strip">${metrics}</div>` : '',
    '</div>',
    '</div>'
  ].join('');
}

function renderGateHealth(health = {}) {
  const runtime = health.gateRuntime && typeof health.gateRuntime === 'object'
    ? health.gateRuntime
    : null;
  const signature = JSON.stringify({
    ok: health.ok,
    error: health.error,
    runtime,
    gateRestarting,
    gateRestartError
  });

  if (signature === lastGateHealthSignature) return health;
  lastGateHealthSignature = signature;

  if (!nodes.gateRestartBanner || !nodes.gateRestartMessage) return health;

  const oldGate = health.ok === true && !runtime;
  const restartRequired = oldGate || runtime?.restartRequired === true || gateRestarting || Boolean(gateRestartError);
  nodes.gateRestartBanner.hidden = !restartRequired;

  if (!restartRequired) {
    gateRestarting = false;
    gateRestartError = '';
    if (nodes.gateRestartButton) {
      nodes.gateRestartButton.disabled = false;
      nodes.gateRestartButton.textContent = 'Restart now';
    }
    return health;
  }

  if (nodes.gateRestartButton) {
    nodes.gateRestartButton.disabled = gateRestarting;
    nodes.gateRestartButton.textContent = gateRestarting ? 'Restarting…' : 'Restart now';
  }

  if (gateRestarting) {
    nodes.gateRestartMessage.textContent = 'Gate is restarting. Waiting for the new process to become healthy…';
    return health;
  }

  if (gateRestartError) {
    nodes.gateRestartMessage.textContent = `Restart failed: ${gateRestartError}`;
    return health;
  }

  const changedFiles = Array.isArray(runtime?.changedFiles) ? runtime.changedFiles : [];
  nodes.gateRestartMessage.textContent = oldGate
    ? 'The running Gate predates runtime version checks. Restart it to load the current server code.'
    : changedFiles.length
      ? `Server code changed after Gate started: ${changedFiles.slice(0, 4).join(', ')}${changedFiles.length > 4 ? ` +${changedFiles.length - 4}` : ''}.`
      : 'The running Gate is older than the server code on disk.';

  return health;
}

async function refreshGateHealth() {
  try {
    return renderGateHealth(await message('ITERA_NEXT_GATE_HEALTH'));
  } catch (error) {
    return renderGateHealth({ ok: false, error: error.message });
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function restartGate() {
  if (gateRestarting) return { ok: false, error: 'Gate restart is already in progress.' };

  gateRestarting = true;
  gateRestartError = '';
  lastGateHealthSignature = '';
  renderGateHealth({ ok: false });

  try {
    const accepted = await message('ITERA_NEXT_RESTART_GATE', { reason: 'server-source-changed' });
    if (accepted?.ok !== true) throw new Error(accepted?.error || 'Gate rejected the restart request.');
    const previousBootedAt = accepted.gateRuntime?.bootedAt || null;

    for (let attempt = 0; attempt < 40; attempt += 1) {
      await delay(750);
      try {
        const health = await message('ITERA_NEXT_GATE_HEALTH');
        const runtime = health?.gateRuntime;
        const restarted = health?.ok === true && runtime && (!previousBootedAt || runtime.bootedAt !== previousBootedAt);
        if (restarted) {
          gateRestarting = false;
          gateRestartError = '';
          lastGateHealthSignature = '';
          renderGateHealth(health);
          await refreshState().catch(() => null);
          return health;
        }
      } catch {}
    }

    throw new Error('Gate did not become healthy after restart.');
  } catch (error) {
    gateRestarting = false;
    gateRestartError = error.message;
    lastGateHealthSignature = '';
    renderGateHealth({ ok: false, error: error.message });
    throw error;
  }
}

function autoSyncPending() {
  return autoDesiredValue !== null || autoSavePromise !== null;
}

function renderAutoToggle(enabled, options = {}) {
  const control = nodes.autoEnabledInput?.closest('.auto-control');
  if (!control) return;

  const resolved = typeof enabled === 'boolean';
  control.hidden = !resolved;
  if (!resolved) return;

  const active = enabled === true;
  if (nodes.autoEnabledInput && nodes.autoEnabledInput.checked !== active) {
    nodes.autoEnabledInput.checked = active;
  }
  control.classList.toggle('is-syncing', options.syncing === true);
  control.classList.toggle('is-error', options.error === true);
  control.setAttribute('aria-busy', options.syncing === true ? 'true' : 'false');
}

function gatePageUrl(pathname, serverUrl = '') {
  const fallback = 'http://127.0.0.1:17373';
  const value = String(serverUrl || '').trim() || fallback;

  try {
    return new URL(pathname, value).toString();
  } catch {
    return `${fallback}${pathname}`;
  }
}

function syncToolLinks(serverUrl = nodes.serverUrlInput?.value) {
  if (nodes.tasksPageLink) nodes.tasksPageLink.href = gatePageUrl('/tasks', serverUrl);
  if (nodes.architectureLink) nodes.architectureLink.href = gatePageUrl('/architecture', serverUrl);
  if (nodes.promptMapLink) nodes.promptMapLink.href = gatePageUrl('/prompt-map', serverUrl);
}

async function loadSettings() {
  let data = await message('ITERA_NEXT_GET_SETTINGS');
  if (!data?.ok) throw new Error(data?.error || 'Could not read settings.');
  if (!data.settings?.apiToken) {
    const paired = await message('ITERA_NEXT_PAIR_AUTO');
    if (paired?.ok) data = await message('ITERA_NEXT_GET_SETTINGS');
  }
  nodes.serverUrlInput.value = data.settings.serverUrl || '';
  syncToolLinks(data.settings.serverUrl);
  nodes.workspaceIdInput.value = data.settings.workspaceId || 'itera-core';
  nodes.subtitle.textContent = data.settings.apiToken
    ? 'Gate connected · automatic controller'
    : 'Gate not paired';
  return data;
}

function activeStateIsBound(state = lastActiveState) {
  return Boolean(state?.session && state?.binding?.workspaceId);
}

function renderProjectSwitcher(state = lastActiveState) {
  const workspaceId = String(state?.binding?.workspaceId || '').trim();
  const workspace = (Array.isArray(lastProjectsResult.workspaces) ? lastProjectsResult.workspaces : [])
    .find((item) => String(item?.id || '').trim() === workspaceId);
  if (nodes.projectSwitcherName) {
    nodes.projectSwitcherName.textContent = workspaceId
      ? projectDisplayName(workspace || { id: workspaceId })
      : 'Projects';
    nodes.projectSwitcherName.title = workspaceId || 'Projects';
  }
  nodes.projectsButton?.classList.toggle('is-unbound', !workspaceId);
  return workspaceId;
}

function setUnboundStatus(text = '', tone = '') {
  if (!nodes.unboundStatus) return;
  nodes.unboundStatus.textContent = String(text || '');
  nodes.unboundStatus.className = ['unbound-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function renderUnboundState(state = lastActiveState) {
  lastActiveState = state || { ok: false, session: null, binding: null };
  const bound = activeStateIsBound(lastActiveState);
  const providerSupported = lastActiveState?.providerSupported === true;
  const hasSession = Boolean(lastActiveState?.session);
  const gateUnavailable = lastActiveState?.gateUnavailable === true;
  const showUnbound = !bound && (providerSupported || hasSession);
  const showNoAdapter = !bound && !hasSession && lastActiveState?.providerSupported === false;
  renderProjectSwitcher(lastActiveState);
  nodes.shell?.classList.toggle('is-unbound', !bound);
  nodes.shell?.classList.toggle('has-bound-session', bound);
  if (nodes.unboundPanel) nodes.unboundPanel.hidden = !showUnbound;
  if (nodes.noAdapterPanel) nodes.noAdapterPanel.hidden = !showNoAdapter;

  if (bound) {
    setUnboundStatus('');
    return lastActiveState;
  }

  if (taskDetailView) taskDetailView.hidden = true;
  if (activityDetailView) activityDetailView.hidden = true;
  nodes.autoEnabledInput?.closest('.auto-control')?.setAttribute('hidden', '');
  if (nodes.sessionSlowBanner) nodes.sessionSlowBanner.hidden = true;

  if (!providerSupported) {
    setUnboundStatus('');
    nodes.subtitle.textContent = 'Projects';
    return lastActiveState;
  }

  const workspaces = (Array.isArray(lastProjectsResult.workspaces) ? lastProjectsResult.workspaces : [])
    .filter((workspace) => workspace && String(workspace.id || '').trim());
  const selectedBefore = String(nodes.unboundProjectSelect?.value || nodes.workspaceIdInput?.value || '').trim();
  const controlsAvailable = !gateUnavailable && hasSession && workspaces.length > 0;
  setUnboundStatus(
    gateUnavailable ? (lastActiveState?.error || 'Gate is unavailable.') : '',
    gateUnavailable ? 'error' : ''
  );
  if (nodes.unboundProjectField) nodes.unboundProjectField.hidden = !controlsAvailable;
  if (nodes.unboundBindButton) nodes.unboundBindButton.hidden = !controlsAvailable;

  if (nodes.unboundProjectSelect) {
    const optionsSignature = JSON.stringify(workspaces.map((workspace) => [
      String(workspace.id),
      projectDisplayName(workspace)
    ]));
    if (nodes.unboundProjectSelect.dataset.optionsSignature !== optionsSignature) {
      nodes.unboundProjectSelect.innerHTML = workspaces.length
        ? workspaces.map((workspace) => (
            `<option value="${escapeHtml(workspace.id)}">${escapeHtml(projectDisplayName(workspace))}</option>`
          )).join('')
        : '<option value="">No projects available</option>';
      nodes.unboundProjectSelect.dataset.optionsSignature = optionsSignature;
    }

    const selectedExists = workspaces.some((workspace) => String(workspace.id) === selectedBefore);
    nodes.unboundProjectSelect.value = selectedExists ? selectedBefore : workspaces[0]?.id || '';
    nodes.unboundProjectSelect.disabled = !controlsAvailable || unboundBindBusy;
  }

  if (nodes.unboundDescription) {
    nodes.unboundDescription.textContent = gateUnavailable
      ? 'Itera recognized this conversation, but Gate is unavailable. Project bindings remain Gate-owned.'
      : !hasSession
        ? 'Open a supported conversation first. Itera binds projects to exact sessions.'
        : workspaces.length
          ? 'Choose the Gate-owned project that should own this conversation.'
          : 'No Gate-owned projects are available yet.';
  }
  if (nodes.unboundBindButton) {
    nodes.unboundBindButton.disabled = gateUnavailable || !hasSession || !workspaces.length || unboundBindBusy;
    nodes.unboundBindButton.textContent = unboundBindBusy ? 'Binding…' : 'Bind to project';
  }
  nodes.subtitle.textContent = gateUnavailable
    ? 'Gate unavailable'
    : hasSession
      ? 'Choose a project for this conversation'
      : 'Open a conversation';
  return lastActiveState;
}

async function bindCurrentSessionToProject() {
  if (unboundBindBusy) return { ok: false, error: 'Chat binding is already being saved.' };
  if (!lastSession) throw new Error('Open a supported conversation before binding it.');

  const workspaceId = String(nodes.unboundProjectSelect?.value || '').trim();
  if (!workspaceId) throw new Error('Choose a project first.');

  unboundBindBusy = true;
  setUnboundStatus('Binding this chat…');
  renderUnboundState(lastActiveState);
  try {
    const result = await message('ITERA_NEXT_BIND_SESSION', {
      session: lastSession,
      workspaceId
    });
    if (!result?.ok || !result.binding?.workspaceId) {
      throw new Error(result?.error || 'Gate did not confirm the chat binding.');
    }

    await loadSettings();
    const active = await refreshActiveSession();
    if (!activeStateIsBound(active.state)) throw new Error('Gate did not return the saved chat binding.');

    await Promise.all([
      refreshProjects().catch(() => null),
      refreshThreads().catch(() => null),
      refreshIdeas().catch(() => null),
      refreshArtifacts().catch(() => null),
      refreshTasks().catch(() => null),
      refreshPending().catch(() => null),
      refreshActivity().catch(() => null),
      refreshAuto().catch(() => null),
      ...(activeWorkspaceTab === 'system' ? [
        refreshRuntime().catch(() => null),
        refreshReloadJobs().catch(() => null)
      ] : [])
    ]);
    finishSessionTransition(active.state);
    return result;
  } catch (error) {
    setUnboundStatus(error.message || 'Chat binding failed.', 'error');
    throw error;
  } finally {
    unboundBindBusy = false;
    renderUnboundState(lastActiveState);
  }
}

function renderSessionState(state = {}) {
  lastActiveState = state;
  renderUnboundState(state);
  const signature = JSON.stringify({
    ok: state.ok,
    error: state.error,
    session: state.session,
    binding: state.binding,
    tab: state.tab,
    controller: state.controller,
    composer: state.composer,
    rawBlockCount: state.rawBlockCount,
    textLength: state.textLength,
    hidden: state.hidden
  });

  if (signature === lastSessionSignature) return state;
  lastSessionSignature = signature;

  if (state.ok !== true || !state.session) {
    nodes.sessionBox.innerHTML = statePanel({
      tone: 'error',
      title: 'No active conversation',
      description: errorText(state.error) || 'Open a supported conversation and refresh the sidepanel.',
      badges: [
        stateBadge('Disconnected', 'error')
      ]
    });
    return state;
  }

  const session = state.session || {};
  const manual = state.manual === true || session.manual === true || session.providerId === 'manual';
  const controllerActive = state.controller?.active === true;
  const driverReady = state.driverReady === true || state.composer?.ok === true;
  const providerId = String(session.providerId || state.provider || '').trim().toLowerCase();
  const providerTitle = String(session.providerLabel || '').trim() || ({
    chatgpt: 'ChatGPT',
    'google-aistudio': 'Google AI Studio',
    deepseek: 'DeepSeek'
  })[providerId] || providerId || 'Session';

  nodes.sessionBox.innerHTML = statePanel({
    tone: controllerActive ? 'success' : 'warning',
    title: providerTitle,
    description: manual
      ? 'Gate-owned project session. Copy deliveries to any agent and import its Itera command response.'
      : controllerActive
        ? 'Session resolved from the active tab. Gate data is available independently of the page driver.'
        : 'Session resolved in passive mode.',
    badges: [
      manual
        ? stateBadge('Manual', 'primary')
        : stateBadge(controllerActive ? 'Active' : 'Passive', controllerActive ? 'success' : 'warning'),
      !manual && driverReady ? stateBadge('Page driver ready', 'success') : '',
      state.hidden === true ? stateBadge('Hidden') : ''
    ]
  });
  return state;
}

function beginSessionTransition(reason = 'tab-changed') {
  sessionSwitching = true;
  sessionEpoch += 1;
  performanceMark(SESSION_TRANSITION_START_MARK);
  closeActivityContextMenu();
  closeTaskContextMenu();
  closeActivityDetail();
  lastSessionSignature = '';
  lastActivitySignature = '';
  lastActivityResult = { ok: true, activityRecords: [] };
  activityHandoffAttachState = null;
  activityThreadDetails.clear();
  activityThreadDetailRequests.clear();
  activityThreadReplyOpen.clear();
  activityReportDragCache.clear();
  activityReportDragRequests.clear();
  lastDeliverySignature = '';
  activityHandoffExcludedFiles.clear();
  lastAutoSignature = '';
  lastRuntimeSignature = '';
  lastRuntimeResult = { ok: true, runtime: null };
  lastReloadJobsSignature = '';
  setReloadJobBusy(false);
  setReloadJobStatus();
  lastSessionSpeedSignature = '';
  lastProjectsSignature = '';
  lastIdeasSignature = '';
  lastThreadsSignature = '';
  lastArtifactsSignature = '';
  closeThreadDetail();
  activityRecordSignatures.clear();
  activityLoadMoreBusy = false;
  autoConfirmedValue = null;

  document.querySelector('.shell')?.classList.add('is-session-switching');
  nodes.activityBox?.setAttribute('aria-busy', 'true');
  syncUserMessageComposerState();
  nodes.autoEnabledInput?.closest('.auto-control')?.setAttribute('hidden', '');
  nodes.subtitle.textContent = 'switching active chat…';
  nodes.activityMeta.textContent = 'Loading the newly active chat…';
  nodes.activityConnection.className = 'connection-pill is-loading';
  nodes.activityConnection.innerHTML = '<span class="connection-dot" aria-hidden="true"></span><span>Switching</span>';
  nodes.sessionBox.innerHTML = statePanel({
    tone: 'loading',
    title: 'Switching chat',
    description: reason === 'window-focused'
      ? 'Checking the active browser window.'
      : 'Resolving the session for the newly active tab.'
  });
  if (nodes.sessionSlowBanner) nodes.sessionSlowBanner.hidden = true;
  if (nodes.sessionSpeedBox) {
    nodes.sessionSpeedBox.innerHTML = statePanel({
      tone: 'loading',
      title: 'Measuring command throughput',
      description: 'Waiting for the newly active chat Activity snapshot.'
    });
  }
}

function finishSessionTransition(state = {}) {
  sessionSwitching = false;
  document.querySelector('.shell')?.classList.remove('is-session-switching');
  nodes.activityBox?.removeAttribute('aria-busy');

  const ready = state?.ok === true
    && Boolean(state?.session)
    && state?.controller?.active === true;
  const bound = activeStateIsBound(state);
  syncUserMessageComposerState();
  performanceMark(SIDEPANEL_COMPOSER_READY_MARK);
  performanceMeasure(
    'itera:sidepanel:session-transition-to-composer-ready',
    SESSION_TRANSITION_START_MARK,
    SIDEPANEL_COMPOSER_READY_MARK
  );
  if (!sidepanelComposerReadyMeasured && lastSession) {
    performanceMeasure(
      'itera:sidepanel:boot-to-composer-ready',
      SIDEPANEL_BOOT_START_MARK,
      SIDEPANEL_COMPOSER_READY_MARK
    );
    sidepanelComposerReadyMeasured = true;
  }
  const manual = state?.manual === true || state?.session?.manual === true || state?.session?.providerId === 'manual';
  nodes.subtitle.textContent = manual
    ? 'Gate connected · manual project session'
    : state?.providerSupported !== true
      ? 'Projects'
      : !state?.session
        ? 'Open a conversation'
        : !bound
          ? 'Choose a project for this conversation'
          : ready
            ? 'Gate connected · active conversation resolved'
            : 'Gate connected · passive conversation';
}

async function refreshAfterActiveTabChange(reason = 'tab-changed') {
  beginSessionTransition(reason);
  const epoch = sessionEpoch;

  try {
    const active = await refreshActiveSession(epoch);
    if (active.stale || epoch !== sessionEpoch) return active;

    finishSessionTransition(active.state);
    if (!activeStateIsBound(active.state)) {
      await refreshProjects().catch(() => null);
      return active;
    }

    await refreshVisibleWorkspaceView().catch(() => null);
    return active;
  } catch (error) {
    if (epoch !== sessionEpoch) return { stale: true, error };
    lastSession = null;
    renderSessionState({ ok: false, error: error.message });
    renderActivityState({
      ok: false,
      status: 'error',
      connected: false,
      error: error.message,
      activityRecords: []
    });
    finishSessionTransition({});
    throw error;
  }
}

async function refreshActiveSession(expectedEpoch = sessionEpoch) {
  const state = await message('ITERA_NEXT_ACTIVE_STATE');
  if (expectedEpoch !== sessionEpoch) return { state, changed: false, stale: true };

  const previousKey = userMessageDraftKey(lastSession);
  const nextSession = state?.session || null;
  const nextKey = userMessageDraftKey(nextSession);
  const changed = previousKey !== nextKey;

  lastSession = nextSession;
  renderSessionState(state);

  if (changed) {
    closeActivityContextMenu();
    closeActivityDetail();
    lastActivitySignature = '';
    activityRecordSignatures.clear();
    activityReportDragCache.clear();
    activityReportDragRequests.clear();
    lastDeliverySignature = '';
    activityHandoffExcludedFiles.clear();
    lastAutoSignature = '';
    lastRuntimeSignature = '';
    lastRuntimeResult = { ok: true, runtime: null };
    lastSessionSpeedSignature = '';
    lastProjectsSignature = '';
    lastIdeasSignature = '';
    lastThreadsSignature = '';
    lastArtifactsSignature = '';
    lastProjectSkillsResult = { ok: true, items: [] };
    lastGuidanceResult = {
      ok: true,
      agents: { path: 'AGENTS.md', exists: false, content: '', hash: null, bytes: 0 },
      skills: []
    };
    guidanceSelection = 'agents';
    guidanceDraftDirty = false;
    guidanceDraftBaseHash = null;
    guidanceTemplateSkillId = '';
    renderProjectSkillPickers();
    renderProjectGuidance();
    await refreshProjectSkills().catch(() => null);
    closeThreadDetail();
    await restoreThreadCreateDraft().catch(() => null);
    activityLoadMoreBusy = false;
    autoConfirmedValue = null;
    await restoreUserMessageDraft(lastSession).catch(() => null);
    clearSelectedUserMessageFiles();
  }

  return { state, changed, stale: false };
}

function reloadJobLocalValue(epochMs = Date.now() + 30 * 60_000) {
  const date = new Date(epochMs - new Date(epochMs).getTimezoneOffset() * 60_000);
  return date.toISOString().slice(0, 16);
}

function ensureReloadJobDefaultTime() {
  if (!nodes.reloadJobAtInput) return;
  const minimum = Date.now() + 60_000;
  nodes.reloadJobAtInput.min = reloadJobLocalValue(minimum);
  if (!nodes.reloadJobAtInput.value || Date.parse(nodes.reloadJobAtInput.value) <= Date.now()) {
    nodes.reloadJobAtInput.value = reloadJobLocalValue(Date.now() + 30 * 60_000);
  }
}

function setReloadJobStatus(text = '', tone = '') {
  if (!nodes.reloadJobStatus) return;
  nodes.reloadJobStatus.textContent = String(text || '');
  nodes.reloadJobStatus.className = ['reload-job-form-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function setReloadJobBusy(busy) {
  reloadJobBusy = busy === true;
  if (nodes.reloadJobAtInput) nodes.reloadJobAtInput.disabled = reloadJobBusy;
  if (nodes.reloadJobAddButton) nodes.reloadJobAddButton.disabled = reloadJobBusy;
  nodes.reloadJobsBox?.querySelectorAll('[data-reload-job-cancel]').forEach((button) => {
    button.disabled = reloadJobBusy;
  });
}

function reloadJobTimeText(job = {}, field = 'runAt') {
  const value = field === 'updatedAt' ? job.updatedAt : job.runAtMs || job.runAt;
  const epochMs = typeof value === 'number' ? value : Date.parse(String(value || ''));
  if (!Number.isFinite(epochMs) || epochMs <= 0) return 'Unknown time';
  return new Date(epochMs).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function renderReloadJobsState(result = {}) {
  ensureReloadJobDefaultTime();
  if (!nodes.reloadJobsBox) return result;

  const jobs = Array.isArray(result?.jobs) ? result.jobs : [];
  const signature = JSON.stringify({ ok: result?.ok, error: result?.error, jobs });
  if (signature === lastReloadJobsSignature) return result;
  lastReloadJobsSignature = signature;

  if (result?.ok !== true) {
    const error = typeof result?.error === 'string'
      ? result.error
      : result?.error?.message || 'Reload queue is unavailable.';
    nodes.reloadJobsBox.innerHTML = `<div class="reload-job-empty is-error">${escapeHtml(error)}</div>`;
    return result;
  }

  if (!jobs.length) {
    nodes.reloadJobsBox.innerHTML = '<div class="reload-job-empty">No scheduled reloads for this conversation.</div>';
    return result;
  }

  const titles = {
    queued: 'Scheduled',
    running: 'Reloading',
    completed: 'Reloaded',
    failed: 'Failed',
    cancelled: 'Cancelled'
  };

  nodes.reloadJobsBox.innerHTML = jobs.map((job) => {
    const status = String(job.status || 'queued').toLowerCase();
    const detail = status === 'failed'
      ? String(job.error?.message || 'Tab reload failed.')
      : status === 'completed'
        ? `Completed · ${reloadJobTimeText(job, 'updatedAt')}`
        : status === 'cancelled'
          ? `Cancelled · ${reloadJobTimeText(job, 'updatedAt')}`
          : `Runs · ${reloadJobTimeText(job)}`;

    return `<article class="reload-job-item is-${escapeHtml(status)}">
      <div class="reload-job-copy">
        <strong>${escapeHtml(titles[status] || status)}</strong>
        <small>${escapeHtml(detail)}</small>
      </div>
      ${status === 'queued'
        ? `<button type="button" data-reload-job-cancel="${escapeHtml(job.id || '')}" ${reloadJobBusy ? 'disabled' : ''}>Cancel</button>`
        : ''}
    </article>`;
  }).join('');
  return result;
}

async function refreshReloadJobs() {
  if (!lastSession) {
    return renderReloadJobsState({ ok: false, error: 'Open a bound conversation.' });
  }
  const result = await message('ITERA_NEXT_RELOAD_JOBS', { session: lastSession });
  return renderReloadJobsState(result);
}

async function scheduleReloadJobFromPanel() {
  if (!lastSession) throw new Error('Open a bound conversation first.');
  const runAtMs = Date.parse(String(nodes.reloadJobAtInput?.value || ''));
  if (!Number.isFinite(runAtMs) || runAtMs <= Date.now()) {
    setReloadJobStatus('Choose a future time.', 'error');
    nodes.reloadJobAtInput?.focus();
    return { ok: false, error: 'Reload time must be in the future.' };
  }

  setReloadJobBusy(true);
  setReloadJobStatus('Scheduling…');
  try {
    const result = await message('ITERA_NEXT_MUTATE_RELOAD_JOB', {
      session: lastSession,
      mutation: { action: 'create', runAtMs }
    });
    if (!result?.ok || !result.job?.id) {
      throw new Error(result?.error || 'Reload was not scheduled.');
    }
    if (nodes.reloadJobAtInput) {
      nodes.reloadJobAtInput.value = reloadJobLocalValue(Date.now() + 30 * 60_000);
    }
    setReloadJobStatus('Scheduled.', 'success');
    lastReloadJobsSignature = '';
    await refreshReloadJobs();
    return result;
  } catch (error) {
    setReloadJobStatus(error.message || 'Reload was not scheduled.', 'error');
    throw error;
  } finally {
    setReloadJobBusy(false);
  }
}

async function cancelReloadJob(jobId = '') {
  const id = String(jobId || '').trim();
  if (!lastSession || !id) throw new Error('Reload job is required.');

  setReloadJobBusy(true);
  try {
    const result = await message('ITERA_NEXT_MUTATE_RELOAD_JOB', {
      session: lastSession,
      mutation: { action: 'cancel', jobId: id }
    });
    if (!result?.ok) throw new Error(result?.error || 'Reload was not cancelled.');
    lastReloadJobsSignature = '';
    await refreshReloadJobs();
    return result;
  } finally {
    setReloadJobBusy(false);
  }
}

async function refreshVisibleWorkspaceView() {
  performanceMark(ACTIVE_VIEW_REFRESH_START_MARK);
  try {
    if (nodes.projectsPanel?.hidden === false) return await refreshProjects();

    // The Auto switch lives in the global header, so it must stay live on every
    // workspace tab — not only while the System panel is open. Each session
    // transition hides it (beginSessionTransition); kicking refreshAuto off here
    // re-shows and re-syncs it regardless of the active tab, which is what keeps
    // the toggle from silently disappearing on Activity/Threads/Tasks/Ideas.
    const autoRefresh = refreshAuto().catch(() => null);
    // The Threads badge is global navigation state. Keep its Gate projection
    // live even while another workspace tab is visible.
    const threadsRefresh = refreshThreads().catch(() => null);

    let result;
    if (activeThreadId && threadDetailView?.hidden === false) result = await threadsRefresh;
    else if (activeWorkspaceTab === 'threads') result = await threadsRefresh;
    else if (activeWorkspaceTab === 'tasks') result = await refreshTasks();
    else if (activeWorkspaceTab === 'ideas') result = await refreshIdeas();
    else if (activeWorkspaceTab === 'artifacts') result = await refreshArtifacts();
    else if (activeWorkspaceTab === 'system') {
      result = await Promise.all([
        refreshPending(),
        refreshActivity(),
        autoRefresh,
        refreshRuntime(),
        refreshReloadJobs(),
        refreshProjectGuidance()
      ]);
    } else {
      result = await refreshActivity();
    }
    await Promise.all([autoRefresh, threadsRefresh]);
    return result;
  } finally {
    performanceMark('itera:sidepanel:active-view-refresh:end');
    performanceMeasure(
      `itera:sidepanel:active-view-refresh:${activeWorkspaceTab}`,
      ACTIVE_VIEW_REFRESH_START_MARK,
      'itera:sidepanel:active-view-refresh:end'
    );
  }
}

async function refreshState() {
  await loadSettings();
  await refreshGateHealth();
  const active = await refreshActiveSession();
  finishSessionTransition(active.state);
  if (activeStateIsBound(active.state)) await refreshVisibleWorkspaceView().catch(() => null);
  else await refreshProjects().catch(() => null);
  return active.state;
}

function setWorkspaceTab(tab = 'activity') {
  const next = ['activity', 'threads', 'tasks', 'ideas', 'artifacts', 'system'].includes(tab) ? tab : 'activity';
  activeWorkspaceTab = next;

  const views = [
    ['activity', nodes.activityTabButton, nodes.activityPanel],
    ['threads', nodes.threadsTabButton, nodes.threadsPanel],
    ['tasks', nodes.tasksTabButton, nodes.tasksPanel],
    ['ideas', nodes.ideasTabButton, nodes.ideasPanel],
    ['artifacts', nodes.artifactsTabButton, nodes.artifactsPanel],
    ['system', nodes.systemTabButton, nodes.systemPanel]
  ];

  views.forEach(([name, button, panel]) => {
    const active = next === name;
    if (panel) panel.hidden = !active;
    if (button) {
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
      button.tabIndex = active ? 0 : -1;
    }
  });

  if (next === 'threads') refreshThreads().catch(() => null);
  if (next === 'tasks') refreshTasks().catch(() => null);
  if (next === 'ideas') refreshIdeas().catch(() => null);
  if (next === 'artifacts') refreshArtifacts().catch(() => null);
  if (next === 'activity') refreshActivity().catch(() => null);
  if (next === 'system') {
    refreshPending().catch(() => null);
    refreshActivity().catch(() => null);
    refreshAuto().catch(() => null);
    refreshRuntime().catch(() => null);
    refreshReloadJobs().catch(() => null);
    refreshProjectGuidance().catch(() => null);
  }
}

function taskQueues(result = lastTasksResult) {
  const queues = (Array.isArray(result?.queues) ? result.queues : [])
    .filter((queue) => queue && String(queue.id || '').trim());
  return queues.length
    ? queues
    : [{ id: 'main', name: 'Main', system: true, taskCount: 0, sessionCount: 0 }];
}

function activeTaskQueueId(result = lastTasksResult) {
  return String(result?.taskQueueId || lastActiveState?.binding?.taskQueueId || 'main').trim() || 'main';
}

function taskQueueOptions(selectedId = activeTaskQueueId(), result = lastTasksResult) {
  return globalThis.IteraTasksUi.taskQueueOptions(taskQueues(result), selectedId);
}

function renderTaskQueueControls() {
  if (nodes.taskQueueCreateButton) {
    nodes.taskQueueCreateButton.disabled = taskQueueBusy || taskQueueCreateBusy || !lastSession;
  }
  if (nodes.taskCreateQueueSelect) {
    nodes.taskCreateQueueSelect.value = taskCreateQueueId || activeTaskQueueId();
    nodes.taskCreateQueueSelect.disabled = taskCreateBusy || taskQueueBusy || !lastSession;
  }
}

function setTaskQueueCreateStatus(text = '', tone = '') {
  if (!nodes.taskQueueCreateStatus) return;
  nodes.taskQueueCreateStatus.textContent = String(text || '');
  nodes.taskQueueCreateStatus.className = ['task-queue-create-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function setTaskQueueCreateOpen(open) {
  const visible = open === true;
  if (nodes.taskQueueCreateForm) nodes.taskQueueCreateForm.hidden = !visible;
  if (nodes.taskQueueCreateButton) {
    // Named rather than a bare +: every queue carries a + of its own that adds
    // a task to it, and two unlabelled pluses in one panel is how a task ends up
    // recorded as a queue.
    nodes.taskQueueCreateButton.textContent = visible ? '×' : '+ Queue';
    nodes.taskQueueCreateButton.setAttribute('aria-expanded', visible ? 'true' : 'false');
    nodes.taskQueueCreateButton.setAttribute('aria-label', visible ? 'Close new queue form' : 'New queue');
  }
  if (visible) {
    if (nodes.taskCreateForm?.hidden === false) setTaskCreateOpen(false);
    setWorkspaceTab('tasks');
    setTimeout(() => nodes.taskQueueNameInput?.focus(), 0);
  } else {
    setTaskQueueCreateStatus('');
  }
}

function setTaskQueueBusy(busy, creating = false) {
  taskQueueBusy = busy === true;
  taskQueueCreateBusy = taskQueueBusy && creating === true;
  [
    nodes.taskQueueCreateButton,
    nodes.taskQueueNameInput,
    nodes.taskQueueCancelButton,
    nodes.taskQueueAddButton
  ].forEach((node) => {
    if (node) node.disabled = taskQueueBusy;
  });
  renderTaskQueueControls(lastTasksResult);
}

async function assignTaskQueue(taskQueueId = '') {
  const queueId = String(taskQueueId || '').trim();
  if (!lastSession || !queueId) throw new Error('Choose a task queue first.');
  if (queueId === activeTaskQueueId()) return lastTasksResult;

  setTaskQueueBusy(true);
  try {
    const result = await message('ITERA_NEXT_SET_TASK_QUEUE', {
      session: lastSession,
      taskQueueId: queueId
    });
    if (!result?.ok) throw new Error(result?.error || 'Task queue was not assigned.');
    if (result.binding) {
      lastActiveState = { ...lastActiveState, binding: result.binding };
      renderProjectSwitcher(lastActiveState);
    }
    closeTaskDetail();
    lastTasksSignature = '';
    return renderTasksState(result);
  } finally {
    setTaskQueueBusy(false);
  }
}

async function createTaskQueueFromPanel() {
  if (!lastSession) throw new Error('Open a bound chat first.');
  const name = String(nodes.taskQueueNameInput?.value || '').trim();
  if (!name) {
    setTaskQueueCreateStatus('Add a queue name.', 'error');
    nodes.taskQueueNameInput?.focus();
    return { ok: false, error: 'Task queue name is required.' };
  }

  setTaskQueueBusy(true, true);
  setTaskQueueCreateStatus('Creating…');
  try {
    const created = await message('ITERA_NEXT_CREATE_TASK_QUEUE', {
      session: lastSession,
      name
    });
    if (!created?.ok || !created.queue?.id) {
      throw new Error(created?.error || 'Task queue was not created.');
    }

    nodes.taskQueueCreateForm?.reset();
    setTaskQueueCreateOpen(false);
    closeTaskDetail();
    lastTasksSignature = '';
    return refreshTasks();
  } catch (error) {
    setTaskQueueCreateStatus(error.message || 'Task queue was not created.', 'error');
    throw error;
  } finally {
    setTaskQueueBusy(false);
  }
}

async function moveTaskToQueue(taskId = '', taskQueueId = '') {
  const id = String(taskId || '').trim();
  const queueId = String(taskQueueId || '').trim();
  if (!lastSession || !id || !queueId) throw new Error('Task and target queue are required.');
  const currentQueueId = String(taskRecordById(id)?.queueId || 'main').trim() || 'main';
  if (queueId === currentQueueId) return lastTasksResult;

  setTaskQueueBusy(true);
  try {
    const result = await message('ITERA_NEXT_MOVE_TASK_TO_QUEUE', {
      session: lastSession,
      taskId: id,
      taskQueueId: queueId
    });
    if (!result?.ok) throw new Error(result?.error || 'Task was not moved.');
    closeTaskDetail();
    lastTasksSignature = '';
    return renderTasksState(result);
  } finally {
    setTaskQueueBusy(false);
  }
}

async function renameTaskQueueFromPanel(taskQueueId = '') {
  if (!lastSession) throw new Error('Open a bound chat first.');
  const queueId = String(taskQueueId || '').trim();
  const queue = taskQueues().find((item) => String(item.id || '').trim() === queueId);
  if (!queue) throw new Error('Task queue was not found.');
  const name = String(queue.name || queue.id || '').trim();
  const input = prompt('Queue name', name);
  if (input === null) return lastTasksResult;
  const nextName = String(input || '').trim();
  if (!nextName) throw new Error('Task queue name is required.');
  if (nextName === name) return lastTasksResult;

  setTaskQueueBusy(true);
  try {
    const result = await message('ITERA_NEXT_RENAME_TASK_QUEUE', {
      session: lastSession,
      taskQueueId: queueId,
      name: nextName
    });
    if (!result?.ok) throw new Error(result?.error || 'Task queue was not renamed.');
    lastTasksSignature = '';
    return refreshTasks();
  } finally {
    setTaskQueueBusy(false);
  }
}

async function deleteTaskQueueFromPanel(taskQueueId = '') {
  if (!lastSession) throw new Error('Open a bound chat first.');
  const queueId = String(taskQueueId || '').trim();
  const queue = taskQueues().find((item) => String(item.id || '').trim() === queueId);
  if (!queue) throw new Error('Task queue was not found.');
  const name = String(queue.name || queue.id || '').trim();
  const taskCount = Math.max(0, Number(queue.taskCount || 0) || 0);
  const sessionCount = Math.max(0, Number(queue.sessionCount || 0) || 0);
  // Deleting a queue never deletes work: whatever is in it moves to Main, and
  // saying so is what makes the confirmation answerable.
  const moved = [
    taskCount ? `${taskCount} task${taskCount === 1 ? '' : 's'}` : '',
    sessionCount ? `${sessionCount} session${sessionCount === 1 ? '' : 's'}` : ''
  ].filter(Boolean).join(' and ');
  if (!confirm(`Delete “${name}”?${moved ? ` Its ${moved} will move to Main.` : ''}`)) {
    return lastTasksResult;
  }

  setTaskQueueBusy(true);
  try {
    const result = await message('ITERA_NEXT_DELETE_TASK_QUEUE', {
      session: lastSession,
      taskQueueId: queueId
    });
    if (!result?.ok) throw new Error(result?.error || 'Task queue was not deleted.');
    if (taskCreateQueueId === queueId) setTaskCreateOpen(false);
    taskCollapsedQueueIds.delete(queueId);
    closeTaskDetail();
    lastTasksSignature = '';
    return refreshTasks();
  } finally {
    setTaskQueueBusy(false);
  }
}

function projectSkillItems(result = lastProjectSkillsResult) {
  return (Array.isArray(result?.items) ? result.items : [])
    .filter((skill) => skill && /^[a-z0-9][a-z0-9-]{0,63}$/.test(String(skill.id || '')));
}

function projectSkillPickerTarget(picker = null) {
  const selector = String(picker?.dataset?.skillTarget || '').trim();
  if (!selector) return null;
  return picker.closest('.project-skill-field')?.querySelector(selector)
    || picker.closest('form')?.querySelector(selector)
    || document.querySelector(selector);
}

function projectSkillPickerForInput(input = null) {
  const picker = input?.closest?.('.project-skill-field')?.querySelector?.('[data-skill-picker]');
  return picker && projectSkillPickerTarget(picker) === input ? picker : null;
}

function projectSkillQuery(input = null) {
  if (!input) return null;
  const caret = Number.isInteger(input.selectionStart) ? input.selectionStart : input.value.length;
  const before = String(input.value || '').slice(0, caret);
  const match = /(^|\s)\/([a-z0-9-]*)$/i.exec(before);
  if (!match) return null;
  return {
    start: before.length - match[2].length - 1,
    end: caret,
    value: match[2].toLowerCase()
  };
}

function projectSkillMatches(query = '') {
  const needle = String(query || '').trim().toLowerCase();
  return projectSkillItems().filter((skill) => {
    const id = String(skill.id || '').toLowerCase();
    const description = String(skill.description || '').toLowerCase();
    return !needle || id.includes(needle) || description.includes(needle);
  });
}

function projectSkillTagRanges(value = '') {
  const text = String(value || '');
  const validIds = new Set(projectSkillItems().map((skill) => String(skill.id || '').toLowerCase()));
  if (!text || !validIds.size) return [];

  const ranges = [];
  const pattern = /(^|[\s([{"'])\/([a-z0-9][a-z0-9-]{0,63})(?=$|[\s)\]}",.!?;:])/gim;
  let match;
  while ((match = pattern.exec(text))) {
    const prefix = String(match[1] || '');
    const id = String(match[2] || '').toLowerCase();
    if (!validIds.has(id)) continue;
    const start = match.index + prefix.length;
    ranges.push({ start, end: match.index + match[0].length });
  }
  return ranges;
}

function projectSkillTextHtml(value = '', mirror = false) {
  const text = String(value || '');
  const ranges = projectSkillTagRanges(text);
  if (!ranges.length) return escapeHtml(text);

  const className = mirror ? 'project-skill-highlight-token' : 'project-skill-token';
  const parts = [];
  let cursor = 0;
  for (const range of ranges) {
    parts.push(escapeHtml(text.slice(cursor, range.start)));
    parts.push(`<span class="${className}">${escapeHtml(text.slice(range.start, range.end))}</span>`);
    cursor = range.end;
  }
  parts.push(escapeHtml(text.slice(cursor)));
  return parts.join('');
}

function syncProjectSkillHighlight(input = null) {
  const field = input?.closest?.('.project-skill-field');
  if (!field || !projectSkillPickerForInput(input)) return null;

  let mirror = field.querySelector(':scope > .project-skill-highlight');
  if (!mirror) {
    mirror = document.createElement('div');
    mirror.className = 'project-skill-highlight';
    mirror.setAttribute('aria-hidden', 'true');
    input.insertAdjacentElement('afterend', mirror);
  }

  const text = String(input.value || '');
  const wasHighlighted = field.classList.contains('has-skill-highlight');
  const style = getComputedStyle(input);
  if (!wasHighlighted) mirror.style.backgroundColor = style.backgroundColor;

  const highlighted = projectSkillTagRanges(text).length > 0;
  field.classList.toggle('has-skill-highlight', highlighted);
  mirror.hidden = !highlighted;
  mirror.innerHTML = `${projectSkillTextHtml(text, true)}&#8203;`;

  for (const property of [
    'fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'letterSpacing', 'lineHeight',
    'textAlign', 'textIndent', 'textTransform', 'wordSpacing', 'tabSize',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'borderRadius', 'boxSizing', 'direction', 'overflowWrap', 'wordBreak'
  ]) mirror.style[property] = style[property];
  mirror.style.whiteSpace = input.tagName === 'INPUT' ? 'pre' : style.whiteSpace || 'pre-wrap';
  mirror.scrollTop = input.scrollTop;
  mirror.scrollLeft = input.scrollLeft;
  return mirror;
}

function syncProjectSkillHighlights(scope = document) {
  for (const picker of [...(scope?.querySelectorAll?.('[data-skill-picker]') || [])]) {
    syncProjectSkillHighlight(projectSkillPickerTarget(picker));
  }
}

function renderProjectSkillPicker(picker = null, requestedIndex = 0) {
  if (!picker) return lastProjectSkillsResult;
  const input = projectSkillPickerTarget(picker);
  const query = projectSkillQuery(input);
  if (!input || !query) {
    picker.hidden = true;
    picker.replaceChildren();
    return lastProjectSkillsResult;
  }

  picker.hidden = false;
  picker.setAttribute('role', 'listbox');
  if (lastProjectSkillsResult?.ok === false) {
    picker.innerHTML = '<span class="project-skill-empty">Skills unavailable</span>';
    return lastProjectSkillsResult;
  }

  const matches = projectSkillMatches(query.value);
  if (!matches.length) {
    picker.innerHTML = '<span class="project-skill-empty">No matching skills</span>';
    return lastProjectSkillsResult;
  }

  const activeIndex = Math.min(Math.max(0, Number(requestedIndex) || 0), matches.length - 1);
  picker.dataset.activeIndex = String(activeIndex);
  picker.innerHTML = matches.map((skill, index) => [
    `<button type="button" role="option" data-project-skill="${escapeHtml(skill.id)}" data-project-skill-index="${index}" aria-selected="${index === activeIndex ? 'true' : 'false'}">`,
    `<strong>/${escapeHtml(skill.id)}</strong>`,
    `<small>${escapeHtml(skill.description || '')}</small>`,
    '</button>'
  ].join('')).join('');
  return lastProjectSkillsResult;
}

function renderProjectSkillPickers(scope = document) {
  for (const picker of [...(scope?.querySelectorAll?.('[data-skill-picker]') || [])]) {
    renderProjectSkillPicker(picker, 0);
  }
  syncProjectSkillHighlights(scope);
  return lastProjectSkillsResult;
}

async function refreshProjectSkills() {
  if (!lastSession) {
    lastProjectSkillsResult = { ok: true, items: [] };
    return renderProjectSkillPickers();
  }

  try {
    lastProjectSkillsResult = await message('ITERA_NEXT_SKILLS', { session: lastSession });
  } catch (error) {
    lastProjectSkillsResult = { ok: false, error: error.message, items: [] };
  }
  return renderProjectSkillPickers();
}

function insertProjectSkill(picker = null, skillId = '') {
  const input = projectSkillPickerTarget(picker);
  const query = projectSkillQuery(input);
  const id = String(skillId || '').trim();
  if (!input || !query || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) return false;

  const before = input.value.slice(0, query.start);
  const after = input.value.slice(query.end);
  const suffix = after && /^\s/.test(after) ? '' : ' ';
  const token = `/${id}${suffix}`;
  input.value = `${before}${token}${after}`;
  const caret = before.length + token.length;
  input.focus();
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

function handleProjectSkillKeydown(event = {}) {
  if (event.defaultPrevented) return true;
  const input = event.target;
  const picker = projectSkillPickerForInput(input);
  if (!picker || picker.hidden) return false;

  const buttons = [...picker.querySelectorAll('[data-project-skill]')];
  if (event.key === 'Escape') {
    event.preventDefault();
    picker.hidden = true;
    return true;
  }
  if (!buttons.length) return false;

  const current = Math.min(
    Math.max(0, Number(picker.dataset.activeIndex) || 0),
    buttons.length - 1
  );
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const next = (current + direction + buttons.length) % buttons.length;
    renderProjectSkillPicker(picker, next);
    picker.querySelector(`[data-project-skill-index="${next}"]`)?.scrollIntoView({ block: 'nearest' });
    return true;
  }
  if (event.key === 'Enter' || event.key === 'Tab') {
    event.preventDefault();
    insertProjectSkill(picker, buttons[current].dataset.projectSkill);
    return true;
  }
  return false;
}

function setTaskCreateStatus(text = '', tone = '') {
  if (!nodes.taskCreateStatus) return;
  nodes.taskCreateStatus.textContent = String(text || '');
  nodes.taskCreateStatus.className = ['task-create-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function setTaskCreateOpen(open, queueId = taskCreateQueueId) {
  const visible = open === true;
  const nextQueueId = String(queueId || '').trim();
  taskCreateQueueId = visible ? nextQueueId : '';
  if (visible && !taskCreateQueueId) return;
  if (visible) {
    taskCollapsedQueueIds.delete(taskCreateQueueId);
    if (nodes.taskQueueCreateForm?.hidden === false) setTaskQueueCreateOpen(false);
    setWorkspaceTab('tasks');
    refreshProjectSkills().catch(() => null);
  } else {
    nodes.taskCreateForm?.reset();
    if (nodes.taskCreateForm) nodes.taskCreateForm.hidden = true;
    restoreTaskCreateMount();
    setTaskCreateStatus('');
  }
  lastTasksSignature = '';
  renderTasksState(lastTasksResult);
  if (visible) setTimeout(() => nodes.taskTitleInput?.focus(), 0);
}

function setTaskCreateBusy(busy) {
  taskCreateBusy = busy === true;
  [
    nodes.taskCreateQueueSelect,
    nodes.taskTitleInput,
    nodes.taskNotesInput,
    nodes.taskCancelButton,
    nodes.taskAddLaterButton,
    nodes.taskAddNextButton
  ].forEach((node) => {
    if (node) node.disabled = taskCreateBusy;
  });
}

function currentTaskQueueIndex(tasks = []) {
  return globalThis.IteraTasksUi.currentTaskQueueIndex(tasks);
}

async function createTask(placement = 'later') {
  if (taskCreateBusy) return { ok: false, error: 'Task creation is already running.' };
  if (!lastSession) {
    setTaskCreateStatus('Open a bound chat first.', 'error');
    return { ok: false, error: 'No active session.' };
  }

  const title = String(nodes.taskTitleInput?.value || '').trim();
  const userNotes = String(nodes.taskNotesInput?.value || '').trim();
  const requestedTaskQueueId = String(taskCreateQueueId || nodes.taskCreateQueueSelect?.value || activeTaskQueueId()).trim() || 'main';
  if (!title) {
    setTaskCreateStatus('Add a task title.', 'error');
    nodes.taskTitleInput?.focus();
    return { ok: false, error: 'Task title is required.' };
  }

  setTaskCreateBusy(true);
  setTaskCreateStatus('Saving…');
  try {
    const taskQueueId = requestedTaskQueueId;
    const tasks = taskItems(lastTasksResult)
      .filter((task) => String(task.queueId || 'main').trim() === taskQueueId);
    const op = {
      op: 'create',
      title,
      userNotes,
      status: 'todo',
      origin: 'user',
      ...(placement === 'next' ? { index: currentTaskQueueIndex(tasks) + 1 } : {})
    };
    const result = await message('ITERA_NEXT_MUTATE_TASKS', {
      session: lastSession,
      taskQueueId,
      ops: [op]
    });
    if (!result?.ok) throw new Error(result?.error || 'Task was not created.');

    nodes.taskCreateForm?.reset();
    setTaskCreateOpen(false);
    lastTasksSignature = '';
    renderTasksState(result);
    return result;
  } catch (error) {
    setTaskCreateStatus(error.message || 'Task was not created.', 'error');
    throw error;
  } finally {
    setTaskCreateBusy(false);
  }
}
function rerenderTasks() {
  lastTasksSignature = '';
  return renderTasksState(lastTasksResult);
}

function taskItems(result = lastTasksResult) {
  return (Array.isArray(result?.allItems) ? result.allItems : [])
    .filter((task) => task && String(task.title || '').trim());
}

function taskRecordById(id = '') {
  const taskId = String(id || '').trim();
  return taskItems().find((task) => String(task?.id || '') === taskId) || null;
}

function closeTaskContextMenu() {
  if (!taskContextMenu) return;
  taskContextMenu.hidden = true;
  taskContextMenu.replaceChildren();
}

function ensureTaskContextMenu() {
  if (taskContextMenu) return taskContextMenu;

  taskContextMenu = document.createElement('div');
  taskContextMenu.className = 'activity-context-menu task-context-menu';
  taskContextMenu.hidden = true;
  document.body.append(taskContextMenu);

  document.addEventListener('pointerdown', (event) => {
    if (taskContextMenu.hidden || taskContextMenu.contains(event.target)) return;
    closeTaskContextMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeTaskContextMenu();
  });
  window.addEventListener('blur', closeTaskContextMenu);
  return taskContextMenu;
}

function showTaskContextMenu(event, itemNode) {
  const id = String(itemNode?.dataset?.taskId || '').trim();
  if (!id) return false;

  event.preventDefault();
  event.stopPropagation();
  const menu = ensureTaskContextMenu();
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'activity-context-menu-item';
  copy.textContent = 'Copy ID';
  copy.addEventListener('click', async () => {
    copy.disabled = true;
    try {
      await writeClipboardText(id);
      closeTaskContextMenu();
    } catch (error) {
      closeTaskContextMenu();
      log({ ok: false, error: error.message }, true);
    }
  });
  menu.replaceChildren(copy);
  menu.hidden = false;
  menu.style.left = `${Math.min(Math.max(8, event.clientX), Math.max(8, window.innerWidth - 158))}px`;
  menu.style.top = `${Math.min(Math.max(8, event.clientY), Math.max(8, window.innerHeight - 45))}px`;
  return true;
}

function taskAttachments(task = {}) {
  const source = task && typeof task === 'object' && !Array.isArray(task) ? task : {};
  return (Array.isArray(source.attachments) ? source.attachments : [])
    .filter((file) => file && typeof file === 'object' && !Array.isArray(file));
}

function setTaskAttachmentStatus(text = '', tone = '') {
  const node = taskDetailView?.querySelector?.('[data-task-attachment-status]');
  if (!node) return;
  node.textContent = String(text || '');
  node.className = ['task-attachment-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function taskAttachmentsHtml(task = {}) {
  const attachments = taskAttachments(task);
  const files = attachments.length
    ? attachments.map((file, index) => {
        const name = String(file.fileName || file.name || `Attachment ${index + 1}`).trim();
        const meta = [
          String(file.mimeType || file.type || '').trim(),
          formatUserMessageFileSize(file.size || file.originalBytes || 0)
        ].filter(Boolean).join(' · ');
        return [
          '<div class="activity-detail-file task-attachment-item">',
          '<div class="task-attachment-copy">',
          `<strong title="${escapeHtml(name)}">${escapeHtml(name)}</strong>`,
          meta ? `<small>${escapeHtml(meta)}</small>` : '',
          '</div>',
          '<div class="task-attachment-actions">',
          `<button type="button" data-task-attachment-open="${index}">Download</button>`,
          `<button type="button" data-task-attachment-remove="${index}">Remove</button>`,
          '</div>',
          '</div>'
        ].join('');
      }).join('')
    : '<div class="task-attachment-empty">No files attached.</div>';

  return [
    '<section class="task-attachments" aria-label="Task attachments">',
    '<div class="task-attachments-head">',
    `<strong>Attachments${attachments.length ? ` · ${attachments.length}` : ''}</strong>`,
    '<label class="task-attachment-picker">Add<input type="file" multiple data-task-attachment-input></label>',
    '</div>',
    `<div class="activity-detail-files task-attachment-list">${files}</div>`,
    '<div class="task-attachment-status" data-task-attachment-status></div>',
    '</section>'
  ].join('');
}

async function uploadTaskAttachments(files = []) {
  const task = taskRecordById(activeTaskDetailId);
  if (!task) throw new Error('Task was not found.');

  const incoming = Array.from(files || []).filter((file) => file instanceof File);
  if (!incoming.length) return { ok: true, skipped: true };

  const existing = taskAttachments(task);
  if (existing.length + incoming.length > MAX_USER_MESSAGE_FILES) {
    throw new Error(`Attach up to ${MAX_USER_MESSAGE_FILES} files per task.`);
  }
  for (const file of incoming) {
    if (file.size > MAX_USER_MESSAGE_TOTAL_BYTES) throw new Error(`${file.name} is larger than 4 MB.`);
  }
  const totalBytes = existing.reduce((sum, file) => sum + Number(file.size || file.originalBytes || 0), 0)
    + incoming.reduce((sum, file) => sum + Number(file.size || 0), 0);
  if (totalBytes > MAX_USER_MESSAGE_TOTAL_BYTES) throw new Error('Task attachments must total 4 MB or less.');

  setTaskAttachmentStatus('Uploading…');
  const attachments = await Promise.all(incoming.map(userMessageFilePayload));
  const result = await mutateTask({ op: 'update', id: task.id, addAttachments: attachments });
  setTaskAttachmentStatus('Uploaded', 'success');
  return result;
}

async function downloadTaskAttachment(index = -1) {
  const task = taskRecordById(activeTaskDetailId);
  if (!task) throw new Error('Task was not found.');
  const attachment = taskAttachments(task)[Number(index)];
  if (!attachment) throw new Error('Task attachment was not found.');

  const result = await message('ITERA_NEXT_TASK_ATTACHMENT', {
    session: lastSession,
    taskId: task.id,
    serverFile: attachment.serverFile
  });
  if (!result?.ok) throw new Error(result?.error || 'Task attachment could not be loaded.');

  const file = result.attachment || {};
  const encoded = String(file.contentBase64 || '').trim();
  if (!encoded) throw new Error('Gate returned an empty task attachment.');
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let offset = 0; offset < binary.length; offset += 1) bytes[offset] = binary.charCodeAt(offset);

  const url = URL.createObjectURL(new Blob([bytes], {
    type: file.mimeType || attachment.mimeType || 'application/octet-stream'
  }));
  const link = document.createElement('a');
  link.href = url;
  link.download = String(file.fileName || attachment.fileName || attachment.name || 'attachment.bin');
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return { ok: true, downloaded: true };
}

async function removeTaskAttachment(index = -1) {
  const task = taskRecordById(activeTaskDetailId);
  if (!task) throw new Error('Task was not found.');
  const attachments = taskAttachments(task);
  const target = attachments[Number(index)];
  if (!target) throw new Error('Task attachment was not found.');

  setTaskAttachmentStatus('Removing…');
  const result = await mutateTask({
    op: 'update',
    id: task.id,
    attachments: attachments.filter((_file, itemIndex) => itemIndex !== Number(index))
  });
  setTaskAttachmentStatus('Removed', 'success');
  return result;
}

function ensureTaskDetailView() {
  if (taskDetailView) return taskDetailView;

  taskDetailView = document.createElement('section');
  taskDetailView.className = 'detail-view task-detail-view';
  taskDetailView.hidden = true;
  taskDetailView.setAttribute('aria-label', 'Task details');
  taskDetailView.innerHTML = [
    '<header class="detail-header task-detail-header">',
    '<button class="detail-back task-detail-back" type="button" aria-label="Back to Tasks" title="Back">‹</button>',
    '<div class="detail-heading task-detail-heading">',
    '<strong data-task-detail-title>Task</strong>',
    '<small data-task-detail-subtitle>Server-owned project task</small>',
    '</div>',
    '<button class="detail-action task-detail-delete" type="button" data-task-detail-delete>Delete</button>',
    '</header>',
    '<div class="detail-body task-detail-body" data-task-detail-body></div>'
  ].join('');
  document.body.append(taskDetailView);

  taskDetailView.querySelector('.task-detail-back')?.addEventListener('click', closeTaskDetail);
  taskDetailView.querySelector('[data-task-detail-delete]')?.addEventListener('click', async (event) => {
    const task = taskRecordById(activeTaskDetailId);
    if (!task || !confirm(`Delete “${task.title || 'this task'}”?`)) return;

    const button = event.currentTarget;
    button.disabled = true;
    try {
      await mutateTask({ op: 'delete', id: activeTaskDetailId });
      closeTaskDetail();
    } catch (error) {
      log({ ok: false, error: error.message }, true);
      button.disabled = false;
    }
  });

  taskDetailView.addEventListener('change', async (event) => {
    const input = event.target?.closest?.('[data-task-attachment-input]');
    if (!input) return;
    input.disabled = true;
    try {
      await uploadTaskAttachments(input.files);
    } catch (error) {
      setTaskAttachmentStatus(error.message || 'Task attachment upload failed.', 'error');
      log({ ok: false, error: error.message }, true);
    } finally {
      if (input.isConnected) {
        input.value = '';
        input.disabled = false;
      }
    }
  });

  taskDetailView.addEventListener('paste', (event) => {
    const files = userMessageClipboardFiles(event);
    if (!files.length) return;
    event.preventDefault();
    uploadTaskAttachments(files)
      .catch((error) => {
        setTaskAttachmentStatus(error.message || 'Task attachment paste failed.', 'error');
        log({ ok: false, error: error.message }, true);
      });
  });

  taskDetailView.addEventListener('click', async (event) => {
    const open = event.target?.closest?.('[data-task-attachment-open]');
    const remove = event.target?.closest?.('[data-task-attachment-remove]');
    const button = open || remove;
    if (!button) return;

    event.preventDefault();
    button.disabled = true;
    try {
      if (open) await downloadTaskAttachment(open.dataset.taskAttachmentOpen);
      else await removeTaskAttachment(remove.dataset.taskAttachmentRemove);
    } catch (error) {
      setTaskAttachmentStatus(error.message || 'Task attachment action failed.', 'error');
      log({ ok: false, error: error.message }, true);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  });

  taskDetailView.addEventListener('submit', async (event) => {
    const form = event.target?.closest?.('[data-task-detail-form]');
    if (!form) return;
    event.preventDefault();

    const id = activeTaskDetailId;
    const title = String(form.elements.title?.value || '').trim();
    const userNotes = String(form.elements.userNotes?.value || '').trim();
    const status = String(form.elements.status?.value || 'todo');
    const currentTask = taskRecordById(id);
    const currentQueueId = String(currentTask?.queueId || 'main').trim() || 'main';
    const taskQueueId = String(form.elements.taskQueueId?.value || currentQueueId).trim() || 'main';
    if (!id || !title) {
      form.elements.title?.focus();
      return;
    }

    [...form.elements].forEach((control) => {
      control.disabled = true;
    });
    try {
      await mutateTask({ op: 'update', id, title, userNotes, status });
      if (taskQueueId !== currentQueueId) await moveTaskToQueue(id, taskQueueId);
      closeTaskDetail();
    } catch (error) {
      log({ ok: false, error: error.message }, true);
      const current = taskRecordById(id);
      if (current) renderTaskDetail(current);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && taskDetailView?.hidden === false) closeTaskDetail();
  });

  return taskDetailView;
}

function closeTaskDetail() {
  activeTaskDetailId = '';
  if (taskDetailView) taskDetailView.hidden = true;
  const focus = taskDetailReturnFocus;
  taskDetailReturnFocus = null;
  if (focus?.isConnected) focus.focus();
}

function renderTaskDetail(task = {}) {
  const view = ensureTaskDetailView();
  const body = view.querySelector('[data-task-detail-body]');
  const titleNode = view.querySelector('[data-task-detail-title]');
  const subtitleNode = view.querySelector('[data-task-detail-subtitle]');
  const status = normalizeTaskStatus(task.status);
  const title = String(task.title || 'Untitled task').trim();
  const origin = taskOriginLabel(task.origin);
  const userNotes = String(task.userNotes || '').trim();
  const agentNotes = String(task.agentNotes || '').trim();

  titleNode.textContent = title;
  subtitleNode.textContent = [task.id, status, task.updatedAt || task.createdAt || '']
    .filter(Boolean)
    .join(' · ');
  body.innerHTML = [
    '<form class="card task-detail-form" data-task-detail-form>',
    '<label>Title',
    '<div class="project-skill-field">',
    `<input name="title" value="${escapeHtml(title)}" autocomplete="off" spellcheck="false">`,
    '<div class="project-skill-picker" data-skill-picker data-skill-target="[name=title]" hidden></div>',
    '</div>',
    '</label>',
    '<label>Created by',
    `<input name="origin" value="${escapeHtml(origin)}" readonly>`,
    '</label>',
    '<label>User notes',
    '<div class="project-skill-field">',
    `<textarea name="userNotes" rows="7" placeholder="User context or completion criteria" spellcheck="false">${escapeHtml(userNotes)}</textarea>`,
    '<div class="project-skill-picker" data-skill-picker data-skill-target="[name=userNotes]" hidden></div>',
    '</div>',
    '</label>',
    '<label>Agent notes',
    `<textarea name="agentNotes" rows="7" placeholder="No agent notes yet" spellcheck="false" readonly>${escapeHtml(agentNotes)}</textarea>`,
    '</label>',
    taskAttachmentsHtml(task),
    '<label>Queue',
    `<select name="taskQueueId">${taskQueueOptions(String(task.queueId || 'main'), lastTasksResult)}</select>`,
    '</label>',
    '<label>Status',
    `<select name="status">${taskStatusOptions(status)}</select>`,
    '</label>',
    '<div class="task-detail-actions">',
    '<button type="button" data-task-detail-cancel>Cancel</button>',
    '<button type="submit" class="is-primary">Save</button>',
    '</div>',
    '</form>'
  ].join('');
  body.querySelector('[data-task-detail-cancel]')?.addEventListener('click', closeTaskDetail);
  renderProjectSkillPickers(body);
}

async function openTaskDetail(id = '') {
  const task = taskRecordById(id);
  if (!task) throw new Error('Task was not found.');

  const view = ensureTaskDetailView();
  taskDetailReturnFocus = document.activeElement;
  activeTaskDetailId = String(task.id || '');
  await refreshProjectSkills();
  renderTaskDetail(task);
  view.hidden = false;
  view.querySelector('.task-detail-back')?.focus();
  await mutateTask({ op: 'mark_seen', id: task.id });
  return taskRecordById(id) || task;
}

async function mutateTask(op = {}, requestedTaskQueueId = '') {
  if (taskMutationBusy) return { ok: false, error: 'Another task change is still being saved.' };
  if (!lastSession) throw new Error('Open a bound chat first.');

  const id = String(op.id || op.taskId || '').trim();
  const taskQueueId = String(
    requestedTaskQueueId ||
    taskRecordById(id)?.queueId ||
    activeTaskQueueId()
  ).trim() || 'main';
  taskMutationBusy = true;
  taskMutationId = id;
  rerenderTasks();

  try {
    const result = await message('ITERA_NEXT_MUTATE_TASKS', {
      session: lastSession,
      taskQueueId,
      ops: [op]
    });
    if (!result?.ok) throw new Error(result?.error || 'Task change failed.');
    if (Number(result.failedCount || 0) > 0) {
      const failed = (Array.isArray(result.results) ? result.results : []).find((item) => item?.ok === false);
      throw new Error(failed?.error || 'Task change failed.');
    }

    lastTasksSignature = '';
    return renderTasksState(result);
  } finally {
    taskMutationBusy = false;
    taskMutationId = '';
    rerenderTasks();
  }
}

function clearTaskDropPreview() {
  nodes.tasksBox?.querySelectorAll('.task-item').forEach((item) => {
    item.style.removeProperty('transform');
  });
}

function taskQueueDropzone(queueId = '') {
  const id = String(queueId || '').trim();
  if (!id || !nodes.tasksBox) return null;
  return [...nodes.tasksBox.querySelectorAll('[data-task-queue-dropzone]')]
    .find((node) => String(node.dataset.taskQueueDropzone || '') === id) || null;
}

function activeTaskCards(queueId = '') {
  const scope = taskQueueDropzone(queueId) || nodes.tasksBox;
  return [...(scope?.querySelectorAll('.task-item[data-task-draggable="true"]') || [])];
}

function previewTaskDrop(queueId = '', targetId = '', position = 'before') {
  if (
    !nodes.tasksBox ||
    !draggedTaskId ||
    !targetId ||
    !taskDragDistance ||
    queueId !== draggedTaskQueueId
  ) return;

  const cards = activeTaskCards(queueId);
  const sourceIndex = cards.findIndex((item) => item.dataset.taskId === draggedTaskId);
  const targetIndex = cards.findIndex((item) => item.dataset.taskId === targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return;

  const insertionIndex = targetIndex + (position === 'after' ? 1 : 0);
  cards.forEach((item, index) => {
    let offset = 0;
    if (sourceIndex < insertionIndex && index > sourceIndex && index < insertionIndex) {
      offset = -taskDragDistance;
    } else if (sourceIndex > insertionIndex && index >= insertionIndex && index < sourceIndex) {
      offset = taskDragDistance;
    }
    item.style.transform = offset ? `translateY(${offset}px)` : '';
  });
}

function clearTaskDropTarget() {
  taskDropTargetId = '';
  taskDropQueueId = '';
  taskDropPosition = '';
  nodes.tasksBox?.querySelectorAll('.task-item.drop-target').forEach((item) => {
    item.classList.remove('drop-target');
  });
  nodes.tasksBox?.querySelectorAll('.task-queue-section.drop-target').forEach((item) => {
    item.classList.remove('drop-target');
  });
  clearTaskDropPreview();
}

function clearTaskDragState() {
  draggedTaskId = '';
  draggedTaskQueueId = '';
  taskDragDistance = 0;
  nodes.tasksBox?.classList.remove('drag-active');
  nodes.tasksBox?.querySelectorAll('.task-item.dragging').forEach((item) => {
    item.classList.remove('dragging');
  });
  clearTaskDropTarget();
}

function setTaskDropTarget(queueId = '', taskId = '', position = 'before', item = null) {
  const nextQueueId = String(queueId || '').trim();
  const id = String(taskId || '').trim();
  const nextPosition = position === 'after' ? 'after' : 'before';
  if (!nextQueueId) return;
  if (
    taskDropQueueId === nextQueueId &&
    taskDropTargetId === id &&
    taskDropPosition === nextPosition
  ) return;

  clearTaskDropTarget();
  taskDropQueueId = nextQueueId;
  taskDropTargetId = id === draggedTaskId ? '' : id;
  taskDropPosition = nextPosition;
  taskQueueDropzone(nextQueueId)?.closest('.task-queue-section')?.classList.add('drop-target');
  if (item && taskDropTargetId) {
    item.classList.add('drop-target');
    previewTaskDrop(nextQueueId, taskDropTargetId, nextPosition);
  }
}

function orderedTaskItems(items = []) {
  return (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
}

async function moveTaskOptimistically(dragId, targetId, taskQueueId = '', insertAfter = false) {
  const sourceId = String(dragId || '').trim();
  const destinationId = String(targetId || '').trim();
  const queueId = String(taskQueueId || '').trim();
  if (!sourceId || !destinationId || !queueId || sourceId === destinationId || taskDropBusy) return;

  const previous = lastTasksResult;
  const allItems = orderedTaskItems(previous.allItems);
  const queueItems = allItems.filter((item) => String(item.queueId || 'main') === queueId);
  const sourceIndex = queueItems.findIndex((item) => String(item.id || '') === sourceId);
  if (sourceIndex < 0) return;

  const [moved] = queueItems.splice(sourceIndex, 1);
  const targetIndex = queueItems.findIndex((item) => String(item.id || '') === destinationId);
  if (targetIndex < 0) return;
  queueItems.splice(targetIndex + (insertAfter ? 1 : 0), 0, moved);

  let queueIndex = 0;
  const nextAllItems = allItems.map((item) => (
    String(item.queueId || 'main') === queueId ? queueItems[queueIndex++] : item
  ));

  taskDropBusy = true;
  lastTasksResult = { ...previous, allItems: nextAllItems };
  rerenderTasks();

  try {
    await mutateTask({
      op: 'move',
      id: sourceId,
      ...(insertAfter ? { after: destinationId } : { before: destinationId })
    }, queueId);
  } catch (error) {
    lastTasksResult = previous;
    rerenderTasks();
    throw error;
  } finally {
    taskDropBusy = false;
  }
}

function taskOriginLabel(value = '') {
  return String(value || '').trim().toLowerCase() === 'user' ? 'Human' : 'Agent';
}

function taskStatusOptions(status = 'todo') {
  return globalThis.IteraTasksUi.taskStatusOptions(status);
}

function normalizeTaskStatus(value = '') {
  return globalThis.IteraTasksUi.normalizeTaskStatus(value);
}

function taskNotesPreview(task = {}) {
  return compactText(
    [task.userNotes, task.agentNotes]
      .map((value) => String(value || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' · '),
    150
  );
}

function taskItemHtml(task = {}, options = {}) {
  const id = String(task.id || '').trim();
  const archived = options.archived === true;
  return globalThis.IteraTasksUi.taskItemHtml(task, {
    ...options,
    busy: taskMutationBusy && taskMutationId === id,
    draggable: !archived && !taskMutationBusy && !taskQueueBusy
  });
}

// One queue is drawn by two renderers — the whole list, and a single section
// during a drag — and they have to agree about what a queue offers. Keeping the
// options here is what stops a control from appearing in one and not the other.
function taskQueueViewOptions(result = lastTasksResult) {
  return {
    selectedQueueId: activeTaskQueueId(result),
    collapsedQueueIds: taskCollapsedQueueIds,
    createQueueId: taskCreateQueueId,
    mutationBusy: taskMutationBusy || taskQueueBusy,
    busyId: taskMutationId,
    archiveSort: taskArchiveSort,
    archiveOpen: taskArchiveOpen,
    selectable: true,
    selectionDisabled: taskQueueBusy || !lastSession,
    manageable: true,
    manageDisabled: taskQueueBusy || !lastSession,
    emptyLabel: 'Drop tasks here'
  };
}

function taskQueueSectionHtml(queue = {}, tasks = [], result = lastTasksResult) {
  return globalThis.IteraTasksUi.taskQueueSectionHtml(queue, tasks, taskQueueViewOptions(result));
}

function renderTasksState(result = {}) {
  lastTasksResult = result;
  const queues = taskQueues(result);
  const tasks = taskItems(result);
  const signature = JSON.stringify({
    ok: result.ok,
    error: result.error,
    workspaceId: result.workspaceId,
    taskQueueId: result.taskQueueId,
    queues,
    taskQueueBusy,
    taskQueueCreateBusy,
    taskMutationBusy,
    taskMutationId,
    taskArchiveSort,
    taskArchiveOpen,
    taskCreateQueueId,
    collapsedQueueIds: [...taskCollapsedQueueIds],
    tasks
  });
  if (signature === lastTasksSignature) return result;
  lastTasksSignature = signature;
  renderTaskQueueControls();

  if (!nodes.tasksBox || !nodes.tasksMeta) return result;
  restoreTaskCreateMount();
  if (result.ok === false || result.error) {
    nodes.tasksMeta.textContent = 'Could not load the roadmap';
    nodes.tasksBox.innerHTML = statePanel({
      tone: 'error',
      title: 'Tasks unavailable',
      description: errorText(result.error) || 'The Gate request failed.',
      badges: [stateBadge('Error', 'error')]
    });
    return result;
  }

  const view = globalThis.IteraTasksUi.taskQueuesView(queues, tasks, taskQueueViewOptions(result));
  nodes.tasksMeta.textContent = view.meta;
  nodes.tasksBox.innerHTML = view.html;

  if (taskCreateQueueId) mountTaskCreateForm(taskCreateQueueId);

  if (activeTaskDetailId) {
    const activeTask = tasks.find((task) => String(task.id || '') === activeTaskDetailId);
    if (activeTask) renderTaskDetail(activeTask);
    else closeTaskDetail();
  }

  return result;
}

async function refreshTasks() {
  if (taskMutationBusy || draggedTaskId || taskDropBusy) return lastTasksResult;
  if (!lastSession) return renderTasksState({ ok: true, taskQueueId: 'main', queues: [], items: [], allItems: [] });
  try {
    const result = await message('ITERA_NEXT_TASKS', { session: lastSession });
    return renderTasksState(result);
  } catch (error) {
    return renderTasksState({ ...lastTasksResult, ok: false, error: error.message });
  }
}

function ideaMessageThread(idea = {}) {
  return (Array.isArray(idea.messages) ? idea.messages : [])
    .filter((message) => message && String(message.text || '').trim())
    .slice(-60);
}

function ideaUnreadCount(idea = {}) {
  const messages = ideaMessageThread(idea);
  const seenMessageId = String(idea.seenMessageId || '').trim();
  const seenIndex = seenMessageId
    ? messages.findIndex((message) => String(message.id || '') === seenMessageId)
    : -1;
  return messages
    .slice(seenIndex + 1)
    .filter((message) => String(message.role || '').toLowerCase() === 'agent')
    .length;
}

function ideaPendingMessageCount(idea = {}) {
  const messages = ideaMessageThread(idea);
  let lastAgentIndex = -1;
  messages.forEach((message, index) => {
    if (String(message.role || '').toLowerCase() === 'agent') lastAgentIndex = index;
  });
  return messages
    .slice(lastAgentIndex + 1)
    .filter((message) => String(message.role || '').toLowerCase() === 'user')
    .length;
}

function normalizeIdeaSortMode(value = '') {
  const mode = String(value || '').trim().toLowerCase();
  return ['activity', 'newest', 'oldest'].includes(mode) ? mode : 'activity';
}

function ideaTimestamp(value = '') {
  const timestamp = Date.parse(String(value || ''));
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function ideaLatestMessageTimestamp(idea = {}) {
  return ideaMessageThread(idea).reduce((latest, message) => Math.max(
    latest,
    ideaTimestamp(message.updatedAt || message.createdAt)
  ), 0);
}

function ideaCreatedTimestamp(idea = {}) {
  return ideaTimestamp(idea.createdAt || idea.updatedAt);
}

function sortedIdeaItems(items = [], mode = ideaSortMode) {
  const normalizedMode = normalizeIdeaSortMode(mode);
  return (Array.isArray(items) ? items : [])
    .map((idea, index) => ({ idea, index }))
    .sort((left, right) => {
      const leftTime = normalizedMode === 'activity'
        ? ideaLatestMessageTimestamp(left.idea) || ideaCreatedTimestamp(left.idea)
        : ideaCreatedTimestamp(left.idea);
      const rightTime = normalizedMode === 'activity'
        ? ideaLatestMessageTimestamp(right.idea) || ideaCreatedTimestamp(right.idea)
        : ideaCreatedTimestamp(right.idea);
      const direction = normalizedMode === 'oldest' ? 1 : -1;
      return ((leftTime - rightTime) * direction) || (left.index - right.index);
    })
    .map(({ idea }) => idea);
}

function ideaTitle(idea = {}) {
  const title = String(idea.title || '').trim();
  if (title) return title;
  return String(idea.text || 'Idea').split('\n').map((line) => line.trim()).find(Boolean) || 'Idea';
}

function setIdeasUnreadCounter(count = 0) {
  if (!nodes.ideasUnreadCounter) return;
  const value = Math.max(0, Number(count || 0) || 0);
  nodes.ideasUnreadCounter.hidden = value === 0;
  nodes.ideasUnreadCounter.textContent = value > 99 ? '99+' : String(value);
  nodes.ideasTabButton?.setAttribute('aria-label', value
    ? `Ideas, ${value} unread message${value === 1 ? '' : 's'}`
    : 'Ideas');
}

function setIdeaCreateStatus(text = '', tone = '') {
  if (!nodes.ideaCreateStatus) return;
  nodes.ideaCreateStatus.textContent = String(text || '');
  nodes.ideaCreateStatus.className = ['idea-create-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function setIdeaCreateOpen(open) {
  const visible = open === true;
  if (nodes.ideaCreateForm) nodes.ideaCreateForm.hidden = !visible;
  if (nodes.ideaCreateButton) {
    nodes.ideaCreateButton.textContent = visible ? 'Close' : 'New';
    nodes.ideaCreateButton.setAttribute('aria-expanded', visible ? 'true' : 'false');
  }
  if (visible) {
    setWorkspaceTab('ideas');
    setTimeout(() => nodes.ideaTitleInput?.focus(), 0);
  } else {
    setIdeaCreateStatus('');
  }
}

function setIdeaCreateBusy(busy) {
  ideaCreateBusy = busy === true;
  [nodes.ideaTitleInput, nodes.ideaTextInput, nodes.ideaCancelButton, nodes.ideaAddButton].forEach((node) => {
    if (node) node.disabled = ideaCreateBusy;
  });
}

function ideaThreadHtml(idea = {}) {
  const messages = ideaMessageThread(idea).slice(-12);
  if (!messages.length) {
    return '<div class="idea-thread-empty">No messages yet. Add context or a request for the agent.</div>';
  }

  return `<div class="idea-thread">${messages.map((message) => {
    const role = String(message.role || '').toLowerCase() === 'agent' ? 'agent' : 'user';
    return [
      `<div class="idea-thread-turn is-${role}">`,
      `<span class="idea-thread-role">${role === 'agent' ? 'Agent' : 'You'}</span>`,
      `<span class="idea-thread-text">${escapeHtml(message.text)}</span>`,
      '</div>'
    ].join('');
  }).join('')}</div>`;
}

function ideaMessageComposerHtml(idea = {}) {
  const id = String(idea.id || '').trim();
  return [
    `<form class="idea-message-composer chat-composer" data-idea-message-form data-idea-id="${escapeHtml(id)}">`,
    `<textarea rows="1" placeholder="Add a message…" aria-label="Message for ${escapeHtml(ideaTitle(idea))}" data-idea-message-input></textarea>`,
    '<div class="chat-composer-toolbar idea-message-composer-toolbar">',
    '<span class="chat-composer-tool idea-message-spacer" aria-hidden="true"></span>',
    '<span class="chat-composer-status">Enter sends · Shift+Enter adds a line</span>',
    '<button type="submit" class="chat-composer-tool chat-send-button" aria-label="Send Idea message" title="Send"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17V7"></path><path d="m8.5 10.5 3.5-3.5 3.5 3.5"></path></svg></button>',
    '</div>',
    '</form>'
  ].join('');
}

function ideaItemHtml(idea = {}) {
  const id = String(idea.id || '').trim();
  const unread = ideaUnreadCount(idea);
  const pending = ideaPendingMessageCount(idea);
  const text = String(idea.text || '').trim();
  const title = ideaTitle(idea);
  const classes = [
    'idea-item',
    pending ? 'is-waiting' : '',
    unread ? 'has-unread-message' : ''
  ].filter(Boolean).join(' ');

  return [
    `<article class="${classes}" data-idea-id="${escapeHtml(id)}">`,
    '<div class="idea-item-head">',
    '<div class="idea-item-copy">',
    `<strong class="idea-item-title" title="${escapeHtml(title)}">${escapeHtml(title)}</strong>`,
    text && text !== title ? `<p class="idea-item-text">${escapeHtml(text)}</p>` : '',
    '</div>',
    unread
      ? stateBadge(`${unread} new`, 'primary')
      : pending
        ? stateBadge('Waiting', 'warning')
        : stateBadge('Idea'),
    '</div>',
    ideaThreadHtml(idea),
    ideaMessageComposerHtml(idea),
    '<div class="idea-item-actions">',
    `<button type="button" data-idea-action="copy" data-idea-id="${escapeHtml(id)}">Copy</button>`,
    `<button type="button" class="idea-delete-button" data-idea-action="delete" data-idea-id="${escapeHtml(id)}">Delete</button>`,
    '</div>',
    '</article>'
  ].join('');
}

function renderIdeasState(result = {}) {
  lastIdeasResult = result;
  const sourceItems = (Array.isArray(result.items) ? result.items : [])
    .filter((idea) => idea && String(idea.id || '').trim());
  const items = sortedIdeaItems(sourceItems);
  const unreadCount = items.reduce((sum, idea) => sum + ideaUnreadCount(idea), 0);
  const pendingCount = items.reduce((sum, idea) => sum + ideaPendingMessageCount(idea), 0);
  const drafts = new Map(
    [...(nodes.ideasBox?.querySelectorAll('[data-idea-message-form]') || [])]
      .map((form) => [
        String(form.dataset.ideaId || ''),
        String(form.querySelector('[data-idea-message-input]')?.value || '')
      ])
      .filter(([id, value]) => id && value)
  );
  const signature = JSON.stringify({
    ok: result.ok,
    error: result.error,
    workspaceId: result.workspaceId,
    items,
    ideaCreateBusy,
    ideaMutationBusy,
    ideasMarkSeenBusy,
    ideaSortMode
  });
  if (signature === lastIdeasSignature) return result;
  lastIdeasSignature = signature;

  if (!nodes.ideasBox || !nodes.ideasMeta) return result;
  if (nodes.ideaSortSelect && nodes.ideaSortSelect.value !== ideaSortMode) {
    nodes.ideaSortSelect.value = ideaSortMode;
  }
  if (result.ok === false || result.error) {
    setIdeasUnreadCounter(0);
    nodes.ideasMeta.textContent = 'Could not load ideas';
    nodes.ideasBox.innerHTML = statePanel({
      tone: 'error',
      title: 'Ideas unavailable',
      description: errorText(result.error) || 'The Gate request failed.',
      badges: [stateBadge('Error', 'error')]
    });
    return result;
  }

  setIdeasUnreadCounter(unreadCount);
  nodes.ideasMeta.textContent = [
    `${items.length} idea${items.length === 1 ? '' : 's'}`,
    pendingCount ? `${pendingCount} awaiting repl${pendingCount === 1 ? 'y' : 'ies'}` : '',
    unreadCount ? `${unreadCount} unread` : ''
  ].filter(Boolean).join(' · ');

  if (!items.length) {
    nodes.ideasBox.innerHTML = statePanel({
      tone: 'muted',
      title: 'No ideas yet',
      description: 'Capture an idea, then continue it as a short thread with the agent.',
      badges: [stateBadge('Empty')]
    });
    return result;
  }

  nodes.ideasBox.innerHTML = items.map(ideaItemHtml).join('');
  for (const [id, value] of drafts) {
    const form = [...nodes.ideasBox.querySelectorAll('[data-idea-message-form]')]
      .find((item) => String(item.dataset.ideaId || '') === id);
    const input = form?.querySelector('[data-idea-message-input]');
    if (input) input.value = value;
  }
  return result;
}

async function markIdeaMessagesSeen() {
  if (ideasMarkSeenBusy || !lastSession) return lastIdeasResult;
  const unread = (Array.isArray(lastIdeasResult.items) ? lastIdeasResult.items : [])
    .filter((idea) => ideaUnreadCount(idea) > 0);
  if (!unread.length) return lastIdeasResult;

  ideasMarkSeenBusy = true;
  try {
    const result = await message('ITERA_NEXT_MUTATE_IDEAS', {
      session: lastSession,
      ops: unread.map((idea) => ({ op: 'mark_seen', id: idea.id }))
    });
    if (!result?.ok) throw new Error(result?.error || 'Could not mark Idea messages as read.');
    lastIdeasSignature = '';
    return renderIdeasState(result);
  } finally {
    ideasMarkSeenBusy = false;
  }
}

async function refreshIdeas() {
  if (ideaMutationBusy) return lastIdeasResult;
  if (!lastSession) {
    return renderIdeasState({ ok: false, error: 'Open a supported provider conversation to view project ideas.', items: [] });
  }

  try {
    const result = await message('ITERA_NEXT_IDEAS', { session: lastSession });
    renderIdeasState(result);
    if (activeWorkspaceTab === 'ideas') await markIdeaMessagesSeen();
    return lastIdeasResult;
  } catch (error) {
    return renderIdeasState({ ok: false, error: error.message, items: [] });
  }
}

async function mutateIdeas(ops = []) {
  if (ideaMutationBusy) return { ok: false, error: 'Another Idea change is still being saved.' };
  if (!lastSession) throw new Error('Open a bound chat first.');

  const operations = (Array.isArray(ops) ? ops : [])
    .filter((op) => op && typeof op === 'object' && !Array.isArray(op));
  if (!operations.length) throw new Error('Idea change requires at least one operation.');

  ideaMutationBusy = true;
  lastIdeasSignature = '';
  renderIdeasState(lastIdeasResult);
  try {
    const result = await message('ITERA_NEXT_MUTATE_IDEAS', {
      session: lastSession,
      ops: operations
    });
    if (!result?.ok) throw new Error(result?.error || 'Idea change failed.');
    if (Number(result.failedCount || 0) > 0) {
      const failed = (Array.isArray(result.results) ? result.results : []).find((item) => item?.ok === false);
      throw new Error(failed?.error || 'Idea change failed.');
    }
    lastIdeasSignature = '';
    renderIdeasState(result);
    if (activeWorkspaceTab === 'ideas') await markIdeaMessagesSeen();
    return lastIdeasResult;
  } finally {
    ideaMutationBusy = false;
    lastIdeasSignature = '';
    renderIdeasState(lastIdeasResult);
  }
}

function setThreadsUnreadCounter(count = 0) {
  if (!nodes.threadsUnreadCounter) return;
  const value = Math.max(0, Number(count || 0) || 0);
  nodes.threadsUnreadCounter.hidden = value === 0;
  nodes.threadsUnreadCounter.textContent = value > 99 ? '99+' : String(value);
  nodes.threadsTabButton?.setAttribute('aria-label', value
    ? `Threads, ${value} unread repl${value === 1 ? 'y' : 'ies'}`
    : 'Threads');
}

function setThreadCreateStatus(text = '', tone = '') {
  if (!nodes.threadCreateStatus) return;
  nodes.threadCreateStatus.textContent = String(text || '');
  nodes.threadCreateStatus.className = ['chat-composer-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function threadFilesValidated(current = [], files = []) {
  const next = [...current];
  for (const file of Array.from(files || [])) {
    if (!(file instanceof File)) continue;
    if (next.some((item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)) continue;
    if (next.length >= MAX_USER_MESSAGE_FILES) throw new Error(`Attach up to ${MAX_USER_MESSAGE_FILES} files.`);
    if (file.size > MAX_USER_MESSAGE_TOTAL_BYTES) throw new Error(`${file.name} is larger than 4 MB.`);
    next.push(file);
  }
  const totalBytes = next.reduce((sum, file) => sum + Number(file.size || 0), 0);
  if (totalBytes > MAX_USER_MESSAGE_TOTAL_BYTES) throw new Error('Attachments must total 4 MB or less.');
  return next;
}

function threadSelectedFilesHtml(files = [], removeAttribute = '') {
  return files.map((file, index) => [
    '<div class="chat-composer-file">',
    `<span class="chat-composer-file-icon" aria-hidden="true">${escapeHtml(userMessageFileKind(file))}</span>`,
    '<span class="chat-composer-file-copy">',
    `<span class="chat-composer-file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>`,
    `<small>${escapeHtml(formatUserMessageFileSize(file.size))}</small>`,
    '</span>',
    `<button class="chat-composer-file-remove" type="button" ${removeAttribute}="${index}" aria-label="Remove ${escapeHtml(file.name)}" title="Remove">×</button>`,
    '</div>'
  ].join('')).join('');
}

function renderSelectedThreadCreateFiles() {
  if (!nodes.threadCreateFiles) return;
  nodes.threadCreateFiles.hidden = selectedThreadCreateFiles.length === 0;
  nodes.threadCreateFiles.innerHTML = threadSelectedFilesHtml(
    selectedThreadCreateFiles,
    'data-thread-create-file-remove'
  );
}

function renderSelectedThreadReplyFiles() {
  const box = threadDetailView?.querySelector?.('[data-thread-reply-files]');
  if (!box) return;
  box.hidden = selectedThreadReplyFiles.length === 0;
  box.innerHTML = threadSelectedFilesHtml(
    selectedThreadReplyFiles,
    'data-thread-reply-file-remove'
  );
}

function setThreadCreateOpen(open, options = {}) {
  const visible = open === true;
  if (nodes.threadCreateForm) nodes.threadCreateForm.hidden = !visible;
  if (nodes.threadCreateButton) {
    nodes.threadCreateButton.textContent = visible ? 'Close' : 'New';
    nodes.threadCreateButton.setAttribute('aria-expanded', visible ? 'true' : 'false');
  }
  if (visible) {
    setWorkspaceTab('threads');
    refreshProjectSkills().catch(() => null);
    if (options.restoreDraft === false) nodes.threadCreateInput?.focus();
    else {
      restoreThreadCreateDraft()
        .then(() => nodes.threadCreateInput?.focus())
        .catch(() => nodes.threadCreateInput?.focus());
    }
  } else {
    setThreadCreateStatus('');
  }
}

function setThreadCreateBusy(busy) {
  threadCreateBusy = busy === true;
  [
    nodes.threadCreateInput,
    nodes.threadCreateFileInput,
    nodes.threadCreateAttachButton,
    nodes.threadCreateCancelButton,
    nodes.threadCreateSendButton
  ].forEach((node) => {
    if (node) node.disabled = threadCreateBusy;
  });
}

function threadItems(result = lastThreadsResult) {
  return (Array.isArray(result?.items) ? result.items : [])
    .filter((thread) => thread && String(thread.id || '').trim());
}

function threadMessagePreview(message = {}) {
  const text = compactText(message.text || '', 130);
  if (text) return text;
  const files = Array.isArray(message.attachments) ? message.attachments : [];
  return files.length
    ? `Attachment: ${files[0].fileName || files[0].name || 'file'}${files.length > 1 ? ` +${files.length - 1}` : ''}`
    : 'Empty message';
}

function threadLatestUnreadReply(thread = {}) {
  const latest = thread.latestMessage;
  return latest?.role === 'agent' && !latest.readAt ? latest.id : '';
}

function threadUnreadReplyIds(detail = {}) {
  return (Array.isArray(detail.messages) ? detail.messages : [])
    .filter((message) => message && message.role === 'agent' && !message.readAt)
    .map((message) => String(message.id || '').trim())
    .filter(Boolean);
}

function threadItemHtml(thread = {}) {
  const id = String(thread.id || '').trim();
  const unread = Math.max(0, Number(thread.unreadCount || 0) || 0);
  const pending = String(thread.pendingState || '').trim();
  const latest = thread.latestMessage || {};
  const status = unread
    ? stateBadge(`${unread} new`, 'primary')
    : pending
      ? stateBadge(pending === 'queued' ? 'Queued' : 'Waiting', 'warning')
      : stateBadge(`${Number(thread.messageCount || 0)} messages`);
  const context = thread.contextRef
    ? `${thread.contextRef.kind || 'context'}:${thread.contextRef.id || ''}`
    : '';

  return [
    `<button class="thread-item${unread ? ' has-unread' : ''}${pending ? ' is-waiting' : ''}" type="button" data-thread-open="${escapeHtml(id)}" data-thread-reply-id="${escapeHtml(threadLatestUnreadReply(thread))}">`,
    '<span class="thread-item-copy">',
    `<strong title="${escapeHtml(thread.title || 'Thread')}">${escapeHtml(thread.title || 'Thread')}</strong>`,
    `<small>${escapeHtml(threadMessagePreview(latest))}</small>`,
    context ? `<span>${escapeHtml(context)}</span>` : '',
    '</span>',
    `<span class="thread-item-meta">${status}<time>${escapeHtml(relativeTime(latest.createdAt || thread.updatedAt))}</time></span>`,
    '</button>'
  ].join('');
}

function renderThreadsState(result = {}) {
  lastThreadsResult = result;
  const items = threadItems(result);
  const unreadCount = Math.max(0, Number(result.unreadCount || 0) || 0);
  const pendingCount = items.filter((thread) => thread.pendingMessageId).length;
  const signature = JSON.stringify({
    ok: result.ok,
    error: result.error,
    workspaceId: result.workspaceId,
    items,
    unreadCount,
    threadCreateBusy,
    threadMutationBusy
  });
  if (signature === lastThreadsSignature) return result;
  lastThreadsSignature = signature;

  if (!nodes.threadsBox || !nodes.threadsMeta) return result;
  if (result.ok === false || result.error) {
    setThreadsUnreadCounter(0);
    nodes.threadsMeta.textContent = 'Could not load Threads';
    nodes.threadsBox.innerHTML = statePanel({
      tone: 'error',
      title: 'Threads unavailable',
      description: errorText(result.error) || 'The Gate request failed.',
      badges: [stateBadge('Error', 'error')]
    });
    return result;
  }

  setThreadsUnreadCounter(unreadCount);
  nodes.threadsMeta.textContent = [
    `${items.length} thread${items.length === 1 ? '' : 's'}`,
    pendingCount ? `${pendingCount} waiting` : '',
    unreadCount ? `${unreadCount} unread` : ''
  ].filter(Boolean).join(' · ');

  nodes.threadsBox.innerHTML = items.length
    ? items.map(threadItemHtml).join('')
    : statePanel({
        tone: 'muted',
        title: 'No Threads yet',
        description: 'Start a standalone conversation with the agent.',
        badges: [stateBadge('Empty')]
      });
  return result;
}

async function refreshThreads() {
  if (threadMutationBusy) return lastThreadsResult;
  if (!lastSession) {
    return renderThreadsState({ ok: false, error: 'Open a supported provider conversation to view Threads.', items: [], unreadCount: 0 });
  }

  try {
    const result = await message('ITERA_NEXT_THREADS', { session: lastSession });
    renderThreadsState(result);
    if (activeThreadId && threadDetailView?.hidden === false) {
      const detail = await message('ITERA_NEXT_THREAD', {
        session: lastSession,
        threadId: activeThreadId
      });
      renderThreadDetail(detail, { preserveDraft: true });
      const unreadReplyIds = threadUnreadReplyIds(detail);
      if (unreadReplyIds.length) await markOpenedThreadRepliesRead(unreadReplyIds);
    }
    return lastThreadsResult;
  } catch (error) {
    return renderThreadsState({ ok: false, error: error.message, items: [], unreadCount: 0 });
  }
}

async function createThreadFromPanel() {
  if (threadCreateBusy || threadMutationBusy) throw new Error('Thread change is already running.');
  const text = String(nodes.threadCreateInput?.value || '').trim();
  if (!text && selectedThreadCreateFiles.length === 0) {
    setThreadCreateStatus('Write a message or attach a file.', 'error');
    nodes.threadCreateInput?.focus();
    return { ok: false, error: 'Thread message is empty.' };
  }

  setThreadCreateBusy(true);
  setThreadCreateStatus('Sending…');
  try {
    const files = await Promise.all(selectedThreadCreateFiles.map(userMessageFilePayload));
    const result = await message('ITERA_NEXT_MUTATE_THREAD', {
      session: lastSession,
      mutation: { action: 'create', text, files }
    });
    if (!result?.ok) throw new Error(result?.error || 'Thread was not created.');

    nodes.threadCreateInput.value = '';
    selectedThreadCreateFiles = [];
    renderSelectedThreadCreateFiles();
    await clearThreadDraft('new');
    setThreadCreateOpen(false);
    lastThreadsSignature = '';
    renderThreadsState(await message('ITERA_NEXT_THREADS', { session: lastSession }));
    await openThreadDetail(result.thread.id);
    return result;
  } catch (error) {
    setThreadCreateStatus(error.message || 'Thread was not created.', 'error');
    throw error;
  } finally {
    setThreadCreateBusy(false);
  }
}

function threadMessageAttachments(message = {}) {
  return (Array.isArray(message.attachments) ? message.attachments : [])
    .filter((file) => file && typeof file === 'object' && !Array.isArray(file));
}

function threadMessageHtml(message = {}) {
  const role = message.role === 'agent' ? 'agent' : 'user';
  const files = threadMessageAttachments(message);
  return [
    `<article class="thread-turn is-${role}${role === 'agent' && !message.readAt ? ' is-unread' : ''}" data-thread-message-id="${escapeHtml(message.id)}">`,
    `<span class="thread-turn-role">${role === 'agent' ? 'Agent' : 'You'}</span>`,
    message.text ? `<div class="thread-turn-text">${projectSkillTextHtml(message.text)}</div>` : '',
    files.length
      ? `<div class="thread-turn-files">${files.map((file) => (
          `<button type="button" data-thread-attachment-message="${escapeHtml(message.id)}" data-thread-attachment-file="${escapeHtml(file.serverFile || '')}">${escapeHtml(file.fileName || file.name || 'Attachment')}</button>`
        )).join('')}</div>`
      : '',
    `<time>${escapeHtml(relativeTime(message.createdAt || message.updatedAt))}</time>`,
    '</article>'
  ].join('');
}

function threadDetailComposerHtml(detail = {}) {
  const thread = detail.thread || {};
  const pendingMessageId = String(thread.pendingMessageId || '').trim();
  if (pendingMessageId) {
    return [
      '<section class="thread-waiting">',
      `<strong>${thread.pendingState === 'queued' ? 'Queued for delivery' : 'Waiting for agent'}</strong>`,
      '<p>The next message unlocks after the addressed reply arrives.</p>',
      thread.pendingState === 'queued'
        ? `<button type="button" data-thread-cancel-message="${escapeHtml(pendingMessageId)}">Cancel and restore draft</button>`
        : '',
      '</section>'
    ].join('');
  }

  return [
    `<form class="thread-reply-composer chat-composer" data-thread-reply-form data-thread-id="${escapeHtml(thread.id || activeThreadId)}">`,
    '<div class="chat-composer-files" data-thread-reply-files hidden></div>',
    '<div class="project-skill-field">',
    '<textarea rows="1" placeholder="Continue this Thread…" data-thread-reply-input></textarea>',
    '<div class="project-skill-picker" data-skill-picker data-skill-target="[data-thread-reply-input]" hidden></div>',
    '</div>',
    '<div class="chat-composer-toolbar thread-reply-toolbar">',
    '<input type="file" multiple hidden data-thread-reply-file-input>',
    '<button class="chat-composer-tool chat-attach-button" type="button" data-thread-reply-attach aria-label="Attach files" title="Attach files"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 12.5 5.8-5.8a3 3 0 0 1 4.2 4.2l-8.7 8.7a5 5 0 0 1-7.1-7.1l8.2-8.2"></path></svg></button>',
    '<span class="chat-composer-status" data-thread-reply-status></span>',
    '<button class="chat-composer-tool chat-send-button" type="submit" aria-label="Send Thread reply" title="Send"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17V7"></path><path d="m8.5 10.5 3.5-3.5 3.5 3.5"></path></svg></button>',
    '</div>',
    '</form>'
  ].join('');
}

function ensureThreadDetailView() {
  if (threadDetailView) return threadDetailView;

  threadDetailView = document.createElement('section');
  threadDetailView.className = 'detail-view thread-detail-view';
  threadDetailView.hidden = true;
  threadDetailView.setAttribute('aria-label', 'Thread');
  threadDetailView.innerHTML = [
    '<header class="detail-header thread-detail-header">',
    '<button class="detail-back thread-detail-back" type="button" aria-label="Back to Threads" title="Back">‹</button>',
    '<div class="detail-heading">',
    '<strong data-thread-detail-title>Thread</strong>',
    '<small data-thread-detail-subtitle>Loading conversation…</small>',
    '</div>',
    '</header>',
    '<div class="detail-body thread-detail-body" data-thread-detail-body></div>'
  ].join('');
  document.body.append(threadDetailView);

  threadDetailView.querySelector('.thread-detail-back')?.addEventListener('click', closeThreadDetail);
  threadDetailView.addEventListener('submit', (event) => {
    const form = event.target?.closest?.('[data-thread-reply-form]');
    if (!form) return;
    event.preventDefault();
    sendThreadReply(form).catch((error) => log({ ok: false, error: error.message }, true));
  });
  threadDetailView.addEventListener('change', (event) => {
    const input = event.target?.closest?.('[data-thread-reply-file-input]');
    if (!input) return;
    try {
      selectedThreadReplyFiles = threadFilesValidated(selectedThreadReplyFiles, input.files);
      input.value = '';
      renderSelectedThreadReplyFiles();
    } catch (error) {
      const status = threadDetailView.querySelector('[data-thread-reply-status]');
      if (status) status.textContent = error.message;
    }
  });
  threadDetailView.addEventListener('input', (event) => {
    const input = event.target?.closest?.('[data-thread-reply-input]');
    if (!input) return;
    autosizeComposerInput(input);
    scheduleThreadDraftSave(activeThreadId, input.value);
  });
  threadDetailView.addEventListener('click', (event) => {
    const attach = event.target?.closest?.('[data-thread-reply-attach]');
    const remove = event.target?.closest?.('[data-thread-reply-file-remove]');
    const cancel = event.target?.closest?.('[data-thread-cancel-message]');
    const attachment = event.target?.closest?.('[data-thread-attachment-message]');
    if (attach) {
      event.preventDefault();
      threadDetailView.querySelector('[data-thread-reply-file-input]')?.click();
      return;
    }
    if (remove) {
      event.preventDefault();
      const index = Number(remove.dataset.threadReplyFileRemove);
      if (Number.isInteger(index)) selectedThreadReplyFiles.splice(index, 1);
      renderSelectedThreadReplyFiles();
      return;
    }
    if (cancel) {
      event.preventDefault();
      cancelThreadMessageFromPanel(cancel.dataset.threadCancelMessage)
        .catch((error) => log({ ok: false, error: error.message }, true));
      return;
    }
    if (attachment) {
      event.preventDefault();
      downloadThreadAttachment(
        attachment.dataset.threadAttachmentMessage,
        attachment.dataset.threadAttachmentFile
      ).catch((error) => log({ ok: false, error: error.message }, true));
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && threadDetailView?.hidden === false) closeThreadDetail();
  });
  return threadDetailView;
}

function closeThreadDetail() {
  threadDetailRequestId += 1;
  activeThreadId = '';
  activeThreadDetailResult = null;
  lastThreadDetailSignature = '';
  selectedThreadReplyFiles = [];
  if (threadDetailView) threadDetailView.hidden = true;
  const focus = threadDetailReturnFocus;
  threadDetailReturnFocus = null;
  if (focus?.isConnected) focus.focus();
}

function renderThreadDetail(result = {}, options = {}) {
  const view = ensureThreadDetailView();
  const thread = result.thread || {};
  const messages = Array.isArray(result.messages) ? result.messages : [];
  const signature = JSON.stringify({ thread, messages });
  activeThreadDetailResult = result;
  if (signature === lastThreadDetailSignature) return result;

  const previousInput = view.querySelector('[data-thread-reply-input]');
  const currentInput = options.preserveDraft === true
    ? String(previousInput?.value || '')
    : '';
  const inputWasFocused = document.activeElement === previousInput;
  const selectionStart = previousInput?.selectionStart ?? currentInput.length;
  const selectionEnd = previousInput?.selectionEnd ?? selectionStart;
  const previousConversation = view.querySelector('.thread-conversation');
  const previousScrollTop = previousConversation?.scrollTop || 0;
  const wasNearBottom = previousConversation
    ? previousConversation.scrollHeight - previousConversation.scrollTop - previousConversation.clientHeight < 24
    : true;
  const body = view.querySelector('[data-thread-detail-body]');

  view.querySelector('[data-thread-detail-title]').textContent = thread.title || 'Thread';
  view.querySelector('[data-thread-detail-subtitle]').textContent = [
    `${messages.length} message${messages.length === 1 ? '' : 's'}`,
    thread.pendingMessageId ? 'Waiting for reply' : 'Ready'
  ].join(' · ');
  body.innerHTML = [
    `<div class="thread-conversation">${messages.map(threadMessageHtml).join('')}</div>`,
    threadDetailComposerHtml(result)
  ].join('');
  renderProjectSkillPickers(body);

  const input = body.querySelector('[data-thread-reply-input]');
  if (input) {
    input.value = currentInput;
    autosizeComposerInput(input);
    if (inputWasFocused) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(selectionStart, selectionEnd);
    }
  }

  const conversation = body.querySelector('.thread-conversation');
  if (conversation && previousConversation) {
    conversation.scrollTop = wasNearBottom
      ? conversation.scrollHeight
      : Math.min(previousScrollTop, Math.max(0, conversation.scrollHeight - conversation.clientHeight));
  }

  renderSelectedThreadReplyFiles();
  lastThreadDetailSignature = signature;
  return result;
}

async function markOpenedThreadReplyRead(replyMessageId = '', options = {}) {
  const id = String(replyMessageId || '').trim();
  if (!id || !activeThreadDetailResult) return activeThreadDetailResult;
  const reply = (activeThreadDetailResult.messages || []).find((message) => message.id === id);
  if (!reply || reply.role !== 'agent' || reply.readAt) return activeThreadDetailResult;

  const result = await message('ITERA_NEXT_MARK_THREAD_REPLY_READ', {
    session: lastSession,
    replyMessageId: id
  });
  if (result?.reply) {
    activeThreadDetailResult = {
      ...activeThreadDetailResult,
      thread: {
        ...activeThreadDetailResult.thread,
        unreadCount: Math.max(0, Number(activeThreadDetailResult.thread?.unreadCount || 0) - 1)
      },
      messages: activeThreadDetailResult.messages.map((message) => (
        message.id === id ? { ...message, readAt: result.reply.readAt || new Date().toISOString() } : message
      ))
    };
    renderThreadDetail(activeThreadDetailResult, { preserveDraft: true });
    if (options.refresh !== false) {
      lastThreadsSignature = '';
      refreshThreads().catch(() => null);
    }
  }
  return result;
}

async function markOpenedThreadRepliesRead(replyMessageIds = []) {
  const ids = [...new Set((Array.isArray(replyMessageIds) ? replyMessageIds : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean))];

  for (const id of ids) {
    await markOpenedThreadReplyRead(id, { refresh: false });
  }

  if (ids.length && lastSession) {
    lastThreadsSignature = '';
    renderThreadsState(await message('ITERA_NEXT_THREADS', { session: lastSession }));
  }
  return activeThreadDetailResult;
}

async function openThreadDetail(threadId = '', options = {}) {
  const id = String(threadId || '').trim();
  if (!id) throw new Error('Thread identity is missing.');
  const view = ensureThreadDetailView();
  const requestId = ++threadDetailRequestId;
  threadDetailReturnFocus = document.activeElement;
  activeThreadId = id;
  lastThreadDetailSignature = '';
  selectedThreadReplyFiles = [];
  view.hidden = false;
  view.querySelector('[data-thread-detail-title]').textContent = 'Thread';
  view.querySelector('[data-thread-detail-subtitle]').textContent = 'Loading conversation…';
  view.querySelector('[data-thread-detail-body]').innerHTML = statePanel({
    tone: 'loading',
    title: 'Loading Thread',
    description: 'Reading the full linear history from Gate.'
  });
  view.querySelector('.thread-detail-back')?.focus();

  const [result] = await Promise.all([
    message('ITERA_NEXT_THREAD', { session: lastSession, threadId: id }),
    refreshProjectSkills()
  ]);
  if (requestId !== threadDetailRequestId || view.hidden) return result;
  renderThreadDetail(result);
  const input = view.querySelector('[data-thread-reply-input]');
  if (input) input.value = await threadDraftValue(id);

  const unreadReplyIds = threadUnreadReplyIds(result);
  const exactReplyId = String(options.replyMessageId || unreadReplyIds.at(-1) || '').trim();
  if (exactReplyId) {
    const turn = view.querySelector(`[data-thread-message-id="${CSS.escape(exactReplyId)}"]`);
    turn?.scrollIntoView({ block: 'center' });
  }
  if (unreadReplyIds.length) await markOpenedThreadRepliesRead(unreadReplyIds);
  return activeThreadDetailResult || result;
}

async function sendThreadReply(form) {
  if (threadMutationBusy) throw new Error('Another Thread change is still being saved.');
  const threadId = String(form?.dataset?.threadId || activeThreadId).trim();
  const input = form?.querySelector('[data-thread-reply-input]');
  const status = form?.querySelector('[data-thread-reply-status]');
  const text = String(input?.value || '').trim();
  if (!text && selectedThreadReplyFiles.length === 0) {
    if (status) status.textContent = 'Write a message or attach a file.';
    input?.focus();
    return { ok: false, error: 'Thread message is empty.' };
  }

  threadMutationBusy = true;
  [...form.elements].forEach((control) => { control.disabled = true; });
  if (status) status.textContent = 'Sending…';
  let result;
  try {
    const files = await Promise.all(selectedThreadReplyFiles.map(userMessageFilePayload));
    result = await message('ITERA_NEXT_MUTATE_THREAD', {
      session: lastSession,
      mutation: { action: 'append', threadId, text, files }
    });
    if (!result?.ok) throw new Error(result?.error || 'Thread message was not sent.');
    selectedThreadReplyFiles = [];
    await clearThreadDraft(threadId);
    if (input) {
      input.value = '';
      autosizeComposerInput(input);
    }
    if (status) status.textContent = '';
  } catch (error) {
    if (status) status.textContent = error.message;
    throw error;
  } finally {
    threadMutationBusy = false;
    [...form.elements].forEach((control) => { control.disabled = false; });
  }

  lastThreadsSignature = '';
  await refreshThreads();
  return result;
}

function fileFromThreadDraft(spec = {}) {
  const encoded = String(spec.contentBase64 || '').trim();
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new File([bytes], spec.fileName || spec.name || 'attachment.bin', {
    type: spec.mimeType || spec.type || 'application/octet-stream'
  });
}

async function cancelThreadMessageFromPanel(messageId = '') {
  if (threadMutationBusy) throw new Error('Another Thread change is still being saved.');
  threadMutationBusy = true;
  try {
    const result = await message('ITERA_NEXT_CANCEL_THREAD_MESSAGE', {
      session: lastSession,
      messageId
    });
    if (!result?.ok) throw new Error(result?.error || 'Thread message could not be canceled.');
    const files = (Array.isArray(result.draft?.files) ? result.draft.files : [])
      .map(fileFromThreadDraft);
    if (result.threadDeleted) {
      closeThreadDetail();
      setWorkspaceTab('threads');
      await clearThreadDraft('new');
      setThreadCreateOpen(true, { restoreDraft: false });
      nodes.threadCreateInput.value = String(result.draft?.text || '');
      selectedThreadCreateFiles = files;
      renderSelectedThreadCreateFiles();
      scheduleThreadDraftSave('new', nodes.threadCreateInput.value);
    } else {
      await openThreadDetail(result.threadId);
      selectedThreadReplyFiles = files;
      const input = threadDetailView?.querySelector('[data-thread-reply-input]');
      if (input) input.value = String(result.draft?.text || '');
      renderSelectedThreadReplyFiles();
      scheduleThreadDraftSave(result.threadId, input?.value || '');
    }
    lastThreadsSignature = '';
    await refreshThreads();
    return result;
  } finally {
    threadMutationBusy = false;
  }
}

async function downloadThreadAttachment(messageId = '', serverFile = '') {
  const result = await message('ITERA_NEXT_THREAD_ATTACHMENT', {
    session: lastSession,
    messageId,
    serverFile
  });
  if (!result?.ok) throw new Error(result?.error || 'Thread attachment could not be loaded.');
  const file = result.attachment || {};
  const encoded = String(file.contentBase64 || '').trim();
  if (!encoded) throw new Error('Gate returned an empty Thread attachment.');
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  const url = URL.createObjectURL(new Blob([bytes], {
    type: file.mimeType || 'application/octet-stream'
  }));
  const link = document.createElement('a');
  link.href = url;
  link.download = String(file.fileName || 'attachment.bin');
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return { ok: true, downloaded: true };
}

function artifactItems(result = lastArtifactsResult) {
  return (Array.isArray(result?.items) ? result.items : [])
    .filter((artifact) => artifact && String(artifact.id || '').trim());
}

function formatArtifactBytes(value = 0) {
  const bytes = Math.max(0, Number(value || 0) || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function artifactDateLabel(value = '') {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? new Date(time).toLocaleString() : '';
}

function artifactItemHtml(artifact = {}) {
  const id = String(artifact.id || '').trim();
  const title = String(artifact.title || artifact.fileName || 'Artifact').trim();
  const fileName = String(artifact.fileName || 'artifact.bin').trim();
  const sourceUrl = String(artifact.sourceUrl || '').trim();
  const meta = [
    fileName,
    formatArtifactBytes(artifact.size || artifact.originalBytes),
    artifactDateLabel(artifact.createdAt)
  ].filter(Boolean).join(' · ');

  return [
    `<article class="artifact-item" data-artifact-id="${escapeHtml(id)}">`,
    '<div class="artifact-item-copy">',
    `<strong class="artifact-item-title" title="${escapeHtml(title)}">${escapeHtml(title)}</strong>`,
    `<p class="artifact-item-meta">${escapeHtml(meta)}</p>`,
    sourceUrl ? `<p class="artifact-item-source" title="${escapeHtml(sourceUrl)}">${escapeHtml(sourceUrl)}</p>` : '',
    '</div>',
    '<div class="artifact-item-actions">',
    `<button type="button" data-artifact-action="open" data-artifact-id="${escapeHtml(id)}">Open</button>`,
    `<button type="button" data-artifact-action="download" data-artifact-id="${escapeHtml(id)}">Download</button>`,
    sourceUrl ? `<button type="button" data-artifact-action="copy-source" data-artifact-id="${escapeHtml(id)}">Copy source</button>` : '',
    sourceUrl ? `<button type="button" data-artifact-action="source" data-artifact-id="${escapeHtml(id)}">Source</button>` : '',
    `<button type="button" class="artifact-delete-button" data-artifact-action="delete" data-artifact-id="${escapeHtml(id)}">Delete</button>`,
    '</div>',
    '</article>'
  ].join('');
}

function renderArtifactsState(result = {}) {
  lastArtifactsResult = result;
  const items = artifactItems(result);
  const signature = JSON.stringify({
    ok: result.ok,
    error: result.error,
    workspaceId: result.workspaceId,
    items,
    artifactCreateBusy,
    artifactMutationBusy
  });
  if (signature === lastArtifactsSignature) return result;
  lastArtifactsSignature = signature;

  if (!nodes.artifactsBox || !nodes.artifactsMeta) return result;
  if (result.ok === false || result.error) {
    nodes.artifactsMeta.textContent = 'Could not load artifacts';
    nodes.artifactsBox.innerHTML = statePanel({
      tone: 'error',
      title: 'Artifacts unavailable',
      description: errorText(result.error) || 'The Gate request failed.',
      badges: [stateBadge('Error', 'error')]
    });
    return result;
  }

  const totalBytes = items.reduce((sum, artifact) => sum + Number(artifact.size || artifact.originalBytes || 0), 0);
  nodes.artifactsMeta.textContent = [
    `${items.length} artifact${items.length === 1 ? '' : 's'}`,
    items.length ? formatArtifactBytes(totalBytes) : ''
  ].filter(Boolean).join(' · ');

  if (!items.length) {
    nodes.artifactsBox.innerHTML = statePanel({
      tone: 'muted',
      title: 'No artifacts yet',
      description: 'Upload a project file. Gate stores the bytes and library metadata.',
      badges: [stateBadge('Empty')]
    });
    return result;
  }

  nodes.artifactsBox.innerHTML = items.map(artifactItemHtml).join('');
  return result;
}

function setArtifactCreateStatus(text = '', tone = '') {
  if (!nodes.artifactCreateStatus) return;
  nodes.artifactCreateStatus.textContent = String(text || '');
  nodes.artifactCreateStatus.className = ['artifact-create-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function setArtifactCreateOpen(open) {
  const visible = open === true;
  if (nodes.artifactCreateForm) nodes.artifactCreateForm.hidden = !visible;
  if (nodes.artifactCreateButton) nodes.artifactCreateButton.textContent = visible ? 'Close' : 'New';
  if (!visible) setArtifactCreateStatus('');
}

function setArtifactCreateBusy(busy) {
  artifactCreateBusy = busy === true;
  if (nodes.artifactAddButton) nodes.artifactAddButton.disabled = artifactCreateBusy;
  if (nodes.artifactCancelButton) nodes.artifactCancelButton.disabled = artifactCreateBusy;
  if (nodes.artifactFileInput) nodes.artifactFileInput.disabled = artifactCreateBusy;
  if (nodes.artifactTitleInput) nodes.artifactTitleInput.disabled = artifactCreateBusy;
  if (nodes.artifactSourceUrlInput) nodes.artifactSourceUrlInput.disabled = artifactCreateBusy;
}

async function refreshArtifacts() {
  if (artifactMutationBusy) return lastArtifactsResult;
  if (!lastSession) {
    return renderArtifactsState({ ok: false, error: 'Open a supported provider conversation to view project artifacts.', items: [] });
  }

  try {
    const result = await message('ITERA_NEXT_ARTIFACTS', { session: lastSession });
    return renderArtifactsState(result);
  } catch (error) {
    return renderArtifactsState({ ok: false, error: error.message, items: [] });
  }
}

async function mutateArtifact(mutation = {}) {
  if (artifactMutationBusy) throw new Error('Another Artifact change is still being saved.');
  if (!lastSession) throw new Error('Open a bound chat first.');

  artifactMutationBusy = true;
  lastArtifactsSignature = '';
  renderArtifactsState(lastArtifactsResult);
  try {
    const result = await message('ITERA_NEXT_MUTATE_ARTIFACTS', {
      session: lastSession,
      mutation
    });
    if (!result?.ok) throw new Error(result?.error || 'Artifact change failed.');
    lastArtifactsSignature = '';
    return renderArtifactsState(result);
  } finally {
    artifactMutationBusy = false;
    lastArtifactsSignature = '';
    renderArtifactsState(lastArtifactsResult);
  }
}

async function createArtifactFromPanel() {
  if (artifactCreateBusy || artifactMutationBusy) {
    throw new Error('Artifact change is already running.');
  }

  const file = nodes.artifactFileInput?.files?.[0] || null;
  if (!file) {
    setArtifactCreateStatus('Choose a file.', 'error');
    nodes.artifactFileInput?.focus();
    return { ok: false, error: 'Artifact file is required.' };
  }
  if (file.size > MAX_USER_MESSAGE_TOTAL_BYTES) {
    setArtifactCreateStatus(`${file.name} is larger than 4 MB.`, 'error');
    return { ok: false, error: 'Artifact file is too large.' };
  }

  setArtifactCreateBusy(true);
  setArtifactCreateStatus('Uploading…');
  try {
    const payload = await userMessageFilePayload(file);
    const result = await mutateArtifact({
      action: 'create',
      title: String(nodes.artifactTitleInput?.value || '').trim(),
      sourceUrl: String(nodes.artifactSourceUrlInput?.value || '').trim(),
      files: [payload]
    });
    nodes.artifactCreateForm?.reset();
    setArtifactCreateOpen(false);
    return result;
  } catch (error) {
    setArtifactCreateStatus(error.message || 'Artifact was not saved.', 'error');
    throw error;
  } finally {
    setArtifactCreateBusy(false);
  }
}

function artifactRecordById(id = '') {
  const wanted = String(id || '').trim();
  return artifactItems().find((artifact) => String(artifact.id || '') === wanted) || null;
}

function artifactBytesFromBase64(encoded = '') {
  const binary = atob(String(encoded || '').trim());
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function loadArtifactFile(artifact = {}) {
  const result = await message('ITERA_NEXT_ARTIFACT_FILE', {
    session: lastSession,
    artifactId: artifact.id,
    serverFile: artifact.serverFile
  });
  if (!result?.ok) throw new Error(result?.error || 'Artifact file could not be loaded.');

  const file = result.file || {};
  const encoded = String(file.contentBase64 || '').trim();
  if (!encoded) throw new Error('Gate returned an empty Artifact file.');
  const bytes = artifactBytesFromBase64(encoded);
  const url = URL.createObjectURL(new Blob([bytes], {
    type: file.mimeType || artifact.mimeType || 'application/octet-stream'
  }));
  return { file, url };
}

async function openArtifact(artifact = {}) {
  const { url } = await loadArtifactFile(artifact);
  try {
    await chrome.tabs.create({ url });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { ok: true, opened: true };
}

async function downloadArtifact(artifact = {}) {
  const { file, url } = await loadArtifactFile(artifact);
  const link = document.createElement('a');
  link.href = url;
  link.download = String(file.fileName || artifact.fileName || 'artifact.bin');
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return { ok: true, downloaded: true };
}

async function runArtifactAction(action = '', id = '') {
  const artifact = artifactRecordById(id);
  if (!artifact) throw new Error('Artifact was not found.');

  if (action === 'open') return openArtifact(artifact);
  if (action === 'download') return downloadArtifact(artifact);
  if (action === 'copy-source') {
    if (!artifact.sourceUrl) throw new Error('Artifact has no source URL.');
    await writeClipboardText(artifact.sourceUrl);
    return { ok: true, copied: true };
  }
  if (action === 'source') {
    if (!artifact.sourceUrl) throw new Error('Artifact has no source URL.');
    await chrome.tabs.create({ url: artifact.sourceUrl });
    return { ok: true, opened: true };
  }
  if (action === 'delete') {
    if (!confirm(`Delete “${artifact.title || artifact.fileName || 'this artifact'}”?`)) {
      return { ok: true, skipped: true };
    }
    return mutateArtifact({ action: 'delete', artifactId: artifact.id });
  }
  throw new Error(`Unsupported Artifact action: ${action}`);
}

function mutateIdea(op = {}) {
  return mutateIdeas([op]);
}

async function createIdeaFromPanel() {
  if (ideaCreateBusy || ideaMutationBusy) return { ok: false, error: 'Idea change is already running.' };
  const title = String(nodes.ideaTitleInput?.value || '').trim();
  const text = String(nodes.ideaTextInput?.value || '').trim();
  if (!title && !text) {
    setIdeaCreateStatus('Add a title or description.', 'error');
    nodes.ideaTitleInput?.focus();
    return { ok: false, error: 'Idea title or text is required.' };
  }

  setIdeaCreateBusy(true);
  setIdeaCreateStatus('Saving…');
  try {
    const result = await mutateIdea({ op: 'create', title, text });
    nodes.ideaCreateForm?.reset();
    setIdeaCreateOpen(false);
    return result;
  } catch (error) {
    setIdeaCreateStatus(error.message || 'Idea was not saved.', 'error');
    throw error;
  } finally {
    setIdeaCreateBusy(false);
  }
}

function ideaRecordById(id = '') {
  const wanted = String(id || '').trim();
  return (Array.isArray(lastIdeasResult.items) ? lastIdeasResult.items : [])
    .find((idea) => String(idea?.id || '') === wanted) || null;
}

function ideaClipboardText(idea = {}) {
  const messages = ideaMessageThread(idea);
  const thread = messages.map((message) => (
    `${String(message.role || '').toLowerCase() === 'agent' ? 'Agent' : 'You'}: ${message.text}`
  ));
  return [
    ideaTitle(idea),
    String(idea.text || '').trim(),
    thread.length ? ['Messages:', ...thread].join('\n') : ''
  ].filter((part, index, parts) => part && (index === 0 || part !== parts[0])).join('\n\n');
}

async function sendIdeaMessage(form) {
  const id = String(form?.dataset?.ideaId || '').trim();
  const input = form?.querySelector('[data-idea-message-input]');
  const text = String(input?.value || '').trim();
  if (!id) throw new Error('Idea identity is missing.');
  if (!text) {
    input?.focus();
    return { ok: false, error: 'Message is empty.' };
  }

  input.value = '';
  try {
    return await mutateIdea({ op: 'message', id, text });
  } catch (error) {
    const currentForm = Array.from(document.querySelectorAll('[data-idea-message-form]'))
      .find((candidate) => String(candidate.dataset.ideaId || '').trim() === id);
    const currentInput = currentForm?.querySelector('[data-idea-message-input]');
    if (currentInput) currentInput.value = text;
    throw error;
  }
}

async function runIdeaAction(action = '', id = '') {
  const idea = ideaRecordById(id);
  if (!idea) throw new Error('Idea was not found.');

  if (action === 'copy') {
    const text = ideaClipboardText(idea);
    await writeClipboardText(text);
    return { ok: true, copied: true, chars: text.length };
  }

  if (action === 'delete') {
    if (!confirm(`Delete “${ideaTitle(idea)}”?`)) return { ok: true, skipped: true, reason: 'cancelled' };
    return mutateIdea({ op: 'delete', id });
  }

  throw new Error(`Unsupported Idea action: ${action || '(missing)'}.`);
}

function projectDisplayName(workspace = {}) {
  return String(workspace.name || workspace.label || workspace.title || workspace.id || 'Project').trim();
}

function setProjectCreateStatus(text = '', tone = '') {
  if (!nodes.projectCreateStatus) return;
  nodes.projectCreateStatus.textContent = String(text || '');
  nodes.projectCreateStatus.className = ['project-create-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function setProjectCreateOpen(open) {
  const visible = open === true;
  if (nodes.projectCreateForm) nodes.projectCreateForm.hidden = !visible;
  if (nodes.projectCreateButton) {
    nodes.projectCreateButton.textContent = visible ? 'Close' : 'New';
    nodes.projectCreateButton.setAttribute('aria-expanded', visible ? 'true' : 'false');
  }
  if (visible) setTimeout(() => nodes.projectNameInput?.focus(), 0);
  else setProjectCreateStatus('');
}

function setProjectCreateBusy(busy) {
  projectCreateBusy = busy === true;
  [nodes.projectNameInput, nodes.projectRuntimeSelect, nodes.projectCancelButton, nodes.projectAddButton].forEach((node) => {
    if (node) node.disabled = projectCreateBusy;
  });
}

function openProjectsView() {
  if (!nodes.projectsPanel) return;
  if (!openProjectId) openProjectId = String(lastActiveState?.binding?.workspaceId || '').trim();
  nodes.projectsPanel.hidden = false;
  nodes.projectsButton?.setAttribute('aria-expanded', 'true');
  lastProjectsSignature = '';
  refreshProjects().catch((error) => log({ ok: false, error: error.message }, true));
  setTimeout(() => nodes.projectsBackButton?.focus(), 0);
}

function closeProjectsView() {
  if (!nodes.projectsPanel) return;
  nodes.projectsPanel.hidden = true;
  nodes.projectsButton?.setAttribute('aria-expanded', 'false');
  setProjectCreateOpen(false);
  nodes.projectsButton?.focus();
}

function projectSessionUrl(binding = {}) {
  const direct = String(binding.url || '').trim();
  if (!direct) return '';

  try {
    const parsed = new URL(direct);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (
      parsed.searchParams.has('iteraSessionId') ||
      parsed.searchParams.has('iteraProjectId') ||
      parsed.searchParams.has('iteraSessionManager')
    ) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

function projectSessions(workspaceId = '', state = {}) {
  const id = String(workspaceId || '').trim();
  return (Array.isArray(state.bindings) ? state.bindings : [])
    .filter((binding) => (
      String(binding?.workspaceId || '').trim() === id &&
      String(binding?.providerId || binding?.provider || '').trim() !== 'manual'
    ));
}

function projectSessionHtml(binding = {}, index = 0) {
  const url = projectSessionUrl(binding);
  const title = String(binding.title || '').trim() || `Chat ${index + 1}`;
  const provider = String(binding.providerId || binding.provider || 'chat').trim();
  const sessionKey = compactText(binding.sessionKey || '', 90);

  return [
    '<div class="project-session">',
    '<div class="project-session-copy">',
    `<strong title="${escapeHtml(title)}">${escapeHtml(title)}</strong>`,
    `<small title="${escapeHtml(binding.sessionKey || '')}">${escapeHtml([provider, sessionKey].filter(Boolean).join(' · '))}</small>`,
    '</div>',
    '<div class="project-item-actions">',
    url ? `<button type="button" data-project-action="open-session" data-project-url="${escapeHtml(url)}">Open</button>` : '',
    url ? `<button type="button" data-project-action="copy-session" data-project-url="${escapeHtml(url)}">Copy link</button>` : '',
    '</div>',
    '</div>'
  ].join('');
}

function projectItemHtml(workspace = {}, state = {}) {
  const id = String(workspace.id || '').trim();
  const sessions = projectSessions(id, state);
  const open = String(state.openProjectId || '') === id;
  const runtimeMode = String(workspace.runner?.mode || 'container').trim().toLowerCase();
  const runtimeLabel = runtimeMode === 'webcontainer' ? 'WebContainer' : 'Docker';

  return [
    `<details class="project-item" data-project-id="${escapeHtml(id)}"${open ? ' open' : ''}>`,
    '<summary class="project-item-head">',
    '<div class="project-item-copy">',
    `<strong class="project-item-title" title="${escapeHtml(projectDisplayName(workspace))}">${escapeHtml(projectDisplayName(workspace))}</strong>`,
    `<small class="project-item-id">${escapeHtml(id)}</small>`,
    '</div>',
    '<div class="project-item-meta">',
    stateBadge(runtimeLabel, runtimeMode === 'webcontainer' ? 'primary' : ''),
    stateBadge(`${sessions.length} chat${sessions.length === 1 ? '' : 's'}`, sessions.length ? 'primary' : ''),
    '<span class="project-item-chevron" aria-hidden="true">›</span>',
    '</div>',
    '</summary>',
    '<div class="project-item-body">',
    sessions.length
      ? `<div class="project-session-list">${sessions.map(projectSessionHtml).join('')}</div>`
      : '<div class="project-session-empty">No chat sessions are bound to this project.</div>',
    '</div>',
    '</details>'
  ].join('');
}

function renderProjectsState(result = {}) {
  lastProjectsResult = result;
  renderProjectSwitcher(lastActiveState);
  const workspaces = (Array.isArray(result.workspaces) ? result.workspaces : [])
    .filter((workspace) => workspace && String(workspace.id || '').trim());
  const bindings = Array.isArray(result.bindings) ? result.bindings : [];
  if (openProjectId && !workspaces.some((workspace) => String(workspace.id || '') === openProjectId)) {
    openProjectId = '';
  }
  const signature = JSON.stringify({
    ok: result.ok,
    error: result.error,
    workspaces,
    bindings,
    projectCreateBusy,
    openProjectId
  });
  if (signature === lastProjectsSignature) return result;
  lastProjectsSignature = signature;

  if (!nodes.projectsBox || !nodes.projectsMeta) return result;
  if (result.ok === false || result.error) {
    nodes.projectsMeta.textContent = 'Could not load projects';
    nodes.projectsBox.innerHTML = statePanel({
      tone: 'error',
      title: 'Projects unavailable',
      description: errorText(result.error) || 'The Gate request failed.',
      badges: [stateBadge('Error', 'error')]
    });
    return result;
  }

  nodes.projectsMeta.textContent = `${workspaces.length} project${workspaces.length === 1 ? '' : 's'} · ${bindings.length} chat${bindings.length === 1 ? '' : 's'}`;

  if (!workspaces.length) {
    nodes.projectsBox.innerHTML = statePanel({
      tone: 'muted',
      title: 'No projects yet',
      description: 'Create a Gate-owned workspace to begin.',
      badges: [stateBadge('Empty')]
    });
    return result;
  }

  nodes.projectsBox.innerHTML = workspaces
    .map((workspace) => projectItemHtml(workspace, { ...result, openProjectId }))
    .join('');
  return result;
}

async function refreshProjects() {
  try {
    const result = renderProjectsState(await message('ITERA_NEXT_PROJECTS'));
    renderUnboundState(lastActiveState);
    return result;
  } catch (error) {
    const result = renderProjectsState({ ok: false, error: error.message, workspaces: [], bindings: [] });
    renderUnboundState(lastActiveState);
    return result;
  }
}

async function refreshAfterProjectMutation(result = null) {
  lastProjectsSignature = '';
  if (result) renderProjectsState(result);
  await refreshProjects().catch(() => null);
  return result;
}

async function createProjectFromPanel() {
  if (projectCreateBusy) return { ok: false, error: 'Project creation is already running.' };
  const name = String(nodes.projectNameInput?.value || '').trim();
  const runnerMode = String(nodes.projectRuntimeSelect?.value || 'container').trim().toLowerCase();
  if (!name) {
    setProjectCreateStatus('Add a project name.', 'error');
    nodes.projectNameInput?.focus();
    return { ok: false, error: 'Project name is required.' };
  }

  setProjectCreateBusy(true);
  setProjectCreateStatus('Creating…');
  try {
    const result = await message('ITERA_NEXT_CREATE_PROJECT', { name, runnerMode });
    if (!result?.ok) throw new Error(result?.error || 'Project was not created.');
    nodes.projectCreateForm?.reset();
    setProjectCreateOpen(false);
    return refreshAfterProjectMutation(result);
  } catch (error) {
    setProjectCreateStatus(error.message || 'Project was not created.', 'error');
    throw error;
  } finally {
    setProjectCreateBusy(false);
  }
}

async function runProjectAction(action = '', options = {}) {
  const target = String(options.url || '').trim();
  const workspaceId = String(options.workspaceId || '').trim();

  if (action === 'send-prompt') {
    if (!lastSession) throw new Error('Open a bound provider conversation first.');
    if (!workspaceId) throw new Error('Project workspace id is missing.');
    const result = await message('ITERA_NEXT_SEND_PROJECT_PROMPT', {
      workspaceId,
      session: lastSession
    });
    if (!result?.ok) throw new Error(result?.error || 'Project system prompt was not queued.');
    await Promise.all([
      refreshPending().catch(() => null),
      refreshActivity().catch(() => null)
    ]);
    return result;
  }

  if (!target) throw new Error('This chat session has no usable URL.');

  if (action === 'copy-session') {
    await writeClipboardText(target);
    return { ok: true, copied: true, url: target };
  }

  if (action === 'open-session') {
    return message('ITERA_NEXT_OPEN_PROJECT_SESSION', { url: target });
  }

  throw new Error(`Unsupported Project action: ${action || '(missing)'}.`);
}

function deliveryTitle(item = {}) {
  return compactText(
    item.title ||
    item.deliveryId ||
    item.activityId ||
    'Ready report',
    90
  );
}

function deliveryDescription(item = {}) {
  return String(
    item.text ||
    item.report?.text ||
    item.message ||
    ''
  ).trim();
}

function deliveryItemHtml(item = {}, index = 0) {
  const files = Array.isArray(item.files) ? item.files : [];
  const needles = Array.isArray(item.confirmNeedles) ? item.confirmNeedles : [];

  return [
    `<article class="delivery-item" style="animation-delay:${Math.min(index, 8) * 18}ms">`,
    '<div class="delivery-topline">',
    `<div class="delivery-title" title="${escapeHtml(deliveryTitle(item))}">${escapeHtml(deliveryTitle(item))}</div>`,
    stateBadge('Ready', 'warning'),
    '</div>',
    deliveryDescription(item)
      ? `<div class="delivery-description">${richPreviewHtml(deliveryDescription(item), 1600)}</div>`
      : '',
    '<div class="state-badges">',
    item.activityId ? stateBadge(compactText(item.activityId, 36)) : '',
    files.length ? stateBadge(`${files.length} file${files.length === 1 ? '' : 's'}`, 'primary') : '',
    needles.length ? stateBadge(`${needles.length} confirmation${needles.length === 1 ? '' : 's'}`) : '',
    '</div>',
    '</article>'
  ].join('');
}

function renderPendingState(result = {}) {
  const deliveries = Array.isArray(result.deliveries) ? result.deliveries : [];
  const signature = JSON.stringify({
    ok: result.ok,
    error: result.error,
    workspaceId: result.workspaceId,
    deliveries
  });

  if (signature === lastDeliverySignature) return result;
  lastDeliverySignature = signature;

  if (result.ok === false || result.error) {
    nodes.deliveryBox.innerHTML = statePanel({
      tone: 'error',
      title: 'Could not load pending delivery',
      description: errorText(result.error) || 'The Gate request failed.',
      badges: [stateBadge('Error', 'error')]
    });
    return result;
  }

  if (!lastSession) {
    nodes.deliveryBox.innerHTML = statePanel({
      tone: 'muted',
      title: 'Waiting for a session',
      description: 'Pending reports are scoped to the active provider conversation.',
      badges: [stateBadge('No session')]
    });
    return result;
  }

  if (!deliveries.length) {
    nodes.deliveryBox.innerHTML = statePanel({
      tone: 'success',
      title: 'Outbox is empty',
      description: 'There are no reports waiting to be submitted.',
      badges: [stateBadge('Up to date', 'success')]
    });
    return result;
  }

  nodes.deliveryBox.innerHTML = deliveries
    .slice(0, 20)
    .map(deliveryItemHtml)
    .join('');

  return result;
}

async function refreshPending() {
  if (!lastSession) return renderPendingState({ ok: true, deliveries: [] });

  try {
    const result = await message('ITERA_NEXT_PENDING_DELIVERIES', { session: lastSession });
    return renderPendingState(result);
  } catch (error) {
    return renderPendingState({ ok: false, error: error.message, deliveries: [] });
  }
}

function activityDataAttributes(item = {}) {
  const activityId = String(item.id || item.activityId || '').trim();
  const commandId = String(item.commandId || '').trim();
  const deliveryId = String(item.delivery?.id || item.deliveryId || '').trim();
  return [
    activityId ? ` data-activity-id="${escapeHtml(activityId)}"` : '',
    commandId ? ` data-command-id="${escapeHtml(commandId)}"` : '',
    deliveryId ? ` data-delivery-id="${escapeHtml(deliveryId)}"` : ''
  ].join('');
}

function activityTargetFromNode(node = null) {
  const activityId = String(node?.dataset?.activityId || '').trim();
  const commandId = String(node?.dataset?.commandId || '').trim();
  const deliveryId = String(node?.dataset?.deliveryId || '').trim();
  return { activityId, commandId, deliveryId };
}

async function inspectActivityTarget(target = {}) {
  if (!lastSession) throw new Error('Open a bound chat first.');
  if (!target.activityId && !target.commandId && !target.deliveryId) {
    throw new Error('Activity record identity is missing.');
  }
  return message('ITERA_NEXT_ACTIVITY_INSPECT', {
    session: lastSession,
    activityId: target.activityId || undefined,
    commandId: target.commandId || undefined,
    deliveryId: target.deliveryId || undefined,
    hydrateFiles: target.hydrateFiles === true
  });
}

function inspectedActivityResultText(result = {}) {
  return String(
    result.activity?.report?.text ||
    result.delivery?.text ||
    result.activity?.reportText ||
    ''
  ).trim();
}

async function writeClipboardText(value = '') {
  const text = String(value || '');
  if (!text) throw new Error('This Activity record has no result text.');

  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {}

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  document.body.append(textarea);
  try {
    textarea.select();
    if (document.execCommand('copy') !== true) throw new Error('Clipboard copy failed.');
  } finally {
    textarea.remove();
  }
}

async function copyActivityResult(target = {}) {
  const inspected = await inspectActivityTarget(target);
  const text = inspectedActivityResultText(inspected);
  await writeClipboardText(text);
  return { ok: true, copied: true, chars: text.length };
}

async function sendActivityAgain(target = {}) {
  const inspected = await inspectActivityTarget(target);
  const deliveryId = String(
    inspected.delivery?.deliveryId ||
    inspected.activity?.delivery?.id ||
    target.deliveryId ||
    ''
  ).trim();
  if (!deliveryId) throw new Error('This Activity record has no delivery to send again.');

  const result = await message('ITERA_NEXT_ACTIVITY_SEND_AGAIN', {
    session: lastSession,
    deliveryId
  });
  if (!result?.ok) throw new Error(result?.error || 'Could not queue the result again.');

  await Promise.all([
    refreshActivity().catch(() => null),
    refreshPending().catch(() => null)
  ]);
  return result;
}

function closeActivityContextMenu() {
  if (!activityContextMenu) return;
  activityContextMenu.hidden = true;
  activityContextMenu.replaceChildren();
}

function ensureActivityContextMenu() {
  if (activityContextMenu) return activityContextMenu;

  activityContextMenu = document.createElement('div');
  activityContextMenu.className = 'activity-context-menu';
  activityContextMenu.hidden = true;
  document.body.append(activityContextMenu);

  document.addEventListener('pointerdown', (event) => {
    if (activityContextMenu.hidden || activityContextMenu.contains(event.target)) return;
    closeActivityContextMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeActivityContextMenu();
  });
  window.addEventListener('blur', closeActivityContextMenu);
  return activityContextMenu;
}

function activityContextAction(label, action, target = {}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'activity-context-menu-item';
  button.textContent = label;
  button.addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    button.disabled = true;
    try {
      if (action === 'details') await openActivityDetail(target);
      else if (action === 'copy-result') await copyActivityResult(target);
      else if (action === 'send-again') await sendActivityAgain(target);
      closeActivityContextMenu();
    } catch (error) {
      closeActivityContextMenu();
      log({ ok: false, error: error.message }, true);
    }
  });
  return button;
}

function showActivityContextMenu(event, itemNode) {
  const target = activityTargetFromNode(itemNode);
  if (!target.activityId && !target.commandId && !target.deliveryId) return false;

  event.preventDefault();
  event.stopPropagation();
  const menu = ensureActivityContextMenu();
  const actions = [activityContextAction('View details', 'details', target)];
  if (target.deliveryId || itemNode.dataset.activityReportReady === 'true') {
    actions.push(activityContextAction('Copy result', 'copy-result', target));
  }
  if (target.deliveryId) actions.push(activityContextAction('Send again', 'send-again', target));
  menu.replaceChildren(...actions);
  menu.hidden = false;

  const width = 170;
  const height = 8 + actions.length * 33;
  menu.style.left = `${Math.min(Math.max(8, event.clientX), Math.max(8, window.innerWidth - width - 8))}px`;
  menu.style.top = `${Math.min(Math.max(8, event.clientY), Math.max(8, window.innerHeight - height - 8))}px`;
  return true;
}

function activityDetailFieldHtml(label, value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return [
    '<div class="activity-detail-field">',
    `<dt>${escapeHtml(label)}</dt>`,
    `<dd>${escapeHtml(text)}</dd>`,
    '</div>'
  ].join('');
}

function activityDetailSectionHtml(title, content, className = '') {
  if (!content) return '';
  return [
    `<section class="card activity-detail-card${className ? ` ${escapeHtml(className)}` : ''}">`,
    `<h2 class="activity-detail-section-title">${escapeHtml(title)}</h2>`,
    `<div class="activity-detail-content">${content}</div>`,
    '</section>'
  ].join('');
}

function activityDetailFileLabel(file = {}, index = 0) {
  return String(file.fileName || file.name || file.filename || file.path || `File ${index + 1}`).trim();
}

function activityDetailFilesHtml(files = []) {
  const items = Array.isArray(files) ? files : [];
  if (!items.length) return '';

  return `<div class="activity-detail-files">${items.map((file, index) => {
    const size = Number(file.sizeBytes || file.size || 0);
    const meta = [
      file.mimeType || file.type || '',
      size > 0 ? `${size.toLocaleString()} bytes` : '',
      file.path || file.contentLocation || ''
    ].filter(Boolean).join(' · ');
    return [
      '<div class="activity-detail-file">',
      `<strong title="${escapeHtml(activityDetailFileLabel(file, index))}">${escapeHtml(activityDetailFileLabel(file, index))}</strong>`,
      meta ? `<small>${escapeHtml(meta)}</small>` : '',
      '</div>'
    ].join('');
  }).join('')}</div>`;
}

function activityDetailEventsHtml(events = []) {
  const items = (Array.isArray(events) ? events : []).slice(-50).reverse();
  if (!items.length) return '';

  return `<div class="activity-detail-files">${items.map((event) => {
    const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
    let payloadText = pretty(payload);
    if (payloadText.length > 4000) payloadText = `${payloadText.slice(0, 4000)}…`;
    return [
      '<div class="activity-detail-file">',
      `<strong>${escapeHtml(event.type || 'event')}</strong>`,
      `<small>${escapeHtml([event.at || event.createdAt || '', event.id ? `#${event.id}` : ''].filter(Boolean).join(' · '))}</small>`,
      payloadText && payloadText !== '{}'
        ? `<pre>${escapeHtml(payloadText)}</pre>`
        : '',
      '</div>'
    ].join('');
  }).join('')}</div>`;
}

function inspectedActivityCommandText(result = {}) {
  const activity = result.activity || {};
  return String(activity.rawText || activity.commandBlock || activity.command || '').trim();
}

function ensureActivityDetailView() {
  if (activityDetailView) return activityDetailView;

  activityDetailView = document.createElement('section');
  activityDetailView.className = 'detail-view activity-detail-view';
  activityDetailView.hidden = true;
  activityDetailView.setAttribute('aria-label', 'Activity details');
  activityDetailView.innerHTML = [
    '<header class="detail-header activity-detail-header">',
    '<button class="detail-back activity-detail-back" type="button" aria-label="Back to Activity" title="Back">‹</button>',
    '<div class="detail-heading activity-detail-heading">',
    '<strong data-activity-detail-title>Activity details</strong>',
    '<small data-activity-detail-subtitle>Loading server record…</small>',
    '</div>',
    '<div class="detail-actions activity-detail-header-actions">',
    '<button type="button" data-activity-detail-action="copy" hidden>Copy result</button>',
    '<button type="button" data-activity-detail-action="send-again" hidden>Send again</button>',
    '</div>',
    '</header>',
    '<div class="detail-body activity-detail-body" data-activity-detail-body></div>'
  ].join('');
  document.body.append(activityDetailView);

  activityDetailView.querySelector('.activity-detail-back')?.addEventListener('click', closeActivityDetail);
  activityDetailView.querySelector('[data-activity-detail-action="copy"]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const text = inspectedActivityResultText(activeActivityDetailResult || {});
    button.disabled = true;
    try {
      await writeClipboardText(text);
      button.textContent = 'Copied';
      setTimeout(() => {
        if (button.isConnected) button.textContent = 'Copy result';
      }, 1000);
    } catch (error) {
      log({ ok: false, error: error.message }, true);
    } finally {
      button.disabled = false;
    }
  });
  activityDetailView.querySelector('[data-activity-detail-action="send-again"]')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (!activeActivityDetailTarget) return;
    button.disabled = true;
    button.textContent = 'Sending…';
    try {
      await sendActivityAgain(activeActivityDetailTarget);
      button.textContent = 'Queued';
      await openActivityDetail(activeActivityDetailTarget, { preserveFocus: true });
    } catch (error) {
      button.textContent = 'Send again';
      log({ ok: false, error: error.message }, true);
    } finally {
      button.disabled = false;
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activityDetailView?.hidden === false) closeActivityDetail();
  });

  return activityDetailView;
}

function closeActivityDetail() {
  activityDetailRequestId += 1;
  activeActivityDetailTarget = null;
  activeActivityDetailResult = null;
  if (activityDetailView) activityDetailView.hidden = true;
  const focus = activityDetailReturnFocus;
  activityDetailReturnFocus = null;
  if (focus?.isConnected) focus.focus();
}

function renderActivityDetailResult(result = {}) {
  const view = ensureActivityDetailView();
  const body = view.querySelector('[data-activity-detail-body]');
  const titleNode = view.querySelector('[data-activity-detail-title]');
  const subtitleNode = view.querySelector('[data-activity-detail-subtitle]');
  const copyButton = view.querySelector('[data-activity-detail-action="copy"]');
  const sendAgainButton = view.querySelector('[data-activity-detail-action="send-again"]');
  const activity = result.activity || {};
  const delivery = result.delivery || {};
  const events = Array.isArray(result.events) ? result.events : [];
  const status = activityStatus(activity);
  const title = activityTitle(activity);
  const description = activityDescription(activity) || errorText(activity.error) || status.label;
  const reportText = inspectedActivityResultText(result);
  const commandText = inspectedActivityCommandText(result);
  const messageText = activityMessageText(activity);
  const files = Array.isArray(delivery.files) && delivery.files.length
    ? delivery.files
    : Array.isArray(activity.report?.files)
      ? activity.report.files
      : [];

  titleNode.textContent = title || 'Activity details';
  subtitleNode.textContent = [activityKindLabel(activity), result.workspaceId || '', status.label]
    .filter(Boolean)
    .join(' · ');
  copyButton.hidden = !reportText;
  copyButton.textContent = 'Copy result';
  sendAgainButton.hidden = !result.deliveryId;
  sendAgainButton.textContent = 'Send again';

  const fields = [
    activityDetailFieldHtml('Workspace', result.workspaceId),
    activityDetailFieldHtml('Activity', result.activityId),
    activityDetailFieldHtml('Command', result.commandId),
    activityDetailFieldHtml('Delivery', result.deliveryId),
    activityDetailFieldHtml('Status', activity.status),
    activityDetailFieldHtml('Execution', activity.executionStatus),
    activityDetailFieldHtml('Delivery status', activity.deliveryStatus),
    activityDetailFieldHtml('Created', activity.createdAt || activity.ingestedAt),
    activityDetailFieldHtml('Updated', activity.updatedAt || activity.completedAt),
    activityDetailFieldHtml('Events', result.eventCount)
  ].filter(Boolean).join('');

  body.innerHTML = [
    '<section class="card activity-detail-card">',
    '<div class="activity-detail-summary">',
    '<div class="activity-detail-summary-head">',
    `<span class="activity-kind-badge">${escapeHtml(activityKindLabel(activity))}</span>`,
    activityLifecycleHtml(activity),
    '</div>',
    `<strong class="activity-detail-summary-title">${escapeHtml(title)}</strong>`,
    `<p class="activity-detail-summary-description">${escapeHtml(description)}</p>`,
    '</div>',
    fields ? `<dl class="activity-detail-fields">${fields}</dl>` : '',
    '</section>',
    messageText ? activityDetailSectionHtml('Message', `<pre>${escapeHtml(messageText)}</pre>`) : '',
    reportText ? activityDetailSectionHtml('Result', `<pre>${escapeHtml(reportText)}</pre>`) : '',
    commandText ? activityDetailSectionHtml('Command', `<pre>${escapeHtml(commandText)}</pre>`) : '',
    files.length ? activityDetailSectionHtml(`Files · ${files.length}`, activityDetailFilesHtml(files)) : '',
    events.length
      ? activityDetailSectionHtml(
          `Audit events · ${result.eventCount || events.length}${events.length > 50 ? ' · latest 50 shown' : ''}`,
          activityDetailEventsHtml(events)
        )
      : ''
  ].filter(Boolean).join('');
}

async function openActivityDetail(target = {}, options = {}) {
  const view = ensureActivityDetailView();
  const body = view.querySelector('[data-activity-detail-body]');
  const titleNode = view.querySelector('[data-activity-detail-title]');
  const subtitleNode = view.querySelector('[data-activity-detail-subtitle]');
  const copyButton = view.querySelector('[data-activity-detail-action="copy"]');
  const sendAgainButton = view.querySelector('[data-activity-detail-action="send-again"]');
  const requestId = ++activityDetailRequestId;

  if (options.preserveFocus !== true) activityDetailReturnFocus = document.activeElement;
  activeActivityDetailTarget = { ...target };
  activeActivityDetailResult = null;
  view.hidden = false;
  titleNode.textContent = 'Activity details';
  subtitleNode.textContent = 'Loading server record…';
  copyButton.hidden = true;
  sendAgainButton.hidden = true;
  body.innerHTML = statePanel({
    tone: 'loading',
    title: 'Loading Activity details',
    description: 'Reading the exact command, result, delivery, and audit events from Gate.'
  });
  view.querySelector('.activity-detail-back')?.focus();

  try {
    const result = await inspectActivityTarget(target);
    if (requestId !== activityDetailRequestId || view.hidden) return result;
    activeActivityDetailResult = result;
    renderActivityDetailResult(result);
    return result;
  } catch (error) {
    if (requestId !== activityDetailRequestId || view.hidden) throw error;
    titleNode.textContent = 'Activity unavailable';
    subtitleNode.textContent = error.message || 'Gate inspect failed';
    body.innerHTML = statePanel({
      tone: 'error',
      title: 'Could not load Activity details',
      description: error.message || 'The Gate inspect request failed.',
      badges: [stateBadge('Error', 'error')]
    });
    throw error;
  }
}

function activityTimestamp(item = {}) {
  return item.updatedAt ||
    item.completedAt ||
    item.finishedAt ||
    item.deliveredAt ||
    item.createdAt ||
    item.ingestedAt ||
    null;
}

function activityStartedTimestamp(item = {}) {
  return item.ingestedAt ||
    item.createdAt ||
    item.startedAt ||
    item.source?.createdAt ||
    null;
}

function activityDeliveredTimestamp(item = {}) {
  return item.delivery?.confirmedAt ||
    item.delivery?.deliveredAt ||
    item.confirmedAt ||
    item.deliveredAt ||
    item.updatedAt ||
    null;
}

function activityIsAgentCommand(item = {}) {
  const sourceType = String(item.source?.type || '').trim().toLowerCase();
  if (['sidepanel-user-message', 'project-system-prompt'].includes(sourceType)) return false;

  const shape = activityCommandShape(item);
  const kind = String(shape.kind || '').trim().toLowerCase();
  return Boolean(
    kind &&
    kind !== 'delivery' &&
    String(shape.id || item.commandId || '').trim()
  );
}

function sessionSpeedChartHtml(samples = []) {
  const values = (Array.isArray(samples) ? samples : [])
    .slice(-12)
    .map((value) => Math.max(0, Number(value) || 0));
  if (!values.length) return '';

  const scale = Math.max(...values, 1);
  return [
    '<div class="session-speed-chart" aria-label="Recent command throughput">',
    ...values.map((count) => {
      const height = Math.max(6, Math.round((count / scale) * 100));
      const label = `${count} command${count === 1 ? '' : 's'} / 10 min`;
      return `<span class="session-speed-bar" style="--session-speed-height:${height}%" title="${escapeHtml(label)}"></span>`;
    }),
    '</div>'
  ].join('');
}

function sessionSpeedSnapshot(records = [], now = Date.now()) {
  const commandTimes = [];
  const inputTimes = [];

  for (const item of Array.isArray(records) ? records : []) {
    const commandAt = Date.parse(String(activityStartedTimestamp(item) || ''));
    if (activityIsAgentCommand(item) && Number.isFinite(commandAt)) commandTimes.push(commandAt);

    if (!activityDeliveryComplete(item)) continue;
    const inputAt = Date.parse(String(activityDeliveredTimestamp(item) || ''));
    if (Number.isFinite(inputAt)) inputTimes.push(inputAt);
  }

  commandTimes.sort((left, right) => left - right);
  inputTimes.sort((left, right) => left - right);

  const samples = Array.from({ length: 12 }, (_item, index) => {
    const end = now - ((11 - index) * AGENT_THROUGHPUT_SAMPLE_MS);
    const start = end - AGENT_THROUGHPUT_WINDOW_MS;
    return commandTimes.filter((timestamp) => timestamp > start && timestamp <= end).length;
  });
  const count = samples[samples.length - 1] || 0;
  const latestCommandAt = commandTimes[commandTimes.length - 1] ?? null;
  const latestInputAt = inputTimes[inputTimes.length - 1] ?? null;
  const waitingAt = latestInputAt !== null && (latestCommandAt === null || latestInputAt > latestCommandAt)
    ? latestInputAt
    : null;
  const waiting = waitingAt !== null;

  return {
    samples,
    count,
    waiting,
    slow: waiting &&
      now - waitingAt >= AGENT_THROUGHPUT_WINDOW_MS &&
      count <= SLOW_AGENT_COMMANDS_PER_WINDOW
  };
}

function renderSessionSpeed(state = {}) {
  if (!nodes.sessionSpeedBox || !nodes.sessionSlowBanner || !nodes.sessionSlowMessage) return state;

  const bound = activeStateIsBound(lastActiveState);
  const records = Array.isArray(state.activityRecords) ? state.activityRecords : [];
  const speed = sessionSpeedSnapshot(records);
  const signature = JSON.stringify({
    bound,
    error: state.error || '',
    samples: speed.samples,
    count: speed.count,
    waiting: speed.waiting,
    slow: speed.slow
  });
  if (signature === lastSessionSpeedSignature) return state;
  lastSessionSpeedSignature = signature;

  if (!bound) {
    nodes.sessionSlowBanner.hidden = true;
    nodes.sessionSpeedBox.innerHTML = statePanel({
      tone: 'muted',
      title: 'No bound session',
      description: 'Bind this chat before measuring command throughput.'
    });
    return state;
  }

  if (state.error) {
    nodes.sessionSlowBanner.hidden = true;
    nodes.sessionSpeedBox.innerHTML = statePanel({
      tone: 'error',
      title: 'Throughput unavailable',
      description: errorText(state.error) || 'Activity could not be read from Gate.'
    });
    return state;
  }

  const label = `${speed.count} command${speed.count === 1 ? '' : 's'} / 10 min`;
  const hasActivity = records.length > 0;
  const tone = speed.slow
    ? 'warning'
    : speed.waiting
      ? 'loading'
      : speed.count > 0
        ? 'success'
        : 'muted';
  const description = !hasActivity
    ? 'No agent commands have appeared in this session yet.'
    : speed.waiting
      ? 'Agent work is active. This is the rolling command count.'
      : 'Rolling command count for the current provider session.';

  nodes.sessionSpeedBox.innerHTML = [
    statePanel({ tone, title: label, description }),
    sessionSpeedChartHtml(speed.samples)
  ].join('');

  nodes.sessionSlowBanner.hidden = !speed.slow;
  if (speed.slow) {
    nodes.sessionSlowMessage.textContent = `Agent work is active, but throughput is only ${label}.`;
  }

  return state;
}

function relativeTime(value) {
  const timestamp = Date.parse(String(value || ''));
  if (!Number.isFinite(timestamp)) return '';
  const distance = timestamp - Date.now();
  const absolute = Math.abs(distance);

  if (absolute < 45_000) return 'now';
  if (absolute < 60 * 60_000) return `${Math.max(1, Math.round(absolute / 60_000))}m`;
  if (absolute < 24 * 60 * 60_000) return `${Math.max(1, Math.round(absolute / 3_600_000))}h`;
  return `${Math.max(1, Math.round(absolute / 86_400_000))}d`;
}

function activityCommandShape(item = {}) {
  const raw = String(item.rawText || item.commandBlock || item.command || '').trim();
  if (!raw) return {};
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return {};
  try {
    const parsed = JSON.parse(raw.slice(firstBrace, lastBrace + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function activityOperationId(item = {}) {
  const shape = activityCommandShape(item);
  return compactText(shape.id || item.commandId || item.requestId || item.payloadId || item.changeId || item.activityId || item.id || '', 140);
}

function activityVisualPhase(value = '') {
  const state = String(value || '').toLowerCase();
  if (['failed', 'error', 'blocked', 'exhausted'].includes(state)) return 'failed';
  if (['done', 'success', 'completed', 'complete', 'applied', 'already_applied', 'sent', 'confirmed', 'delivered'].includes(state)) return 'done';
  if (['running', 'processing', 'in_flight', 'sending', 'inserted'].includes(state)) return 'active';
  if (['queued', 'pending', 'ready', 'pending_delivery', 'pending-delivery', 'response_built', 'retry-pending', 'retry_pending'].includes(state)) return 'waiting';
  return 'idle';
}

function activityPhaseGlyph(phase = 'idle') {
  if (phase === 'done') return '✓';
  if (phase === 'failed') return '!';
  return '•';
}

function activityPhaseContent(phase = 'idle') {
  if (phase === 'active' || phase === 'waiting') {
    return '<span class="activity-phase-spinner" aria-hidden="true"></span>';
  }
  return activityPhaseGlyph(phase);
}

function activityLifecycleHtml(item = {}) {
  const execution = activityVisualPhase(item.executionStatus);
  const report = activityVisualPhase(item.deliveryStatus);
  return [
    `<div class="activity-lifecycle" aria-label="Task ${escapeHtml(execution)}; report ${escapeHtml(report)}">`,
    `<span class="activity-phase is-${escapeHtml(execution)}" title="Task: ${escapeHtml(execution)}">${activityPhaseContent(execution)}</span>`,
    `<span class="activity-phase-link is-${escapeHtml(execution)}" aria-hidden="true"></span>`,
    `<span class="activity-phase is-${escapeHtml(report)}" title="Report: ${escapeHtml(report)}">${activityPhaseContent(report)}</span>`,
    '</div>'
  ].join('');
}

function activityStatus(item = {}) {
  const threadStatus = String(item.threadStatus || '').toLowerCase();
  if (item.activityType === 'thread-message' && item.unread === true && threadStatus === 'answered') {
    return { key: 'ready', label: 'New reply', tone: 'primary' };
  }
  if (item.activityType === 'thread-message' && threadStatus === 'read') {
    return { key: 'success', label: 'Read', tone: 'success' };
  }
  const execution = String(item.executionStatus || '').toLowerCase();
  const delivery = String(item.deliveryStatus || '').toLowerCase();
  const status = String(item.status || '').toLowerCase();

  if (delivery === 'blocked') {
    return { key: 'failed', label: 'Upload blocked', tone: 'error' };
  }
  if (item.error || execution === 'failed' || status === 'failed' || status === 'error') {
    return { key: 'failed', label: 'Needs attention', tone: 'error' };
  }
  if (execution === 'running' || status === 'running' || delivery === 'sending') {
    return { key: 'running', label: 'Working', tone: 'primary' };
  }
  if (execution === 'queued' || status === 'queued') {
    return { key: 'queued', label: 'Queued', tone: 'warning' };
  }
  if (['pending', 'ready', 'pending_delivery', 'pending-delivery'].includes(delivery)) {
    return { key: 'ready', label: 'Waiting to send', tone: 'warning' };
  }
  if (['confirmed', 'delivered', 'sent'].includes(delivery) || ['done', 'success', 'completed', 'complete'].includes(execution)) {
    return { key: 'success', label: 'Done', tone: 'success' };
  }
  return { key: 'neutral', label: 'Pending', tone: '' };
}

function activityKindLabel(item = {}) {
  const shape = activityCommandShape(item);
  const sourceType = String(item.source?.type || '').toLowerCase();
  if (item.activityType === 'project-idle-reminder' || sourceType === 'gate-idle-reminder') return 'Project reminder';
  if (sourceType === 'thread-message') return 'Thread';
  if (sourceType === 'sidepanel-user-message') return 'Message';

  const labels = {
    terminal: 'Check',
    context: 'Context',
    snapshot: 'Snapshot',
    edit: 'Edit',
    update: 'Update',
    task: 'Task',
    tasks: 'Task',
    delivery: 'Message',
    smoke: 'System',
    noop: 'System'
  };
  return labels[String(shape.kind || '').toLowerCase()] || 'Work';
}

function cleanUserNoteText(value = '') {
  const text = String(value || '').trim();
  if (!text) return '';

  const start = 'ITERA_USER_NOTE_V1';
  const end = 'END_ITERA_USER_NOTE';
  const startIndex = text.indexOf(start);
  if (startIndex < 0) return text;

  let body = text.slice(startIndex + start.length);
  const endIndex = body.indexOf(end);
  if (endIndex >= 0) body = body.slice(0, endIndex);

  const lines = body.replace(/^\s+/, '').split(/\r?\n/);
  if (/^id\s*:/i.test(String(lines[0] || '').trim())) lines.shift();
  return lines.join('\n').trim();
}

function activityMessageText(item = {}) {
  const shape = activityCommandShape(item);
  const payload = shape.payload && typeof shape.payload === 'object' ? shape.payload : {};
  const report = payload.report && typeof payload.report === 'object' ? payload.report : {};
  const source = item.source && typeof item.source === 'object' ? item.source : {};
  const raw =
    payload.text ||
    report.text ||
    source.text ||
    source.message ||
    source.body ||
    item.text ||
    '';
  return cleanUserNoteText(raw);
}

function activityTitle(item = {}) {
  const shape = activityCommandShape(item);
  const payload = shape.payload && typeof shape.payload === 'object' ? shape.payload : {};
  const kind = String(shape.kind || '').toLowerCase();

  if (activityKindLabel(item) === 'Project reminder') return 'Project reminder';
  if (activityKindLabel(item) === 'Thread') {
    return compactText(item.title || 'Thread conversation', 120);
  }
  if (activityKindLabel(item) === 'Message') {
    return compactText(activityMessageText(item), 120) || 'Message to agent';
  }

  const summary = compactText(payload.summary || shape.summary || item.summary || '', 100);
  if (summary) return summary;
  if (kind === 'terminal') return 'Project check';
  if (kind === 'context' || kind === 'snapshot') return 'Loading project context';
  if (kind === 'edit' || kind === 'update') return 'Updating project files';
  if (kind === 'task' || kind === 'tasks') return 'Updating tasks';
  return 'Project activity';
}

function activityDescription(item = {}) {
  if (item.delivery?.error) return errorText(item.delivery.error);
  if (item.error) return errorText(item.error);
  if (activityKindLabel(item) === 'Thread') {
    if (item.unread === true) return 'Agent reply is ready.';
    if (item.threadStatus === 'read') return 'Reply opened.';
    return item.deliveryStatus === 'pending' ? 'Queued for the agent.' : 'Waiting for the addressed reply.';
  }
  if (activityKindLabel(item) === 'Message') return '';

  const shape = activityCommandShape(item);
  const payload = shape.payload && typeof shape.payload === 'object' ? shape.payload : {};
  const paths = [payload.path, ...(Array.isArray(payload.paths) ? payload.paths : [])]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  if (!paths.length) return '';
  if (paths.length === 1) return compactText(paths[0], 120);
  return compactText(`${paths[0]} · +${paths.length - 1}`, 120);
}

function activityBadges() {
  return '';
}

function activityDeliveryComplete(item = {}) {
  const phase = activityVisualPhase(item.deliveryStatus);
  return phase === 'done';
}

function activityDetailText(item = {}) {
  if (activityKindLabel(item) === 'Message') return activityMessageText(item);

  const shape = activityCommandShape(item);
  const payload = shape.payload && typeof shape.payload === 'object' ? shape.payload : {};
  const report = payload.report && typeof payload.report === 'object' ? payload.report : {};
  const itemReport = item.report && typeof item.report === 'object' ? item.report : {};
  const candidates = [
    item.delivery?.error,
    item.error && (item.error.message || item.error),
    report.text,
    payload.text,
    itemReport.text,
    item.rawText,
    item.commandBlock,
    item.command
  ];

  const value = candidates.find((candidate) => String(candidate || '').trim());
  return String(value || '').trim().slice(0, 8000);
}

function activityReportText(item = {}) {
  const shape = activityCommandShape(item);
  const payload = shape.payload && typeof shape.payload === 'object' ? shape.payload : {};
  const payloadReport = payload.report && typeof payload.report === 'object' ? payload.report : {};
  const itemReport = item.report && typeof item.report === 'object' ? item.report : {};
  return String(
    itemReport.text ||
    item.reportText ||
    payloadReport.text ||
    item.delivery?.text ||
    ''
  ).trim().slice(0, 8000);
}

function activityReportFiles(item = {}) {
  const deliveryFiles = Array.isArray(item.delivery?.files) ? item.delivery.files : [];
  const reportFiles = Array.isArray(item.report?.files) ? item.report.files : [];
  return (deliveryFiles.length ? deliveryFiles : reportFiles)
    .filter((file) => file && typeof file === 'object' && !Array.isArray(file));
}

function activityReportTarget(item = {}) {
  return {
    activityId: String(item.id || item.activityId || '').trim(),
    commandId: String(item.commandId || '').trim(),
    deliveryId: String(item.delivery?.id || item.deliveryId || '').trim()
  };
}

function activityReportDragKey(item = {}) {
  const target = activityReportTarget(item);
  return [target.activityId, target.commandId, target.deliveryId].filter(Boolean).join('|');
}

function activityHydratedFile(spec = {}, index = 0) {
  const encoded = String(spec.contentBase64 || '').trim();
  const hasText = Object.prototype.hasOwnProperty.call(spec, 'content');
  if (!encoded && !hasText) return null;

  const body = encoded
    ? artifactBytesFromBase64(encoded)
    : String(spec.content ?? '');
  const rawName = String(
    spec.fileName || spec.name || spec.filename || spec.path || `activity-file-${index + 1}`
  ).trim();
  const fileName = rawName.replace(/\\/g, '/').split('/').pop() || `activity-file-${index + 1}`;
  return new File([body], fileName, {
    type: spec.mimeType || spec.type || 'application/octet-stream'
  });
}

function activityReportDragState(item = {}) {
  const key = activityReportDragKey(item);
  const expected = activityReportFiles(item).length;
  const cached = key ? activityReportDragCache.get(key) : null;
  return {
    key,
    expected,
    files: Array.isArray(cached?.files) ? cached.files : [],
    specs: Array.isArray(cached?.specs) ? cached.specs : [],
    error: String(cached?.error || ''),
    ready: expected === 0 || Boolean(cached && !cached.error)
  };
}

function activityReportRenderSignature(item = {}) {
  const drag = activityReportDragState(item);
  return JSON.stringify({
    item,
    drag: {
      expected: drag.expected,
      ready: drag.ready,
      error: drag.error,
      files: drag.files.map((file) => ({
        name: file.name,
        size: file.size,
        type: file.type,
        lastModified: file.lastModified
      }))
    }
  });
}

function activityHandoffRecords(records = []) {
  const source = Array.isArray(records) ? records : [];
  const latestUserMessageAt = source
    .filter((item) => activityKindLabel(item) === 'Message')
    .reduce((latest, item) => Math.max(
      latest,
      Date.parse(String(activityTimestamp(item) || '')) || 0
    ), 0);
  const reports = source
    .filter((item) => activityReportReady(item) && activityReportText(item) && !activityDeliveryComplete(item))
    .sort((left, right) => (
      (Date.parse(String(activityTimestamp(left) || '')) || 0) -
      (Date.parse(String(activityTimestamp(right) || '')) || 0)
    ));
  const activeReports = latestUserMessageAt
    ? reports.filter((item) => (
      (Date.parse(String(activityTimestamp(item) || '')) || 0) >= latestUserMessageAt
    ))
    : reports;
  return activeReports.slice(-8);
}

function activityHandoffBundle(records = []) {
  const reports = activityHandoffRecords(records);
  const text = reports.map(activityReportText).filter(Boolean).join('\n\n');
  const seen = new Set();
  const fileEntries = [];
  for (const item of reports) {
    const key = activityReportDragKey(item);
    const drag = activityReportDragState(item);
    drag.files.forEach((file, index) => {
      const spec = drag.specs[index];
      if (!spec) return;
      const fingerprint = [file.name, file.size, file.type, file.lastModified].join('|');
      if (seen.has(fingerprint)) return;
      seen.add(fingerprint);
      fileEntries.push({ id: `${key}:${index}`, file, spec });
    });
  }
  const selectedFileEntries = fileEntries
    .filter((entry) => !activityHandoffExcludedFiles.has(entry.id));
  const files = selectedFileEntries.map((entry) => entry.file);
  return { reports, text, fileEntries, selectedFileEntries, files };
}

function renderActivityHandoffTray(records = []) {
  if (!nodes.activityHandoffTray) return;
  const bundle = activityHandoffBundle(records);
  const availableFileIds = new Set(bundle.fileEntries.map((entry) => entry.id));
  for (const id of [...activityHandoffExcludedFiles]) {
    if (!availableFileIds.has(id)) activityHandoffExcludedFiles.delete(id);
  }
  const hasReports = bundle.reports.length > 0;
  nodes.activityHandoffTray.hidden = false;
  nodes.activityHandoffMeta.textContent = hasReports
    ? `${bundle.reports.length} pending response${bundle.reports.length === 1 ? '' : 's'} · ${bundle.files.length} of ${bundle.fileEntries.length} files selected`
    : 'No pending responses';
  nodes.activityHandoffTargets.hidden = false;
  nodes.activityHandoffItems.hidden = bundle.fileEntries.length === 0;
  const attachState = activityHandoffAttachState;
  const attachBusy = attachState?.status === 'attaching';
  const attachTitle = attachBusy
    ? 'Attaching…'
    : attachState?.status === 'attached'
      ? 'Attached'
      : attachState?.status === 'failed'
        ? 'Attach failed'
        : 'Attach selected files';
  const attachDetail = attachState?.status === 'failed'
    ? errorText(attachState.error) || 'Unknown error'
    : attachState
      ? `${attachState.fileCount || bundle.files.length} files`
      : `${bundle.files.length} selected files`;
  nodes.activityHandoffTargets.innerHTML = [
    ...(hasReports ? [
      `<div class="activity-handoff-target" draggable="${bundle.text ? 'true' : 'false'}" data-activity-handoff-drag="text"><strong>Combined text</strong><small>${bundle.reports.length} responses</small></div>`
    ] : []),
    `<button type="button" class="activity-handoff-target" data-activity-handoff-action="attach-files"${bundle.files.length && !attachBusy ? '' : ' disabled'}><strong>${escapeHtml(attachTitle)}</strong><small>${escapeHtml(attachDetail)}</small></button>`
  ].join('');
  nodes.activityHandoffItems.innerHTML = bundle.fileEntries.map((entry) => {
    const excluded = activityHandoffExcludedFiles.has(entry.id);
    return `<button type="button" class="activity-handoff-file${excluded ? ' is-excluded' : ''}" data-handoff-file-id="${escapeHtml(entry.id)}" title="${excluded ? 'Click to include' : 'Click to exclude'}">${escapeHtml(entry.file.name)}</button>`;
  }).join('');
}

function activityReportDragAttributes(item = {}) {
  if (!activityReportReady(item)) return '';
  const text = activityReportText(item);
  const drag = activityReportDragState(item);
  const preparing = drag.expected > 0 && !drag.ready && !drag.error;
  const draggable = Boolean(text) && !preparing;
  return [
    ` draggable="${draggable ? 'true' : 'false'}"`,
    ' data-activity-report-drag',
    ' data-activity-report-drag-mode="all"',
    ` data-activity-report-text="${escapeHtml(text)}"`,
    ` data-activity-report-drag-key="${escapeHtml(drag.key)}"`,
    preparing ? ' data-activity-report-preparing="true"' : ''
  ].join('');
}

function hydrateActivityReportDragFiles(records = []) {
  if (!lastSession) return;
  const requestEpoch = sessionEpoch;
  const requestSessionKey = userMessageDraftKey(lastSession);
  const activeKeys = new Set();
  const requestIsCurrent = () => (
    requestEpoch === sessionEpoch &&
    requestSessionKey === userMessageDraftKey(lastSession)
  );

  for (const item of Array.isArray(records) ? records : []) {
    const expectedFiles = activityReportFiles(item);
    const key = activityReportDragKey(item);
    if (!key || !expectedFiles.length || !activityReportReady(item)) continue;
    activeKeys.add(key);
    if (activityReportDragCache.has(key) || activityReportDragRequests.has(key)) continue;

    const request = inspectActivityTarget({
      ...activityReportTarget(item),
      hydrateFiles: true
    })
      .then((result) => {
        if (!requestIsCurrent()) return;
        const specs = (Array.isArray(result.delivery?.files) ? result.delivery.files : [])
          .filter((spec) => spec && typeof spec === 'object' && !Array.isArray(spec));
        const files = specs.map(activityHydratedFile).filter(Boolean);
        if (files.length !== expectedFiles.length || specs.length !== expectedFiles.length) {
          throw new Error(`Gate returned ${files.length} of ${expectedFiles.length} Activity files.`);
        }
        activityReportDragCache.set(key, { files, specs, error: '' });
      })
      .catch((error) => {
        if (!requestIsCurrent()) return;
        activityReportDragCache.set(key, {
          files: [],
          error: error.message || 'Activity files could not be prepared.'
        });
      })
      .finally(() => {
        activityReportDragRequests.delete(key);
        if (!requestIsCurrent()) return;
        lastActivitySignature = '';
        renderActivityState(lastActivityResult);
      });
    activityReportDragRequests.set(key, request);
  }

  for (const key of activityReportDragCache.keys()) {
    if (!activeKeys.has(key)) activityReportDragCache.delete(key);
  }
}

function activityReportReady(item = {}) {
  const delivery = String(item.deliveryStatus || '').trim().toLowerCase();
  return Boolean(
    activityReportText(item) ||
    item.deliveryId ||
    item.delivery?.id ||
    ['pending', 'ready', 'pending_delivery', 'pending-delivery', 'blocked', 'confirmed', 'delivered', 'sent'].includes(delivery)
  );
}

function activityReportBarHtml(item = {}) {
  if (!activityReportReady(item)) return '';
  const text = activityReportText(item);
  const complete = activityDeliveryComplete(item);
  const drag = activityReportDragState(item);
  const preparing = drag.expected > 0 && !drag.ready && !drag.error;
  const draggable = Boolean(text) && !preparing;
  const helper = preparing
    ? `Preparing ${drag.expected} file${drag.expected === 1 ? '' : 's'}…`
    : drag.error
      ? text ? 'Drag text · files unavailable' : 'Files unavailable'
      : drag.files.length
        ? `Drag text · ${drag.files.length} file${drag.files.length === 1 ? '' : 's'} available`
        : text
          ? 'Drag or copy'
          : 'Copy from Activity details';
  return [
    `<div class="activity-report-ready${complete ? ' is-delivered' : ''}${preparing ? ' is-preparing' : ''}${drag.files.length ? ' has-files' : ''}" draggable="${draggable ? 'true' : 'false'}" data-activity-report-drag data-activity-report-text="${escapeHtml(text)}" data-activity-report-drag-key="${escapeHtml(drag.key)}">`,
    '<div class="activity-report-ready-copy">',
    `<strong>${complete ? 'Report delivered' : 'Report ready'}</strong>`,
    `<small>${escapeHtml(helper)}</small>`,
    '</div>',
    '<button class="activity-report-copy" type="button" data-activity-action="copy-result" aria-label="Copy report" title="Copy report">',
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2"></rect><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"></path></svg>',
    '</button>',
    '</div>'
  ].join('');
}

function activityThreadId(item = {}) {
  return String(item.openTarget?.threadId || item.source?.threadId || '').trim();
}

function activityThreadMessageId(item = {}) {
  return String(item.openTarget?.messageId || item.source?.threadMessageId || '').trim();
}

function hydrateActivityThreadDetails(records = []) {
  if (!lastSession) return;
  const requestEpoch = sessionEpoch;
  const requestSessionKey = userMessageDraftKey(lastSession);
  const requestSession = lastSession;
  const versions = new Map();

  for (const item of Array.isArray(records) ? records : []) {
    if (activityKindLabel(item) !== 'Thread') continue;
    const threadId = activityThreadId(item);
    if (!threadId) continue;
    const version = Math.max(
      Number(item.updatedAtMs || item.createdAtMs || 0) || 0,
      Date.parse(String(item.updatedAt || item.createdAt || '')) || 0,
      versions.get(threadId) || 0
    );
    versions.set(threadId, version);
  }

  const requestIsCurrent = () => (
    requestEpoch === sessionEpoch &&
    requestSessionKey === userMessageDraftKey(lastSession)
  );

  for (const [threadId, version] of versions) {
    if (activityThreadDetails.get(threadId)?.version === version) continue;
    if (activityThreadDetailRequests.get(threadId) === version) continue;
    activityThreadDetailRequests.set(threadId, version);

    message('ITERA_NEXT_THREAD', { session: requestSession, threadId })
      .then((detail) => {
        if (!requestIsCurrent()) return;
        activityThreadDetails.set(threadId, { version, detail, error: '' });
      })
      .catch((error) => {
        if (!requestIsCurrent()) return;
        activityThreadDetails.set(threadId, { version, detail: null, error: error.message || 'Thread unavailable.' });
      })
      .finally(() => {
        if (!requestIsCurrent()) return;
        if (activityThreadDetailRequests.get(threadId) === version) {
          activityThreadDetailRequests.delete(threadId);
        }
        lastActivitySignature = '';
        renderActivityState(lastActivityResult);
      });
  }
}

function activityThreadPair(item = {}) {
  const detail = item.activityThreadDetail && typeof item.activityThreadDetail === 'object'
    ? item.activityThreadDetail
    : null;
  const messages = Array.isArray(detail?.messages) ? detail.messages : [];
  const messageId = activityThreadMessageId(item);
  const user = messages.find((message) => (
    String(message?.id || '') === messageId && String(message?.role || '') === 'user'
  )) || null;
  const agent = messages.find((message) => (
    String(message?.role || '') === 'agent' && String(message?.parentMessageId || '') === messageId
  )) || null;
  return { user, agent };
}

function activityThreadTurnHtml(message = null, role = 'user') {
  if (!message) return '';
  const files = threadMessageAttachments(message);
  const fullText = String(message.text || '').trim();
  const previewText = compactText(fullText, 180);
  return [
    `<div class="activity-thread-turn is-${role}">`,
    `<span class="activity-thread-role">${role === 'agent' ? 'Agent' : 'You'}</span>`,
    previewText ? `<div class="activity-thread-text" title="${escapeHtml(fullText)}">${projectSkillTextHtml(previewText)}</div>` : '',
    files.length
      ? `<div class="activity-thread-files">${files.map((file) => `<span>${escapeHtml(file.fileName || file.name || 'Attachment')}</span>`).join('')}</div>`
      : '',
    `<time>${escapeHtml(relativeTime(message.createdAt || message.updatedAt))}</time>`,
    '</div>'
  ].join('');
}

function activityThreadReplyToggleHtml(item = {}, threadId = '', pair = {}) {
  const status = String(item.threadStatus || '').toLowerCase();
  if (item.activityThreadLatest !== true || !pair.agent || !['answered', 'read'].includes(status)) return '';
  const open = activityThreadReplyOpen.has(threadId);
  return [
    `<button class="activity-thread-reply-toggle" type="button" data-activity-thread-reply-toggle data-thread-id="${escapeHtml(threadId)}" aria-expanded="${open ? 'true' : 'false'}" aria-label="${open ? 'Close reply' : 'Reply to agent'}" title="${open ? 'Close reply' : 'Reply'}">`,
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 17-5-5 5-5"></path><path d="M20 18v-2a4 4 0 0 0-4-4H4"></path></svg>',
    '</button>'
  ].join('');
}

function activityThreadComposerHtml(item = {}, threadId = '', pair = {}) {
  if (item.activityThreadLatest !== true) return '';
  const status = String(item.threadStatus || '').toLowerCase();
  if (!pair.agent || !['answered', 'read'].includes(status)) {
    return '<div class="activity-thread-inline-state">Waiting for the agent reply…</div>';
  }
  if (!activityThreadReplyOpen.has(threadId)) return '';

  return [
    `<form class="activity-thread-reply-composer chat-composer" data-activity-thread-reply-form data-thread-id="${escapeHtml(threadId)}">`,
    '<div class="project-skill-field">',
    '<textarea rows="1" placeholder="Reply…" aria-label="Continue this Thread" data-activity-thread-reply-input></textarea>',
    '<div class="project-skill-picker" data-skill-picker data-skill-target="[data-activity-thread-reply-input]" hidden></div>',
    '</div>',
    '<button class="chat-composer-tool chat-send-button" type="submit" aria-label="Send Thread reply" title="Send" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17V7"></path><path d="m8.5 10.5 3.5-3.5 3.5 3.5"></path></svg></button>',
    '<span class="chat-composer-status" data-activity-thread-reply-status></span>',
    '</form>'
  ].join('');
}

function syncActivityThreadComposer(form = null) {
  const input = form?.querySelector?.('[data-activity-thread-reply-input]');
  const button = form?.querySelector?.('button[type="submit"]');
  const sendable = Boolean(String(input?.value || '').trim()) && !threadMutationBusy;
  form?.classList.toggle('is-sendable', sendable);
  if (button) button.disabled = !sendable;
}

async function restoreActivityThreadDrafts() {
  const forms = [...(nodes.activityBox?.querySelectorAll('[data-activity-thread-reply-form]') || [])];
  await Promise.all(forms.map(async (form) => {
    const input = form.querySelector('[data-activity-thread-reply-input]');
    const threadId = String(form.dataset.threadId || '').trim();
    if (!input || !threadId || input.dataset.draftRestored === 'true') return;
    input.dataset.draftRestored = 'true';
    const draft = await threadDraftValue(threadId);
    if (!input.isConnected || input.value) return;
    input.value = draft;
    autosizeComposerInput(input, 28, 120);
    syncActivityThreadComposer(form);
  }));
}

async function sendActivityThreadReply(form = null) {
  if (threadMutationBusy) throw new Error('Another Thread change is still being saved.');
  const threadId = String(form?.dataset?.threadId || '').trim();
  const input = form?.querySelector?.('[data-activity-thread-reply-input]');
  const status = form?.querySelector?.('[data-activity-thread-reply-status]');
  const text = String(input?.value || '').trim();
  if (!threadId) throw new Error('Thread identity is missing.');
  if (!text) {
    input?.focus();
    return { ok: false, error: 'Thread message is empty.' };
  }

  threadMutationBusy = true;
  form.classList.add('is-sending');
  [...form.elements].forEach((control) => { control.disabled = true; });
  if (status) status.textContent = 'Sending…';
  let result;

  try {
    result = await message('ITERA_NEXT_MUTATE_THREAD', {
      session: lastSession,
      mutation: { action: 'append', threadId, text, files: [] }
    });
    if (!result?.ok) throw new Error(result?.error || 'Thread message was not sent.');
    input.value = '';
    autosizeComposerInput(input, 28, 120);
    await clearThreadDraft(threadId);
    activityThreadReplyOpen.delete(threadId);
    if (status) status.textContent = '';
  } catch (error) {
    if (status) status.textContent = error.message || 'Thread message was not sent.';
    throw error;
  } finally {
    threadMutationBusy = false;
    form.classList.remove('is-sending');
    [...form.elements].forEach((control) => { control.disabled = false; });
    syncActivityThreadComposer(form);
  }

  lastThreadsSignature = '';
  lastActivitySignature = '';
  await Promise.all([
    refreshThreads().catch(() => null),
    refreshActivity().catch(() => null)
  ]);
  return result;
}

function activityItemHtml(item = {}, index = 0) {
  const status = activityStatus(item);
  const description = activityDescription(item);
  const operationId = activityOperationId(item);
  const kindLabel = activityKindLabel(item);
  const title = activityTitle(item);
  const timestamp = activityTimestamp(item);
  const time = relativeTime(timestamp);
  const detailText = activityDetailText(item);
  const reportReady = activityReportReady(item);
  const reportBar = activityReportBarHtml(item);
  const threadReplyId = String(item.openTarget?.replyMessageId || item.source?.replyMessageId || '').trim();
  const threadId = String(item.openTarget?.threadId || item.source?.threadId || '').trim();

  if (kindLabel === 'Thread') {
    const pair = activityThreadPair(item);
    const loading = !item.activityThreadDetail;
    const openThreadButton = `<button class="activity-thread-open" type="button" data-activity-action="open-thread" data-thread-id="${escapeHtml(threadId)}" data-thread-reply-id="${escapeHtml(threadReplyId)}" aria-label="Open full Thread" title="Open full Thread">↗</button>`;
    return [
      `<article class="activity-item is-thread-message is-${escapeHtml(status.key)}"${activityDataAttributes(item)}>`,
      '<div class="activity-thread-chat">',
      pair.user ? activityThreadTurnHtml(pair.user, 'user') : `<div class="activity-thread-inline-state">${loading ? 'Loading conversation…' : 'Message unavailable.'}</div>`,
      pair.agent
        ? `<div class="activity-thread-agent-row">${activityThreadTurnHtml(pair.agent, 'agent')}${activityThreadReplyToggleHtml(item, threadId, pair)}${openThreadButton}</div>`
        : `<div class="activity-thread-actions-only">${openThreadButton}</div>`,
      '</div>',
      activityThreadComposerHtml(item, threadId, pair),
      '</article>'
    ].join('');
  }

  if (kindLabel === 'Message') {
    const fullText = activityMessageText(item);
    const preview = compactText(fullText, 120) || 'Message';
    const delivered = activityDeliveryComplete(item);

    return [
      `<details class="activity-item is-user-message is-${escapeHtml(status.key)}"${activityDataAttributes(item)}>`,
      '<summary class="activity-message-summary">',
      '<div class="activity-message-bubble">',
      `<div class="activity-message-text">${projectSkillTextHtml(preview)}</div>`,
      '<div class="activity-message-footer">',
      time ? `<time class="activity-message-time">${escapeHtml(time)}</time>` : '',
      delivered ? '<span class="activity-delivery-check" title="Delivered" aria-label="Delivered">✓</span>' : '',
      '</div>',
      '</div>',
      '</summary>',
      fullText ? `<div class="activity-details is-message">${projectSkillTextHtml(fullText)}</div>` : '',
      '</details>'
    ].join('');
  }

  return [
    `<details class="activity-item is-${escapeHtml(status.key)}"${activityDataAttributes(item)} data-activity-report-ready="${reportReady ? 'true' : 'false'}"${activityReportDragAttributes(item)}>`,
    '<summary class="activity-summary">',
    '<div class="activity-main">',
    '<div class="activity-card-head">',
    '<div class="activity-identity">',
    `<span class="activity-kind-badge">${escapeHtml(kindLabel)}</span>`,
    operationId ? `<span class="activity-operation-id" title="${escapeHtml(operationId)}">${escapeHtml(operationId)}</span>` : '',
    '</div>',
    '<div class="activity-status-cluster">',
    activityLifecycleHtml(item),
    time ? `<time class="activity-time">${escapeHtml(time)}</time>` : '',
    '</div>',
    '</div>',
    `<div class="activity-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>`,
    description ? `<div class="activity-description">${escapeHtml(description)}</div>` : '',
    '</div>',
    '</summary>',
    '<div class="activity-details">',
    reportBar,
    `<div class="activity-details-meta"><span>${escapeHtml(status.label)}</span><span class="activity-details-actions">${kindLabel === 'Thread' && threadId ? `<button type="button" data-activity-action="open-thread" data-thread-id="${escapeHtml(threadId)}" data-thread-reply-id="${escapeHtml(threadReplyId)}">${threadReplyId ? 'Open reply' : 'Open Thread'}</button>` : ''}${reportReady && kindLabel !== 'Thread' ? '<button type="button" data-activity-action="copy-result">Copy result</button>' : ''}${timestamp ? `<time>${escapeHtml(String(timestamp))}</time>` : ''}</span></div>`,
    operationId ? `<div class="activity-details-id">${escapeHtml(operationId)}</div>` : '',
    detailText ? `<pre>${escapeHtml(detailText)}</pre>` : `<div class="activity-details-copy">${escapeHtml(title)}</div>`,
    '</div>',
    '</details>'
  ].join('');
}

function activityDomKey(item = {}, index = 0) {
  return String(
    item.id ||
    item.activityId ||
    item.commandId ||
    item.delivery?.id ||
    item.deliveryId ||
    `activity-index-${index}`
  ).trim();
}

function activityNodeFromHtml(html = '') {
  const template = document.createElement('template');
  template.innerHTML = String(html || '').trim();
  return template.content.firstElementChild;
}

function syncActivityNode(current, next) {
  if (!current || !next) return current;

  if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) {
    const replacement = next.cloneNode(true);
    current.replaceWith(replacement);
    return replacement;
  }

  if (current.nodeType === Node.TEXT_NODE) {
    if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue;
    return current;
  }

  const keepOpen = current.tagName === 'DETAILS' && current.open;
  for (const attribute of [...current.attributes]) {
    if (attribute.name === 'open' && keepOpen) continue;
    if (!next.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
  }
  for (const attribute of [...next.attributes]) {
    if (current.getAttribute(attribute.name) !== attribute.value) {
      current.setAttribute(attribute.name, attribute.value);
    }
  }
  if (keepOpen) current.open = true;

  let index = 0;
  while (index < current.childNodes.length || index < next.childNodes.length) {
    const currentChild = current.childNodes[index];
    const nextChild = next.childNodes[index];

    if (!nextChild) {
      currentChild.remove();
      continue;
    }
    if (!currentChild) {
      current.append(nextChild.cloneNode(true));
      index += 1;
      continue;
    }

    syncActivityNode(currentChild, nextChild);
    index += 1;
  }

  return current;
}

function patchActivityRecords(records = [], state = {}) {
  if (!nodes.activityBox || !nodes.activityPagination) return;

  const pagination = nodes.activityPagination;
  if (!records.length) {
    nodes.activityBox.querySelectorAll('.activity-item').forEach((item) => item.remove());
    activityRecordSignatures.clear();

    const nextEmpty = activityNodeFromHtml(activityEmptyHtml(state));
    nextEmpty.dataset.activityEmptyState = 'true';
    const currentEmpty = nodes.activityBox.querySelector('[data-activity-empty-state]');
    if (currentEmpty) syncActivityNode(currentEmpty, nextEmpty);
    else nodes.activityBox.insertBefore(nextEmpty, pagination);

    for (const child of [...nodes.activityBox.children]) {
      if (child !== pagination && !child.hasAttribute('data-activity-empty-state')) child.remove();
    }
    if (nodes.activityBox.lastElementChild !== pagination) nodes.activityBox.append(pagination);
    return;
  }

  nodes.activityBox.querySelector('[data-activity-empty-state]')?.remove();
  const existingByKey = new Map(
    [...nodes.activityBox.querySelectorAll('.activity-item[data-activity-key]')]
      .map((element) => [element.dataset.activityKey, element])
  );
  const desiredKeys = new Set();
  const desiredNodes = records.map((item, index) => {
    const key = activityDomKey(item, index);
    const signature = activityReportRenderSignature(item);
    let current = existingByKey.get(key);
    desiredKeys.add(key);

    if (!current) {
      current = activityNodeFromHtml(activityItemHtml(item, index));
      current.dataset.activityKey = key;
      activityRecordSignatures.set(key, signature);
      return current;
    }

    if (activityRecordSignatures.get(key) !== signature) {
      const next = activityNodeFromHtml(activityItemHtml(item, index));
      next.dataset.activityKey = key;
      current = syncActivityNode(current, next);
      activityRecordSignatures.set(key, signature);
    }
    return current;
  });

  for (const [key, element] of existingByKey) {
    if (desiredKeys.has(key)) continue;
    element.remove();
    activityRecordSignatures.delete(key);
  }

  desiredNodes.forEach((element, index) => {
    const activityChildren = [...nodes.activityBox.children]
      .filter((child) => child !== pagination);
    const currentAtIndex = activityChildren[index];
    if (currentAtIndex !== element) {
      nodes.activityBox.insertBefore(element, currentAtIndex || pagination);
    }
  });

  if (nodes.activityBox.lastElementChild !== pagination) nodes.activityBox.append(pagination);
}

function setActivityConnection(state = {}) {
  const status = String(state.status || '').toLowerCase();
  let className = 'connection-pill';
  let label = 'Disconnected';

  if (state.connected === true || status === 'connected') {
    className += ' is-connected';
    label = 'Live';
  } else if (status === 'connecting' || status === 'loading' || status === 'idle') {
    className += ' is-loading';
    label = 'Connecting';
  } else if (state.error || status === 'error') {
    className += ' is-error';
    label = 'Error';
  } else {
    className += ' is-disconnected';
  }

  if (nodes.activityConnection.className !== className) {
    nodes.activityConnection.className = className;
  }
  const labelNode = nodes.activityConnection.lastElementChild;
  if (labelNode && labelNode.textContent !== label) labelNode.textContent = label;
}

function renderActivityPagination(state = {}, loadedCount = 0) {
  if (!nodes.activityPagination || !nodes.activityLoadMoreButton || !nodes.activityLoadMoreStatus) return;

  const total = Number(state.activityRecordCount || 0) || 0;
  const loading = activityLoadMoreBusy || state.loadingMore === true;
  const hasMore = state.hasMore === true && Boolean(state.nextCursor);
  const visible = hasMore || loading;

  nodes.activityPagination.hidden = !visible;
  nodes.activityLoadMoreButton.hidden = !visible;
  nodes.activityLoadMoreButton.disabled = loading || !hasMore;
  nodes.activityLoadMoreButton.textContent = loading ? 'Loading…' : 'Load more';
  nodes.activityLoadMoreStatus.textContent = visible
    ? `${Math.min(loadedCount, total || loadedCount)} of ${Math.max(total, loadedCount)}`
    : '';
}

async function loadMoreActivityFromPanel() {
  let renderedState = null;
  if (activityLoadMoreBusy || !lastSession) return { ok: false, error: 'Activity page is unavailable.' };

  activityLoadMoreBusy = true;
  if (nodes.activityLoadMoreButton) {
    nodes.activityLoadMoreButton.disabled = true;
    nodes.activityLoadMoreButton.textContent = 'Loading…';
  }
  if (nodes.activityLoadMoreStatus) nodes.activityLoadMoreStatus.textContent = 'Loading older Activity…';

  try {
    const result = await message('ITERA_NEXT_ACTIVITY_LOAD_MORE', { session: lastSession });
    if (!result?.ok) throw new Error(result?.error || 'Could not load older Activity.');
    renderedState = result;
    lastActivitySignature = '';
    return renderActivityState(result);
  } catch (error) {
    if (nodes.activityLoadMoreStatus) nodes.activityLoadMoreStatus.textContent = error.message || 'Could not load Activity.';
    throw error;
  } finally {
    activityLoadMoreBusy = false;
    if (renderedState) {
      const records = Array.isArray(renderedState.activityRecords)
        ? renderedState.activityRecords
        : [];
      renderActivityPagination(renderedState, records.length);
    }
  }
}

function activityEmptyHtml(state = {}) {
  const status = String(state.status || '').toLowerCase();

  if (state.error) {
    return [
      '<div class="activity-empty">',
      '<span class="activity-status-dot" style="color:#ff8f8f" aria-hidden="true"></span>',
      '<div>',
      '<strong>Activity unavailable</strong>',
      `<p>${escapeHtml(compactText(state.error, 180))}</p>`,
      '</div>',
      '</div>'
    ].join('');
  }

  // Without a session there is no stream to wait for. The background returns
  // `idle` for exactly this case, and folding it into the connecting spinner
  // below told the user the server was slow while nothing was in flight at all
  // — a placeholder that could never resolve, and that hid which of these three
  // situations the panel was actually in.
  if (!state.session?.providerId || !state.session?.sessionKey) {
    // Name the tab the worker actually inspected. This state is window-scoped
    // while Auto sweeps every window, so "no session" usually means the panel is
    // looking at a different tab — or a different window — than the user thinks.
    // Without the observed tab the message is unfalsifiable from the panel.
    const observed = lastActiveState?.tab || null;
    const observedLabel = observed
      ? compactText(observed.title || observed.url || `tab ${observed.id}`, 90)
      : '';
    return [
      '<div class="activity-empty">',
      '<span class="activity-status-dot" style="color:#8f929c" aria-hidden="true"></span>',
      '<div>',
      '<strong>No provider session</strong>',
      observedLabel
        ? `<p>This window&rsquo;s active tab is <em>${escapeHtml(observedLabel)}</em>. Activity follows the active tab, so switch to the bound conversation in this window.</p>`
        : '<p>This window has no active tab to follow. Open the bound conversation here.</p>',
      '</div>',
      '</div>'
    ].join('');
  }

  if (status === 'reconnecting') {
    const attempt = Number(state.reconnectAttempt || 0) || 0;
    return [
      '<div class="activity-placeholder">',
      '<span class="placeholder-orb"></span>',
      '<div>',
      '<strong>Reconnecting to Activity</strong>',
      `<p>${attempt ? `Attempt ${escapeHtml(String(attempt))}. ` : ''}The stream dropped and is backing off.</p>`,
      '</div>',
      '</div>'
    ].join('');
  }

  if (status === 'connecting' || status === 'loading' || status === 'idle') {
    return [
      '<div class="activity-placeholder">',
      '<span class="placeholder-orb"></span>',
      '<div>',
      '<strong>Connecting to Activity</strong>',
      '<p>Waiting for the server snapshot.</p>',
      '</div>',
      '</div>'
    ].join('');
  }

  if (state.connected !== true) {
    return [
      '<div class="activity-empty">',
      '<span class="activity-status-dot" style="color:#8f929c" aria-hidden="true"></span>',
      '<div>',
      `<strong>Activity stream ${escapeHtml(status || 'closed')}</strong>`,
      '<p>The session is bound, but the live stream is down.</p>',
      '</div>',
      '</div>'
    ].join('');
  }

  return [
    '<div class="activity-empty">',
    '<span class="activity-status-dot" style="color:#78d696" aria-hidden="true"></span>',
    '<div>',
    '<strong>All quiet</strong>',
    '<p>New commands and reports will appear here.</p>',
    '</div>',
    '</div>'
  ].join('');
}

function renderActivityState(state = {}) {
  const records = Array.isArray(state.activityRecords) ? [...state.activityRecords] : [];
  records.sort((left, right) => {
    const leftTime = Date.parse(String(activityTimestamp(left) || '')) || 0;
    const rightTime = Date.parse(String(activityTimestamp(right) || '')) || 0;
    return rightTime - leftTime;
  });

  lastActivityResult = state;
  hydrateActivityThreadDetails(records);
  const seenThreadIds = new Set();
  const visibleRecords = records.map((item) => {
    if (activityKindLabel(item) !== 'Thread') return item;
    const threadId = activityThreadId(item);
    const latest = Boolean(threadId) && !seenThreadIds.has(threadId);
    if (threadId) seenThreadIds.add(threadId);
    return {
      ...item,
      activityThreadLatest: latest,
      activityThreadDetail: activityThreadDetails.get(threadId)?.detail || null,
      activityThreadReplyOpen: activityThreadReplyOpen.has(threadId)
    };
  });
  hydrateActivityReportDragFiles(visibleRecords);
  renderActivityHandoffTray(visibleRecords);
  renderSessionSpeed({ ...state, activityRecords: visibleRecords });
  const signature = JSON.stringify({
    status: state.status,
    connected: state.connected,
    workspaceId: state.workspaceId,
    count: state.activityRecordCount || records.length,
    hasMore: state.hasMore === true,
    nextCursor: state.nextCursor || null,
    loadingMore: state.loadingMore === true || activityLoadMoreBusy,
    lastEventId: state.lastEventId,
    error: state.error,
    records: visibleRecords
  });

  setActivityConnection(state);

  const total = Number(state.activityRecordCount || records.length) || records.length;
  const countLabel = visibleRecords.length < total
    ? `${visibleRecords.length} of ${total} items`
    : `${total} item${total === 1 ? '' : 's'}`;
  const metaText = state.workspaceId
    ? `${state.workspaceId} · ${countLabel}`
    : countLabel;
  if (nodes.activityMeta.textContent !== metaText) nodes.activityMeta.textContent = metaText;

  if (signature === lastActivitySignature) {
    renderActivityPagination(state, visibleRecords.length);
    return state;
  }
  lastActivitySignature = signature;

  patchActivityRecords(visibleRecords, state);
  restoreActivityThreadDrafts().catch(() => null);
  renderActivityPagination(state, visibleRecords.length);
  return state;
}

async function refreshActivity() {
  const state = await message('ITERA_NEXT_ACTIVITY_STATE', { session: lastSession });
  return renderActivityState(state);
}

function projectGuidanceSkills(result = lastGuidanceResult) {
  return (Array.isArray(result?.skills) ? result.skills : [])
    .filter((skill) => skill && /^[a-z0-9][a-z0-9-]{0,63}$/.test(String(skill.id || '')))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));
}

function projectGuidanceRecord(selection = guidanceSelection, result = lastGuidanceResult) {
  if (selection === 'agents') {
    return result?.agents && typeof result.agents === 'object'
      ? result.agents
      : { path: 'AGENTS.md', exists: false, content: '', hash: null, bytes: 0 };
  }
  if (selection === 'new-skill') {
    return { id: '', path: '', exists: false, content: '', hash: null, bytes: 0 };
  }
  const skillId = String(selection || '').replace(/^skill:/, '');
  return projectGuidanceSkills(result).find((skill) => skill.id === skillId) || null;
}

function projectGuidanceSkillTemplate(skillId = '') {
  const id = String(skillId || '').trim();
  if (!id) return '';
  return `---\nname: ${id}\ndescription: Describe when to use this skill\n---\n\n# ${id}\n`;
}

function setProjectGuidanceStatus(text = '', tone = '') {
  if (!nodes.guidanceStatus) return;
  nodes.guidanceStatus.textContent = String(text || '');
  nodes.guidanceStatus.className = ['project-guidance-status', tone ? `is-${tone}` : '']
    .filter(Boolean)
    .join(' ');
}

function renderProjectGuidance(result = lastGuidanceResult) {
  lastGuidanceResult = result && typeof result === 'object' ? result : lastGuidanceResult;
  if (!nodes.guidanceForm || !nodes.guidanceFileSelect || !nodes.guidanceContentInput) return lastGuidanceResult;

  const skills = projectGuidanceSkills(lastGuidanceResult);
  const validSelections = new Set(['agents', ...skills.map((skill) => `skill:${skill.id}`)]);
  if (guidanceSelection === 'new-skill') validSelections.add('new-skill');
  if (!validSelections.has(guidanceSelection)) {
    guidanceSelection = 'agents';
    guidanceDraftDirty = false;
    guidanceDraftBaseHash = null;
  }

  nodes.guidanceFileSelect.innerHTML = [
    '<option value="agents">AGENTS.md</option>',
    ...skills.map((skill) => `<option value="skill:${escapeHtml(skill.id)}">skills/${escapeHtml(skill.id)}/SKILL.md</option>`),
    ...(guidanceSelection === 'new-skill' ? ['<option value="new-skill">New skill</option>'] : [])
  ].join('');
  nodes.guidanceFileSelect.value = guidanceSelection;

  const creatingSkill = guidanceSelection === 'new-skill';
  const editingSkill = guidanceSelection.startsWith('skill:');
  const record = projectGuidanceRecord(guidanceSelection, lastGuidanceResult);
  if (!guidanceDraftDirty) {
    nodes.guidanceContentInput.value = String(record?.content || '');
    guidanceDraftBaseHash = record?.hash || null;
    guidanceTemplateSkillId = creatingSkill ? String(nodes.guidanceSkillIdInput?.value || '').trim() : '';
  }

  if (nodes.guidanceSkillIdField) nodes.guidanceSkillIdField.hidden = !creatingSkill;
  if (nodes.guidanceSkillIdInput) {
    nodes.guidanceSkillIdInput.disabled = guidanceMutationBusy || !creatingSkill;
    if (!creatingSkill) nodes.guidanceSkillIdInput.value = '';
  }
  if (nodes.guidanceDeleteButton) {
    nodes.guidanceDeleteButton.hidden = !editingSkill;
    nodes.guidanceDeleteButton.disabled = guidanceMutationBusy || !lastSession;
  }
  nodes.guidanceFileSelect.disabled = guidanceMutationBusy || !lastSession;
  nodes.guidanceContentInput.disabled = guidanceMutationBusy || !lastSession;
  if (nodes.guidanceNewSkillButton) nodes.guidanceNewSkillButton.disabled = guidanceMutationBusy || !lastSession;
  if (nodes.guidanceSaveButton) {
    nodes.guidanceSaveButton.disabled = guidanceMutationBusy || !lastSession;
    nodes.guidanceSaveButton.textContent = guidanceMutationBusy ? 'Saving…' : 'Save';
  }

  if (!lastSession) setProjectGuidanceStatus('Bind a chat to edit project guidance.');
  else if (lastGuidanceResult?.ok === false) setProjectGuidanceStatus(errorText(lastGuidanceResult.error) || 'Project guidance unavailable.', 'error');
  else if (guidanceMutationBusy) setProjectGuidanceStatus('Applying through Gate…');
  else if (guidanceDraftDirty) setProjectGuidanceStatus('Unsaved changes');
  else if (creatingSkill) setProjectGuidanceStatus('Enter a skill ID, then edit its Markdown.');
  else setProjectGuidanceStatus(record?.exists === false ? 'File does not exist yet. Saving will create it.' : 'Up to date');

  return lastGuidanceResult;
}

async function refreshProjectGuidance() {
  if (!lastSession) {
    lastGuidanceResult = {
      ok: true,
      agents: { path: 'AGENTS.md', exists: false, content: '', hash: null, bytes: 0 },
      skills: []
    };
    return renderProjectGuidance();
  }
  if (guidanceMutationBusy) return lastGuidanceResult;

  try {
    lastGuidanceResult = await message('ITERA_NEXT_GUIDANCE', { session: lastSession });
  } catch (error) {
    lastGuidanceResult = { ...lastGuidanceResult, ok: false, error: error.message };
  }
  return renderProjectGuidance();
}

async function saveProjectGuidance() {
  if (!lastSession) throw new Error('Open a bound chat first.');
  if (guidanceMutationBusy) return lastGuidanceResult;

  const creatingSkill = guidanceSelection === 'new-skill';
  const editingSkill = guidanceSelection.startsWith('skill:');
  const skillId = creatingSkill
    ? String(nodes.guidanceSkillIdInput?.value || '').trim()
    : editingSkill
      ? guidanceSelection.slice('skill:'.length)
      : '';
  if ((creatingSkill || editingSkill) && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(skillId)) {
    throw new Error('Skill ID must contain lowercase letters, digits, and hyphens.');
  }

  guidanceMutationBusy = true;
  renderProjectGuidance();
  try {
    const result = await message('ITERA_NEXT_MUTATE_GUIDANCE', {
      session: lastSession,
      mutation: {
        kind: creatingSkill || editingSkill ? 'skill' : 'agents',
        action: 'save',
        ...(skillId ? { skillId } : {}),
        content: String(nodes.guidanceContentInput?.value || ''),
        ...(guidanceDraftBaseHash ? { baseHash: guidanceDraftBaseHash } : {}),
        mutationId: `${Date.now()}-sidepanel-project-guidance`
      }
    });
    if (!result?.ok) throw new Error(result?.error || 'Project guidance could not be saved.');

    lastGuidanceResult = result.guidance || lastGuidanceResult;
    guidanceSelection = skillId ? `skill:${skillId}` : 'agents';
    guidanceDraftDirty = false;
    guidanceDraftBaseHash = null;
    guidanceTemplateSkillId = '';
    await refreshProjectSkills().catch(() => null);
    renderProjectGuidance();
    setProjectGuidanceStatus(result.noOp ? 'No changes.' : 'Saved through Gate.', 'success');
    return result;
  } finally {
    guidanceMutationBusy = false;
    renderProjectGuidance();
  }
}

async function deleteProjectGuidanceSkill() {
  if (!lastSession) throw new Error('Open a bound chat first.');
  if (!guidanceSelection.startsWith('skill:')) throw new Error('Select an existing skill first.');
  const skillId = guidanceSelection.slice('skill:'.length);
  const record = projectGuidanceRecord(guidanceSelection, lastGuidanceResult);
  if (!record?.hash) throw new Error('Refresh the skill before deleting it.');
  if (!confirm(`Delete /${skillId}?`)) return { ok: true, skipped: true };

  guidanceMutationBusy = true;
  renderProjectGuidance();
  try {
    const result = await message('ITERA_NEXT_MUTATE_GUIDANCE', {
      session: lastSession,
      mutation: {
        kind: 'skill',
        action: 'delete',
        skillId,
        baseHash: record.hash,
        mutationId: `${Date.now()}-sidepanel-delete-skill`
      }
    });
    if (!result?.ok) throw new Error(result?.error || 'Project skill could not be deleted.');

    lastGuidanceResult = result.guidance || lastGuidanceResult;
    guidanceSelection = 'agents';
    guidanceDraftDirty = false;
    guidanceDraftBaseHash = null;
    guidanceTemplateSkillId = '';
    await refreshProjectSkills().catch(() => null);
    renderProjectGuidance();
    setProjectGuidanceStatus(`Deleted /${skillId}.`, 'success');
    return result;
  } finally {
    guidanceMutationBusy = false;
    renderProjectGuidance();
  }
}

function runtimeStatePresentation(runtime = {}) {
  const state = String(runtime.state || '').trim().toLowerCase();
  if (state === 'ready') return { tone: 'success', title: 'Preview ready', badge: 'Ready' };
  if (state === 'starting') return { tone: 'loading', title: 'Starting preview', badge: 'Starting' };
  if (state === 'stopping') return { tone: 'loading', title: 'Stopping preview', badge: 'Stopping' };
  if (state === 'waiting_for_client') return { tone: 'warning', title: 'Waiting for browser runtime', badge: 'Waiting' };
  if (state === 'stopped') return { tone: 'muted', title: 'Preview stopped', badge: 'Stopped' };
  if (state === 'failed') return { tone: 'error', title: 'Preview failed', badge: 'Failed' };
  return { tone: 'error', title: 'Preview unavailable', badge: state || 'Unavailable' };
}

function runtimeActionLabel(action = '') {
  const labels = {
    start: 'Start',
    stop: 'Stop',
    restart: 'Restart'
  };
  return labels[String(action || '').trim().toLowerCase()] || '';
}

function renderRuntimeState(result = {}) {
  lastRuntimeResult = result;
  const runtime = result.runtime && typeof result.runtime === 'object'
    ? result.runtime
    : null;
  const signature = JSON.stringify({
    ok: result.ok,
    error: result.error,
    workspaceId: result.workspaceId,
    runtime,
    runtimeActionBusy
  });
  if (signature === lastRuntimeSignature) return result;
  lastRuntimeSignature = signature;

  if (!nodes.runtimeBox || !nodes.runtimeActions || !nodes.runtimeOpenButton) return result;

  if (!lastSession) {
    nodes.runtimeBox.innerHTML = statePanel({
      tone: 'muted',
      title: 'No bound project',
      description: 'Bind the active chat before opening a project preview.'
    });
    nodes.runtimeActions.hidden = true;
    nodes.runtimeActions.replaceChildren();
    nodes.runtimeOpenButton.disabled = true;
    return result;
  }

  if (result.ok === false || result.error || !runtime) {
    nodes.runtimeBox.innerHTML = statePanel({
      tone: 'error',
      title: 'Runtime unavailable',
      description: errorText(result.error) || 'Gate did not return a project runtime.',
      badges: [stateBadge('Error', 'error')]
    });
    nodes.runtimeActions.hidden = true;
    nodes.runtimeActions.replaceChildren();
    nodes.runtimeOpenButton.disabled = true;
    return result;
  }

  const presentation = runtimeStatePresentation(runtime);
  const previewKind = String(runtime.preview?.kind || '').trim();
  const actions = (Array.isArray(runtime.actions) ? runtime.actions : [])
    .map((action) => String(action || '').trim().toLowerCase())
    .filter((action) => runtimeActionLabel(action));
  const description = runtime.error
    ? errorText(runtime.error)
    : previewKind === 'static'
      ? 'Serving project files through the Gate preview route.'
      : runtime.state === 'waiting_for_client'
        ? 'Open the browser host to attach this project runtime.'
        : 'Project preview lifecycle is owned by Gate.';
  const badgeTone = presentation.tone === 'loading'
    ? 'primary'
    : presentation.tone === 'muted'
      ? ''
      : presentation.tone;

  nodes.runtimeBox.innerHTML = statePanel({
    tone: presentation.tone,
    title: presentation.title,
    description,
    badges: [
      stateBadge(presentation.badge, badgeTone),
      previewKind ? stateBadge(previewKind) : '',
      result.workspaceId ? stateBadge(result.workspaceId) : ''
    ]
  });

  nodes.runtimeActions.innerHTML = actions
    .map((action) => `<button type="button" data-runtime-action="${escapeHtml(action)}"${runtimeActionBusy ? ' disabled' : ''}>${escapeHtml(runtimeActionLabel(action))}</button>`)
    .join('');
  nodes.runtimeActions.hidden = actions.length === 0;
  nodes.runtimeOpenButton.disabled = runtimeActionBusy;
  nodes.runtimeOpenButton.textContent = runtimeActionBusy ? 'Working…' : 'Open preview';
  return result;
}

async function refreshRuntime() {
  if (!lastSession) return renderRuntimeState({ ok: true, runtime: null });
  if (runtimeActionBusy) return lastRuntimeResult;
  try {
    return renderRuntimeState(await message('ITERA_NEXT_RUNTIME', { session: lastSession }));
  } catch (error) {
    return renderRuntimeState({ ok: false, error: error.message, runtime: null });
  }
}

async function runRuntimeAction(action = '') {
  const normalizedAction = String(action || '').trim().toLowerCase();
  if (!lastSession) throw new Error('Open a bound chat first.');
  if (!runtimeActionLabel(normalizedAction)) {
    throw new Error(`Unsupported Runtime action: ${normalizedAction || '(missing)'}.`);
  }
  if (runtimeActionBusy) return { ok: false, error: 'Another Runtime action is still running.' };

  runtimeActionBusy = true;
  lastRuntimeSignature = '';
  renderRuntimeState(lastRuntimeResult);
  try {
    const result = await message('ITERA_NEXT_RUNTIME_ACTION', {
      session: lastSession,
      action: normalizedAction
    });
    if (!result?.ok) throw new Error(result?.error || 'Runtime action failed.');
    lastRuntimeSignature = '';
    return renderRuntimeState(result);
  } finally {
    runtimeActionBusy = false;
    lastRuntimeSignature = '';
    renderRuntimeState(lastRuntimeResult);
  }
}

async function openRuntimePreview() {
  if (!lastSession) throw new Error('Open a bound chat first.');
  if (runtimeActionBusy) return { ok: false, error: 'Another Runtime action is still running.' };

  runtimeActionBusy = true;
  lastRuntimeSignature = '';
  renderRuntimeState(lastRuntimeResult);
  try {
    const result = await message('ITERA_NEXT_OPEN_RUNTIME_PREVIEW', { session: lastSession });
    if (!result?.ok) throw new Error(result?.error || 'Runtime preview could not be opened.');
    lastRuntimeSignature = '';
    renderRuntimeState(result);
    return result;
  } finally {
    runtimeActionBusy = false;
    lastRuntimeSignature = '';
    renderRuntimeState(lastRuntimeResult);
  }
}

function renderAutoState(state = {}) {
  const signature = JSON.stringify({
    ok: state.ok,
    enabled: state.enabled,
    running: state.running,
    reason: state.reason,
    blockCount: state.blockCount,
    ingested: state.ingested,
    duplicateCount: state.duplicateCount,
    processedCount: state.processedCount,
    failedCount: state.failedCount,
    delivered: state.delivered,
    passive: state.passive,
    paused: state.paused,
    error: state.error,
    updatedAt: state.updatedAt
  });

  if (typeof state.enabled === 'boolean' && !autoSyncPending()) {
    autoConfirmedValue = state.enabled === true;
    renderAutoToggle(autoConfirmedValue);
  }
  if (signature === lastAutoSignature) return state;
  lastAutoSignature = signature;

  const failed = state.ok === false || Boolean(state.error) || Number(state.failedCount || 0) > 0;
  const paused = state.enabled === false || state.paused === true;
  const running = state.running === true;
  const passive = state.passive === true;

  let tone = 'success';
  let title = 'Automation ready';
  let description = 'Watching the active session for new commands.';
  const badges = [];

  if (failed) {
    tone = 'error';
    title = 'Automatic work needs attention';
    description = errorText(state.error) || `${Number(state.failedCount || 0)} command${Number(state.failedCount || 0) === 1 ? '' : 's'} failed.`;
    badges.push(stateBadge('Error', 'error'));
  } else if (paused) {
    tone = 'muted';
    title = 'Automatic work is paused';
    description = 'No commands will be ingested or delivered automatically.';
    badges.push(stateBadge('Paused'));
  } else if (passive) {
    tone = 'warning';
    title = 'Another tab is the active controller';
    description = 'This sidepanel is observing a passive provider tab.';
    badges.push(stateBadge('Passive', 'warning'));
  } else if (running) {
    tone = 'loading';
    title = 'Working';
    description = 'Scanning, executing or delivering the latest command.';
    badges.push(stateBadge('Running', 'primary'));
  } else {
    badges.push(stateBadge('Ready', 'success'));
  }

  if (state.delivered === true) badges.push(stateBadge('Report delivered', 'success'));
  if (state.reason) badges.push(stateBadge(compactText(state.reason, 28)));

  nodes.autoBox.innerHTML = statePanel({
    tone,
    title,
    description,
    badges
  });

  return state;
}

async function refreshAuto() {
  if (!lastSession) {
    renderAutoToggle(null);
    return renderAutoState({
      ok: true,
      enabled: false,
      running: false,
      paused: true,
      reason: 'session-missing'
    });
  }
  const state = await message('ITERA_NEXT_AUTO_STATE', { session: lastSession });
  return renderAutoState(state);
}

async function drainAutoSettings() {
  let lastResult = null;
  const session = autoSaveSession;

  try {
    if (!session) throw new Error('Open a bound chat before changing Auto.');

    while (autoDesiredValue !== null && autoDesiredValue !== autoConfirmedValue) {
      const requested = autoDesiredValue;
      const result = await message('ITERA_NEXT_SET_SESSION_AUTO', {
        session,
        enabled: requested
      });
      if (!result?.ok) throw new Error(result?.error || 'Could not save Auto setting.');

      autoConfirmedValue = result.enabled === undefined
        ? requested
        : result.enabled === true;
      lastResult = result;
    }

    if (autoDesiredValue === autoConfirmedValue) autoDesiredValue = null;
    if (userMessageDraftKey(lastSession) === userMessageDraftKey(session)) {
      renderAutoToggle(autoConfirmedValue === true);
      lastAutoSignature = '';
      refreshAuto().catch(() => null);
    }
    return lastResult || { ok: true, enabled: autoConfirmedValue === true };
  } catch (error) {
    const failedDesiredValue = autoDesiredValue;
    const current = await message('ITERA_NEXT_AUTO_STATE', { session }).catch(() => null);
    const desiredChangedDuringRecovery = autoDesiredValue !== failedDesiredValue;

    autoConfirmedValue = current?.ok === true && typeof current.enabled === 'boolean'
      ? current.enabled === true
      : autoConfirmedValue ?? !failedDesiredValue;
    autoDesiredValue = desiredChangedDuringRecovery ? autoDesiredValue : null;
    if (userMessageDraftKey(lastSession) === userMessageDraftKey(session)) {
      renderAutoToggle(
        autoDesiredValue === null ? autoConfirmedValue === true : autoDesiredValue === true,
        {
          syncing: autoDesiredValue !== null,
          error: autoDesiredValue === null
        }
      );
    }
    throw error;
  } finally {
    autoSavePromise = null;
    autoSaveSession = null;
    if (autoDesiredValue !== null && autoDesiredValue !== autoConfirmedValue) {
      autoSaveSession = lastSession;
      autoSavePromise = drainAutoSettings();
      autoSavePromise.catch((error) => log({ ok: false, error: error.message }, true));
    }
  }
}

function saveAutoSetting(enabled = nodes.autoEnabledInput?.checked === true) {
  if (!lastSession) return Promise.reject(new Error('Open a bound chat before changing Auto.'));

  const session = lastSession;
  const sessionChangedDuringSave = autoSavePromise &&
    userMessageDraftKey(autoSaveSession) !== userMessageDraftKey(session);
  if (sessionChangedDuringSave) {
    return autoSavePromise
      .catch(() => null)
      .then(() => saveAutoSetting(enabled));
  }

  autoSaveSession = session;
  autoDesiredValue = enabled === true;
  renderAutoToggle(autoDesiredValue, { syncing: true });

  if (!autoSavePromise) autoSavePromise = drainAutoSettings();
  return autoSavePromise;
}

async function saveSettings() {
  const result = await message('ITERA_NEXT_SAVE_SETTINGS', {
    settings: {
      serverUrl: nodes.serverUrlInput.value,
      workspaceId: nodes.workspaceIdInput.value
    }
  });
  await loadSettings();
  await refreshAuto().catch(() => null);
  return result;
}

function on(node, event, handler) {
  if (node) node.addEventListener(event, handler);
}

function enterConfirms(event = {}) {
  return event.key === 'Enter' && !event.shiftKey && !event.isComposing;
}

function submitFormOnEnter(event) {
  if (event.defaultPrevented || !enterConfirms(event)) return false;

  const field = event.target?.closest?.([
    'textarea',
    'input:not([type])',
    'input[type="text"]',
    'input[type="url"]',
    'input[type="search"]',
    'input[type="email"]'
  ].join(', '));
  if (!field || field.readOnly || field.disabled) return false;
  const form = field.closest('form');
  if (!form) return false;

  event.preventDefault();
  form.requestSubmit();
  return true;
}

document.addEventListener('pointerdown', (event) => {
  if (event.target?.closest?.('[data-project-skill]')) event.preventDefault();
});

document.addEventListener('click', (event) => {
  const button = event.target?.closest?.('[data-project-skill]');
  if (!button) return;
  event.preventDefault();
  insertProjectSkill(button.closest('[data-skill-picker]'), button.dataset.projectSkill);
});

document.addEventListener('input', (event) => {
  const picker = projectSkillPickerForInput(event.target);
  if (!picker) return;
  renderProjectSkillPicker(picker, 0);
  syncProjectSkillHighlight(event.target);
});

document.addEventListener('scroll', (event) => {
  if (projectSkillPickerForInput(event.target)) syncProjectSkillHighlight(event.target);
}, true);

window.addEventListener('resize', () => syncProjectSkillHighlights());

document.addEventListener('keydown', handleProjectSkillKeydown);
document.addEventListener('keydown', submitFormOnEnter);

function refreshWorkspacePeriodically() {
  if (sessionSwitching || periodicRefreshPromise) return periodicRefreshPromise;
  const epoch = sessionEpoch;

  periodicRefreshPromise = (async () => {
    const active = await refreshActiveSession(epoch);
    if (active.stale || epoch !== sessionEpoch) return;
    if (!activeStateIsBound(active.state)) {
      await refreshProjects().catch(() => null);
      return;
    }
    await refreshVisibleWorkspaceView();
  })()
    .catch(() => null)
    .finally(() => {
      periodicRefreshPromise = null;
    });

  return periodicRefreshPromise;
}

setInterval(refreshWorkspacePeriodically, 1500);

setInterval(() => {
  refreshGateHealth().catch(() => {});
}, 5000);

document.querySelectorAll('.top-menu-link').forEach((link) => {
  on(link, 'click', () => {
    const menu = link.closest('.top-menu');
    if (menu) menu.open = false;
  });
});

on(nodes.topMenu, 'toggle', () => {
  if (nodes.topMenu?.open) refreshAutomationPluginMenu().catch(() => null);
});
on(nodes.automationPluginMenu, 'click', (event) => {
  const closeButton = event.target?.closest?.('[data-browser-tab-close], [data-browser-tabs-close-all]');
  if (closeButton) {
    if (closeButton.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    const tabId = Number(closeButton.dataset.browserTabClose);
    closeBrowserTabsFromMenu(Number.isInteger(tabId) && tabId > 0 ? [tabId] : [])
      .catch((error) => log({ ok: false, error: error.message }, true));
    return;
  }

  const button = event.target?.closest?.('[data-automation-plugin-toggle]');
  if (!button || button.disabled) return;
  event.preventDefault();
  event.stopPropagation();
  const enabled = button.getAttribute('aria-pressed') !== 'true';
  let permissionOrigins = [];
  try {
    permissionOrigins = JSON.parse(button.dataset.automationPluginPermissionOrigins || '[]');
  } catch {}
  setAutomationPluginFromMenu(button.dataset.automationPluginToggle, enabled, permissionOrigins)
    .catch((error) => log({ ok: false, error: error.message }, true));
});

on(nodes.tasksTabButton, 'click', () => setWorkspaceTab('tasks'));
on(nodes.threadsTabButton, 'click', () => setWorkspaceTab('threads'));
on(nodes.ideasTabButton, 'click', () => setWorkspaceTab('ideas'));
on(nodes.ideaSortSelect, 'change', () => {
  ideaSortMode = normalizeIdeaSortMode(nodes.ideaSortSelect?.value);
  if (nodes.ideaSortSelect) nodes.ideaSortSelect.value = ideaSortMode;
  lastIdeasSignature = '';
  renderIdeasState(lastIdeasResult);
});
on(nodes.artifactsTabButton, 'click', () => setWorkspaceTab('artifacts'));
on(nodes.activityTabButton, 'click', () => setWorkspaceTab('activity'));
on(nodes.systemTabButton, 'click', () => setWorkspaceTab('system'));
on(nodes.guidanceFileSelect, 'change', () => {
  guidanceSelection = String(nodes.guidanceFileSelect?.value || 'agents');
  guidanceDraftDirty = false;
  guidanceDraftBaseHash = null;
  guidanceTemplateSkillId = '';
  renderProjectGuidance();
});
on(nodes.guidanceNewSkillButton, 'click', () => {
  guidanceSelection = 'new-skill';
  guidanceDraftDirty = false;
  guidanceDraftBaseHash = null;
  guidanceTemplateSkillId = '';
  if (nodes.guidanceSkillIdInput) nodes.guidanceSkillIdInput.value = '';
  if (nodes.guidanceContentInput) nodes.guidanceContentInput.value = '';
  renderProjectGuidance();
  setTimeout(() => nodes.guidanceSkillIdInput?.focus(), 0);
});
on(nodes.guidanceSkillIdInput, 'input', () => {
  const nextId = String(nodes.guidanceSkillIdInput?.value || '').trim();
  const previousTemplate = projectGuidanceSkillTemplate(guidanceTemplateSkillId);
  const current = String(nodes.guidanceContentInput?.value || '');
  if (!current || current === previousTemplate) {
    nodes.guidanceContentInput.value = projectGuidanceSkillTemplate(nextId);
  }
  guidanceTemplateSkillId = nextId;
  guidanceDraftDirty = true;
  renderProjectGuidance();
});
on(nodes.guidanceContentInput, 'input', () => {
  if (!guidanceDraftDirty) {
    guidanceDraftBaseHash = projectGuidanceRecord(guidanceSelection, lastGuidanceResult)?.hash || null;
  }
  guidanceDraftDirty = true;
  renderProjectGuidance();
});
on(nodes.guidanceForm, 'submit', (event) => {
  event.preventDefault();
  run('save project guidance', saveProjectGuidance);
});
on(nodes.guidanceDeleteButton, 'click', () => run('delete project skill', deleteProjectGuidanceSkill));
on(nodes.reloadJobForm, 'submit', (event) => {
  event.preventDefault();
  run('schedule tab reload', scheduleReloadJobFromPanel);
});
on(nodes.reloadJobsBox, 'click', (event) => {
  const button = event.target?.closest?.('[data-reload-job-cancel]');
  if (!button || button.disabled) return;
  event.preventDefault();
  run('cancel tab reload', () => cancelReloadJob(button.dataset.reloadJobCancel));
});
on(nodes.runtimeOpenButton, 'click', () => run('open runtime preview', openRuntimePreview));
on(nodes.startPromptButton, 'click', () => run('send start prompt', () => runProjectAction(
  'send-prompt',
  { workspaceId: lastActiveState?.binding?.workspaceId }
)));
on(nodes.runtimeActions, 'click', (event) => {
  const button = event.target?.closest?.('[data-runtime-action]');
  if (!button || button.disabled) return;
  event.preventDefault();
  run(`${button.dataset.runtimeAction} runtime`, () => runRuntimeAction(button.dataset.runtimeAction));
});
on(nodes.projectsButton, 'click', openProjectsView);
on(nodes.projectsBackButton, 'click', closeProjectsView);
on(nodes.unboundBindButton, 'click', () => run('bind chat to project', bindCurrentSessionToProject));
on(nodes.taskQueueCreateButton, 'click', () => {
  setTaskQueueCreateOpen(nodes.taskQueueCreateForm?.hidden !== false);
});
on(nodes.taskQueueCancelButton, 'click', () => {
  nodes.taskQueueCreateForm?.reset();
  setTaskQueueCreateOpen(false);
});
on(nodes.taskQueueCreateForm, 'submit', (event) => {
  event.preventDefault();
  run('create task queue', createTaskQueueFromPanel);
});
on(nodes.taskCancelButton, 'click', () => {
  nodes.taskCreateForm?.reset();
  setTaskCreateOpen(false);
});
on(nodes.taskAddNextButton, 'click', () => {
  run('add next task', () => createTask('next'));
});
on(nodes.taskCreateForm, 'submit', (event) => {
  event.preventDefault();
  run('add task later', () => createTask());
});
on(nodes.threadCreateButton, 'click', () => {
  setThreadCreateOpen(nodes.threadCreateForm?.hidden !== false);
});
on(nodes.threadCreateCancelButton, 'click', () => {
  setThreadCreateOpen(false);
});
on(nodes.threadCreateForm, 'submit', (event) => {
  event.preventDefault();
  createThreadFromPanel().catch((error) => log({ ok: false, error: error.message }, true));
});
on(nodes.threadCreateInput, 'input', () => {
  autosizeComposerInput(nodes.threadCreateInput);
  scheduleThreadDraftSave('new', nodes.threadCreateInput?.value || '');
});
on(nodes.threadCreateAttachButton, 'click', () => nodes.threadCreateFileInput?.click());
on(nodes.threadCreateFileInput, 'change', () => {
  try {
    selectedThreadCreateFiles = threadFilesValidated(selectedThreadCreateFiles, nodes.threadCreateFileInput?.files);
    if (nodes.threadCreateFileInput) nodes.threadCreateFileInput.value = '';
    renderSelectedThreadCreateFiles();
    setThreadCreateStatus('');
  } catch (error) {
    setThreadCreateStatus(error.message || 'Could not attach files.', 'error');
  }
});
on(nodes.threadCreateFiles, 'click', (event) => {
  const button = event.target?.closest?.('[data-thread-create-file-remove]');
  if (!button) return;
  const index = Number(button.dataset.threadCreateFileRemove);
  if (Number.isInteger(index)) selectedThreadCreateFiles.splice(index, 1);
  renderSelectedThreadCreateFiles();
});
on(nodes.threadsBox, 'click', (event) => {
  const button = event.target?.closest?.('[data-thread-open]');
  if (!button) return;
  event.preventDefault();
  openThreadDetail(button.dataset.threadOpen, {
    replyMessageId: button.dataset.threadReplyId
  }).catch((error) => log({ ok: false, error: error.message }, true));
});

on(nodes.ideaCreateButton, 'click', () => {
  setIdeaCreateOpen(nodes.ideaCreateForm?.hidden !== false);
});
on(nodes.ideaCancelButton, 'click', () => {
  nodes.ideaCreateForm?.reset();
  setIdeaCreateOpen(false);
});
on(nodes.ideaCreateForm, 'submit', (event) => {
  event.preventDefault();
  run('create idea', createIdeaFromPanel);
});
on(nodes.artifactCreateButton, 'click', () => {
  setArtifactCreateOpen(nodes.artifactCreateForm?.hidden !== false);
});
on(nodes.artifactCancelButton, 'click', () => {
  nodes.artifactCreateForm?.reset();
  setArtifactCreateOpen(false);
});
on(nodes.artifactCreateForm, 'submit', (event) => {
  event.preventDefault();
  run('create artifact', createArtifactFromPanel);
});
on(nodes.artifactsBox, 'click', (event) => {
  const button = event.target?.closest?.('[data-artifact-action]');
  if (!button || button.disabled) return;
  event.preventDefault();
  button.disabled = true;
  run(`${button.dataset.artifactAction} artifact`, () => runArtifactAction(
    button.dataset.artifactAction,
    button.dataset.artifactId
  )).finally(() => {
    if (button.isConnected) button.disabled = false;
  });
});
on(nodes.ideasBox, 'click', (event) => {
  const button = event.target?.closest?.('[data-idea-action]');
  if (!button || button.disabled) return;
  event.preventDefault();
  button.disabled = true;
  run(`${button.dataset.ideaAction} idea`, () => runIdeaAction(
    button.dataset.ideaAction,
    button.dataset.ideaId
  )).finally(() => {
    if (button.isConnected) button.disabled = false;
  });
});
on(nodes.ideasBox, 'input', (event) => {
  const input = event.target?.closest?.('[data-idea-message-input]');
  if (input) autosizeComposerInput(input, 34, 110);
});
on(nodes.ideasBox, 'submit', (event) => {
  const form = event.target?.closest?.('[data-idea-message-form]');
  if (!form) return;
  event.preventDefault();
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  run('send Idea message', () => sendIdeaMessage(form)).finally(() => {
    if (button?.isConnected) button.disabled = false;
  });
});

on(nodes.projectCreateButton, 'click', () => {
  setProjectCreateOpen(nodes.projectCreateForm?.hidden !== false);
});
on(nodes.projectCancelButton, 'click', () => {
  nodes.projectCreateForm?.reset();
  setProjectCreateOpen(false);
});
on(nodes.projectCreateForm, 'submit', (event) => {
  event.preventDefault();
  run('create project', createProjectFromPanel);
});
on(nodes.projectsBox, 'click', (event) => {
  const summary = event.target?.closest?.('.project-item-head');
  if (summary) {
    event.preventDefault();
    const id = String(summary.closest('.project-item')?.dataset.projectId || '').trim();
    if (!id) return;
    openProjectId = openProjectId === id ? '' : id;
    lastProjectsSignature = '';
    renderProjectsState(lastProjectsResult);
    return;
  }

  const button = event.target?.closest?.('[data-project-action]');
  if (!button) return;
  event.preventDefault();
  button.disabled = true;
  run(`${button.dataset.projectAction} project`, () => runProjectAction(
    button.dataset.projectAction,
    {
      url: button.dataset.projectUrl,
      workspaceId: button.dataset.projectId
    }
  )).finally(() => {
    if (button.isConnected) button.disabled = false;
  });
});
on(nodes.tasksBox, 'change', (event) => {
  const select = event.target?.closest?.('[data-task-archive-sort]');
  if (!select) return;
  taskArchiveSort = globalThis.IteraTasksUi.normalizeArchiveSort(select.value);
  taskArchiveOpen = true;
  rerenderTasks();
});

on(nodes.tasksBox, 'click', (event) => {
  closeTaskContextMenu();
  const toggleButton = event.target?.closest?.('[data-task-queue-toggle]');
  if (toggleButton) {
    event.preventDefault();
    const queueId = String(toggleButton.dataset.taskQueueToggle || '').trim();
    if (taskCollapsedQueueIds.has(queueId)) taskCollapsedQueueIds.delete(queueId);
    else taskCollapsedQueueIds.add(queueId);
    rerenderTasks();
    return;
  }
  const addButton = event.target?.closest?.('[data-task-queue-add]');
  if (addButton) {
    event.preventDefault();
    const queueId = String(addButton.dataset.taskQueueAdd || '').trim();
    setTaskCreateOpen(taskCreateQueueId !== queueId, queueId);
    return;
  }
  const assignButton = event.target?.closest?.('[data-task-queue-assign]');
  if (assignButton) {
    event.preventDefault();
    const taskQueueId = String(assignButton.dataset.taskQueueAssign || '').trim();
    run('assign task queue', () => assignTaskQueue(taskQueueId));
    return;
  }
  const renameButton = event.target?.closest?.('[data-task-queue-rename]');
  if (renameButton) {
    event.preventDefault();
    const taskQueueId = String(renameButton.dataset.taskQueueRename || '').trim();
    run('rename task queue', () => renameTaskQueueFromPanel(taskQueueId));
    return;
  }
  const deleteButton = event.target?.closest?.('[data-task-queue-delete]');
  if (deleteButton) {
    event.preventDefault();
    const taskQueueId = String(deleteButton.dataset.taskQueueDelete || '').trim();
    run('delete task queue', () => deleteTaskQueueFromPanel(taskQueueId));
    return;
  }
  const openButton = event.target?.closest?.('[data-task-open]');
  if (!openButton) return;
  event.preventDefault();
  openTaskDetail(openButton.dataset.taskOpen)
    .catch((error) => log({ ok: false, error: error.message }, true));
});

on(nodes.tasksBox, 'contextmenu', (event) => {
  const item = event.target?.closest?.('.task-item[data-task-id]');
  if (!item) return;
  showTaskContextMenu(event, item);
});

if (nodes.tasksBox) {
  nodes.tasksBox.addEventListener('toggle', (event) => {
    const archive = event.target?.closest?.('.task-archive');
    if (!archive || event.target !== archive) return;
    taskArchiveOpen = archive.open;
  }, true);
}

if (nodes.tasksBox) {
  nodes.tasksBox.addEventListener('dragstart', (event) => {
    const item = event.target?.closest?.('.task-item[data-task-draggable="true"]');
    const id = String(item?.dataset.taskId || '').trim();
    const queueId = String(item?.closest?.('[data-task-queue-id]')?.dataset.taskQueueId || '').trim();
    if (!id || !queueId || taskMutationBusy || taskQueueBusy) {
      event.preventDefault();
      return;
    }

    draggedTaskId = id;
    draggedTaskQueueId = queueId;
    taskDragDistance = item.getBoundingClientRect().height + 4;
    clearTaskDropTarget();
    nodes.tasksBox.classList.add('drag-active');
    nodes.tasksBox.style.setProperty('--task-drag-distance', `${taskDragDistance}px`);
    item.classList.add('dragging');
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', id);
      event.dataTransfer.setDragImage?.(item, 18, 18);
    }
  });

  nodes.tasksBox.addEventListener('dragover', (event) => {
    if (!draggedTaskId) return;
    const dropzone = event.target?.closest?.('[data-task-queue-dropzone]');
    const queueId = String(dropzone?.dataset.taskQueueDropzone || '').trim();
    if (!queueId) return;

    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';

    if (queueId !== draggedTaskQueueId) {
      setTaskDropTarget(queueId);
      return;
    }

    const item = event.target?.closest?.('.task-item[data-task-draggable="true"]');
    if (item && item.dataset.taskId !== draggedTaskId) {
      const rect = item.getBoundingClientRect();
      setTaskDropTarget(
        queueId,
        item.dataset.taskId,
        event.clientY > rect.top + rect.height / 2 ? 'after' : 'before',
        item
      );
      return;
    }

    const candidates = activeTaskCards(queueId)
      .filter((candidate) => candidate.dataset.taskId !== draggedTaskId);
    const next = candidates.find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2;
    });
    if (next) setTaskDropTarget(queueId, next.dataset.taskId, 'before', next);
    else if (candidates.length) {
      const last = candidates[candidates.length - 1];
      setTaskDropTarget(queueId, last.dataset.taskId, 'after', last);
    } else {
      setTaskDropTarget(queueId);
    }
  });

  nodes.tasksBox.addEventListener('dragleave', (event) => {
    if (nodes.tasksBox.contains(event.relatedTarget)) return;
    clearTaskDropTarget();
  });

  nodes.tasksBox.addEventListener('drop', (event) => {
    if (!draggedTaskId) return;
    event.preventDefault();
    const dragId = event.dataTransfer?.getData('text/plain') || draggedTaskId;
    const sourceQueueId = draggedTaskQueueId;
    const targetQueueId = taskDropQueueId;
    const targetId = taskDropTargetId;
    const insertAfter = taskDropPosition === 'after';
    clearTaskDragState();
    if (!targetQueueId) return;

    const operation = targetQueueId !== sourceQueueId
      ? moveTaskToQueue(dragId, targetQueueId)
      : targetId && dragId !== targetId
        ? moveTaskOptimistically(dragId, targetId, targetQueueId, insertAfter)
        : null;
    operation?.catch((error) => log({ ok: false, error: error.message }, true));
  });

  nodes.tasksBox.addEventListener('dragend', () => {
    nodes.tasksBox.style.removeProperty('--task-drag-distance');
    clearTaskDragState();
  });
}

on(nodes.gateRestartButton, 'click', () => run('restart Gate', restartGate));
on(nodes.serverUrlInput, 'input', () => syncToolLinks());
on(nodes.saveSettingsButton, 'click', () => run('save settings', saveSettings));
on(nodes.pairButton, 'click', () => run('pair', async () => {
  const result = await message('ITERA_NEXT_PAIR_CODE', { code: nodes.pairCodeInput.value });
  await loadSettings();
  return result;
}));
on(nodes.pairAutoButton, 'click', () => run('auto pair', async () => {
  const result = await message('ITERA_NEXT_PAIR_AUTO');
  await loadSettings();
  return result;
}));
on(nodes.userMessageAttachButton, 'click', () => nodes.userMessageFileInput?.click());
on(nodes.userMessageFileInput, 'change', () => {
  try {
    addSelectedUserMessageFiles(nodes.userMessageFileInput?.files);
  } catch (error) {
    if (nodes.userMessageFileInput) nodes.userMessageFileInput.value = '';
    setUserMessageStatus(error.message || 'Could not attach files.', 'error');
  }
});

const userMessageComposer = nodes.userMessageInput?.closest('.chat-composer');
if (userMessageComposer) {
  userMessageComposer.addEventListener('dragenter', (event) => {
    if (!userMessageCanAcceptFiles() || !userMessageDragContainsFiles(event)) return;
    event.preventDefault();
    userMessageFileDragDepth += 1;
    userMessageComposer.classList.add('is-file-dragover');
  });

  userMessageComposer.addEventListener('dragover', (event) => {
    if (!userMessageCanAcceptFiles() || !userMessageDragContainsFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    userMessageComposer.classList.add('is-file-dragover');
  });

  userMessageComposer.addEventListener('dragleave', () => {
    if (!userMessageFileDragDepth) return;
    userMessageFileDragDepth -= 1;
    if (userMessageFileDragDepth <= 0) clearUserMessageFileDragState();
  });

  userMessageComposer.addEventListener('drop', (event) => {
    if (!userMessageDragContainsFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    clearUserMessageFileDragState();
    if (!userMessageCanAcceptFiles()) return;

    try {
      addSelectedUserMessageFiles(event.dataTransfer?.files);
    } catch (error) {
      setUserMessageStatus(error.message || 'Could not attach files.', 'error');
    }
  });
}

document.addEventListener('dragend', clearUserMessageFileDragState);
window.addEventListener('blur', clearUserMessageFileDragState);
window.addEventListener('resize', autosizeUserMessageInput);
on(nodes.userMessageFiles, 'click', (event) => {
  const button = event.target?.closest?.('[data-user-message-file-remove]');
  if (!button || userMessageSendBusy) return;
  const index = Number(button.dataset.userMessageFileRemove);
  if (!Number.isInteger(index) || index < 0 || index >= selectedUserMessageFiles.length) return;
  selectedUserMessageFiles.splice(index, 1);
  renderSelectedUserMessageFiles();
});
on(nodes.userMessageInput, 'input', () => {
  autosizeUserMessageInput();
  syncUserMessageComposerState();
  scheduleUserMessageDraftSave();
});
on(nodes.userMessageInput, 'change', () => {
  autosizeUserMessageInput();
  syncUserMessageComposerState();
  scheduleUserMessageDraftSave();
});
on(nodes.userMessageInput, 'paste', (event) => {
  const files = userMessageClipboardFiles(event);
  if (files.length && userMessageCanAcceptFiles()) {
    event.preventDefault();
    event.stopPropagation();
    try {
      addSelectedUserMessageFiles(files);
    } catch (error) {
      setUserMessageStatus(error.message || 'Could not attach pasted files.', 'error');
    }
  }

  setTimeout(() => {
    autosizeUserMessageInput();
    syncUserMessageComposerState();
    scheduleUserMessageDraftSave();
  }, 0);
});
on(nodes.userMessageSendButton, 'click', () => run('send Activity input', createThreadFromActivityComposer));
on(nodes.activityLoadMoreButton, 'click', () => {
  loadMoreActivityFromPanel().catch((error) => log({ ok: false, error: error.message }, true));
});
function activityVisibleRecords() {
  return Array.isArray(lastActivityResult?.activityRecords) ? lastActivityResult.activityRecords : [];
}

function refreshActivityHandoffUi() {
  lastActivitySignature = '';
  renderActivityState(lastActivityResult);
}

function setActivityDragData(event, text = '', metadata = {}) {
  if (!event.dataTransfer || !text) return false;
  event.dataTransfer.effectAllowed = 'copy';
  event.dataTransfer.setData('text/plain', text);
  event.dataTransfer.setData('application/x-itera-activity-report', JSON.stringify({
    ...metadata,
    text
  }));
  return true;
}

on(nodes.activityBox, 'click', (event) => {
  const button = event.target?.closest?.('[data-activity-action]');
  if (button) {
    if (button.dataset.activityAction === 'open-thread') {
      event.preventDefault();
      event.stopPropagation();
      openThreadDetail(button.dataset.threadId, {
        replyMessageId: button.dataset.threadReplyId
      }).catch((error) => log({ ok: false, error: error.message }, true));
      return;
    }
    const item = button.closest('.activity-item');
    const target = activityTargetFromNode(item);
    event.preventDefault();
    event.stopPropagation();

    const originalLabel = button.textContent;
    button.disabled = true;
    button.textContent = 'Copying…';
    copyActivityResult(target)
      .then(() => {
        button.textContent = 'Copied';
        setTimeout(() => {
          if (button.isConnected) button.textContent = originalLabel;
        }, 1000);
      })
      .catch((error) => {
        button.textContent = originalLabel;
        log({ ok: false, error: error.message }, true);
      })
      .finally(() => {
        button.disabled = false;
      });
    return;
  }

  const summary = event.target?.closest?.('.activity-summary, .activity-message-summary');
  const item = summary?.closest?.('.activity-item');
  if (!summary || !item) return;
  event.preventDefault();
  event.stopPropagation();
  openActivityDetail(activityTargetFromNode(item))
    .catch((error) => log({ ok: false, error: error.message }, true));
});

on(nodes.activityBox, 'click', (event) => {
  const button = event.target?.closest?.('[data-activity-thread-reply-toggle]');
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();

  const threadId = String(button.dataset.threadId || '').trim();
  if (!threadId) return;
  const open = activityThreadReplyOpen.has(threadId);
  const currentForm = button.closest('.activity-item')?.querySelector('[data-activity-thread-reply-form]');
  const currentInput = currentForm?.querySelector('[data-activity-thread-reply-input]');
  if (open && currentInput) scheduleThreadDraftSave(threadId, currentInput.value);

  if (open) activityThreadReplyOpen.delete(threadId);
  else activityThreadReplyOpen.add(threadId);
  lastActivitySignature = '';
  renderActivityState(lastActivityResult);

  if (!open) {
    setTimeout(() => {
      restoreActivityThreadDrafts()
        .then(() => {
          const form = [...(nodes.activityBox?.querySelectorAll('[data-activity-thread-reply-form]') || [])]
            .find((item) => String(item.dataset.threadId || '') === threadId);
          const input = form?.querySelector('[data-activity-thread-reply-input]');
          autosizeComposerInput(input, 28, 120);
          input?.focus();
        })
        .catch(() => null);
    }, 0);
  }
});

on(nodes.activityBox, 'input', (event) => {
  const input = event.target?.closest?.('[data-activity-thread-reply-input]');
  if (!input) return;
  const form = input.closest('[data-activity-thread-reply-form]');
  autosizeComposerInput(input, 28, 120);
  scheduleThreadDraftSave(form?.dataset?.threadId, input.value);
  syncActivityThreadComposer(form);
});
on(nodes.activityBox, 'keydown', (event) => {
  const input = event.target?.closest?.('[data-activity-thread-reply-input]');
  if (!input || handleProjectSkillKeydown(event) || !enterConfirms(event)) return;
  event.preventDefault();
  input.closest('[data-activity-thread-reply-form]')?.requestSubmit();
});
on(nodes.activityBox, 'submit', (event) => {
  const form = event.target?.closest?.('[data-activity-thread-reply-form]');
  if (!form) return;
  event.preventDefault();
  event.stopPropagation();
  sendActivityThreadReply(form).catch((error) => log({ ok: false, error: error.message }, true));
});

on(nodes.activityBox, 'contextmenu', (event) => {
  const item = event.target?.closest?.('.activity-item');
  if (!item) return;
  showActivityContextMenu(event, item);
});
on(nodes.activityBox, 'dragstart', (event) => {
  if (event.target?.closest?.('button, textarea, input, select, a')) {
    event.preventDefault();
    return;
  }
  const report = event.target?.closest?.('[data-activity-report-drag]');
  if (!report) return;
  const mode = 'text';
  const dragKey = String(report.dataset.activityReportDragKey || '').trim();
  const text = String(report.dataset.activityReportText || '').trim();
  if (!setActivityDragData(event, text, { mode, dragKey })) {
    event.preventDefault();
    return;
  }

  const item = report.closest('.activity-item') || report;
  event.dataTransfer.setDragImage?.(item, 20, 20);
  item.classList.add('is-report-dragging');
});
on(nodes.activityBox, 'dragend', (event) => {
  event.target?.closest?.('.activity-item')?.classList.remove('is-report-dragging');
});
on(nodes.activityHandoffItems, 'click', (event) => {
  const chip = event.target?.closest?.('[data-handoff-file-id]');
  if (!chip) return;
  const id = String(chip.dataset.handoffFileId || '').trim();
  if (activityHandoffExcludedFiles.has(id)) activityHandoffExcludedFiles.delete(id);
  else activityHandoffExcludedFiles.add(id);
  refreshActivityHandoffUi();
});
on(nodes.activityHandoffTargets, 'dragstart', (event) => {
  const target = event.target?.closest?.('[data-activity-handoff-drag]');
  if (!target) return;
  const bundle = activityHandoffBundle(activityVisibleRecords());
  const started = setActivityDragData(event, bundle.text, {
    mode: 'handoff-text',
    reportCount: bundle.reports.length
  });

  if (!started) {
    event.preventDefault();
    return;
  }
  event.dataTransfer.setDragImage?.(target, 20, 20);
  target.classList.add('is-dragging');
});
on(nodes.activityHandoffTargets, 'dragend', (event) => {
  event.target?.closest?.('[data-activity-handoff-drag]')?.classList.remove('is-dragging');
});
on(nodes.activityHandoffTargets, 'click', (event) => {
  const target = event.target?.closest?.('[data-activity-handoff-action="attach-files"]');
  if (!target || target.disabled || activityHandoffAttachState?.status === 'attaching') return;
  event.preventDefault();
  const bundle = activityHandoffBundle(activityVisibleRecords());
  const files = bundle.selectedFileEntries.map((entry) => entry.spec);
  if (!files.length) return;

  activityHandoffAttachState = { status: 'attaching', fileCount: files.length, error: '' };
  renderActivityHandoffTray(activityVisibleRecords());
  run('attach selected Activity files', async () => {
    const windowId = await resolveSidepanelWindowId();
    const result = await message('ITERA_NEXT_ATTACH_ACTIVITY_FILES', {
      session: lastSession,
      files,
      windowId
    });
    if (!result?.ok) throw new Error(result?.error || 'Activity files were not attached.');
    return result;
  }).then((result) => {
    activityHandoffAttachState = result?.ok
      ? { status: 'attached', fileCount: result.fileCount || files.length, error: '' }
      : { status: 'failed', fileCount: files.length, error: result?.error || 'Unknown error' };
    renderActivityHandoffTray(activityVisibleRecords());
    setTimeout(() => {
      activityHandoffAttachState = null;
      renderActivityHandoffTray(activityVisibleRecords());
    }, 5000);
  });
});
on(nodes.userMessageInput, 'keydown', (event) => {
  if (handleProjectSkillKeydown(event) || !enterConfirms(event)) return;
  event.preventDefault();
  run('send Activity input', createThreadFromActivityComposer);
});
on(nodes.autoEnabledInput, 'change', () => {
  const enabled = nodes.autoEnabledInput.checked === true;
  saveAutoSetting(enabled).catch((error) => log({ ok: false, error: error.message }, true));
});

chrome.runtime.onMessage.addListener((message = {}) => {
  if (message.type !== 'ITERA_NEXT_ACTIVE_TAB_CHANGED') return;
  resolveSidepanelWindowId()
    .then((windowId) => {
      const changedWindowId = Number(message.windowId || 0) || null;
      if (changedWindowId && changedWindowId !== windowId) return null;
      return refreshAfterActiveTabChange(message.reason || 'tab-changed');
    })
    .catch((error) => log({ ok: false, error: error.message }, true));
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && nodes.projectsPanel?.hidden === false) closeProjectsView();
});

autosizeUserMessageInput();
syncUserMessageComposerState();

beginSessionTransition('startup');

setWorkspaceTab(activeWorkspaceTab);

periodicRefreshPromise = refreshState()
  .catch((error) => {
    renderSessionState({ ok: false, error: error.message });
    renderTasksState({ ok: false, error: error.message, items: [] });
    renderThreadsState({ ok: false, error: error.message, items: [], unreadCount: 0 });
    renderIdeasState({ ok: false, error: error.message, items: [] });
    renderArtifactsState({ ok: false, error: error.message, items: [] });
    renderProjectsState({ ok: false, error: error.message, workspaces: [], bindings: [] });
    renderPendingState({ ok: false, error: error.message, deliveries: [] });
    renderActivityState({
      ok: false,
      status: 'error',
      connected: false,
      error: error.message,
      activityRecords: []
    });
    renderAutoState({
      ok: false,
      enabled: nodes.autoEnabledInput.checked,
      running: false,
      error: error.message
    });
    renderRuntimeState({ ok: false, error: error.message, runtime: null });
    log({ ok: false, error: error.message }, true);
  })
  .finally(() => {
    periodicRefreshPromise = null;
  });