'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { parseHTML } = require('linkedom');

const adapters = require('../../extension-next/provider-adapters.js');
const providerDom = require('../../extension-next/provider-dom.js');

const fixtureRoot = path.join(__dirname, 'fixtures', 'providers');

function styleValue(element, property) {
  const source = String(element?.getAttribute?.('style') || '');
  const match = source.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, 'i'));
  return String(match?.[1] || '').trim();
}

function loadFixture(providerId, fileName) {
  const html = fs.readFileSync(path.join(fixtureRoot, fileName), 'utf8');
  const { document, window } = parseHTML(html);
  Object.defineProperty(window, 'getComputedStyle', {
    configurable: true,
    value(element) {
      return {
        display: styleValue(element, 'display'),
        visibility: styleValue(element, 'visibility'),
        opacity: styleValue(element, 'opacity')
      };
    }
  });
  for (const element of document.querySelectorAll('*')) {
    element.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 120,
      bottom: 40,
      width: 120,
      height: 40
    });
  }
  const profile = adapters.profileForAdapterId(providerId);
  return {
    document,
    contract: providerDom.createContract({ profile, document, window, elementNode: 1 })
  };
}

for (const fixture of [
  {
    providerId: 'chatgpt',
    fileName: 'chatgpt.html',
    assistantToken: 'ChatGPT assistant fixture token'
  },
  {
    providerId: 'google-aistudio',
    fileName: 'google-aistudio.html',
    assistantToken: 'AI Studio assistant fixture token'
  },
  {
    providerId: 'deepseek',
    fileName: 'deepseek.html',
    assistantToken: 'DeepSeek assistant fixture token'
  }
]) {
  test(`${fixture.providerId} production DOM contract matches its fixture`, () => {
    const { document, contract } = loadFixture(fixture.providerId, fixture.fileName);
    const composer = document.querySelector('[data-fixture="composer"]');
    const send = document.querySelector('[data-fixture="send"]');
    const stop = document.querySelector('[data-fixture="stop"]');

    assert.equal(contract.composerElement(), composer);
    assert.equal(contract.insideComposer(composer), true);
    assert.equal(contract.sendButton(), send);
    assert.ok(contract.assistantMessageElements().length > 0);
    assert.match(contract.assistantVisibleText(), new RegExp(fixture.assistantToken));
    assert.equal(contract.visibleText().includes('composer draft must stay excluded'), false);
    assert.equal(contract.deliveryConfirmed([fixture.assistantToken]), true);
    assert.equal(contract.chatGenerating(), false);

    stop.removeAttribute('style');
    assert.equal(contract.chatGenerating(), true);
  });
}

function chatgptContractFromTurns(turnsHtml) {
  const { document, window } = parseHTML(`<!doctype html><html><body><main>${turnsHtml}</main></body></html>`);
  const profile = adapters.profileForAdapterId('chatgpt');
  return providerDom.createContract({ profile, document, window, elementNode: 1 });
}

test('confirmation is scoped to the newest turn so stale markers cannot phantom-confirm', () => {
  // The report of command 5109 has NOT posted: the newest turn is still the
  // agent's command. But an earlier identical report leaves the generic end
  // marker in the transcript, and the command block echoes the same id. This is
  // exactly the shape that made whole-transcript matching report a phantom
  // "confirmed" while the conversation never received the report.
  const notPosted = chatgptContractFromTurns(`
    <div data-turn-key="t1" data-conversation-role="user">ITERA_TERMINAL_REPORT_V1 id: 42-earlier status: success END_ITERA_TERMINAL_REPORT</div>
    <div data-turn-key="t2" data-conversation-role="assistant">Running "id": "5109-restart" ... END_ITERA_V2_COMMAND</div>
  `);
  const needles = ['id: 5109-restart', 'END_ITERA_TERMINAL_REPORT'];

  // The generic end marker exists in an earlier turn — whole-transcript matching
  // is the false-positive vector.
  assert.equal(notPosted.deliveryConfirmed(['END_ITERA_TERMINAL_REPORT']), true);
  // The command echo uses "id": "5109-restart" (quoted) and never matches the
  // report-form needle id: 5109-restart.
  assert.equal(notPosted.deliveryConfirmed(needles), false);
  // Scoped confirmation refuses: the report is not the newest turn.
  assert.equal(notPosted.deliveryConfirmedInLatestTurn(needles), false);
  assert.equal(notPosted.deliveryConfirmedInLatestTurn(['END_ITERA_TERMINAL_REPORT']), false);

  // Once the report actually posts as a new newest turn, scoped confirmation passes.
  const posted = chatgptContractFromTurns(`
    <div data-turn-key="t1" data-conversation-role="user">ITERA_TERMINAL_REPORT_V1 id: 42-earlier status: success END_ITERA_TERMINAL_REPORT</div>
    <div data-turn-key="t2" data-conversation-role="assistant">Running "id": "5109-restart" ... END_ITERA_V2_COMMAND</div>
    <div data-turn-key="t3" data-conversation-role="user">ITERA_TERMINAL_REPORT_V1 id: 5109-restart status: success END_ITERA_TERMINAL_REPORT</div>
  `);
  assert.equal(posted.deliveryConfirmedInLatestTurn(needles), true);
});

test('DeepSeek transcript boundary excludes composer shell and reasoning descendants', () => {
  const { contract } = loadFixture('deepseek', 'deepseek.html');
  const transcript = contract.visibleText();

  assert.match(transcript, /DeepSeek user fixture/);
  assert.match(transcript, /DeepSeek assistant fixture token/);
  assert.equal(transcript.includes('composer draft must stay excluded'), false);
  assert.equal(transcript.includes('hidden reasoning must stay excluded'), false);
  assert.equal(contract.deliveryConfirmed(['hidden reasoning must stay excluded']), false);
});
