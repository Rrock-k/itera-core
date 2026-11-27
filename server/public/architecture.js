'use strict';

const transport = globalThis.IteraBoundaryTransport;
if (!transport) throw new Error('Boundary transport was not loaded.');

const layoutEngine = globalThis.IteraArchitectureLayout;
if (!layoutEngine) throw new Error('Architecture layout engine was not loaded.');

const state = {
  mode: 'actual',
  actual: null,
  planned: null,
  selected: null,
  graph: null,
  viewport: null,
  viewportMode: null,
  zoom: 1,
  pan: null,
  didPan: false
};

const nodes = {
  canvas: document.getElementById('architectureCanvas'),
  canvasEmpty: document.getElementById('canvasEmpty'),
  inspector: document.getElementById('inspector'),
  modelMeta: document.getElementById('modelMeta'),
  summaryMetrics: document.getElementById('summaryMetrics'),
  diffLegend: document.getElementById('diffLegend'),
  refreshButton: document.getElementById('refreshButton'),
  zoomOutButton: document.getElementById('zoomOutButton'),
  zoomInButton: document.getElementById('zoomInButton'),
  fitButton: document.getElementById('fitButton'),
  zoomLabel: document.getElementById('zoomLabel'),
  modeButtons: [...document.querySelectorAll('[data-mode]')]
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normalizeModel(value) {
  const model = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    ...model,
    nodes: Array.isArray(model.nodes) ? model.nodes : [],
    edges: Array.isArray(model.edges) ? model.edges : [],
    contracts: Array.isArray(model.contracts) ? model.contracts : []
  };
}

function byId(items = []) {
  return new Map(items.map((item) => [String(item?.id || ''), item]).filter(([id]) => id));
}

