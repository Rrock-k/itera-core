// Возможности рантайма. Декларируются адаптером, вливаются в prompt-registry —
// новый рантайм автоматически попадает в инструкции агентов (та же «одна правда»).
//
// Это НЕ переключатель того, какие порты реализованы: адаптер обязан реализовать
// все пять портов всегда (см. spec.js / assertAdapter). Capabilities описывают
// ВКУС реализации (host-git против isomorphic, sandboxed-процессы и т.д.) для
// промптов, UI и выбора стратегии — но не для условной проводки внутри ядра.

/**
 * @typedef {'node'|'container'|'webcontainer'} RuntimeKind
 *   node        — прямые Node fs/child_process (текущий Gate, shared-режим на снос);
 *   container   — per-workspace docker-раннер за HTTP;
 *   webcontainer — браузерный WebContainer (фаза 2).
 */

/**
 * @typedef {'host'|'isomorphic'|'none'} GitFlavor
 *   host        — системный git через процесс;
 *   isomorphic  — isomorphic-git внутри рантайма (браузер);
 *   none        — версионирование недоступно (git-порт отвечает {ok:false}).
 */

/**
 * @typedef {'full'|'sandboxed'|'none'} ProcessFlavor
 *   full        — произвольные процессы (host/container);
 *   sandboxed   — ограниченный набор внутри песочницы (WebContainer jsh);
 *   none        — исполнение недоступно.
 */

/**
 * @typedef {'disk'|'browser'} PersistenceKind
 *   disk    — JSON на диске (Gate data/);
 *   browser — IndexedDB/OPFS (режим без Gate).
 */

/**
 * @typedef {Object} PreviewCapability
 * @property {boolean} enabled
 * @property {'script'|'static'|'webcontainer'} kind
 */

/**
 * @typedef {Object} Capabilities
 * @property {RuntimeKind} runtime
 * @property {GitFlavor} git
 * @property {ProcessFlavor} process
 * @property {PersistenceKind} persistence
 * @property {PreviewCapability} preview
 * @property {string} commitPrefix  Префикс сообщений коммита для этого воркспейса.
 */

export {};
