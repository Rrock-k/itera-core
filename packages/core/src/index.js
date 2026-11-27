// @itera/core — среда-независимое ядро itera.
//
// ПРАВИЛО ГРАНИЦЫ: этот пакет НЕ импортирует node:fs, node:child_process, node:net,
// сетевые клиенты или что-либо, привязанное к конкретной среде. Всё взаимодействие
// с миром — через RuntimeAdapter (порты Files/Git/Preview/Process/Store), который
// ядру передаёт хост (Gate на Node, раннер, или расширение с WebContainer).
//
// Логика ядра переносится сюда с сохранением правила границы: каждый модуль
// общается с окружением только через RuntimeAdapter.

export * from './ports/index.js';
export * from './errors.js';
export * from './diff.js';
export * from './util/glob.js';
export * from './util/paths.js';
export * from './util/crypto.js';
export { ChangeEngine, failingChecksSummary, stripWorkspaceRootPrefix } from './engine.js';
export { ChangeValidator } from './validator.js';
