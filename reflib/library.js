'use strict';

const Schema = globalThis.ReflibSchema;
const Icons = globalThis.ReflibIcons;
const PLAYER_EVENT_TYPES = ['click', 'input', 'change', 'submit', 'keydown', 'focusin', 'pointerover', 'pointerout'];

const state = {
  references: [],
  filter: { type: 'all', value: 'all' },
  query: '',
  sort: 'newest',
  selectedId: null,
  previewMode: 'element',
  selectedStateId: null,
  capsules: new Map()
};

const els = {
  allCount: document.getElementById('all-count'),
  collectionFilters: document.getElementById('collection-filters'),
  domainFilters: document.getElementById('domain-filters'),
  storyList: document.getElementById('story-list'),
  stage: document.getElementById('stage'),
  stageMeta: document.getElementById('stage-meta'),
  referenceStrip: document.getElementById('reference-strip'),
  inspector: document.getElementById('inspector'),
  searchInput: document.getElementById('search-input'),
  stateSelect: document.getElementById('state-select'),
  sortSelect: document.getElementById('sort-select'),
  storyTitle: document.getElementById('story-title'),
  storySubtitle: document.getElementById('story-subtitle')
};

document.addEventListener('DOMContentLoaded', init);

async function init() {
  const response = await chromeSendMessage({ type: 'REFLIB_LIST_REFERENCES' });
  state.references = response && response.ok && Array.isArray(response.references) ? response.references : [];
  bindEvents();
  await render();
}

function bindEvents() {
  document.body.addEventListener('click', async (event) => {
    const filter = event.target.closest('[data-filter-type]');
    if (filter) {
      state.filter = {
        type: filter.getAttribute('data-filter-type'),
        value: filter.getAttribute('data-filter-value')
      };
      state.selectedId = null;
      state.selectedStateId = null;
      render();
      return;
    }

    const story = event.target.closest('[data-reference-id]');
    if (story) {
      state.selectedId = story.getAttribute('data-reference-id');
      state.selectedStateId = null;
      render();
      return;
    }

    const previewMode = event.target.closest('[data-preview-mode]');
    if (previewMode) {
      state.previewMode = previewMode.getAttribute('data-preview-mode') === 'page' ? 'page' : 'element';
      renderWorkbench(getSelectedReference());
      return;
    }

    const deleteButton = event.target.closest('[data-action="delete-reference"]');
    if (deleteButton) {
      await deleteSelectedReference();
    }
  });

  els.searchInput.addEventListener('input', () => {
    state.query = els.searchInput.value.trim().toLowerCase();
    render();
  });

  els.sortSelect.addEventListener('change', () => {
    state.sort = els.sortSelect.value;
    render();
  });

  els.stateSelect.addEventListener('change', () => {
    state.selectedStateId = els.stateSelect.value || null;
    renderWorkbench(getSelectedReference());
  });
}

async function render() {
  ensureSelection();
  renderSidebar();
  await ensureSelectedCapsule();
  renderWorkbench(getSelectedReference());
}

async function ensureSelectedCapsule() {
  const id = state.selectedId;
  if (!id || state.capsules.has(id)) return;
  const response = await chromeSendMessage({ type: 'REFLIB_GET_CAPSULE', id });
  if (response && response.ok && response.capsule) state.capsules.set(id, response.capsule);
}

function ensureSelection() {
  const references = getFilteredReferences();
  if (!references.length) {
    state.selectedId = null;
    return;
  }

  if (!state.selectedId || !references.some((reference) => reference.id === state.selectedId)) {
    state.selectedId = references[0].id;
  }
}

function renderSidebar() {
  const summary = Schema.summarizeReferences(state.references);

  els.allCount.textContent = String(summary.total);
  els.collectionFilters.innerHTML = summary.collections.map(([name, count]) => renderFilter('collection', name, count, 'folder')).join('');
  els.domainFilters.innerHTML = summary.domains.map(([name, count]) => renderFilter('domain', name, count, 'globe')).join('');
  els.storyList.innerHTML = renderStoryList(getFilteredReferences());

  document.querySelectorAll('[data-filter-type]').forEach((button) => {
    const isActive = button.getAttribute('data-filter-type') === state.filter.type &&
      button.getAttribute('data-filter-value') === state.filter.value;
    button.classList.toggle('active', isActive);
  });

  if (Icons && typeof Icons.hydrate === 'function') Icons.hydrate(document);
}