function stableSignature(value) {
  if (Array.isArray(value)) return `[${value.map(stableSignature).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const keys = Object.keys(value)
    .filter((key) => !['generatedAt', 'coverage', 'completeness', 'transportScan'].includes(key))
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSignature(value[key])}`).join(',')}}`;
}

function differenceStatus(actual, planned) {
  if (!actual && planned) return 'added';
  if (actual && !planned) return 'removed';
  if (!actual && !planned) return 'unchanged';
  return stableSignature(actual) === stableSignature(planned) ? 'unchanged' : 'changed';
}

function mergeItems(actualItems = [], plannedItems = []) {
  const actual = byId(actualItems);
  const planned = byId(plannedItems);
  const ids = [...new Set([...actual.keys(), ...planned.keys()])];
  return ids.map((id) => {
    const actualItem = actual.get(id) || null;
    const plannedItem = planned.get(id) || null;
    return {
      id,
      actual: actualItem,
      planned: plannedItem,
      item: plannedItem || actualItem,
      status: differenceStatus(actualItem, plannedItem)
    };
  });
}

function currentView() {
  if (state.mode === 'actual') {
    const model = normalizeModel(state.actual);
    return {
      model,
      nodes: model.nodes.map((item) => ({ id: item.id, item, actual: item, planned: null, status: 'unchanged' })),
      edges: model.edges.map((item) => ({ id: item.id, item, actual: item, planned: null, status: 'unchanged' })),
      contracts: byId(model.contracts)
    };
  }

  if (state.mode === 'planned') {
    const model = normalizeModel(state.planned);
    return {
      model,
      nodes: model.nodes.map((item) => ({ id: item.id, item, actual: null, planned: item, status: 'unchanged' })),
      edges: model.edges.map((item) => ({ id: item.id, item, actual: null, planned: item, status: 'unchanged' })),
      contracts: byId(model.contracts)
    };
  }

  const actual = normalizeModel(state.actual);
  const planned = normalizeModel(state.planned);
  const contractDiff = mergeItems(actual.contracts, planned.contracts);
  return {
    model: planned,
    nodes: mergeItems(actual.nodes, planned.nodes),
    edges: mergeItems(actual.edges, planned.edges),
    contracts: new Map(contractDiff.map((entry) => [entry.id, entry]))
  };
}

function graphFor(view) {
  return layoutEngine.layoutGraph(
    view.nodes.map((entry) => entry.item || {}),
    view.edges.map((entry) => entry.item || {})
  );
}

function applyViewport() {
  if (!state.viewport) return;
  const { x, y, width, height } = state.viewport;
  nodes.canvas.setAttribute('viewBox', `${x} ${y} ${width} ${height}`);
  nodes.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
}

function fitViewport() {
  if (!state.graph) return;
  const bounds = state.graph.bounds;
  const clientWidth = Math.max(1, nodes.canvas.clientWidth || 1200);
  const clientHeight = Math.max(1, nodes.canvas.clientHeight || 760);
  const canvasRatio = clientWidth / clientHeight;
  const graphRatio = bounds.width / bounds.height;
  let width = bounds.width;
  let height = bounds.height;

  if (graphRatio > canvasRatio) height = width / canvasRatio;
  else width = height * canvasRatio;

  state.viewport = {
    x: bounds.x - (width - bounds.width) / 2,
    y: bounds.y - (height - bounds.height) / 2,
    width,
    height
  };
  state.viewportMode = state.mode;
  state.zoom = 1;
  applyViewport();
}

function zoomBy(factor, clientX = null, clientY = null) {
  if (!state.viewport) return;
  const nextZoom = Math.min(3.5, Math.max(0.35, state.zoom * factor));
  if (nextZoom === state.zoom) return;

  const rectangle = nodes.canvas.getBoundingClientRect();
  const anchorX = clientX === null || !rectangle.width
    ? 0.5
    : Math.min(1, Math.max(0, (clientX - rectangle.left) / rectangle.width));
  const anchorY = clientY === null || !rectangle.height
    ? 0.5
    : Math.min(1, Math.max(0, (clientY - rectangle.top) / rectangle.height));
  const ratio = state.zoom / nextZoom;
  const width = state.viewport.width * ratio;
  const height = state.viewport.height * ratio;

  state.viewport = {
    x: state.viewport.x + (state.viewport.width - width) * anchorX,
    y: state.viewport.y + (state.viewport.height - height) * anchorY,
    width,
    height
  };
  state.zoom = nextZoom;
  applyViewport();
}

function panViewport(deltaClientX, deltaClientY) {
  if (!state.viewport) return;
  const rectangle = nodes.canvas.getBoundingClientRect();
  if (!rectangle.width || !rectangle.height) return;
  state.viewport.x -= deltaClientX * state.viewport.width / rectangle.width;
  state.viewport.y -= deltaClientY * state.viewport.height / rectangle.height;
  applyViewport();
}

function labelLines(value, maxLength = 24) {
  const words = String(value || '').split(/\s+/).filter(Boolean);
  const lines = [];
  for (const word of words) {
    const current = lines[lines.length - 1] || '';
    if (!current || `${current} ${word}`.length > maxLength) lines.push(word);
    else lines[lines.length - 1] = `${current} ${word}`;
  }
  return lines.slice(0, 3);
}

function markerDefs() {
  const marker = (id, color, start = false) => [
    `<marker id="${id}" viewBox="0 0 10 10" refX="${start ? 1 : 9}" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
    `<path d="${start ? 'M 10 0 L 0 5 L 10 10 z' : 'M 0 0 L 10 5 L 0 10 z'}" fill="${color}"></path>`,
    '</marker>'
  ].join('');
  return [
    '<defs>',
    marker('arrow-neutral', '#aeb1b8'),
    marker('arrow-neutral-start', '#aeb1b8', true),
    marker('arrow-accent', '#356ae6'),
    marker('arrow-accent-start', '#356ae6', true),
    marker('arrow-added', '#287a50'),
    marker('arrow-removed', '#c53b37'),
    marker('arrow-changed', '#946200'),
    '</defs>'
  ].join('');
}

