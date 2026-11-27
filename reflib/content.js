(function initReflibContent() {
  'use strict';

  const REFLIB_CONTENT_VERSION = '0.5.1';
  if (window.__reflibContentLoaded) return;
  window.__reflibContentLoaded = REFLIB_CONTENT_VERSION;

  const Schema = globalThis.ReflibSchema;
  const Icons = globalThis.ReflibIcons;
  const RenderSnapshot = globalThis.ReflibRenderSnapshot;
  const HOST_ID = 'reflib-capture-root';
  const MAX_RECORDED_STATES = 32;
  const RECORD_SETTLE_MS = 280;
  const HOVER_SETTLE_MS = 160;
  const RECORD_EVENT_TYPES = ['click', 'input', 'change', 'submit', 'keydown', 'focusin', 'pointerover', 'pointerout'];
  const RELATED_OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"], [role="tree"], [popover]';
  const IMPORTANT_STYLE_PROPS = [
    'display',
    'position',
    'box-sizing',
    'width',
    'height',
    'margin',
    'padding',
    'border',
    'border-radius',
    'background',
    'color',
    'font',
    'font-family',
    'font-size',
    'font-weight',
    'line-height',
    'letter-spacing',
    'text-align',
    'text-transform',
    'box-shadow',
    'opacity',
    'transform',
    'transition',
    'z-index',
    'overflow',
    'gap',
    'align-items',
    'justify-content',
    'grid-template-columns',
    'grid-template-rows'
  ];

  const state = {
    active: false,
    selected: null,
    history: [],
    pendingCapture: null,
    host: null,
    shadow: null,
    outline: null,
    toolbar: null,
    crumbs: null,
    savePanel: null,
    recorderPanel: null,
    status: null,
    recording: null
  };

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    if (message.type === 'REFLIB_PING') {
      sendResponse({ ok: true, version: REFLIB_CONTENT_VERSION });
      return false;
    }

    if (message.type === 'REFLIB_START_CAPTURE') {
      startCapture();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  function startCapture() {
    if (state.active) {
      setStatus('Capture mode is already active.');
      return;
    }

    state.active = true;
    state.selected = null;
    state.history = [];
    state.pendingCapture = null;
    state.recording = null;
    ensureUi();
    addPickerListeners();
    setStatus('Hover an element, click to lock it, then save or record states.');
  }

  function stopCapture() {
    removePickerListeners();
    teardownRecording();
    state.active = false;
    state.selected = null;
    state.history = [];
    state.pendingCapture = null;
    state.recording = null;
    removeUi();
  }

  function addPickerListeners() {
    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
  }

  function removePickerListeners() {
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
  }

  function onMouseMove(event) {
    if (!state.active || state.selected || event.target === state.host) return;
    const target = findElementAt(event.clientX, event.clientY);
    if (!target) return;
    updateSelection(target, { pushHistory: false, status: 'Click to select this element.' });
  }

  function onClick(event) {
    if (!state.active) return;
    if (isInsideReflibUi(event)) return;

    const target = findElementAt(event.clientX, event.clientY);
    if (!target) return;

    event.preventDefault();
    event.stopPropagation();
    updateSelection(target, { pushHistory: true, status: 'Element selected. Move to parent or save it.' });
  }

  function onKeyDown(event) {
    if (!state.active) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      stopCapture();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      selectParent();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      prepareSave();
    }
  }

  function findElementAt(clientX, clientY) {
    const previousPointerEvents = state.host ? state.host.style.pointerEvents : '';
    if (state.host) state.host.style.pointerEvents = 'none';
    const target = document.elementFromPoint(clientX, clientY);
    if (state.host) state.host.style.pointerEvents = previousPointerEvents;
    if (!target || target === document.documentElement || target === document.body) return target;
    if (target.closest && target.closest(`#${HOST_ID}`)) return null;
    const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
    return normalizePickerTarget(element);
  }

  function normalizePickerTarget(element) {
    if (!element || !element.closest) return element;
    const codeBlock = element.closest('pre');
    if (codeBlock && codeBlock.querySelector('code')) return codeBlock;
    return element;
  }

  function isInsideReflibUi(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    return path.includes(state.host);
  }

  function updateSelection(element, options) {
    if (!element || element === state.host) return;
    if (options && options.pushHistory && state.selected && state.selected !== element) {
      state.history.push(state.selected);
    }

    state.selected = element;
    state.pendingCapture = null;
    removeSavePanel();
    updateOutline();
    updateToolbar();
    updateBreadcrumbs();
    if (options && options.status) setStatus(options.status);
  }

  function selectParent() {
    if (!state.selected || !state.selected.parentElement) return;
    const parent = state.selected.parentElement;
    if (parent === document.documentElement) return;
    state.history.push(state.selected);
    updateSelection(parent, { pushHistory: false, status: 'Moved to parent element.' });
  }

  function selectBack() {
    const previous = state.history.pop();
    if (!previous || !document.documentElement.contains(previous)) {
      setStatus('No previous element in this capture session.');
      return;
    }
    updateSelection(previous, { pushHistory: false, status: 'Returned to the previous element.' });
  }

  function ensureUi() {
    if (state.host && state.shadow) return;

    const host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = getShadowCss();

    const outline = document.createElement('div');
    outline.className = 'outline';

    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';
    toolbar.innerHTML = [
      `<button type="button" data-action="record">${iconMarkup('circleDot')}<span>Record</span></button>`,
      `<button type="button" data-action="save">${iconMarkup('save')}<span>Save</span></button>`,
      `<button type="button" data-action="parent">${iconMarkup('chevronUp')}<span>Parent</span></button>`,
      `<button type="button" data-action="back">${iconMarkup('undo2')}<span>Back</span></button>`,
      `<button type="button" data-action="cancel">${iconMarkup('x')}<span>Cancel</span></button>`
    ].join('');

    const crumbs = document.createElement('div');
    crumbs.className = 'crumbs';

    const status = document.createElement('div');
    status.className = 'status';

    const recorderPanel = document.createElement('div');
    recorderPanel.className = 'recorder-panel';
    recorderPanel.hidden = true;
    recorderPanel.innerHTML = [
      '<span class="recorder-live"><span class="recorder-dot"></span><span>Recording</span></span>',
      '<strong data-record-count>0 states</strong>',
      `<button type="button" data-action="stop-recording">${iconMarkup('square')}<span>Stop</span></button>`
    ].join('');

    shadow.append(style, outline, toolbar, crumbs, status, recorderPanel);
    document.documentElement.appendChild(host);

    toolbar.addEventListener('click', onToolbarClick);
    crumbs.addEventListener('click', onBreadcrumbClick);
    recorderPanel.addEventListener('click', onRecorderPanelClick);

    state.host = host;
    state.shadow = shadow;
    state.outline = outline;
    state.toolbar = toolbar;
    state.crumbs = crumbs;
    state.recorderPanel = recorderPanel;
    state.status = status;
  }

  function removeUi() {
    if (state.host) state.host.remove();
    state.host = null;
    state.shadow = null;
    state.outline = null;
    state.toolbar = null;
    state.crumbs = null;
    state.savePanel = null;
    state.recorderPanel = null;
    state.status = null;
  }

  function onToolbarClick(event) {
    const button = event.target.closest('button');
    if (!button) return;
    const action = button.getAttribute('data-action');
    if (action === 'record') startRecording();
    if (action === 'save') prepareSave();
    if (action === 'parent') selectParent();
    if (action === 'back') selectBack();
    if (action === 'cancel') stopCapture();
  }

  function onRecorderPanelClick(event) {
    const button = event.target.closest('button[data-action="stop-recording"]');
    if (button) stopRecording();
  }

  function onBreadcrumbClick(event) {
    const button = event.target.closest('button[data-index]');
    if (!button || !state.selected) return;
    const path = getElementPath(state.selected);
    const index = Number(button.getAttribute('data-index'));
    const element = path[index];
    if (!element) return;
    state.history.push(state.selected);
    updateSelection(element, { pushHistory: false, status: 'Moved through breadcrumb path.' });
  }

  function updateOutline() {
    if (!state.selected || !state.outline) return;
    const rect = state.selected.getBoundingClientRect();
    state.outline.style.left = `${Math.max(0, rect.left)}px`;
    state.outline.style.top = `${Math.max(0, rect.top)}px`;
    state.outline.style.width = `${Math.max(0, rect.width)}px`;
    state.outline.style.height = `${Math.max(0, rect.height)}px`;
  }

  function updateToolbar() {
    if (!state.selected || !state.toolbar) return;
    const rect = state.selected.getBoundingClientRect();
    const top = Math.max(12, Math.min(window.innerHeight - 68, rect.top - 46));
    const left = Math.max(12, Math.min(window.innerWidth - 460, rect.left));
    state.toolbar.style.transform = `translate(${left}px, ${top}px)`;
  }

  function updateBreadcrumbs() {
    if (!state.selected || !state.crumbs) return;
    const path = getElementPath(state.selected);
    const visibleStart = Math.max(0, path.length - 7);
    state.crumbs.innerHTML = path
      .slice(visibleStart)
      .map((element, offset) => {
        const index = visibleStart + offset;
        return `<button type="button" data-index="${index}">${escapeHtml(labelElement(element))}</button>`;
      })
      .join('<span>/</span>');
  }

  function setStatus(text) {
    if (state.status) state.status.textContent = text;
  }

  function startRecording() {
    if (!state.selected || !RenderSnapshot) {
      setStatus('Select an element before recording.');
      return;
    }

    const root = state.selected;
    const rootSelector = getUniqueSelector(root);
    state.recording = {
      active: true,
      root,
      rootSelector,
      pageSnapshot: null,
      pageSnapshotPromise: capturePageSnapshot(rootSelector).catch(() => null),
      viewport: getViewportSnapshot(),
      startedAt: Schema.nowIso(),
      endedAt: null,
      states: [],
      transitions: [],
      fingerprints: new Set(),
      relatedElements: new Set(),
      lastAction: { type: 'initial', label: 'Initial' },
      timer: null,
      hoverTimer: null,
      observer: null
    };

    removePickerListeners();
    if (state.outline) state.outline.hidden = true;
    if (state.toolbar) state.toolbar.hidden = true;
    if (state.crumbs) state.crumbs.hidden = true;
    if (state.recorderPanel) state.recorderPanel.hidden = false;

    captureRecordedState(state.recording.lastAction);
    addRecorderListeners();
    state.recording.observer = new MutationObserver(onRecordedMutations);
    state.recording.observer.observe(document.body || document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true
    });
    updateRecorderPanel();
    setStatus('Recording element states. Interact with the page, then press Stop.');
  }

  function addRecorderListeners() {
    RECORD_EVENT_TYPES.forEach((type) => document.addEventListener(type, onRecordedEvent, true));
  }

  function removeRecorderListeners() {
    RECORD_EVENT_TYPES.forEach((type) => document.removeEventListener(type, onRecordedEvent, true));
  }

  function onRecordedEvent(event) {
    const recording = state.recording;
    if (!recording || !recording.active || isInsideReflibUi(event)) return;

    const target = event.target && event.target.nodeType === Node.ELEMENT_NODE ? event.target : event.target && event.target.parentElement;
    if (target) rememberRelatedElement(target);

    recording.lastAction = describeRecordedAction(event, target);
    if (event.type === 'pointerover') {
      scheduleHoverState(recording.lastAction);
    } else {
      if (recording.hoverTimer) clearTimeout(recording.hoverTimer);
      recording.hoverTimer = null;
      scheduleRecordedState(recording.lastAction);
    }
  }

  function onRecordedMutations(mutations) {
    const recording = state.recording;
    if (!recording || !recording.active) return;
    const root = getRecordingRoot();
    let relevant = false;

    for (const mutation of mutations) {
      const target = mutation.target && mutation.target.nodeType === Node.ELEMENT_NODE
        ? mutation.target
        : mutation.target && mutation.target.parentElement;
      if (target && root && (target === root || root.contains(target))) relevant = true;
      if (target && Array.from(recording.relatedElements).some((element) => element === target || element.contains(target))) relevant = true;

      for (const node of mutation.addedNodes || []) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const element = node;
        if (element.matches(RELATED_OVERLAY_SELECTOR)) {
          recording.relatedElements.add(element);
          relevant = true;
        }
        element.querySelectorAll(RELATED_OVERLAY_SELECTOR).forEach((overlay) => {
          recording.relatedElements.add(overlay);
          relevant = true;
        });
      }
    }

    if (relevant) scheduleRecordedState(recording.lastAction || { type: 'mutation', label: 'DOM change' });
  }

  function scheduleRecordedState(action) {
    const recording = state.recording;
    if (!recording || !recording.active || recording.states.length >= MAX_RECORDED_STATES) return;
    if (recording.timer) clearTimeout(recording.timer);
    recording.timer = setTimeout(() => {
      recording.timer = null;
      captureRecordedState(action);
    }, RECORD_SETTLE_MS);
  }

  function scheduleHoverState(action) {
    const recording = state.recording;
    if (!recording || !recording.active || recording.states.length >= MAX_RECORDED_STATES) return;
    if (recording.hoverTimer) clearTimeout(recording.hoverTimer);
    recording.hoverTimer = setTimeout(() => {
      recording.hoverTimer = null;
      captureRecordedState(action);
    }, HOVER_SETTLE_MS);
  }

  function captureRecordedState(action) {
    const recording = state.recording;
    const root = getRecordingRoot();
    if (!recording || !root || recording.states.length >= MAX_RECORDED_STATES) return false;

    const relatedElements = getRelatedStateElements(root);
    const patch = RenderSnapshot.createElementPatch(root, location.href, relatedElements);
    if (!patch || !patch.html) return false;
    const fingerprint = hashString(`${patch.html}\n${patch.companions.map((item) => item.html).join('\n')}`);
    if (recording.fingerprints.has(fingerprint)) return false;

    const previous = recording.states[recording.states.length - 1] || null;
    const recordedState = {
      id: Schema.makeId('state'),
      label: action && action.label ? action.label : `State ${recording.states.length + 1}`,
      createdAt: Schema.nowIso(),
      action: sanitizeRecordedAction(action),
      fingerprint,
      patch
    };

    recording.states.push(recordedState);
    recording.fingerprints.add(fingerprint);
    if (previous) {
      recording.transitions.push({
        from: previous.id,
        to: recordedState.id,
        action: recordedState.action,
        createdAt: recordedState.createdAt
      });
    }
    updateRecorderPanel();
    return true;
  }

  function getRecordingRoot() {
    const recording = state.recording;
    if (!recording) return null;
    if (recording.root && recording.root.isConnected) return recording.root;

    try {
      const replacement = document.querySelector(recording.rootSelector);
      if (replacement) recording.root = replacement;
    } catch (_error) {
      return null;
    }
    return recording.root && recording.root.isConnected ? recording.root : null;
  }

  function rememberRelatedElement(target) {
    const recording = state.recording;
    const root = getRecordingRoot();
    if (!recording || !root || root.contains(target)) return;
    const overlay = target.closest && target.closest(RELATED_OVERLAY_SELECTOR);
    if (overlay) recording.relatedElements.add(overlay);
  }

  function getRelatedStateElements(root) {
    const recording = state.recording;
    const related = new Set();
    if (!recording) return [];

    for (const element of recording.relatedElements) {
      if (element && element.isConnected && !root.contains(element)) related.add(element);
    }

    for (const owner of [root, ...root.querySelectorAll('[aria-controls], [aria-owns]')]) {
      const ids = `${owner.getAttribute('aria-controls') || ''} ${owner.getAttribute('aria-owns') || ''}`.trim().split(/\s+/).filter(Boolean);
      ids.forEach((id) => {
        const element = document.getElementById(id);
        if (element && element.isConnected && !root.contains(element)) related.add(element);
      });
    }

    return Array.from(related).slice(0, 8);
  }

  function describeRecordedAction(event, target) {
    const type = event.type;
    const targetLabel = target ? labelElement(target) : 'page';
    const targetSelector = target ? getRecordedTargetSelector(target) : '';
    if (type === 'keydown') return { type, key: event.key, target: targetLabel, targetSelector, label: `Key ${event.key}` };
    if (type === 'pointerover') return { type, target: targetLabel, targetSelector, label: `Hover ${targetLabel}` };
    if (type === 'pointerout') return { type, target: targetLabel, targetSelector, label: `Leave ${targetLabel}` };
    if (type === 'focusin') return { type, target: targetLabel, targetSelector, label: `Focus ${targetLabel}` };
    if (type === 'input') return { type, target: targetLabel, targetSelector, label: `Input ${targetLabel}` };
    if (type === 'change') return { type, target: targetLabel, targetSelector, label: `Change ${targetLabel}` };
    if (type === 'submit') return { type, target: targetLabel, targetSelector, label: `Submit ${targetLabel}` };
    return { type, target: targetLabel, targetSelector, label: `Click ${targetLabel}` };
  }

  function getRecordedTargetSelector(target) {
    const root = getRecordingRoot();
    if (!root || !target) return '';
    const snapshotRoots = [root, ...getRelatedStateElements(root)];

    for (let rootIndex = 0; rootIndex < snapshotRoots.length; rootIndex += 1) {
      const snapshotRoot = snapshotRoots[rootIndex];
      if (target !== snapshotRoot && !snapshotRoot.contains(target)) continue;
      const nodes = [snapshotRoot, ...snapshotRoot.querySelectorAll('*')];
      const nodeIndex = nodes.indexOf(target);
      if (nodeIndex >= 0) return `[data-reflib-node="r${rootIndex}-${nodeIndex}"]`;
    }

    return getUniqueSelector(target);
  }

  function sanitizeRecordedAction(action) {
    return {
      type: String(action && action.type || 'unknown'),
      target: String(action && action.target || ''),
      targetSelector: String(action && action.targetSelector || ''),
      key: String(action && action.key || ''),
      label: String(action && action.label || '')
    };
  }

  function hashString(value) {
    const text = String(value || '');
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function updateRecorderPanel() {
    const recording = state.recording;
    if (!recording || !state.recorderPanel) return;
    const count = recording.states.length;
    const counter = state.recorderPanel.querySelector('[data-record-count]');
    if (counter) counter.textContent = `${count} ${count === 1 ? 'state' : 'states'}`;
  }

  async function stopRecording() {
    const recording = state.recording;
    if (!recording || !recording.active) return;
    if (recording.timer) {
      clearTimeout(recording.timer);
      recording.timer = null;
    }
    if (recording.hoverTimer) {
      clearTimeout(recording.hoverTimer);
      recording.hoverTimer = null;
    }
    captureRecordedState(recording.lastAction || { type: 'stop', label: 'Final' });
    recording.active = false;
    recording.endedAt = Schema.nowIso();
    teardownRecording();

    const root = getRecordingRoot();
    if (!root) {
      setStatus('The recorded element disappeared before it could be saved.');
      return;
    }
    state.selected = root;
    if (state.recorderPanel) state.recorderPanel.hidden = true;

    setStatus('Preparing recorded reference...');
    try {
      const capture = await captureCurrentViewport(root);
      state.pendingCapture = capture;
      showSavePanel(capture);
      setStatus(`${recording.states.length} unique states recorded. Add metadata, then save.`);
    } catch (error) {
      setStatus(`Capture failed: ${error.message}`);
    }
  }

  function teardownRecording() {
    const recording = state.recording;
    removeRecorderListeners();
    if (!recording) return;
    if (recording.timer) clearTimeout(recording.timer);
    recording.timer = null;
    if (recording.hoverTimer) clearTimeout(recording.hoverTimer);
    recording.hoverTimer = null;
    if (recording.observer) recording.observer.disconnect();
    recording.observer = null;
  }

  async function prepareSave() {
    if (!state.selected) {
      setStatus('Select an element before saving.');
      return;
    }

    setStatus('Capturing selected reference...');
    try {
      const capture = await captureCurrentViewport(state.selected);
      state.pendingCapture = capture;
      showSavePanel(capture);
      setStatus('Add optional metadata, then save.');
    } catch (error) {
      setStatus(`Capture failed: ${error.message}`);
    }
  }

  async function captureCurrentViewport(element) {
    const response = await chromeSendMessage({ type: 'REFLIB_CAPTURE_VISIBLE' });
    if (!response || !response.ok) {
      throw new Error(response && response.error ? response.error : 'No screenshot returned');
    }

    const image = await loadImage(response.dataUrl);
    const deviceScale = image.naturalWidth / Math.max(1, window.innerWidth);
    const rect = element.getBoundingClientRect();
    const crop = cropImage(image, rect, deviceScale, 1400, 0.88);
    const viewport = resizeImage(image, 1800, 0.78);

    return {
      selectedImageDataUrl: crop,
      viewportImageDataUrl: viewport,
      capturedAt: Schema.nowIso()
    };
  }

  function showSavePanel(capture) {
    removeSavePanel();
    const recordedStateCount = state.recording && state.recording.states ? state.recording.states.length : 0;
    const panel = document.createElement('form');
    panel.className = 'save-panel';
    panel.innerHTML = [
      '<div class="panel-head">',
      `<strong>${recordedStateCount ? 'Save recorded reference' : 'Save reference'}</strong>`,
      `<span>${escapeHtml(labelElement(state.selected))}${recordedStateCount ? ` / ${recordedStateCount} states` : ''}</span>`,
      '</div>',
      capture.selectedImageDataUrl ? `<img alt="" src="${capture.selectedImageDataUrl}">` : '',
      '<label>Collections<input name="collections" type="text" placeholder="Navigation, Dashboard" autocomplete="off"></label>',
      '<label>Tags<input name="tags" type="text" placeholder="nav, header, layout" autocomplete="off"></label>',
      '<label>Note<textarea name="note" rows="3" placeholder="What is worth remembering?"></textarea></label>',
      '<div class="panel-actions">',
      recordedStateCount ? '' : `<button type="button" data-action="save-continue">${iconMarkup('archive')}<span>Save & continue</span></button>`,
      `<button type="submit">${iconMarkup('save')}<span>Save</span></button>`,
      '</div>'
    ].join('');

    panel.addEventListener('submit', async (event) => {
      event.preventDefault();
      await savePendingReference(panel, { continueCapture: false });
    });
    panel.addEventListener('click', async (event) => {
      const button = event.target.closest('button[data-action="save-continue"]');
      if (!button) return;
      event.preventDefault();
      await savePendingReference(panel, { continueCapture: true });
    });

    state.shadow.appendChild(panel);
    state.savePanel = panel;
  }

  function removeSavePanel() {
    if (state.savePanel) state.savePanel.remove();
    state.savePanel = null;
  }

  async function savePendingReference(panel, options) {
    if (!state.selected || !state.pendingCapture) return;
    const form = new FormData(panel);
    setStatus('Building safe HTML snapshots...');

    try {
      const reference = await buildReference({
        collections: form.get('collections'),
        tags: form.get('tags'),
        note: form.get('note'),
        capture: state.pendingCapture
      });
      const response = await chromeSendMessage({ type: 'REFLIB_SAVE_REFERENCE', reference });
      if (!response || !response.ok) throw new Error(response && response.error ? response.error : 'Capsule storage failed.');
    } catch (error) {
      setStatus(`Save failed: ${error.message}`);
      return;
    }

    setStatus('Saved to Reflib.');
    if (options && options.continueCapture) {
      state.selected = null;
      state.pendingCapture = null;
      removeSavePanel();
      updateOutlineForIdle();
      return;
    }
    stopCapture();
  }

  async function buildReference(input) {
    if (!RenderSnapshot) throw new Error('HTML snapshot renderer is unavailable.');

    const selectedHtml = Schema.clampText(state.selected.outerHTML, Schema.MAX_TEXT_CHARS);
    const selectedText = Schema.clampText(state.selected.textContent, Schema.MAX_TEXT_CHARS);
    const embeddedFonts = await fetchEmbeddedFonts();
    const rootSelector = state.recording ? state.recording.rootSelector : getUniqueSelector(state.selected);
    let pageSnapshot = state.recording && state.recording.pageSnapshot;
    if (!pageSnapshot && state.recording && state.recording.pageSnapshotPromise) {
      pageSnapshot = await state.recording.pageSnapshotPromise;
    }
    if (!pageSnapshot) pageSnapshot = await capturePageSnapshot(rootSelector);
    const viewport = state.recording && state.recording.viewport ? state.recording.viewport : getViewportSnapshot();
    const recording = serializeRecording() || createSingleStateRecording();
    const rect = state.selected.getBoundingClientRect();

    return Schema.createReference({
      collections: input.collections,
      tags: input.tags,
      note: input.note,
      sourceUrl: location.href,
      sourceTitle: document.title,
      sourceDomain: Schema.domainFromUrl(location.href),
      selection: {
        label: labelElement(state.selected),
        tagName: state.selected.tagName.toLowerCase(),
        selector: getUniqueSelector(state.selected),
        domPath: getElementPath(state.selected).map(labelElement),
        bounds: {
          x: Math.round(rect.left + window.scrollX),
          y: Math.round(rect.top + window.scrollY),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        },
        viewportBounds: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        },
        text: selectedText,
        outerHTML: selectedHtml,
        computedStyle: getComputedStyleSnapshot(state.selected),
        ancestorStyles: getElementPath(state.selected).slice(-4).map((element) => ({
          label: labelElement(element),
          computedStyle: getComputedStyleSnapshot(element)
        }))
      },
      snapshot: {
        pageChars: pageSnapshot && pageSnapshot.html ? pageSnapshot.html.length : 0,
        nodeCount: pageSnapshot ? pageSnapshot.nodeCount : 0,
        viewport
      },
      recordingSummary: {
        stateCount: recording.states.length,
        transitionCount: recording.transitions.length
      },
      capsule: {
        version: 1,
        page: pageSnapshot,
        viewport,
        capture: {
          selectedImageDataUrl: String(input.capture && input.capture.selectedImageDataUrl || ''),
          viewportImageDataUrl: String(input.capture && input.capture.viewportImageDataUrl || '')
        },
        fontCss: embeddedFonts.css,
        embeddedFonts: {
          fileCount: embeddedFonts.fileCount,
          byteCount: embeddedFonts.byteCount
        },
        recording
      }
    });
  }

  async function capturePageSnapshot(selectionSelector) {
    const styleSources = await captureStyleSources();
    return RenderSnapshot.createPageSnapshot(document, location.href, selectionSelector, styleSources);
  }

  function createSingleStateRecording() {
    const patch = RenderSnapshot.createElementPatch(state.selected, location.href, []);
    const createdAt = Schema.nowIso();
    return {
      version: 2,
      startedAt: createdAt,
      endedAt: createdAt,
      states: [{
        id: Schema.makeId('state'),
        label: 'Initial',
        createdAt,
        action: sanitizeRecordedAction({ type: 'initial', label: 'Initial' }),
        fingerprint: hashString(patch && patch.html),
        patch
      }],
      transitions: []
    };
  }

  function getViewportSnapshot() {
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY)
    };
  }

  function serializeRecording() {
    const recording = state.recording;
    if (!recording || !recording.states.length) return null;
    return {
      version: 2,
      startedAt: recording.startedAt,
      endedAt: recording.endedAt || Schema.nowIso(),
      states: recording.states,
      transitions: recording.transitions
    };
  }

  async function fetchEmbeddedFonts() {
    const stylesheetUrls = Array.from(document.styleSheets)
      .map((sheet) => sheet.href)
      .filter(Boolean);
    const usedFamilies = getUsedFontFamilies();
    const inlineFontCss = Array.from(document.querySelectorAll('style'))
      .map((style) => style.textContent || '')
      .filter((css) => /@font-face/i.test(css))
      .join('\n')
      .slice(0, 1000000);
    const response = await chromeSendMessage({
      type: 'REFLIB_EMBED_FONTS',
      sourceUrl: location.href,
      stylesheetUrls,
      usedFamilies,
      inlineFontCss
    });

    if (!response || !response.ok) return { css: '', fileCount: 0, byteCount: 0 };
    return {
      css: String(response.css || ''),
      fileCount: Number(response.fileCount || 0),
      byteCount: Number(response.byteCount || 0)
    };
  }

  async function captureStyleSources() {
    const styleNodes = Array.from(document.querySelectorAll('style,link[rel~="stylesheet" i]'));
    const sources = [];
    const remoteSheets = [];
    const sheets = Array.from(document.styleSheets || []);

    sheets.forEach((sheet) => {
      const ownerNode = sheet.ownerNode;
      const nodeIndex = ownerNode ? styleNodes.indexOf(ownerNode) : -1;
      if (sheet.disabled || nodeIndex < 0) return;

      let css = '';
      try {
        css = Array.from(sheet.cssRules || []).map((rule) => rule.cssText).join('\n');
      } catch (_error) {
        // Cross-origin stylesheets expose their URL but not their CSSOM.
      }

      const baseUrl = sheet.href || location.href;
      const media = sheet.media && sheet.media.mediaText || ownerNode && ownerNode.media || '';
      if (css) {
        sources.push({ nodeIndex, css, baseUrl, media });
      } else if (sheet.href && nodeIndex >= 0) {
        remoteSheets.push({ nodeIndex, url: sheet.href, baseUrl, media });
      }
    });

    for (const sheet of Array.from(document.adoptedStyleSheets || [])) {
      let css = '';
      try {
        css = Array.from(sheet.cssRules || []).map((rule) => rule.cssText).join('\n');
      } catch (_error) {
        css = '';
      }
      if (css) sources.push({ nodeIndex: -1, css, baseUrl: location.href, media: '' });
    }

    if (!remoteSheets.length) return sources;
    const response = await chromeSendMessage({
      type: 'REFLIB_CAPTURE_STYLES',
      sourceUrl: location.href,
      stylesheetUrls: remoteSheets.map((sheet) => sheet.url)
    });
    if (!response || !response.ok || !Array.isArray(response.styles)) return sources;

    const fetchedByUrl = new Map(response.styles.map((style) => [style.url, style.css]));
    remoteSheets.forEach((sheet) => {
      const css = fetchedByUrl.get(sheet.url);
      if (css) sources.push({ ...sheet, css });
    });
    return sources;
  }

  function getUsedFontFamilies() {
    const families = new Set();
    if (document.fonts && typeof document.fonts.forEach === 'function') {
      document.fonts.forEach((font) => {
        const family = String(font.family || '').replace(/^['"]|['"]$/g, '').trim();
        if (family) families.add(family);
      });
    }

    for (const element of [state.selected, ...state.selected.querySelectorAll('*')].slice(0, 2000)) {
      const familyList = getComputedStyle(element).fontFamily || '';
      for (const family of familyList.split(',')) {
        const normalized = family.replace(/^\s*['"]|['"]\s*$/g, '').trim();
        if (normalized) families.add(normalized);
      }
    }
    return Array.from(families).slice(0, 80);
  }

  function updateOutlineForIdle() {
    if (state.outline) {
      state.outline.style.width = '0px';
      state.outline.style.height = '0px';
    }
  }

  function getComputedStyleSnapshot(element) {
    const style = window.getComputedStyle(element);
    const result = {};
    for (const prop of IMPORTANT_STYLE_PROPS) {
      result[prop] = style.getPropertyValue(prop);
    }
    return result;
  }

  function getElementPath(element) {
    const path = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE) {
      path.unshift(current);
      if (current === document.documentElement) break;
      current = current.parentElement;
    }
    return path;
  }

  function labelElement(element) {
    if (!element) return '';
    const tag = element.tagName.toLowerCase();
    const id = element.id ? `#${element.id}` : '';
    const firstClass = element.classList && element.classList.length ? `.${element.classList[0]}` : '';
    return `${tag}${id}${firstClass}`;
  }

  function getUniqueSelector(element) {
    if (element.id && document.querySelectorAll(`#${escapeCss(element.id)}`).length === 1) {
      return `#${escapeCss(element.id)}`;
    }

    const segments = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
      let segment = current.tagName.toLowerCase();
      if (current.classList.length) {
        segment += `.${Array.from(current.classList).slice(0, 2).map(escapeCss).join('.')}`;
      }
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
        if (siblings.length > 1) segment += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      }
      segments.unshift(segment);
      current = parent;
    }
    const selector = segments.join(' > ');
    try {
      if (document.querySelectorAll(selector).length === 1) return selector;
    } catch (_error) {
      return selector;
    }

    const indexedSegments = [];
    current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
      let segment = current.tagName.toLowerCase();
      if (current.classList.length) {
        segment += `.${Array.from(current.classList).slice(0, 2).map(escapeCss).join('.')}`;
      }
      const parent = current.parentElement;
      if (parent) segment += `:nth-child(${Array.from(parent.children).indexOf(current) + 1})`;
      indexedSegments.unshift(segment);
      current = parent;
    }
    return indexedSegments.join(' > ');
  }

  function escapeCss(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function escapeHtml(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function iconMarkup(name) {
    return Icons && typeof Icons.svg === 'function' ? Icons.svg(name) : '';
  }

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Unable to load screenshot'));
      image.src = dataUrl;
    });
  }

  function cropImage(image, rect, scale, maxDimension, quality) {
    const sourceX = Math.max(0, Math.round(rect.left * scale));
    const sourceY = Math.max(0, Math.round(rect.top * scale));
    const sourceWidth = Math.max(1, Math.round(rect.width * scale));
    const sourceHeight = Math.max(1, Math.round(rect.height * scale));
    const limitedWidth = Math.min(sourceWidth, image.naturalWidth - sourceX);
    const limitedHeight = Math.min(sourceHeight, image.naturalHeight - sourceY);
    const ratio = Math.min(1, maxDimension / Math.max(limitedWidth, limitedHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(limitedWidth * ratio));
    canvas.height = Math.max(1, Math.round(limitedHeight * ratio));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, sourceX, sourceY, limitedWidth, limitedHeight, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', quality);
  }

  function resizeImage(image, maxDimension, quality) {
    const ratio = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', quality);
  }

  function chromeSendMessage(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        resolve(error ? { ok: false, error: error.message } : response);
      });
    });
  }

  function getShadowCss() {
    return `
      :host {
        all: initial;
        position: fixed;
        inset: 0;
        z-index: 2147483647;
        pointer-events: none;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: #1d1d1f;
      }
      .outline {
        position: fixed;
        box-sizing: border-box;
        border: 2px solid #1d1d1f;
        background: rgba(255, 255, 255, 0.12);
        box-shadow: 0 0 0 99999px rgba(14, 16, 18, 0.18);
        pointer-events: none;
      }
      .toolbar {
        position: fixed;
        top: 0;
        left: 0;
        display: flex;
        gap: 6px;
        align-items: center;
        padding: 6px;
        border: 1px solid rgba(29, 29, 31, 0.16);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 12px 32px rgba(14, 16, 18, 0.16);
        pointer-events: auto;
      }
      button {
        all: initial;
        box-sizing: border-box;
        height: 30px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        padding: 0 10px;
        border-radius: 6px;
        border: 1px solid rgba(29, 29, 31, 0.14);
        background: #ffffff;
        color: #1d1d1f;
        font: 500 12px/30px Inter, ui-sans-serif, system-ui, sans-serif;
        cursor: pointer;
      }
      button:hover {
        background: #f2f3f0;
      }
      button[data-action="save"],
      button[type="submit"] {
        background: #1d1d1f;
        border-color: #1d1d1f;
        color: #ffffff;
      }
      .lucide {
        width: 14px;
        height: 14px;
        flex: 0 0 auto;
      }
      .crumbs {
        position: fixed;
        left: 16px;
        right: 16px;
        bottom: 16px;
        display: flex;
        gap: 6px;
        align-items: center;
        overflow-x: auto;
        padding: 8px;
        border: 1px solid rgba(29, 29, 31, 0.12);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 12px 32px rgba(14, 16, 18, 0.12);
        pointer-events: auto;
      }
      .crumbs span {
        color: #8d918b;
        font: 12px/1 Inter, ui-sans-serif, system-ui, sans-serif;
      }
      .crumbs button {
        white-space: nowrap;
      }
      .status {
        position: fixed;
        left: 16px;
        top: 16px;
        max-width: min(420px, calc(100vw - 32px));
        padding: 9px 11px;
        border: 1px solid rgba(29, 29, 31, 0.12);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.96);
        color: #4c514b;
        box-shadow: 0 12px 32px rgba(14, 16, 18, 0.12);
        font: 500 12px/1.35 Inter, ui-sans-serif, system-ui, sans-serif;
        pointer-events: none;
      }
      [hidden] {
        display: none !important;
      }
      .recorder-panel {
        position: fixed;
        left: 50%;
        top: 16px;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 7px 8px 7px 12px;
        border: 1px solid rgba(29, 29, 31, 0.16);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.98);
        box-shadow: 0 14px 36px rgba(14, 16, 18, 0.18);
        pointer-events: auto;
      }
      .recorder-live {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        color: #7f2520;
        font: 650 12px/1 Inter, ui-sans-serif, system-ui, sans-serif;
      }
      .recorder-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: #b9342c;
        box-shadow: 0 0 0 4px rgba(185, 52, 44, 0.12);
      }
      .recorder-panel strong {
        min-width: 58px;
        color: #555a53;
        font: 600 12px/1 Inter, ui-sans-serif, system-ui, sans-serif;
      }
      .save-panel {
        position: fixed;
        right: 16px;
        top: 16px;
        width: min(360px, calc(100vw - 32px));
        max-height: calc(100vh - 32px);
        overflow: auto;
        display: grid;
        gap: 10px;
        padding: 12px;
        border: 1px solid rgba(29, 29, 31, 0.14);
        border-radius: 8px;
        background: #ffffff;
        box-shadow: 0 18px 48px rgba(14, 16, 18, 0.18);
        pointer-events: auto;
      }
      .panel-head {
        display: grid;
        gap: 2px;
      }
      .panel-head strong {
        font: 650 14px/1.25 Inter, ui-sans-serif, system-ui, sans-serif;
      }
      .panel-head span {
        color: #73776f;
        font: 12px/1.3 Inter, ui-sans-serif, system-ui, sans-serif;
      }
      img {
        width: 100%;
        max-height: 210px;
        object-fit: contain;
        border: 1px solid #e2e4de;
        border-radius: 6px;
        background: #f6f7f4;
      }
      label {
        display: grid;
        gap: 5px;
        color: #52564f;
        font: 600 11px/1 Inter, ui-sans-serif, system-ui, sans-serif;
        text-transform: uppercase;
      }
      input,
      textarea {
        all: initial;
        box-sizing: border-box;
        width: 100%;
        border: 1px solid #d6d9d1;
        border-radius: 6px;
        background: #ffffff;
        color: #1d1d1f;
        font: 13px/1.4 Inter, ui-sans-serif, system-ui, sans-serif;
      }
      input {
        height: 34px;
        padding: 0 9px;
      }
      textarea {
        min-height: 74px;
        padding: 8px 9px;
        resize: vertical;
      }
      .panel-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }
    `;
  }
})();