function renderFilter(type, value, count, icon) {
  const safeValue = escapeHtml(value);
  return [
    `<button class="filter" type="button" data-filter-type="${type}" data-filter-value="${safeValue}">`,
    `<span class="filter-label"><span data-lucide="${icon}"></span><span>${safeValue}</span></span>`,
    `<strong>${count}</strong>`,
    '</button>'
  ].join('');
}

function renderStoryList(references) {
  if (!references.length) {
    return [
      '<div class="stage-empty">',
      '<h3>No matching stories</h3>',
      '<p>Adjust the search or filters.</p>',
      '</div>'
    ].join('');
  }

  return references.map((reference) => {
    const active = reference.id === state.selectedId ? ' active' : '';
    const source = reference.source || {};
    const selection = reference.selection || {};
    const stateCount = reference.recordingSummary && reference.recordingSummary.stateCount || getRecordedStates(reference).length;
    const image = thumbnailMarkup(reference, 'story-thumb');
    return [
      `<button class="story-item${active}" type="button" data-reference-id="${reference.id}">`,
      image,
      '<span class="story-copy">',
      `<strong>${escapeHtml(selection.label || 'Reference')}</strong>`,
      `<span>${stateCount ? `${stateCount} states / ` : ''}${escapeHtml(collectionLabel(reference))} / ${escapeHtml(source.domain || 'unknown')}</span>`,
      '</span>',
      '</button>'
    ].join('');
  }).join('');
}

function renderWorkbench(reference) {
  renderPreviewModeButtons();

  if (!reference) {
    renderStateSelect(null);
    els.storyTitle.textContent = 'No reference selected';
    els.storySubtitle.textContent = 'Capture an element to create the first story.';
    els.stage.innerHTML = [
      '<div class="stage-empty">',
      '<h3>No references yet</h3>',
      '<p>Use the Reflib popup on any website, capture an element, and it will render here as a story.</p>',
      '</div>'
    ].join('');
    els.stageMeta.innerHTML = '';
    els.referenceStrip.innerHTML = '';
    renderInspector(null);
    return;
  }

  const capsule = getCapsule(reference);
  if (!capsule) {
    els.storyTitle.textContent = reference.selection && reference.selection.label || 'Reference';
    els.storySubtitle.textContent = 'Loading page capsule…';
    els.stage.innerHTML = '<div class="stage-empty"><h3>Loading capsule</h3><p>Restoring the saved page context.</p></div>';
    els.stageMeta.innerHTML = '';
    els.referenceStrip.innerHTML = renderReferenceStrip(getFilteredReferences());
    renderInspector(reference);
    return;
  }

  const selection = reference.selection || {};
  const source = reference.source || {};
  const recordedState = getSelectedRecordedState(reference);
  renderStateSelect(reference);
  const modeLabel = state.previewMode === 'page'
    ? 'Full page HTML'
    : recordedState ? `Element HTML / ${recordedState.label}` : 'Element HTML';

  els.storyTitle.textContent = selection.label || 'Reference';
  els.storySubtitle.textContent = `${collectionLabel(reference)} / ${source.domain || 'unknown source'} / ${modeLabel}`;
  els.stage.innerHTML = renderStage(reference);
  mountHtmlPreview(reference);
  els.stageMeta.innerHTML = renderStageMeta(reference);
  els.referenceStrip.innerHTML = renderReferenceStrip(getFilteredReferences());
  renderInspector(reference);
}

function renderPreviewModeButtons() {
  document.querySelectorAll('[data-preview-mode]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-preview-mode') === state.previewMode);
  });
}

function renderStateSelect(reference) {
  const states = getRecordedStates(reference);
  const visible = state.previewMode === 'element' && states.length > 1;
  els.stateSelect.hidden = !visible;
  if (!states.length) {
    els.stateSelect.innerHTML = '';
    state.selectedStateId = null;
    return;
  }

  if (!state.selectedStateId || !states.some((item) => item.id === state.selectedStateId)) {
    state.selectedStateId = states[0].id;
  }
  els.stateSelect.innerHTML = states.map((item, index) => (
    `<option value="${escapeAttribute(item.id)}"${item.id === state.selectedStateId ? ' selected' : ''}>${index + 1}. ${escapeHtml(item.label || `State ${index + 1}`)}</option>`
  )).join('');
}

