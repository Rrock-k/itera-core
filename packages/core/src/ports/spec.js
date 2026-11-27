// Единый источник ФОРМЫ контракта портов. Имена методов перечислены один раз
// здесь; assertAdapter опирается только на это. Добавил метод в порт — добавь имя
// сюда, иначе он не проверяется.

/** @type {Record<string, string[]>} */
export const PORT_SPECS = {
  files: ['stat', 'read', 'write', 'delete', 'list'],
  git: ['info', 'snapshot', 'preflight', 'commit', 'publish', 'listTracked'],
  preview: ['readConfig', 'start', 'stop', 'restart', 'status', 'waitReady'],
  process: ['exec', 'terminal'],
  store: [
    'createChange',
    'saveChange',
    'getChange',
    'listChanges',
    'readPackage',
    'readSnapshot',
    'createBackup',
    'getBackup',
    'readBackupFile',
    'listBackups',
    'recordAppliedUpdate'
  ]
};

export const REQUIRED_CAPABILITIES = ['runtime', 'git', 'process', 'persistence', 'preview', 'commitPrefix'];

/**
 * Адаптер рантайма: пять портов + декларация возможностей.
 * @typedef {Object} RuntimeAdapter
 * @property {import('./capabilities.js').Capabilities} capabilities
 * @property {import('./files.js').FilesPort} files
 * @property {import('./git.js').GitPort} git
 * @property {import('./preview.js').PreviewPort} preview
 * @property {import('./process.js').ProcessPort} process
 * @property {import('./store.js').StorePort} store
 */

/**
 * Громкая проверка полноты адаптера. Собирает ВСЕ проблемы и кидает одну ошибку —
 * в духе loud-failure остального ядра (никаких тихих фолбэков). Возвращает адаптер
 * без изменений при успехе, чтобы годился как `const rt = assertAdapter(makeX())`.
 * @param {RuntimeAdapter} adapter
 * @param {{label?: string}} [opts]
 * @returns {RuntimeAdapter}
 */
export function assertAdapter(adapter, opts = {}) {
  const label = opts.label ? `[${opts.label}] ` : '';
  const problems = [];

  if (!adapter || typeof adapter !== 'object') {
    throw new Error(`${label}RuntimeAdapter: ожидался объект, получено ${adapter === null ? 'null' : typeof adapter}`);
  }

  const caps = adapter.capabilities;
  if (!caps || typeof caps !== 'object') {
    problems.push('capabilities: отсутствуют');
  } else {
    for (const key of REQUIRED_CAPABILITIES) {
      if (caps[key] === undefined || caps[key] === null) problems.push(`capabilities.${key}: отсутствует`);
    }
  }

  for (const [portName, methods] of Object.entries(PORT_SPECS)) {
    const port = adapter[portName];
    if (!port || typeof port !== 'object') {
      problems.push(`${portName}: порт отсутствует (нужны методы: ${methods.join(', ')})`);
      continue;
    }
    for (const method of methods) {
      if (typeof port[method] !== 'function') problems.push(`${portName}.${method}: не функция`);
    }
  }

  if (problems.length > 0) {
    throw new Error(`${label}RuntimeAdapter неполон:\n  - ${problems.join('\n  - ')}`);
  }
  return adapter;
}
