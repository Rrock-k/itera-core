'use strict';

const transport = globalThis.IteraBoundaryTransport;
if (!transport) throw new Error('Boundary transport was not loaded.');

// Карта промптов v2. Две вкладки:
//   Схема   — /api/prompt-map: TRIGGERS → пакеты → агент, состав по клику.
//   История — /api/prompt-deliveries: что реально ушло агенту и почему
//             (причина = trigger), точный текст — /api/prompt-bodies по хэшу.
// Ничего не придумывает сама: обе модели рендерит Gate (prompt-registry + трейс).

const LAYER_TITLES = {
  core: 'ядро',
  session: 'динамика сессии',
  situational: 'ситуативный',
  runtime: 'слот расширения',
  reference: 'справка'
};

// Цвет = природа триггера: системный старт / авто-пульс / на отчёт / запрос агента.
const TRIGGER_TONES = {
  'session-start': 'tone-start',
  'auto-next': 'tone-pulse',
  'command-report': 'tone-report',
  'agents-md-changed': 'tone-report',
  'contract-version-changed': 'tone-report',
  'error-report': 'tone-error',
  'agent-request': 'tone-request'
};

// Что доставляется, но не является пакетом реестра (нет полного рендера).
const VIRTUAL_DELIVERS = {
  reminder: {
    title: 'reminder',
    note: 'Дайджест проекта: инструкция + сообщения Ideas + текущие/фоновые задачи. Полный на 1-й и каждой 8-й доставке, иначе урезанный (каденс — TRIGGERS: command-report).'
  },
  agents_md: {
    title: 'AGENTS.md',
    note: 'Обновлённые инструкции проекта целиком (блок agents_md), дошиваются к отчёту при изменении файла.'
  }
};

