// ProcessPort — исполнение процессов в рантайме воркспейса. Точно понадобится
// (npm install, тестовые прогоны, git-обёртки, произвольные команды агента), поэтому
// заводим в контракт сразу, даже если первые реализации минимальны.
//
// exec — разовая команда «запусти и верни результат». terminal — интерактивная
// стримящая сессия (dev-сервер, длинные процессы, ввод/вывод в реальном времени).

/**
 * @typedef {Object} ExecOptions
 * @property {string} [cwd]                Относительно корня воркспейса.
 * @property {Record<string,string>} [env]
 * @property {number} [timeoutMs]
 * @property {string} [stdin]
 */

/**
 * @typedef {Object} ExecResult
 * @property {number} code       Код выхода (или -1 при таймауте/сигнале).
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 */

/**
 * @typedef {Object} TerminalHandle
 * @property {(chunk: string) => void} write            Ввод в stdin процесса.
 * @property {(cb: (chunk: string) => void) => void} onData   Подписка на вывод.
 * @property {(cb: (result: {code: number}) => void) => void} onExit
 * @property {(signal?: string) => void} kill
 * @property {(cols: number, rows: number) => void} [resize]  Если рантайм поддерживает pty.
 * @property {number} [pid]
 */

/**
 * @typedef {Object} ProcessPort
 * @property {(command: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>} exec
 * @property {(command: string, args: string[], opts?: ExecOptions) => Promise<TerminalHandle>} terminal
 */

export {};
