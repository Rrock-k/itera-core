// FilesPort — файловый ввод/вывод воркспейса. Все пути — ОТНОСИТЕЛЬНЫЕ корня
// воркспейса; резолв в физическое местоположение и проверка симлинков — забота
// адаптера. Политика allowed/denied (globs) остаётся в ядре, не в порту.

/**
 * @typedef {Object} FileStat
 * @property {boolean} exists
 * @property {'file'|'dir'|'symlink'|'missing'} type
 * @property {number} bytes
 * @property {number} mode  POSIX-биты (0 если неприменимо).
 */

/**
 * Чтение возвращает существование в том же вызове (как readDiskState на Gate):
 * отсутствующий файл — это `exists:false`, а не исключение. Ошибка бросается
 * только на симлинк/каталог/бинарь (SYMLINK_BLOCKED/NOT_A_FILE/BINARY_FILE).
 * @typedef {Object} FileRead
 * @property {boolean} exists
 * @property {string} content     Текст файла (UTF-8); '' если отсутствует.
 * @property {string|null} hash   sha256 контента в hex; null если отсутствует.
 * @property {number} bytes
 * @property {number|null} mode   POSIX-биты; null если отсутствует.
 */

/**
 * @typedef {Object} TreeEntry
 * @property {string} path   Относительный путь.
 * @property {'file'|'dir'} type
 * @property {number} [bytes]
 */

/**
 * @typedef {Object} FileTree
 * @property {string} text          Человекочитаемое дерево для промптов.
 * @property {TreeEntry[]} entries  Плоский список записей.
 * @property {boolean} empty        Воркспейс реально пуст.
 * @property {boolean} unavailable  Не удалось прочитать (≠ пусто — критично: пустое
 *                                  дерево однажды заставило агента перезаписать игру).
 * @property {boolean} truncated    Достигнут предел глубины/строк.
 * @property {number} depth
 */

/**
 * @typedef {Object} FilesPort
 * @property {(path: string) => Promise<FileStat>} stat
 * @property {(path: string) => Promise<FileRead>} read
 * @property {(path: string, content: string, opts?: {mode?: number}) => Promise<void>} write
 *           Атомарная запись (temp + rename на диске; эквивалент в других рантаймах).
 * @property {(path: string) => Promise<void>} delete
 * @property {(opts?: {path?: string, depth?: number, denied?: string[]}) => Promise<FileTree>} list
 */

export {};