const state = {
  model: null,
  tab: 'flow',
  packId: null,
  blockIndex: null,
  deliveries: [],
  nextBefore: null,
  bodies: new Map()
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showError(message) {
  const box = document.getElementById('error');
  box.textContent = message;
  box.classList.remove('hidden');
  setTimeout(() => box.classList.add('hidden'), 6000);
}

function currentWorkspaceId() {
  return document.getElementById('workspace-select').value || state.model?.workspaceId || '';
}

async function fetchJson(url) {
  const response = await transport.http(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

// ---------------------------------------------------------------------------
// Общее: шапка, воркспейсы, вкладки.
// ---------------------------------------------------------------------------

function renderMeta() {
  document.getElementById('meta').textContent =
    `contract ${state.model.contractVersion} · источник: ${state.model.source}`;
}

function renderWorkspaces() {
  const select = document.getElementById('workspace-select');
  select.innerHTML = '';
  for (const workspace of state.model.workspaces || []) {
    const option = el('option', '', workspace.name === workspace.id ? workspace.id : `${workspace.id} · ${workspace.name}`);
    option.value = workspace.id;
    if (workspace.id === state.model.workspaceId) option.selected = true;
    select.append(option);
  }
}

function setTab(tab) {
  state.tab = tab;
  document.getElementById('tab-flow').classList.toggle('active', tab === 'flow');
  document.getElementById('tab-history').classList.toggle('active', tab === 'history');
  document.getElementById('view-flow').classList.toggle('hidden', tab !== 'flow');
  document.getElementById('view-history').classList.toggle('hidden', tab !== 'history');
  if (tab === 'history' && !state.deliveries.length) loadHistory({ reset: true }).catch((error) => showError(error.message));
}

// ---------------------------------------------------------------------------
// Схема: триггер → пакет → агент.
// ---------------------------------------------------------------------------

function packByIdFromModel(id) {
  return (state.model.packs || []).find((pack) => pack.pack === id) || null;
}

function renderFlow() {
  const lanes = document.getElementById('flow-lanes');
  lanes.innerHTML = '';
  for (const trigger of state.model.triggers || []) {
    const lane = el('div', 'lane');

    const card = el('div', `trigger-card ${TRIGGER_TONES[trigger.id] || ''}`);
    card.append(el('div', 'trigger-name', trigger.title));
    card.append(el('div', 'trigger-when', trigger.when));
    lane.append(card);

    lane.append(el('div', 'lane-arrow', '→'));

    const delivers = el('div', 'lane-delivers');
    for (const deliverId of trigger.delivers || []) {
      const pack = packByIdFromModel(deliverId);
      const virtual = VIRTUAL_DELIVERS[deliverId];
      const chip = el('button', 'deliver-chip' + (pack && state.packId === deliverId ? ' active' : '') + (virtual ? ' virtual' : ''));
      chip.type = 'button';
      chip.append(el('div', 'deliver-name', pack ? pack.title.split(' — ')[0] : (virtual?.title || deliverId)));

      if (pack) {
        const size = el('div', 'deliver-size');
        size.append(el('span', '', `${pack.chars.toLocaleString('ru-RU')} зн.`));
        const track = el('div', 'size-track');
        const fill = el('div', 'size-fill' + (pack.overBudget ? ' over' : ''));
        fill.style.width = `${Math.min(100, Math.round((pack.chars / pack.budgetChars) * 100))}%`;
        track.append(fill);
        size.append(track);
        chip.append(size);
        chip.addEventListener('click', () => {
          state.packId = state.packId === deliverId ? null : deliverId;
          state.blockIndex = null;
          renderFlow();
          renderDetail();
        });
      } else {
        chip.append(el('div', 'deliver-note', virtual?.note || ''));
        chip.disabled = false;
        chip.addEventListener('click', () => {
          state.packId = null;
          renderFlow();
          renderDetail();
        });
      }
      delivers.append(chip);
    }
    if (trigger.cadence) {
      delivers.append(el('div', 'cadence-tag', `полный 1-й и каждый ${trigger.cadence.fullEveryN}-й`));
    }
    lane.append(delivers);
    lanes.append(lane);
  }
}

function currentPack() {
  return state.packId ? packByIdFromModel(state.packId) : null;
}

function renderDetail() {
  const pack = currentPack();
  const detail = document.getElementById('flow-detail');
  const head = document.getElementById('pack-head');
  const recipe = document.getElementById('recipe');
  const preview = document.getElementById('preview');
  head.innerHTML = '';
  recipe.innerHTML = '';
  preview.innerHTML = '';
  detail.classList.toggle('hidden', !pack);
  if (!pack) return;

  head.append(el('h2', '', pack.title));
  head.append(el('div', 'delivery', `${pack.when} Доставка: ${pack.deliveredBy}`));

  recipe.append(el('div', 'recipe-label', 'из чего собирается'));
  pack.blocks.forEach((block, index) => {
    const isSlot = block.providedBy === 'extension';
    const chip = el('button', `block-chip layer-${block.layer}${isSlot ? ' slot' : ''}${state.blockIndex === index ? ' active' : ''}`);
    chip.type = 'button';
    chip.append(el('div', 'block-title', block.title));

    const tags = el('div', 'block-tags');
    tags.append(el('span', 'tag', LAYER_TITLES[block.layer] || block.layer));
    if (isSlot) tags.append(el('span', 'tag slot', 'заполняет расширение'));
    else if (block.dynamic && block.layer !== 'session') tags.append(el('span', 'tag dynamic', 'динамика'));
    if (block.chars) tags.append(el('span', 'tag', `${block.chars} зн.`));
    chip.append(tags);

    chip.addEventListener('click', () => {
      state.blockIndex = state.blockIndex === index ? null : index;
      renderDetail();
      const target = document.querySelector(`[data-segment="${index}"]`);
      if (target && state.blockIndex !== null) target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    recipe.append(chip);
  });

  preview.append(el('div', 'preview-label', 'финальный промпт'));
  pack.blocks.forEach((block, index) => {
    const isSlot = block.providedBy === 'extension';
    const segment = el('div', `segment layer-${block.layer}${isSlot ? ' slot-segment' : ''}${state.blockIndex === index ? ' highlight' : ''}`);
    segment.dataset.segment = String(index);
    if (isSlot) {
      segment.append(el('span', 'slot-name', `⟨${block.title}⟩ `));
      segment.append(document.createTextNode(block.slotHint || 'Заполняется расширением на месте.'));
    } else {
      segment.textContent = block.text || '';
    }
    segment.addEventListener('click', () => {
      state.blockIndex = state.blockIndex === index ? null : index;
      renderDetail();
    });
    preview.append(segment);
  });
}

// ---------------------------------------------------------------------------
// История доставок.
// ---------------------------------------------------------------------------

function triggerTitle(id) {
  return (state.model?.triggers || []).find((trigger) => trigger.id === id)?.title || id;
}

function deliveryDetailTags(item) {
  const tags = [];
  const detail = item.detail || {};
  if (detail.ordinal) tags.push(`№${detail.ordinal}${detail.periodic ? ' · полный' : ' · урезанный'}`);
  if (detail.section) tags.push(`секция ${detail.section}`);
  if (detail.previousVersion) tags.push(`${detail.previousVersion} → ${item.contractVersion || '?'}`);
  if (detail.errorCommand) tags.push(`команда ${detail.errorCommand}`);
  if (item.overBudget) tags.push('over budget');
  return tags;
}

function renderHistory() {
  const list = document.getElementById('history-list');
  list.innerHTML = '';

  if (!state.deliveries.length) {
    list.append(el('div', 'history-empty', 'Доставок пока нет: трейс наполняется по мере работы агентов (boot, отчёты, context-запросы).'));
  }

  for (const item of state.deliveries) {
    const row = el('div', 'history-row');

    const head = el('div', 'history-head');
    const when = new Date(item.at);
    head.append(el('span', 'history-time', `${when.toLocaleDateString('ru-RU')} ${when.toLocaleTimeString('ru-RU')}`));
    head.append(el('span', `trigger-badge ${TRIGGER_TONES[item.trigger] || ''}`, triggerTitle(item.trigger)));
    head.append(el('span', 'history-pack', item.pack));
    head.append(el('span', 'history-chars', `${item.chars.toLocaleString('ru-RU')} зн.`));
    if (item.sessionKey) {
      const tail = item.sessionKey.split('/').pop() || item.sessionKey;
      head.append(el('span', 'history-session', `сессия …${tail.slice(-10)}`));
    }
    for (const tag of deliveryDetailTags(item)) head.append(el('span', 'tag', tag));

    const toggle = el('button', 'history-text-toggle', 'текст');
    toggle.type = 'button';
    const body = el('pre', 'history-body hidden');
    toggle.addEventListener('click', async () => {
      if (!body.classList.contains('hidden')) {
        body.classList.add('hidden');
        toggle.textContent = 'текст';
        return;
      }
      try {
        if (!state.bodies.has(item.bodyHash)) {
          const data = await fetchJson(`/api/prompt-bodies?hash=${encodeURIComponent(item.bodyHash)}`);
          state.bodies.set(item.bodyHash, data.text || '');
        }
        body.textContent = state.bodies.get(item.bodyHash);
        body.classList.remove('hidden');
        toggle.textContent = 'скрыть';
      } catch (error) {
        showError(`Не удалось загрузить текст: ${error.message}`);
      }
    });
    head.append(toggle);

    row.append(head);
    row.append(body);
    list.append(row);
  }

  document.getElementById('history-more').classList.toggle('hidden', !state.nextBefore);
}

async function loadHistory({ reset = false } = {}) {
  if (reset) {
    state.deliveries = [];
    state.nextBefore = null;
  }
  const params = new URLSearchParams({ limit: '30' });
  const workspaceId = currentWorkspaceId();
  if (workspaceId) params.set('workspace', workspaceId);
  if (state.nextBefore) params.set('before', String(state.nextBefore));
  const data = await fetchJson(`/api/prompt-deliveries?${params.toString()}`);
  state.deliveries = state.deliveries.concat(data.items || []);
  state.nextBefore = data.hasMore ? data.nextBefore : null;
  renderHistory();
}

// ---------------------------------------------------------------------------
// Загрузка.
// ---------------------------------------------------------------------------

async function refresh(workspaceId) {
  try {
    const query = workspaceId ? `?workspace=${encodeURIComponent(workspaceId)}` : '';
    state.model = await fetchJson(`/api/prompt-map${query}`);
    renderMeta();
    renderWorkspaces();
    renderFlow();
    renderDetail();
    if (state.tab === 'history') await loadHistory({ reset: true });
  } catch (error) {
    showError(`Не удалось загрузить карту: ${error.message}`);
  }
}

document.getElementById('workspace-select').addEventListener('change', (event) => {
  refresh(event.target.value);
});
document.getElementById('tab-flow').addEventListener('click', () => setTab('flow'));
document.getElementById('tab-history').addEventListener('click', () => setTab('history'));
document.getElementById('history-more').addEventListener('click', () => {
  loadHistory().catch((error) => showError(error.message));
});

refresh('');