function renderStage(reference) {
  const capsule = getCapsule(reference);
  const mode = state.previewMode === 'page' ? 'page' : 'element';
  const label = reference.selection && reference.selection.label ? reference.selection.label : 'Reference preview';

  if (!capsule || !capsule.page || !capsule.page.html) {
    return [
      '<div class="stage-empty">',
      '<h3>No page capsule</h3>',
      '<p>This reference has no v4 page capsule.</p>',
      '</div>'
    ].join('');
  }

  if (mode === 'page') {
    return [
      '<div class="stage-inner">',
      '<div class="render-frame page capsule-frame">',
      `<iframe class="stage-document page" sandbox="allow-same-origin" referrerpolicy="no-referrer" title="${escapeAttribute(label)}"></iframe>`,
      '</div>',
      '</div>'
    ].join('');
  }

  return [
    '<div class="stage-inner">',
    '<div class="render-frame element capsule-frame">',
    '<div class="capsule-crop">',
    `<iframe class="stage-document element" sandbox="allow-same-origin" referrerpolicy="no-referrer" title="${escapeAttribute(label)}"></iframe>`,
    '</div>',
    '</div>',
    '</div>'
  ].join('');
}

function mountHtmlPreview(reference) {
  const iframe = els.stage.querySelector('iframe.stage-document');
  const capsule = getCapsule(reference);
  if (!iframe || !capsule || !capsule.page || !capsule.page.html) return;
  prepareCapsuleViewport(iframe, capsule);
  iframe.addEventListener('load', () => {
    const viewport = capsule.viewport || {};
    iframe.contentWindow.scrollTo(viewport.scrollX || 0, viewport.scrollY || 0);
    applyCapsuleState(iframe, reference, state.selectedStateId);
    if (state.previewMode === 'element') {
      configureCapsuleCrop(iframe, reference);
      mountRecordedStatePlayer(iframe, reference);
    }
  }, { once: true });
  const html = injectEmbeddedFonts(capsule.page.html, capsule.fontCss);
  iframe.srcdoc = state.previewMode === 'element' ? injectPlayerStyles(html) : html;
}

function prepareCapsuleViewport(iframe, capsule) {
  if (state.previewMode !== 'element') return;
  const viewport = capsule && capsule.viewport || {};
  const width = Number(viewport.width);
  const height = Number(viewport.height);
  if (Number.isFinite(width) && width > 0) iframe.style.width = `${Math.ceil(width)}px`;
  if (Number.isFinite(height) && height > 0) iframe.style.height = `${Math.ceil(height)}px`;
  iframe.style.transform = 'none';
}

function injectPlayerStyles(html) {
  const style = [
    '<style data-reflib-player>',
    'a,button,input,select,textarea,form,[role="button"],[tabindex]{pointer-events:auto!important}',
    'button,a,[role="button"]{cursor:pointer!important}',
    '</style>'
  ].join('');
  return /<\/head\s*>/i.test(html) ? html.replace(/<\/head\s*>/i, `${style}</head>`) : `${style}${html}`;
}

function mountRecordedStatePlayer(iframe, reference) {
  const document = iframe.contentDocument;
  if (!document) return;
  iframe.setAttribute('data-player-ready', 'true');

  const onPlayerEvent = (event) => {
    if (event.type === 'pointerout' && event.relatedTarget && event.target.contains && event.target.contains(event.relatedTarget)) return;
    const transition = findRecordedTransition(reference, event);
    if (!transition) return;
    if (!transition.to || transition.to === state.selectedStateId) return;
    if (event.type === 'click' || event.type === 'submit') event.preventDefault();
    applyCapsuleState(iframe, reference, transition.to);
    configureCapsuleCrop(iframe, reference);
  };

  PLAYER_EVENT_TYPES.forEach((type) => document.addEventListener(type, onPlayerEvent, true));
}

