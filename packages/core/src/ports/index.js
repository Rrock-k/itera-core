// Публичная точка контракта портов. Ядро и адаптеры импортируют отсюда.
// Типы (FilesPort/GitPort/…) — только JSDoc, поэтому в рантайме экспортируется
// лишь форма контракта и его валидатор.

export { PORT_SPECS, REQUIRED_CAPABILITIES, assertAdapter } from './spec.js';

// Реэкспорт typedef-модулей ради `import('@itera/core/ports')`-ссылок в JSDoc.
// (Файлы капабилити/портов не имеют рантайм-значений — только @typedef.)
export * from './capabilities.js';
export * from './files.js';
export * from './git.js';
export * from './preview.js';
export * from './process.js';
export * from './store.js';
