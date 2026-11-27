'use strict';

(function exposeIteraTasksUi(global) {
  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function compactText(value, limit = 180) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  }

  function normalizeTaskStatus(value = '') {
    const status = String(value || 'todo').trim().toLowerCase();
    return ['todo', 'doing', 'blocked', 'done', 'parked'].includes(status) ? status : 'todo';
  }

  function taskUnread(task = {}) {
    return task.seenAt === null;
  }

  function taskUnreadCount(tasks = []) {
    return (Array.isArray(tasks) ? tasks : []).filter(taskUnread).length;
  }

  function currentTaskQueueIndex(tasks = []) {
    const items = Array.isArray(tasks) ? tasks : [];
    const doingIndex = items.findIndex((task) => normalizeTaskStatus(task.status) === 'doing');
    if (doingIndex >= 0) return doingIndex;
    return items.findIndex((task) => normalizeTaskStatus(task.status) === 'todo');
  }

  function normalizeArchiveSort(value = 'newest') {
    return String(value || '').trim().toLowerCase() === 'oldest' ? 'oldest' : 'newest';
  }

  function taskArchiveTimestamp(task = {}) {
    return Date.parse(String(task.archivedAt || task.updatedAt || task.createdAt || '')) || 0;
  }

  function sortArchivedTasks(tasks = [], mode = 'newest') {
    const direction = normalizeArchiveSort(mode) === 'oldest' ? 1 : -1;
    return (Array.isArray(tasks) ? tasks : [])
      .map((task, index) => ({ task, index, timestamp: taskArchiveTimestamp(task) }))
      .sort((left, right) => direction * (left.timestamp - right.timestamp) || left.index - right.index)
      .map((item) => item.task);
  }

  function taskArchiveSortOptions(mode = 'newest') {
    const selected = normalizeArchiveSort(mode);
    return [
      ['newest', 'New first'],
      ['oldest', 'Old first']
    ].map(([value, label]) => (
      `<option value="${value}"${selected === value ? ' selected' : ''}>${label}</option>`
    )).join('');
  }

  function taskQueueLabel(queue = {}) {
    const id = String(queue.id || '').trim();
    const name = String(queue.name || id || 'Queue').trim();
    const count = Math.max(0, Number(queue.taskCount || 0) || 0);
    return `${name || id} · ${count}`;
  }

  function taskQueueOptions(queues = [], selectedId = '') {
    const selected = String(selectedId || '').trim();
    const items = (Array.isArray(queues) ? queues : [])
      .filter((queue) => queue && String(queue.id || '').trim());
    return items.length
      ? items.map((queue) => {
          const id = String(queue.id || '').trim();
          return `<option value="${escapeHtml(id)}"${id === selected ? ' selected' : ''}>${escapeHtml(taskQueueLabel(queue))}</option>`;
        }).join('')
      : '<option value="">No queues</option>';
  }

  function taskCreateFormHtml(queues = [], selectedId = '') {
    const queueId = String(selectedId || '').trim();
    return [
      '<form id="taskCreateForm" class="task-create-form" hidden>',
      `<input id="taskCreateQueueSelect" type="hidden" value="${escapeHtml(queueId)}">`,
      '<div class="project-skill-field">',
      '<input id="taskTitleInput" type="text" placeholder="Task title" autocomplete="off" spellcheck="false">',
      '<div id="taskTitleSkills" class="project-skill-picker" data-skill-picker data-skill-target="#taskTitleInput" hidden></div>',
      '</div>',
      '<div class="project-skill-field">',
      '<textarea id="taskNotesInput" rows="3" placeholder="User notes or completion criteria" spellcheck="false"></textarea>',
      '<div id="taskNotesSkills" class="project-skill-picker" data-skill-picker data-skill-target="#taskNotesInput" hidden></div>',
      '</div>',
      '<div class="task-create-footer">',
      '<span id="taskCreateStatus" class="task-create-status" aria-live="polite"></span>',
      '<div class="task-create-actions">',
      '<button id="taskCancelButton" type="button">Cancel</button>',
      '<button id="taskAddNextButton" type="button">Add next</button>',
      '<button id="taskAddLaterButton" type="submit">Add later</button>',
      '</div>',
      '</div>',
      '</form>'
    ].join('');
  }

  function taskStatusOptions(status = 'todo') {
    return [
      ['todo', 'Todo'],
      ['doing', 'Doing'],
      ['blocked', 'Blocked'],
      ['done', 'Done'],
      ['parked', 'Parked']
    ].map(([value, label]) => (
      `<option value="${value}"${status === value ? ' selected' : ''}>${label}</option>`
    )).join('');
  }

  function taskItemHtml(task = {}, options = {}) {
    const id = String(task.id || '').trim();
    const status = normalizeTaskStatus(task.status);
    const fullTitle = String(task.title || 'Untitled task').trim();
    const title = compactText(fullTitle, 140);
    const label = status === 'doing' ? 'Current' : status;
    const unread = taskUnread(task);
    const busy = options.busy === true;
    const archived = options.archived === true;
    const draggable = options.draggable === undefined
      ? !archived && !busy
      : options.draggable === true;

    return [
      `<article class="task-item is-${escapeHtml(status)}${unread ? ' is-unread' : ''}${busy ? ' is-busy' : ''}" data-task-id="${escapeHtml(id)}" data-task-draggable="${draggable ? 'true' : 'false'}" draggable="${draggable ? 'true' : 'false'}">`,
      `<button class="task-item-summary" type="button" data-task-open="${escapeHtml(id)}">`,
      `<span class="task-item-id" title="${escapeHtml(id)}">${escapeHtml(id)}</span>`,
      `<strong class="task-item-title" title="${escapeHtml(fullTitle)}">${escapeHtml(title)}</strong>`,
      `<span class="task-state-label">${escapeHtml(label)}</span>`,
      '</button>',
      '</article>'
    ].join('');
  }

  function taskListView(tasks = [], options = {}) {
    const items = (Array.isArray(tasks) ? tasks : [])
      .filter((task) => task && String(task.title || '').trim());
    const active = items.filter((task) => ['todo', 'doing', 'blocked'].includes(normalizeTaskStatus(task.status)));
    const activeCount = active.filter((task) => ['todo', 'doing'].includes(normalizeTaskStatus(task.status))).length;
    const blockedCount = active.filter((task) => normalizeTaskStatus(task.status) === 'blocked').length;
    const archiveSort = normalizeArchiveSort(options.archiveSort);
    const archived = sortArchivedTasks(
      items.filter((task) => ['done', 'parked'].includes(normalizeTaskStatus(task.status))),
      archiveSort
    );
    const busyId = String(options.busyId || '').trim();
    const mutationBusy = options.mutationBusy === true;

    return {
      items,
      active,
      archived,
      archiveSort,
      meta: [
        activeCount ? `${activeCount} active` : 'No active tasks',
        blockedCount ? `${blockedCount} blocked` : '',
        archived.length ? `${archived.length} archived` : ''
      ].filter(Boolean).join(' · '),
      html: [
        active.length
          ? `<div class="task-list">${active.map((task) => taskItemHtml(task, {
              busy: mutationBusy && String(task.id || '') === busyId,
              draggable: !mutationBusy
            })).join('')}</div>`
          : '',
        archived.length
          ? [
              `<details class="task-archive"${options.archiveOpen === true ? ' open' : ''}>`,
              `<summary>Archived <span>${archived.length}</span></summary>`,
              '<div class="task-archive-toolbar">',
              `<label>Sort <select data-task-archive-sort aria-label="Sort archived tasks">${taskArchiveSortOptions(archiveSort)}</select></label>`,
              '</div>',
              `<div class="task-list is-archive">${archived.map((task) => taskItemHtml(task, {
                archived: true,
                busy: mutationBusy && String(task.id || '') === busyId,
                draggable: false
              })).join('')}</div>`,
              '</details>'
            ].join('')
          : ''
      ].filter(Boolean).join('')
    };
  }

  function taskQueueSectionHtml(queue = {}, tasks = [], options = {}) {
    const queueId = String(queue.id || 'main').trim() || 'main';
    const name = String(queue.name || queueId).trim() || queueId;
    const selectedQueueId = String(options.selectedQueueId || '').trim();
    const selected = queueId === selectedQueueId;
    const mutable = queue.system !== true && queueId !== 'main';
    const collapsedIds = options.collapsedQueueIds instanceof Set
      ? options.collapsedQueueIds
      : new Set(Array.isArray(options.collapsedQueueIds) ? options.collapsedQueueIds : []);
    const collapsed = collapsedIds.has(queueId);
    const view = taskListView(tasks, {
      mutationBusy: options.mutationBusy === true,
      busyId: options.busyId,
      archiveSort: options.archiveSort,
      archiveOpen: options.archiveOpen === true
    });
    const sessionCount = Math.max(0, Number(queue.sessionCount || 0) || 0);
    const activeCount = view.active.filter((task) => ['todo', 'doing'].includes(normalizeTaskStatus(task.status))).length;
    const blockedCount = view.active.filter((task) => normalizeTaskStatus(task.status) === 'blocked').length;
    const meta = [
      activeCount ? `${activeCount} active` : 'No active tasks',
      blockedCount ? `${blockedCount} blocked` : '',
      options.showSessionCount !== false && sessionCount
        ? `${sessionCount} session${sessionCount === 1 ? '' : 's'}`
        : ''
    ].filter(Boolean).join(' · ');
    const selectionDisabled = options.selectionDisabled === true;
    const menuActions = [
      options.selectable === true && !selected
        ? `<button type="button" data-task-queue-select="${escapeHtml(queueId)}" data-task-queue-assign="${escapeHtml(queueId)}"${selectionDisabled ? ' disabled' : ''}>${escapeHtml(options.selectLabel || 'Use')}</button>`
        : '',
      options.manageable === true && mutable
        ? `<button type="button" data-task-queue-rename="${escapeHtml(queueId)}"${options.manageDisabled === true ? ' disabled' : ''}>Rename</button>`
        : '',
      options.manageable === true && mutable
        ? `<button class="is-danger" type="button" data-task-queue-delete="${escapeHtml(queueId)}"${options.manageDisabled === true ? ' disabled' : ''}>Delete</button>`
        : ''
    ].filter(Boolean).join('');

    return [
      `<section class="task-queue-section${selected ? ' is-assigned' : ''}${collapsed ? ' is-collapsed' : ''}" data-task-queue-id="${escapeHtml(queueId)}">`,
      '<header class="task-queue-head">',
      `<button class="task-queue-toggle" type="button" data-task-queue-toggle="${escapeHtml(queueId)}" aria-expanded="${collapsed ? 'false' : 'true'}">`,
      '<span class="task-queue-copy">',
      '<span class="task-queue-title-line">',
      `<strong>${escapeHtml(name)}</strong>`,
      selected ? `<span class="task-queue-current">${escapeHtml(options.selectedLabel || 'Current')}</span>` : '',
      view.archived.length ? `<span class="task-queue-archived">Archived ${view.archived.length}</span>` : '',
      '</span>',
      `<span class="task-queue-meta">${escapeHtml(meta)}</span>`,
      '</span>',
      '<span class="task-queue-chevron" aria-hidden="true">⌄</span>',
      '</button>',
      '<div class="task-queue-head-actions">',
      `<button class="task-queue-add-button" type="button" data-task-queue-add="${escapeHtml(queueId)}" aria-label="Add task to ${escapeHtml(name)}" title="Add task">+</button>`,
      menuActions
        ? [
            '<details class="task-queue-menu">',
            '<summary aria-label="Queue menu" title="Queue menu">⋯</summary>',
            `<div class="task-queue-menu-popover">${menuActions}</div>`,
            '</details>'
          ].join('')
        : '',
      '</div>',
      '</header>',
      '<div class="task-queue-content">',
      '<div class="task-queue-content-inner">',
      `<div class="task-create-slot" data-task-create-slot="${escapeHtml(queueId)}"></div>`,
      `<div class="task-queue-body${view.html ? '' : ' is-empty'}" data-task-queue-dropzone="${escapeHtml(queueId)}">`,
      view.html || `<div class="task-queue-empty">${escapeHtml(options.emptyLabel || 'No tasks in this queue')}</div>`,
      '</div>',
      '</div>',
      '</div>',
      '</section>'
    ].join('');
  }

  function taskQueuesView(queues = [], tasks = [], options = {}) {
    const queueItems = (Array.isArray(queues) ? queues : [])
      .filter((queue) => queue && String(queue.id || '').trim());
    const taskItems = (Array.isArray(tasks) ? tasks : [])
      .filter((task) => task && String(task.title || '').trim());
    const selectedQueueId = String(options.selectedQueueId || '').trim();
    const normalizedQueues = (queueItems.length
      ? queueItems
      : [{ id: 'main', name: 'Main', system: true, taskCount: taskItems.length, sessionCount: 0 }])
      .map((queue, index) => ({ queue, index }))
      .sort((left, right) => {
        const leftCurrent = String(left.queue.id || '') === selectedQueueId ? 0 : 1;
        const rightCurrent = String(right.queue.id || '') === selectedQueueId ? 0 : 1;
        return leftCurrent - rightCurrent || left.index - right.index;
      })
      .map(({ queue }) => queue);
    const activeCount = taskItems.filter((task) => ['todo', 'doing'].includes(normalizeTaskStatus(task.status))).length;
    const blockedCount = taskItems.filter((task) => normalizeTaskStatus(task.status) === 'blocked').length;

    return {
      queues: normalizedQueues,
      items: taskItems,
      activeCount,
      blockedCount,
      meta: [
        `${normalizedQueues.length} queue${normalizedQueues.length === 1 ? '' : 's'}`,
        activeCount ? `${activeCount} active` : 'No active tasks',
        blockedCount ? `${blockedCount} blocked` : '',
        `${taskItems.length} total`
      ].filter(Boolean).join(' · '),
      html: normalizedQueues.map((queue) => {
        const queueId = String(queue.id || 'main').trim() || 'main';
        const queueTasks = taskItems.filter((task) => String(task.queueId || 'main').trim() === queueId);
        return taskQueueSectionHtml(queue, queueTasks, options);
      }).join('')
    };
  }

  global.IteraTasksUi = Object.freeze({
    compactText,
    currentTaskQueueIndex,
    escapeHtml,
    normalizeArchiveSort,
    normalizeTaskStatus,
    sortArchivedTasks,
    taskCreateFormHtml,
    taskItemHtml,
    taskListView,
    taskQueueLabel,
    taskQueueOptions,
    taskQueueSectionHtml,
    taskQueuesView,
    taskStatusOptions,
    taskUnread,
    taskUnreadCount
  });
})(globalThis);
