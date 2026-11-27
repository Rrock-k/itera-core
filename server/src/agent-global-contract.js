'use strict';

// Тонкий адаптер обратной совместимости. Единственный источник правды для
// инструкций агентов — server/src/prompt-registry.js (пакеты boot/state/
// error/environment/reference). Этот модуль отдаёт только короткий анонс
// контракта: полный текст агент получает через include: agent_instruction.

const { CONTRACT_VERSION } = require('./prompt-registry');

const GLOBAL_AGENT_CONTRACT_TEXT = [
  `# itera contract ${CONTRACT_VERSION}`,
  '',
  'Файлы проекта меняются только протокол-командами itera в fenced-блоках; после каждой команды в чат приходит отчёт.',
  'Живое preview: исходники меняй через edit/apply или update/apply; .itera/preview.sh — единственная publishing boundary, она собирает runtime-артефакты и запускает сервер, а Gate перезапускает её после apply.',
  'Полная инструкция: context request с include: agent_instruction. Среда воркспейса: include: environment. Дерево файлов: include: file_tree.'
].join('\n');

function globalAgentContract() {
  return {
    ok: true,
    source: 'server/src/prompt-registry.js',
    chars: GLOBAL_AGENT_CONTRACT_TEXT.length,
    text: GLOBAL_AGENT_CONTRACT_TEXT,
    warning: null
  };
}

module.exports = {
  GLOBAL_AGENT_CONTRACT_TEXT,
  globalAgentContract
};
