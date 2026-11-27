// GitPort — версионирование воркспейса. В целевой картине воркспейс = свой
// git-репозиторий, и коммитит его сам рантайм (раннер у себя / isomorphic-git в
// браузере). Ядро вызывает порт всегда; адаптер с git === 'none' отвечает
// {ok:false, reason} вместо условной проводки в ядре.

/**
 * @typedef {Object} GitInfo
 * @property {boolean} ok
 * @property {string} [repoRoot]  Корень репозитория (абсолютный в терминах рантайма).
 * @property {string} [prefix]    Префикс воркспейса относительно корня репозитория.
 * @property {string} [reason]    Почему недоступно (если ok=false).
 */

/**
 * @typedef {Object} GitPreflight
 * @property {boolean} ok
 * @property {string} [reason]    Например: нет user.name/email, есть staged-конфликт.
 * @property {string[]} [paths]   Нормализованные целевые пути.
 */

/**
 * @typedef {Object} GitCommit
 * @property {boolean} ok
 * @property {string} [commit]    Короткий SHA.
 * @property {string} [status]    Итоговый porcelain-статус (для отчёта).
 * @property {string} [reason]
 */

/**
 * @typedef {Object} GitPort
 * @property {() => Promise<GitInfo>} info
 * @property {() => Promise<Object>} snapshot
 *           Фактические HEAD, branch и fingerprint неигнорируемого worktree.
 * @property {(paths: string[]) => Promise<GitPreflight>} preflight
 *           Проверка перед apply: репо валидно, user настроен, целевые пути чисты.
 * @property {(paths: string[], message: string) => Promise<GitCommit>} commit
 *           stage указанных путей + commit. Атомарность/откат — забота адаптера.
 * @property {() => Promise<Object>} publish
 *           Push текущего HEAD в origin/current-branch и проверка удалённого SHA.
 * @property {() => Promise<string[]>} listTracked
 *           Отслеживаемые файлы (для снапшота): git ls-files или эквивалент.
 */

export {};