function renderCanvas() {
  const view = currentView();
  const unavailable = (state.mode === 'planned' || state.mode === 'diff') && !state.planned;
  nodes.canvasEmpty.hidden = !unavailable;
  nodes.canvas.hidden = unavailable;
  if (unavailable) {
    nodes.canvas.innerHTML = '';
    return;
  }

  const graph = graphFor(view);
  state.graph = graph;
  const layouts = graph.nodes;

  const edges = view.edges.map((entry) => {
    const path = graph.edges.get(entry.id)?.path || '';
    if (!path) return '';
    const selected = state.selected?.type === 'edge' && state.selected.id === entry.id;
    const bidirectional = entry.item?.direction === 'bidirectional';
    return [
      `<g class="edge-group status-${entry.status}${selected ? ' is-selected' : ''}" data-edge-id="${escapeHtml(entry.id)}">`,
      `<path class="architecture-edge${bidirectional ? ' is-bidirectional' : ''}" d="${escapeHtml(path)}"></path>`,
      `<path class="architecture-edge-hit" d="${escapeHtml(path)}"></path>`,
      '</g>'
    ].join('');
  }).join('');

  const boxes = view.nodes.map((entry) => {
    const item = entry.item || {};
    const layout = layouts.get(entry.id);
    const lines = labelLines(item.label || item.id, Math.max(12, Math.floor(layout.width / 8.5)));
    const selected = state.selected?.type === 'node' && state.selected.id === entry.id;
    const lineHeight = 15;
    const titleStart = layout.y + layout.height / 2 - ((lines.length - 1) * lineHeight) / 2;
    return [
      `<g class="architecture-node status-${entry.status}${selected ? ' is-selected' : ''}" data-node-id="${escapeHtml(entry.id)}">`,
      `<rect class="node-box" x="${layout.x}" y="${layout.y}" width="${layout.width}" height="${layout.height}"></rect>`,
      ...lines.map((line, index) => `<text class="node-title" text-anchor="middle" x="${layout.x + layout.width / 2}" y="${titleStart + index * lineHeight}">${escapeHtml(line)}</text>`),
      `<text class="node-kind" text-anchor="middle" x="${layout.x + layout.width / 2}" y="${layout.y + layout.height - 10}">${escapeHtml(item.kind || 'component')}</text>`,
      '</g>'
    ].join('');
  }).join('');

  nodes.canvas.innerHTML = markerDefs() + edges + boxes;
  if (!state.viewport || state.viewportMode !== state.mode) fitViewport();
  else applyViewport();
}

