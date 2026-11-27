// PreviewPort — жизненный цикл превью-приложения проекта. Конфиг живёт в
// воркспейсе (.itera/preview.json). Превью-токены (подписанные URL) — деталь
// host-реализации для защиты общей HTTP-поверхности Gate; в браузерном режиме
// превью отдаётся локально в iframe и токен не нужен, поэтому его тут нет.

/**
 * @typedef {Object} PreviewConfig
 * @property {boolean} enabled
 * @property {string} [script]           Напр. ".itera/preview.sh".
 * @property {number} [port]
 * @property {string} [readyPath]        Путь для проверки готовности (дефолт "/").
 * @property {number} [readyTimeoutMs]
 * @property {'after-apply'|'manual'|'never'} [restart]
 * @property {boolean} [autoStart]
 */

/**
 * @typedef {'stopped'|'starting'|'ready'|'error'} PreviewLifecycle
 */

/**
 * @typedef {Object} PreviewStatus
 * @property {PreviewLifecycle} state
 * @property {string} [url]         URL готового превью (если есть).
 * @property {string} [logsTail]    Хвост stdout/stderr приложения.
 * @property {string} [reason]
 */

/**
 * @typedef {Object} PreviewPort
 * @property {() => Promise<PreviewConfig|null>} readConfig
 * @property {() => Promise<PreviewStatus>} start
 * @property {() => Promise<void>} stop
 * @property {() => Promise<PreviewStatus>} restart
 * @property {() => Promise<PreviewStatus>} status
 * @property {(opts?: {timeoutMs?: number}) => Promise<boolean>} waitReady
 */

export {};
