# @itera/core

Среда-независимое ядро itera: `engine`, `validator`, `prompt-registry`, парсинг
протокола. Работает одинаково на хосте (Gate/раннер, Node) и в браузере
(расширение + WebContainer).

## Правило границы

Этот пакет **не импортирует** `node:fs`, `node:child_process`, `node:net`, сетевые
клиенты — ничего, привязанного к среде. Всё взаимодействие с миром идёт через
**RuntimeAdapter** — пять портов, которые ядру передаёт хост:

| Порт | Отвечает за |
|------|-------------|
| `files` | чтение/запись/удаление/дерево файлов воркспейса |
| `git` | preflight/commit/список отслеживаемых (или `git: none`) |
| `preview` | жизненный цикл превью-приложения проекта |
| `process` | `exec` (разовая команда) + `terminal` (стримящая сессия) |
| `store` | история изменений, бэкапы, снапшоты файлов |

Плюс `capabilities` — декларация вкуса рантайма (host-git против isomorphic,
sandboxed-процессы, disk против browser-persistence). Она вливается в
`prompt-registry`, поэтому новый рантайм автоматически попадает в инструкции агентов.

## Реализации адаптера (по средам)

- **node** — Node fs/child_process/store ports in `@itera/adapter-node`; Docker runners use this implementation inside `/project`, and Gate reuses `NodeStore` for its own change-history storage wrapper.
- **container** — per-workspace docker-раннер за HTTP.
- **webcontainer** — браузерный WebContainer + isomorphic-git.

Адаптер обязан реализовать **все пять портов всегда**; неполнота ловится
`assertAdapter()` громкой агрегированной ошибкой (никаких тихих фолбэков).

## Статус

Контракты пяти портов, Node/container adapter path и WebContainer adapter package
реализованы. `ChangeValidator`, `ChangeEngine`, `diff`, `patch` и disk `StorePort`
живут в packages; server-слой использует их через тонкие wrappers. WebContainer-
адаптер уже собирает полный `RuntimeAdapter` поверх браузерного
fs/process/preview/store контракта; `isomorphic-git` подключается инъекцией,
поэтому отсутствие git декларируется как `git: none`, а не заменяется
host-фолбэком.

WebContainer launch belongs to the extension-owned browser runtime page. Gate
and extension-next remains the only browser driver.