function listHtml(items = []) {
  const values = (Array.isArray(items) ? items : []).map((item) => String(item || '').trim()).filter(Boolean);
  if (!values.length) return '<p>—</p>';
  return `<ul>${values.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

function statusPill(value) {
  const status = String(value || 'unknown');
  return `<span class="status-pill is-${escapeHtml(status)}">${escapeHtml(status)}</span>`;
}

function contractGroups(contract = {}) {
  const groups = new Map();
  const add = (member, type) => {
    const groupName = String(member.group || 'General');
    const subgroupName = String(member.subgroup || '').trim();
    if (!groups.has(groupName)) groups.set(groupName, new Map());
    const subgroups = groups.get(groupName);
    const key = subgroupName || 'General';
    if (!subgroups.has(key)) subgroups.set(key, []);
    subgroups.get(key).push({ ...member, type });
  };
  for (const method of contract.methods || []) add(method, 'method');
  for (const event of contract.events || []) add(event, 'event');
  return groups;
}

function contractMembersHtml(contract = {}, diffStatus = '') {
  const groups = contractGroups(contract);
  if (!groups.size) return '<p>No declared methods or events.</p>';
  return [...groups.entries()].map(([groupName, subgroups]) => [
    '<div class="contract-group">',
    `<div class="contract-group-title">${escapeHtml(groupName)}</div>`,
    ...[...subgroups.entries()].flatMap(([subgroupName, members]) => [
      subgroupName !== 'General' ? `<p>${escapeHtml(subgroupName)}</p>` : '',
      ...members.map((member) => [
        '<div class="contract-member">',
        `<span class="contract-member-name" title="${escapeHtml(member.name || member.label || '')}">${escapeHtml(member.name || member.label || '')}</span>`,
        '<span class="contract-member-meta">',
        `<span class="status-pill">${escapeHtml(member.type)}</span>`,
        '</span>',
        '</div>'
      ].join(''))
    ]),
    '</div>'
  ].join('')).join('');
}

function nodeInspector(entry) {
  const item = entry.item || {};
  return [
    '<div class="inspector-content">',
    '<header class="inspector-header">',
    `<h2>${escapeHtml(item.label || item.id || entry.id)}</h2>`,
    `<div class="inspector-subtitle">${escapeHtml(item.kind || 'component')}${state.mode === 'diff' ? ` · ${escapeHtml(entry.status)}` : ''}</div>`,
    '</header>',
    item.description ? `<section class="inspector-section"><h3>Description</h3><p>${escapeHtml(item.description)}</p></section>` : '',
    `<section class="inspector-section"><h3>Responsibilities</h3>${listHtml(item.does)}</section>`,
    `<section class="inspector-section"><h3>Does not own</h3>${listHtml(item.not)}</section>`,
    state.mode === 'diff' ? `<section class="inspector-section"><h3>Diff state</h3>${statusPill(entry.status)}</section>` : '',
    '</div>'
  ].join('');
}

function edgeContractEntry(view, entry) {
  const value = view.contracts.get(entry.id);
  if (state.mode !== 'diff') return { contract: value || null, status: entry.status };
  return {
    contract: value?.planned || value?.actual || null,
    actual: value?.actual || null,
    planned: value?.planned || null,
    status: value?.status || entry.status
  };
}

function coverageSummaryHtml(coverage = null) {
  if (!coverage || typeof coverage !== 'object') return '';

  const counters = [];
  const addCounter = (label, value) => {
    if (!value || typeof value !== 'object') return;
    const expected = Number(value.expected || 0);
    const actual = Number(value.actual || 0);
    counters.push(`<span class="metric ${actual === expected ? 'is-success' : 'is-warning'}"><strong>${actual}/${expected}</strong> ${escapeHtml(label)}</span>`);
  };

  addCounter('messages', coverage.messages);
  addCounter('routes', coverage.routes);
  addCounter('local state', coverage.localState);

  const evidence = coverage.evidence || {};
  const declaredEvidence = Number(evidence.declared || 0);
  const missingEvidence = Array.isArray(evidence.missing) ? evidence.missing.length : 0;
  if (declaredEvidence || missingEvidence) {
    counters.push(`<span class="metric ${missingEvidence ? 'is-warning' : 'is-success'}"><strong>${declaredEvidence - missingEvidence}/${declaredEvidence}</strong> evidence</span>`);
  }

  return [
    `<p>${statusPill(coverage.status || 'unknown')}</p>`,
    counters.length ? `<div class="summary-metrics">${counters.join('')}</div>` : '',
    missingEvidence ? `<p>Missing: ${escapeHtml(evidence.missing.join(', '))}</p>` : ''
  ].join('');
}

function edgeInspector(view, entry) {
  const item = entry.item || {};
  const contractEntry = edgeContractEntry(view, entry);
  const contract = contractEntry.contract || {};
  const transports = item.transports || contract.transports || [];
  const coverage = contract.coverage || item.coverage || null;
  return [
    '<div class="inspector-content">',
    '<header class="inspector-header">',
    `<h2>${escapeHtml(item.title || contract.title || item.id || entry.id)}</h2>`,
    `<div class="inspector-subtitle">${escapeHtml(item.from || contract.from?.id || '')} ↔ ${escapeHtml(item.to || contract.to?.id || '')}${state.mode === 'diff' ? ` · ${escapeHtml(contractEntry.status)}` : ''}</div>`,
    '</header>',
    transports.length ? `<section class="inspector-section"><h3>Transports</h3><div class="transport-list">${transports.map((value) => `<span class="transport-chip">${escapeHtml(value)}</span>`).join('')}</div></section>` : '',
    coverage ? `<section class="inspector-section"><h3>Coverage</h3>${coverageSummaryHtml(coverage)}</section>` : '',
    `<section class="inspector-section"><h3>Contract surface</h3>${contractMembersHtml(contract, contractEntry.status)}</section>`,
    (item.evidence || contract.evidence || []).length ? `<section class="inspector-section"><h3>Evidence</h3>${listHtml(item.evidence || contract.evidence)}</section>` : '',
    state.mode === 'diff' ? `<section class="inspector-section"><h3>Diff state</h3>${statusPill(contractEntry.status)}</section>` : '',
    '</div>'
  ].join('');
}

function renderInspector() {
  if (!state.selected) {
    nodes.inspector.innerHTML = [
      '<div class="inspector-empty">',
      '<span class="inspector-icon" aria-hidden="true"></span>',
      '<strong>Select a component or boundary</strong>',
      '<p>Click any box or connection to inspect responsibilities, transports, methods, events, and factual coverage.</p>',
      '</div>'
    ].join('');
    return;
  }

  const view = currentView();
  if (state.selected.type === 'node') {
    const entry = view.nodes.find((item) => item.id === state.selected.id);
    nodes.inspector.innerHTML = entry ? nodeInspector(entry) : '';
    return;
  }
  const entry = view.edges.find((item) => item.id === state.selected.id);
  nodes.inspector.innerHTML = entry ? edgeInspector(view, entry) : '';
}

function diffCounts(entries = []) {
  return entries.reduce((counts, entry) => {
    counts[entry.status] = Number(counts[entry.status] || 0) + 1;
    return counts;
  }, {});
}

function renderSummary() {
  const view = currentView();
  const model = view.model;
  const completeness = model.completeness?.summary || {};
  const debt = model.transportScan?.summary || {};
  const metrics = [
    `<span class="metric"><strong>${view.nodes.length}</strong> components</span>`,
    `<span class="metric"><strong>${view.edges.length}</strong> boundaries</span>`,
    `<span class="metric"><strong>${model.contracts?.length || 0}</strong> contracts</span>`
  ];
  if (Number(completeness.totalBoundaries) > 0) {
    const total = Number(completeness.totalBoundaries);
    const complete = Number(completeness.completeBoundaries || 0);
    metrics.push(`<span class="metric ${complete === total ? 'is-success' : 'is-warning'}"><strong>${complete}/${total}</strong> complete</span>`);
  }
  if (Number.isFinite(Number(debt.violations))) {
    metrics.push(`<span class="metric ${Number(debt.violations) ? 'is-warning' : 'is-success'}"><strong>${Number(debt.violations)}</strong> transport violations</span>`);
  }
  if (state.mode === 'diff' && state.planned) {
    const counts = diffCounts([...view.nodes, ...view.edges]);
    metrics.push(`<span class="metric"><strong>${Number(counts.added || 0)}</strong> added</span>`);
    metrics.push(`<span class="metric"><strong>${Number(counts.removed || 0)}</strong> removed</span>`);
    metrics.push(`<span class="metric"><strong>${Number(counts.changed || 0)}</strong> changed</span>`);
  }
  nodes.summaryMetrics.innerHTML = metrics.join('');
  nodes.diffLegend.hidden = state.mode !== 'diff' || !state.planned;
}

function setMode(mode) {
  const next = ['actual', 'planned', 'diff'].includes(mode) ? mode : 'actual';
  if ((next === 'planned' || next === 'diff') && !state.planned) return;
  state.mode = next;
  state.selected = null;
  state.viewport = null;
  state.viewportMode = null;
  for (const button of nodes.modeButtons) {
    const active = button.dataset.mode === next;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  renderAll();
}

function renderAll() {
  renderSummary();
  renderCanvas();
  renderInspector();
}

async function loadArchitecture() {
  nodes.refreshButton.disabled = true;
  nodes.modelMeta.textContent = 'Loading the generated boundary model…';
  try {
    const response = await transport.http('/api/boundary/architecture', { cache: 'no-store' });
    const payload = await response.json();
    if (!response.ok || payload.ok === false) throw new Error(payload.error?.message || 'Could not load architecture.');
    const model = payload.model || payload;
    const views = model.views && typeof model.views === 'object' && !Array.isArray(model.views)
      ? model.views
      : {};
    state.actual = normalizeModel(views.actual || model);
    state.planned = views.planned ? normalizeModel(views.planned) : null;
    state.viewport = null;
    state.viewportMode = null;
    const generatedAt = state.actual.generatedAt ? new Date(state.actual.generatedAt).toLocaleString() : 'unknown time';
    nodes.modelMeta.textContent = `Generated ${generatedAt} · ${state.planned ? 'plan available' : 'actual state only'}`;
    for (const button of nodes.modeButtons) {
      if (button.dataset.mode === 'planned' || button.dataset.mode === 'diff') button.disabled = !state.planned;
    }
    if (!state.planned && state.mode !== 'actual') state.mode = 'actual';
    renderAll();
  } catch (error) {
    nodes.modelMeta.textContent = error.message || 'Could not load architecture.';
    nodes.canvas.innerHTML = '';
    nodes.inspector.innerHTML = `<div class="inspector-empty"><strong>Architecture unavailable</strong><p>${escapeHtml(error.message || 'Unknown error')}</p></div>`;
  } finally {
    nodes.refreshButton.disabled = false;
  }
}

nodes.canvas.addEventListener('click', (event) => {
  if (state.didPan) {
    state.didPan = false;
    return;
  }
  const node = event.target.closest?.('[data-node-id]');
  const edge = event.target.closest?.('[data-edge-id]');
  if (!node && !edge) return;
  state.selected = node
    ? { type: 'node', id: node.dataset.nodeId }
    : { type: 'edge', id: edge.dataset.edgeId };
  renderCanvas();
  renderInspector();
});

nodes.canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.target.closest?.('[data-node-id], [data-edge-id]')) return;
  state.pan = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  state.didPan = false;
  nodes.canvas.setPointerCapture?.(event.pointerId);
  nodes.canvas.classList.add('is-panning');
});

nodes.canvas.addEventListener('pointermove', (event) => {
  if (!state.pan || state.pan.pointerId !== event.pointerId) return;
  const deltaX = event.clientX - state.pan.x;
  const deltaY = event.clientY - state.pan.y;
  if (Math.abs(deltaX) + Math.abs(deltaY) > 1) state.didPan = true;
  panViewport(deltaX, deltaY);
  state.pan.x = event.clientX;
  state.pan.y = event.clientY;
});

function stopPan(event) {
  if (!state.pan || state.pan.pointerId !== event.pointerId) return;
  nodes.canvas.releasePointerCapture?.(event.pointerId);
  state.pan = null;
  nodes.canvas.classList.remove('is-panning');
}

nodes.canvas.addEventListener('pointerup', stopPan);
nodes.canvas.addEventListener('pointercancel', stopPan);
nodes.canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  zoomBy(Math.exp(-event.deltaY * 0.0015), event.clientX, event.clientY);
}, { passive: false });

nodes.zoomOutButton.addEventListener('click', () => zoomBy(0.8));
nodes.zoomInButton.addEventListener('click', () => zoomBy(1.25));
nodes.fitButton.addEventListener('click', fitViewport);

for (const button of nodes.modeButtons) {
  button.addEventListener('click', () => setMode(button.dataset.mode));
}

nodes.refreshButton.addEventListener('click', loadArchitecture);
loadArchitecture();