function findRecordedTransition(reference, event) {
  const capsule = getCapsule(reference);
  const recording = capsule && capsule.recording ? capsule.recording : {};
  const transitions = Array.isArray(recording.transitions) ? recording.transitions : [];
  const states = getRecordedStates(reference);
  const stateById = new Map(states.map((item) => [item.id, item]));
  const currentId = state.selectedStateId || (states[0] && states[0].id);
  const candidates = [
    ...transitions.filter((transition) => transition.from === currentId),
    ...transitions.filter((transition) => transition.from !== currentId)
  ];

  return candidates.find((transition) => {
    const destination = stateById.get(transition.to);
    const action = transition.action || (destination && destination.action) || {};
    return actionMatchesPlayerEvent(action, event);
  }) || null;
}

function applyCapsuleState(iframe, reference, stateId) {
  const document = iframe.contentDocument;
  const capsule = getCapsule(reference);
  const states = getRecordedStates(reference);
  const selected = states.find((item) => item.id === stateId) || states[0];
  if (!document || !capsule || !selected || !selected.patch || !selected.patch.html) return;

  const current = findSnapshotSelection(document, reference);
  const next = addVisualFallback(parsePatchElement(document, patchWithReferenceText(selected.patch, reference)), reference);
  if (next) {
    if (current) {
      current.replaceWith(next);
    }
  }
  document.querySelectorAll('[data-reflib-companion]').forEach((element) => element.remove());
  for (const companion of selected.patch.companions || []) {
    const element = parsePatchElement(document, companion);
    if (element) document.body.appendChild(element);
  }

  state.selectedStateId = selected.id;
  if (els.stateSelect.value !== selected.id) els.stateSelect.value = selected.id;
  const source = reference.source || {};
  const modeLabel = state.previewMode === 'page' ? 'Full page HTML' : `Element HTML / ${selected.label || 'State'}`;
  els.storySubtitle.textContent = `${collectionLabel(reference)} / ${source.domain || 'unknown source'} / ${modeLabel}`;
}

function patchWithReferenceText(patch, reference) {
  if (!patch || typeof patch.textContent === 'string') return patch;
  const selectionText = reference && reference.selection && reference.selection.text;
  const text = selectionText && typeof selectionText === 'object'
    ? selectionText.value
    : selectionText;
  return typeof text === 'string' ? { ...patch, textContent: text } : patch;
}

function findSnapshotSelection(document, reference) {
  if (!document || !document.body) return null;

  const selection = reference && reference.selection || {};
  const expectedText = selectionTextValue(selection.text);
  const expectedTag = String(selection.tagName || '').toLowerCase();
  const selector = String(selection.selector || '').trim();
  const candidates = [];
  const seen = new Set();

  const add = (element, source) => {
    if (!element || element.nodeType !== Node.ELEMENT_NODE || seen.has(element)) return;
    seen.add(element);
    candidates.push({ element, source });
  };

  document.querySelectorAll('[data-reflib-selection]').forEach((element) => add(element, 'marker'));
  if (selector) {
    try {
      document.querySelectorAll(selector).forEach((element) => add(element, 'selector'));
    } catch (_error) {
      // An old saved selector may no longer be valid CSS.
    }
  }
  if (expectedTag) document.querySelectorAll(expectedTag).forEach((element) => add(element, 'tag'));
  if (!candidates.length) return null;

  const bounds = selection.viewportBounds || selection.bounds || {};
  const expectedBounds = {
    left: finiteNumber(bounds.x),
    top: finiteNumber(bounds.y),
    width: finiteNumber(bounds.width),
    height: finiteNumber(bounds.height)
  };

  candidates.sort((left, right) => scoreSnapshotSelection(right, expectedText, expectedTag, selector, expectedBounds) -
    scoreSnapshotSelection(left, expectedText, expectedTag, selector, expectedBounds));
  return candidates[0].element;
}

function scoreSnapshotSelection(candidate, expectedText, expectedTag, selector, expectedBounds) {
  const element = candidate.element;
  let score = candidate.source === 'marker' ? 30 : candidate.source === 'selector' ? 20 : 0;
  if (expectedTag && element.tagName.toLowerCase() === expectedTag) score += 20;

  if (expectedText) {
    const actualText = String(element.textContent || '').trim();
    if (actualText === expectedText) score += 1000;
    else if (actualText && (actualText.includes(expectedText) || expectedText.includes(actualText))) score += 120;
  }

  if (selector) {
    try {
      if (element.matches(selector)) score += 40;
    } catch (_error) {
      // Ignore invalid legacy selectors.
    }
  }

  const rect = element.getBoundingClientRect();
  const measurements = [
    ['left', rect.left, expectedBounds.left],
    ['top', rect.top, expectedBounds.top],
    ['width', rect.width, expectedBounds.width],
    ['height', rect.height, expectedBounds.height]
  ];
  measurements.forEach(([, actual, expected]) => {
    if (expected === null || expected <= 0) return;
    const delta = Math.abs(actual - expected);
    if (delta < 1) score += 100;
    else if (delta < 8) score += 35;
    else if (delta < 32) score += 8;
  });
  return score;
}

function selectionTextValue(value) {
  if (value && typeof value === 'object') return String(value.value || '').trim();
  return typeof value === 'string' ? value.trim() : '';
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parsePatchElement(document, patch) {
  const container = document.createElement('div');
  const markup = typeof patch === 'string' ? patch : String(patch && patch.html || '').trim();
  if (typeof container.setHTMLUnsafe === 'function') {
    container.setHTMLUnsafe(markup);
    return restorePatchText(container.firstElementChild, patch);
  }

  const template = document.createElement('template');
  template.innerHTML = markup;
  const element = template.content.firstElementChild;
  return element ? restorePatchText(hydrateDeclarativeShadowRoots(element), patch) : null;
}

function restorePatchText(element, patch) {
  if (!element || typeof patch === 'string') return element;
  const text = String(patch && patch.textContent || '');
  if (!text || String(element.textContent || '').trim()) return element;
  const textTarget = element.matches && element.matches('pre,code,textarea')
    ? element
    : element.querySelector && element.querySelector('pre,code,textarea') || element;
  textTarget.appendChild(element.ownerDocument.createTextNode(text));
  return element;
}

function hydrateDeclarativeShadowRoots(root) {
  if (root.nodeType === Node.ELEMENT_NODE) hydrateDeclarativeShadowRoot(root);
  const elements = root.querySelectorAll ? Array.from(root.querySelectorAll('*')) : [];
  elements.forEach((element) => hydrateDeclarativeShadowRoot(element));
  return root;
}

function hydrateDeclarativeShadowRoot(host) {
  if (!host || host.shadowRoot || typeof host.attachShadow !== 'function') return;
  const template = Array.from(host.children || []).find((element) => (
    element.tagName === 'TEMPLATE' && element.hasAttribute('shadowrootmode')
  ));
  if (!template) return;

  const shadow = host.attachShadow({
    mode: template.getAttribute('shadowrootmode') || 'open',
    delegatesFocus: template.hasAttribute('shadowrootdelegatesfocus')
  });
  shadow.append(...Array.from(template.content.childNodes));
  template.remove();
  hydrateDeclarativeShadowRoots(shadow);
}

function addVisualFallback(element, reference) {
  if (!element || hasRenderablePreviewContent(element)) return element;

  const capsule = getCapsule(reference);
  const capture = capsule && capsule.capture;
  const imageUrl = capture && (capture.selectedImageDataUrl || capture.viewportImageDataUrl);
  if (!/^data:image\//i.test(String(imageUrl || ''))) return element;

  const image = element.ownerDocument.createElement('img');
  image.setAttribute('data-reflib-visual-fallback', '');
  image.alt = 'Captured visual reference';
  image.src = imageUrl;
  const bounds = reference && reference.selection && reference.selection.bounds || {};
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  image.style.cssText = [
    'display:block',
    Number.isFinite(width) && width > 0 ? `width:${Math.round(width)}px` : 'width:100%',
    Number.isFinite(height) && height > 0 ? `height:${Math.round(height)}px` : 'height:auto',
    'max-width:100%',
    'object-fit:contain'
  ].join(';');
  element.appendChild(image);
  return element;
}

function hasRenderablePreviewContent(element) {
  if (!element) return false;
  if (element.hasAttribute && element.hasAttribute('data-reflib-canvas-image')) return true;

  const text = String(element.textContent || '').trim();
  if (text && !/^Preview omitted for <(?:iframe|frame|object|embed)>$/i.test(text)) return true;
  if (element.shadowRoot && hasRenderablePreviewContent(element.shadowRoot)) return true;

  if (element.matches && element.matches('img,svg,canvas,video,audio,picture,table,textarea,input,select')) return true;
  return Boolean(element.querySelector && element.querySelector(
    'img,canvas,video,audio,picture,table,textarea,input,select,[data-reflib-canvas-image]'
  ));
}

function configureCapsuleCrop(iframe, reference) {
  const capsule = getCapsule(reference);
  const crop = iframe.parentElement;
  if (!capsule || !crop || !crop.classList.contains('capsule-crop')) return;
  const viewport = capsule.viewport || {};
  const fallback = reference.selection && reference.selection.viewportBounds || {};
  const target = iframe.contentDocument && iframe.contentDocument.querySelector('[data-reflib-selection]');
  const rect = target ? target.getBoundingClientRect() : fallback;
  const width = Math.max(1, rect.width || fallback.width || 1);
  const height = Math.max(1, rect.height || fallback.height || 1);
  const x = Number.isFinite(rect.left) ? rect.left : fallback.x || 0;
  const y = Number.isFinite(rect.top) ? rect.top : fallback.y || 0;
  const availableWidth = Math.max(240, els.stage.clientWidth - 100);
  const availableHeight = Math.max(240, window.innerHeight * 0.66);
  const scale = Math.min(1, availableWidth / width, availableHeight / height);

  crop.style.width = `${Math.ceil(width * scale)}px`;
  crop.style.height = `${Math.ceil(height * scale)}px`;
  iframe.style.width = `${Math.max(viewport.width || 1, Math.ceil(x + width))}px`;
  iframe.style.height = `${Math.max(viewport.height || 1, Math.ceil(y + height))}px`;
  iframe.style.transformOrigin = 'top left';
  iframe.style.transform = `scale(${scale}) translate(${-x}px, ${-y}px)`;
}

function actionMatchesPlayerEvent(action, event) {
  if (!action || action.type !== event.type) return false;
  if (event.type === 'keydown' && action.key && action.key !== event.key) return false;
  const target = event.target && event.target.nodeType === Node.ELEMENT_NODE
    ? event.target
    : event.target && event.target.parentElement;
  if (!target) return false;
  const selector = String(action.targetSelector || action.target || '').trim();
  if (!selector || selector === 'page') return true;

  try {
    return target.matches(selector) || Boolean(target.closest(selector));
  } catch (_error) {
    return false;
  }
}

function injectEmbeddedFonts(html, fontCss) {
  const css = String(fontCss || '').replace(/<\/?style/gi, '');
  if (!css) return html;
  const style = `<style data-reflib-embedded-fonts>${css}</style>`;
  return /<\/head\s*>/i.test(html) ? html.replace(/<\/head\s*>/i, `${style}</head>`) : `${style}${html}`;
}

function getRecordedStates(reference) {
  const capsule = getCapsule(reference);
  const recording = capsule && capsule.recording;
  return recording && Array.isArray(recording.states) ? recording.states : [];
}

function getCapsule(reference) {
  return reference && reference.id ? state.capsules.get(reference.id) || null : null;
}

function getSelectedRecordedState(reference) {
  const states = getRecordedStates(reference);
  if (!states.length) return null;
  return states.find((item) => item.id === state.selectedStateId) || states[0];
}

function renderStageMeta(reference) {
  const selection = reference.selection || {};
  const source = reference.source || {};
  const tags = (reference.tags || []).slice(0, 6).map((tag) => `<span class="chip">#${escapeHtml(tag)}</span>`).join('');
  const collections = Schema.referenceCollections(reference).slice(0, 4)
    .map((collection) => `<span class="chip">${escapeHtml(collection)}</span>`)
    .join('');
  return [
    collections || '<span class="chip">Unsorted</span>',
    (reference.recordingSummary && reference.recordingSummary.stateCount || getRecordedStates(reference).length)
      ? `<span class="chip">${reference.recordingSummary && reference.recordingSummary.stateCount || getRecordedStates(reference).length} states</span>`
      : '',
    source.domain ? `<span class="chip">${escapeHtml(source.domain)}</span>` : '',
    selection.bounds ? `<span class="chip">${escapeHtml(formatBounds(selection.bounds))}</span>` : '',
    tags
  ].filter(Boolean).join('');
}

function renderReferenceStrip(references) {
  if (references.length <= 1) return '';

  return references.map((reference) => {
    const active = reference.id === state.selectedId ? ' active' : '';
    const source = reference.source || {};
    const selection = reference.selection || {};
    return [
      `<button class="strip-item${active}" type="button" data-reference-id="${reference.id}">`,
      thumbnailMarkup(reference, 'strip-thumb'),
      '<span class="strip-copy">',
      `<strong>${escapeHtml(selection.label || 'Reference')}</strong>`,
      `<span>${escapeHtml(source.domain || 'unknown')}</span>`,
      '</span>',
      '</button>'
    ].join('');
  }).join('');
}

function renderInspector(reference) {
  if (!reference) {
    els.inspector.innerHTML = [
      '<div class="empty-panel">',
      '<h2>Inspector</h2>',
      '<p>Select a story to inspect source, DOM path, styles, and snapshot metadata.</p>',
      '</div>'
    ].join('');
    return;
  }

  const selection = reference.selection || {};
  const snapshot = reference.snapshot || {};
  const selectedHtml = selection.outerHTML || {};
  const source = reference.source || {};
  const capsule = getCapsule(reference) || {};
  const viewport = capsule.viewport || snapshot.viewport || {};
  const recording = capsule.recording || {};

  els.inspector.innerHTML = [
    '<header class="inspector-header">',
    '<p class="eyebrow">Inspector</p>',
    `<h2 class="inspector-title">${escapeHtml(selection.label || 'Reference')}</h2>`,
    reference.note ? `<p class="inspector-copy">${escapeHtml(reference.note)}</p>` : '',
    `<div class="stage-meta">${renderStageMeta(reference)}</div>`,
    '</header>',
    '<section class="inspector-section meta-grid">',
    '<p class="meta-label">Source</p>',
    `<a class="source-link" href="${escapeAttribute(source.url || '#')}" target="_blank" rel="noreferrer">${escapeHtml(source.title || source.url || 'Unknown source')}</a>`,
    renderMetaRow('Saved', formatDate(reference.createdAt)),
    '</section>',
    '<section class="inspector-section meta-grid">',
    '<p class="meta-label">Selection</p>',
    renderMetaRow('Selector', selection.selector || ''),
    renderMetaRow('DOM path', Array.isArray(selection.domPath) ? selection.domPath.join(' / ') : ''),
    renderMetaRow('Bounds', formatBounds(selection.bounds)),
    '</section>',
    '<section class="inspector-section">',
    '<p class="meta-label">Computed style</p>',
    renderStyleList(selection.computedStyle),
    '</section>',
    '<section class="inspector-section meta-grid">',
    '<p class="meta-label">Page capsule</p>',
    renderMetaRow('Viewport', formatViewport(viewport)),
    renderMetaRow('Page HTML', `${snapshot.pageChars || capsule.page && capsule.page.html && capsule.page.html.length || 0} chars`),
    renderMetaRow('Page nodes', String(snapshot.nodeCount || capsule.page && capsule.page.nodeCount || 0)),
    renderMetaRow('Embedded fonts', formatEmbeddedFonts(capsule.embeddedFonts)),
    renderMetaRow('Recorded states', String((recording.states || []).length)),
    renderMetaRow('Transitions', String((recording.transitions || []).length)),
    '</section>',
    '<section class="inspector-section">',
    '<p class="meta-label">Selected HTML</p>',
    `<pre>${escapeHtml(selectedHtml.value || '')}</pre>`,
    selectedHtml.truncated ? '<p class="inspector-copy">Selected HTML was truncated for local storage.</p>' : '',
    '</section>',
    '<div class="inspector-actions">',
    `<button class="text-button danger" type="button" data-action="delete-reference">${iconMarkup('trash2')}<span>Delete</span></button>`,
    '</div>'
  ].join('');
}

function thumbnailMarkup(reference, className) {
  const capture = reference.capture || reference.capsule && reference.capsule.capture || {};
  const imageUrl = capture.selectedImageDataUrl || capture.viewportImageDataUrl;
  if (!imageUrl) return `<span class="${className}">${iconMarkup('mousePointer2')}</span>`;
  return `<span class="${className}"><img alt="" src="${imageUrl}"></span>`;
}

function renderMetaRow(label, value) {
  return [
    '<div class="meta-row">',
    `<span class="meta-label">${escapeHtml(label)}</span>`,
    `<p class="meta-value">${escapeHtml(value || '-')}</p>`,
    '</div>'
  ].join('');
}

function renderStyleList(style) {
  if (!style || typeof style !== 'object') {
    return '<p class="inspector-copy">No style snapshot.</p>';
  }

  const important = [
    'display',
    'position',
    'width',
    'height',
    'padding',
    'margin',
    'background',
    'color',
    'font-family',
    'font-size',
    'font-weight',
    'border',
    'border-radius',
    'box-shadow'
  ];

  return [
    '<div class="style-list">',
    important
      .filter((name) => style[name])
      .map((name) => [
        '<div class="style-row">',
        `<code>${escapeHtml(name)}</code>`,
        `<span>${escapeHtml(style[name])}</span>`,
        '</div>'
      ].join(''))
      .join(''),
    '</div>'
  ].join('');
}

function getFilteredReferences() {
  let references = state.references.slice();

  if (state.filter.type === 'collection') {
    references = references.filter((reference) => Schema.referenceCollections(reference).includes(state.filter.value));
  }
  if (state.filter.type === 'domain') {
    references = references.filter((reference) => reference.source && reference.source.domain === state.filter.value);
  }

  if (state.query) {
    references = references.filter((reference) => getSearchText(reference).includes(state.query));
  }

  references.sort(compareReferences);
  return references;
}

function compareReferences(a, b) {
  if (state.sort === 'oldest') return String(a.createdAt).localeCompare(String(b.createdAt));
  if (state.sort === 'domain') {
    const domainCompare = String(a.source && a.source.domain).localeCompare(String(b.source && b.source.domain));
    if (domainCompare !== 0) return domainCompare;
  }
  return String(b.createdAt).localeCompare(String(a.createdAt));
}

function collectionLabel(reference) {
  const collections = Schema.referenceCollections(reference);
  return collections.length ? collections.join(', ') : 'Unsorted';
}

function getSearchText(reference) {
  return [
    ...Schema.referenceCollections(reference),
    reference.note,
    reference.source && reference.source.title,
    reference.source && reference.source.domain,
    reference.selection && reference.selection.label,
    reference.selection && reference.selection.selector,
    ...(reference.tags || [])
  ].filter(Boolean).join(' ').toLowerCase();
}

function getSelectedReference() {
  if (!state.selectedId) return null;
  return state.references.find((reference) => reference.id === state.selectedId) || null;
}

async function deleteSelectedReference() {
  if (!state.selectedId) return;
  const id = state.selectedId;
  state.references = state.references.filter((reference) => reference.id !== id);
  state.capsules.delete(id);
  state.selectedId = null;
  const response = await chromeSendMessage({ type: 'REFLIB_DELETE_REFERENCE', id });
  if (!response || !response.ok) throw new Error(response && response.error ? response.error : 'Delete failed.');
  await render();
}

function formatBounds(bounds) {
  if (!bounds) return '';
  return `${bounds.width} x ${bounds.height} at ${bounds.x}, ${bounds.y}`;
}

function formatViewport(viewport) {
  if (!viewport || !viewport.width) return '';
  return `${viewport.width} x ${viewport.height}, dpr ${viewport.devicePixelRatio || 1}, scroll ${viewport.scrollX || 0}, ${viewport.scrollY || 0}`;
}

function formatEmbeddedFonts(value) {
  if (!value || !value.fileCount) return '0';
  return `${value.fileCount} files, ${Math.round(value.byteCount / 1024)} KB`;
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function iconMarkup(name) {
  return Icons && typeof Icons.svg === 'function' ? Icons.svg(name) : '';
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/'/g, '&#39;');
}

function chromeSendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      resolve(error ? { ok: false, error: error.message } : response);
    });
  });
}
