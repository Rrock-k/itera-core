(() => {
'use strict';

const previousContentScriptContext = globalThis.__iteraNextContentScriptContext;
let previousContentScriptAlive = false;
try {
  previousContentScriptAlive = previousContentScriptContext?.runtimeGetURL?.('') === chrome.runtime.getURL('');
} catch {}

if (previousContentScriptAlive) {
  // The manifest and fallback injector may race. The live instance owns all
  // observers and runtime listeners; stale extension contexts are replaced.
} else {
  globalThis.__iteraNextContentScriptContext = Object.freeze({
    runtimeGetURL(file = '') {
      return chrome.runtime.getURL(file);
    }
  });

const transport = globalThis.IteraBoundaryTransport;
// Provider bundles are resolved at call time rather than captured during
// evaluation. Programmatic injection can race after an extension reload; a
// load-time undefined snapshot would otherwise remain dead until page refresh.
function providerSessionApi() {
  return globalThis.IteraProviderSession || null;
}

function providerAdaptersApi() {
  return globalThis.IteraProviderAdapters || null;
}

function providerDomApi() {
  return globalThis.IteraProviderDom || null;
}

let providerDomContractCache = null;
let providerDomContractProfile = null;
const COMMAND_BLOCK_END_MARKERS = Object.freeze({
  ITERA_V2_COMMAND: ['END', 'ITERA', 'V2', 'COMMAND'].join('_'),
  ITERA_BROWSER_COMMAND: ['END', 'ITERA', 'BROWSER', 'COMMAND'].join('_'),
  ITERA_TERMINAL_V1: ['END', 'ITERA', 'TERMINAL'].join('_'),
  ITERA_CONTEXT_REQUEST_V1: ['END', 'ITERA', 'CONTEXT', 'REQUEST'].join('_'),
  ITERA_EDIT_V1: ['END', 'ITERA', 'EDIT'].join('_'),
  ITERA_UPDATE_V1: ['END', 'ITERA', 'UPDATE'].join('_'),
  ITERA_TASKS_UPDATE_V1: ['END', 'ITERA', 'TASKS', 'UPDATE'].join('_')
});
const DELIVERY_SEND_TIMEOUT_MAX_MS = 90_000;
const ATTACHMENT_EVIDENCE_SELECTORS = Object.freeze([
  '[data-testid*="attachment" i]',
  'button[aria-label*="remove attachment" i]',
  'button[aria-label*="remove file" i]',
  'button[aria-label^="remove " i]',
  'img[src^="blob:"]',
  'video[src^="blob:"]'
]);

function commandBlockEndMarker(marker = '') {
  return COMMAND_BLOCK_END_MARKERS[String(marker || '').trim()] || '';
}

function commandBlockIsPlaceholder(rawText = '') {
  const text = String(rawText || '').trim();
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return false;

  try {
    const command = JSON.parse(text.slice(firstBrace, lastBrace + 1));
    const id = String(command?.id || command?.commandId || '').trim();
    const prefix = ['N', 'N', 'N'].join('');
    return id.startsWith(prefix + '-') || id.startsWith(prefix + '_');
  } catch {
    return false;
  }
}

function currentProfile() {
  const profile = providerAdaptersApi()?.currentProfile?.();
  if (!profile?.id) throw new Error('Provider adapter is unavailable. Reload extension-next.');
  return profile;
}

function currentDomContract() {
  const profile = currentProfile();
  if (providerDomContractCache && providerDomContractProfile === profile) return providerDomContractCache;
  const api = providerDomApi();
  if (!api?.createContract) throw new Error('Provider DOM contract is unavailable. Reload extension-next.');
  providerDomContractProfile = profile;
  providerDomContractCache = api.createContract({
    profile,
    document,
    window,
    elementNode: Node.ELEMENT_NODE
  });
  return providerDomContractCache;
}

function selectorElements(selectors = [], root = document) {
  return currentDomContract().selectorElements(selectors, root);
}

function closestMatching(element, selectors = []) {
  return currentDomContract().closestMatching(element, selectors);
}

function insideExcludedContainer(element) {
  return currentDomContract().insideExcludedContainer(element);
}

function transcriptElements() {
  return currentDomContract().transcriptElements();
}

function visibleText() {
  return currentDomContract().visibleText();
}

function assistantMessageElements() {
  return currentDomContract().assistantMessageElements();
}

function assistantMessageId(element, index = 0) {
  return String(
    element?.getAttribute?.('data-message-id') ||
    element?.getAttribute?.('data-testid') ||
    element?.id ||
    `assistant-message-${index}`
  ).trim();
}

function assistantVisibleText() {
  return currentDomContract().assistantVisibleText();
}

function assistantCommandCodeElements(messageElement) {
  const profile = currentProfile();
  const selectors = profile.codeBlockSelectors || ['pre code', 'pre'];
  
  for (const selector of selectors) {
    const code = selectorElements([selector], messageElement)
      .filter((element) => !insideExcludedContainer(element));
    if (code.length) return code;
  }

  const text = messageElement.innerText || messageElement.textContent || '';
  for (const marker of Object.keys(COMMAND_BLOCK_END_MARKERS)) {
    if (text.includes(marker)) return [messageElement];
  }
  
  return [];
}

function commandBlocksFromAssistantMessages() {
  return assistantMessageElements().flatMap((element, messageIndex) => {
    const messageId = assistantMessageId(element, messageIndex);
    return assistantCommandCodeElements(element).flatMap((codeElement, codeIndex) => {
      const text = codeElement.innerText || codeElement.textContent || '';
      return rawCommandBlocksFromText(text).map((block, blockIndex) => ({
        ...block,
        role: 'assistant',
        messageId,
        messageIndex,
        codeIndex,
        blockIndex
      }));
    });
  });
}

function providerSessionFromLocation() {
  const resolved = providerSessionApi()?.chatSessionFromUrl?.(window.location.href, document.title || '');
  if (!resolved?.ok || resolved.conversation !== true) {
    return {
      ok: false,
      providerId: resolved?.providerId || null,
      providerLabel: resolved?.providerLabel || null,
      sessionKey: '',
      key: '',
      title: document.title || '',
      url: window.location.href
    };
  }

  const prefix = `${resolved.providerId}:`;
  const key = String(resolved.key || '').trim();
  const sessionKey = key.startsWith(prefix) ? key.slice(prefix.length) : key;
  return {
    ok: Boolean(resolved.providerId && sessionKey),
    providerId: resolved.providerId,
    providerLabel: resolved.providerLabel || resolved.providerId,
    sessionKey,
    key: sessionKey,
    title: resolved.title || document.title || '',
    url: resolved.url || window.location.href
  };
}

function sameProviderSession(left = {}, right = {}) {
  const leftProvider = String(left.providerId || left.provider || '').trim();
  const leftKey = String(left.sessionKey || left.key || '').trim();
  const rightProvider = String(right.providerId || right.provider || '').trim();
  const rightKey = String(right.sessionKey || right.key || '').trim();
  return Boolean(
    leftProvider && leftKey && rightProvider && rightKey &&
    leftProvider === rightProvider && leftKey === rightKey
  );
}

function assertDeliveryTargetSession(expectedSession = {}) {
  const currentSession = providerSessionFromLocation();
  if (currentSession.ok && sameProviderSession(currentSession, expectedSession)) return currentSession;

  const error = new Error(currentSession.ok
    ? 'The provider tab changed to another conversation before delivery.'
    : 'The provider tab has no conversation session yet.');
  error.code = 'DELIVERY_TARGET_SESSION_MISMATCH';
  error.deferred = true;
  throw error;
}

function rawCommandBlocksFromText(text = '') {
  const source = String(text || '').trim();
  if (!source) return [];

  const lines = source.split(/\r?\n/);
  const marker = String(lines[0] || '').trim();
  const endMarker = commandBlockEndMarker(marker);
  if (!endMarker || String(lines.at(-1) || '').trim() !== endMarker) return [];
  if (commandBlockIsPlaceholder(source)) return [];

  return [{
    marker,
    rawText: source,
    textLength: source.length,
    codeTextLength: source.length,
    offset: 0
  }];
}

const PAGE_INSTANCE_ID = String(Math.trunc(Number(globalThis.performance?.timeOrigin || Date.now())));
const OBSERVED_BLOCK_KEYS = new Set();
const MAX_OBSERVED_BLOCK_KEYS = 200;
let commandObserver = null;

function rememberObservedBlock(block = {}) {
  const key = String(block.marker || '') + ':' + String(block.rawText || '');
  if (!key || OBSERVED_BLOCK_KEYS.has(key)) return false;
  OBSERVED_BLOCK_KEYS.add(key);
  while (OBSERVED_BLOCK_KEYS.size > MAX_OBSERVED_BLOCK_KEYS) {
    const first = OBSERVED_BLOCK_KEYS.values().next().value;
    OBSERVED_BLOCK_KEYS.delete(first);
  }
  return true;
}

function insideComposer(node) {
  return currentDomContract().insideComposer(node);
}

function elementVisible(element) {
  return currentDomContract().elementVisible(element);
}

// Reported to the Gate for pacing (idle reminders) and shown in the UI — it
// gates NOTHING in the extension. Delivery readiness is decided solely by the
// send button (which physically becomes Stop while a reply streams), and
// scanning/ingest are idempotent, so a wrong match degrades to slightly eager
// nudges — never a frozen pipeline.
function chatGenerating() {
  return currentDomContract().chatGenerating();
}

let lastGenerating = null;
let providerStateNoticeTimer = null;
let mutationCommandScanTimer = null;

function emitProviderStateIfChanged(reason = 'mutation') {
  if (providerStateNoticeTimer) return;
  providerStateNoticeTimer = setTimeout(() => {
    providerStateNoticeTimer = null;
    const generating = chatGenerating();
    if (lastGenerating === generating) return;
    const previousGenerating = lastGenerating;
    lastGenerating = generating;
    const stateMessage = {
      type: 'ITERA_NEXT_PROVIDER_STATE_CHANGED',
      session: providerSessionFromLocation(),
      generating,
      previousGenerating,
      reason,
      detectedAt: new Date().toISOString()
    };
    if (previousGenerating === true && generating === false) {
      Promise.resolve(
        emitDetectedCommandBlocks(commandBlocksFromAssistantMessages(), 'generation-complete')
      ).finally(() => transport.runtimeMessage(stateMessage).catch(() => {}));
      return;
    }
    transport.runtimeMessage(stateMessage).catch(() => {});
  }, 100);
}

function commandTextCandidate(node) {
  const element = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  if (!element || insideComposer(element) || insideExcludedContainer(element)) return '';
  const container = closestMatching(element, currentProfile().conversationSelectors) || element;
  if (insideComposer(container) || insideExcludedContainer(container)) return '';
  return container.innerText || container.textContent || '';
}

// Runs during streaming too: fenced blocks are only parsed once complete, and
// ingest dedups by id/hash, so scanning early is safe and strictly faster.
function emitDetectedCommandBlocks(blocks = [], reason = 'observer') {
  const session = providerSessionFromLocation();
  if (!session.ok) return;
  const fresh = [];
  for (const block of blocks) {
    if (rememberObservedBlock(block)) {
      fresh.push({
        rawText: block.rawText,
        marker: block.marker,
        textLength: block.textLength,
        offset: block.offset,
        codeTextLength: block.codeTextLength,
        role: block.role,
        messageId: block.messageId,
        messageIndex: block.messageIndex,
        codeIndex: block.codeIndex,
        blockIndex: block.blockIndex,
        reason
      });
    }
  }
  if (!fresh.length) return;

  const browserBlocks = fresh.filter((block) => block.marker === 'ITERA_BROWSER_COMMAND');
  const gateBlocks = fresh.filter((block) => block.marker !== 'ITERA_BROWSER_COMMAND');

  const deliveries = [];
  if (browserBlocks.length) {
    deliveries.push(transport.runtimeMessage({
      type: 'ITERA_NEXT_BROWSER_COMMAND_BLOCKS_DETECTED',
      session,
      pageInstanceId: PAGE_INSTANCE_ID,
      blocks: browserBlocks,
      detectedAt: new Date().toISOString()
    }).catch(() => null));
  }

  if (gateBlocks.length) {
    deliveries.push(transport.runtimeMessage({
      type: 'ITERA_NEXT_COMMAND_BLOCKS_DETECTED',
      session,
      pageInstanceId: PAGE_INSTANCE_ID,
      blocks: gateBlocks,
      detectedAt: new Date().toISOString()
    }).catch(() => null));
  }
  return Promise.all(deliveries);
}

function detectCommandBlocksInText(text = '', reason = 'observer') {
  emitDetectedCommandBlocks(rawCommandBlocksFromText(text), reason);
}

function scanMutationsForCommandBlocks() {
  emitProviderStateIfChanged('mutation');
  clearTimeout(mutationCommandScanTimer);
  mutationCommandScanTimer = setTimeout(() => {
    mutationCommandScanTimer = null;
    emitDetectedCommandBlocks(commandBlocksFromAssistantMessages(), 'mutation-idle');
  }, 250);
}

function observeCommandBlocks() {
  if (commandObserver || !document.documentElement) return;
  commandObserver = new MutationObserver(scanMutationsForCommandBlocks);
  commandObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  setTimeout(() => emitDetectedCommandBlocks(commandBlocksFromAssistantMessages(), 'boot-scan'), 1200);
  setTimeout(() => emitProviderStateIfChanged('boot'), 250);
}

function providerState() {
  const session = providerSessionFromLocation();
  const generating = chatGenerating();
  const text = generating ? '' : assistantVisibleText();
  return {
    ok: session.ok,
    provider: session.providerId,
    session,
    url: window.location.href,
    title: document.title || '',
    hidden: document.hidden === true,
    textLength: generating ? null : text.length,
    rawBlockCount: generating ? null : commandBlocksFromAssistantMessages().length,
    generating,
    composer: summarizeComposer()
  };
}

function scan() {
  const state = providerState();
  const blocks = commandBlocksFromAssistantMessages().map((block, index) => ({
    ...block,
    index,
    preview: block.rawText.slice(0, 500)
  }));
  return {
    ok: state.ok,
    session: state.session,
    pageInstanceId: PAGE_INSTANCE_ID,
    state,
    blocks,
    blockCount: blocks.length,
    scannedAt: new Date().toISOString()
  };
}

// Снимок для эвал-полигона: текст транскрипта и состояние композера. Логика
// живёт в content-script, потому что только он видит DOM; наружу уходит текст,
// а не HTML — разбор прогона читается по тексту, а HTML раздувает хранилище.
// Кого снимать, решает background по флагу eval у воркспейса.
function evalDomSnapshot() {
  const state = providerState();
  return {
    ok: true,
    session: state.session,
    url: state.url,
    title: state.title,
    transcript: visibleText(),
    composer: state.composer,
    composerText: composerCurrentText(composerElement()),
    capturedAt: new Date().toISOString()
  };
}

function composerCandidates() {
  return currentDomContract().composerCandidates();
}

function composerElement() {
  return currentDomContract().composerElement();
}

function summarizeComposer() {
  const element = composerElement();
  if (!element) return { ok: false, reason: 'composer-not-found' };
  return {
    ok: true,
    tagName: element.tagName,
    contentEditable: element.isContentEditable === true,
    textLength: String(element.value || element.innerText || element.textContent || '').length
  };
}

function setNativeTextareaValue(element, text) {
  const prototype = Object.getPrototypeOf(element);
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
  if (descriptor?.set) descriptor.set.call(element, text);
  else element.value = text;
}

function dispatchComposerInput(element, text, inputType = 'insertText') {
  try {
    element.dispatchEvent(new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType,
      data: text
    }));
  } catch {}

  try {
    element.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType,
      data: text
    }));
  } catch {
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function contentEditableHtmlForText(value = '') {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .split('\n')
    .join('<br>');
}

function setContentEditableFallbackText(element, value = '') {
  element.textContent = '';
  const lines = String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  lines.forEach((line, index) => {
    if (index > 0) element.appendChild(document.createElement('br'));
    element.appendChild(document.createTextNode(line));
  });
}

function composerCurrentText(element) {
  if (!element) return '';
  return String(element.value ?? element.innerText ?? element.textContent ?? '').trim();
}

function composerAcceptedText(element, value = '') {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const current = norm(composerCurrentText(element));
  const wanted = norm(value);
  if (!wanted) return true;
  return current.includes(wanted.slice(0, Math.min(40, wanted.length)));
}

// ChatGPT's composer is a ProseMirror editor: it keeps its own document model
// and ignores direct DOM writes (textContent/execCommand fallbacks), silently
// reverting them on the next render. A synthetic paste carrying a DataTransfer
// is the one path its handler consumes, so drive it that way first.
function pasteIntoComposer(element, value) {
  try {
    const data = new DataTransfer();
    data.setData('text/plain', String(value || ''));
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
    if (!event.clipboardData) {
      try { Object.defineProperty(event, 'clipboardData', { value: data }); } catch {}
    }
    element.dispatchEvent(event);
    return true;
  } catch {
    return false;
  }
}

function setComposerText(element, text) {
  const value = String(text || '');
  element.focus();
  if ('value' in element && element.tagName === 'TEXTAREA') {
    setNativeTextareaValue(element, value);
    dispatchComposerInput(element, value, /\r|\n/.test(value) ? 'insertFromPaste' : 'insertText');
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);

  const hasLineBreaks = /\r|\n/.test(value);

  // Preferred path for rich editors; verified by readback below.
  pasteIntoComposer(element, value);

  if (!composerAcceptedText(element, value)) {
    let inserted = false;
    try {
      inserted = document.execCommand?.(
        hasLineBreaks ? 'insertHTML' : 'insertText',
        false,
        hasLineBreaks ? contentEditableHtmlForText(value) : value
      ) === true;
    } catch {
      inserted = false;
    }
    if (!inserted && !composerAcceptedText(element, value)) {
      setContentEditableFallbackText(element, value);
    }
    range.selectNodeContents(element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    dispatchComposerInput(
      element,
      value,
      hasLineBreaks ? 'insertFromPaste' : 'insertText'
    );
  }
}

function sendButtonControlText(button) {
  return currentDomContract().sendButtonControlText(button);
}

function sendButton() {
  return currentDomContract().sendButton();
}

async function waitForSendButton(timeoutMs = 20_000) {
  const timeout = Math.max(1_000, Math.min(Number(timeoutMs || 20_000) || 20_000, DELIVERY_SEND_TIMEOUT_MAX_MS));
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    const button = sendButton();
    if (button) return button;
    await sleep(250);
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Deliveries otherwise run attach → type → send back to back, faster than a
// person could. The jitter keeps the pacing human-ish and gives the page a beat
// to settle between steps.
function randomSleep(minMs, maxMs) {
  const low = Math.max(0, Number(minMs) || 0);
  const high = Math.max(low, Number(maxMs) || low);
  return sleep(low + Math.random() * (high - low));
}

function deliveryNeedlesForText(value = '') {
  return [String(value || '').slice(0, 80), String(value || '').slice(-80)].filter(Boolean);
}

function normalizeConfirmationText(value = '') {
  return currentDomContract().normalizeConfirmationText(value);
}

function deliveryConfirmed(needles = []) {
  return currentDomContract().deliveryConfirmed(needles);
}

async function waitForDeliveryConfirmation(needles = [], timeoutMs = 6000) {
  const timeout = Math.max(500, Math.min(Number(timeoutMs || 6000) || 6000, 15000));
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeout) {
    if (deliveryConfirmed(needles)) return true;
    await sleep(250);
  }
  return false;
}

function transcriptTurnCount() {
  try {
    return transcriptElements().length;
  } catch {
    return 0;
  }
}

// Confirmation scoped to the newest transcript turn (see provider-dom.js for
// why whole-transcript matching produces phantom confirmations).
function deliveryConfirmedSince(baselineTurns = 0, needles = []) {
  return currentDomContract().deliveryConfirmedSince(baselineTurns, needles);
}

function deliveryConfirmedInLatestTurn(needles = []) {
  return currentDomContract().deliveryConfirmedInLatestTurn(needles);
}

// The only honest proof a delivery landed: a genuinely new turn appeared. An
// emptied composer is necessary but not sufficient (ProseMirror can clear
// without posting), so it is never treated as proof on its own.
// Grace kept after a new turn proves the message posted, in case the needles
// need another frame to render. Without a cap, an unconfirmable delivery — a
// provider that reflows our text, an emoji-mangled needle — sits here for the
// entire confirmation timeout even though posting was proven in the first poll.
// Confirmation only upgrades the recorded status from 'sent' to 'confirmed';
// it is not worth ten seconds of queue time per delivery.
const DELIVERY_CONFIRM_GRACE_MS = 1500;

async function waitForDeliveryLanded(baselineTurns = 0, needles = [], timeoutMs = 6000) {
  const timeout = Math.max(1000, Math.min(Number(timeoutMs || 6000) || 6000, 15000));
  const startedAt = Date.now();
  let postedAt = null;
  while (Date.now() - startedAt <= timeout) {
    if (deliveryConfirmedSince(baselineTurns, needles)) return { posted: true, confirmed: true };
    if (postedAt === null && transcriptTurnCount() > baselineTurns) postedAt = Date.now();
    if (postedAt !== null && Date.now() - postedAt >= DELIVERY_CONFIRM_GRACE_MS) break;
    await sleep(200);
  }
  return { posted: postedAt !== null || transcriptTurnCount() > baselineTurns, confirmed: false };
}

function fatalDeliveryError(message, code) {
  const error = new Error(String(message || 'Fatal delivery error.'));
  error.code = String(code || 'DELIVERY_FATAL');
  error.fatal = true;
  return error;
}

function retryableDeliveryError(message, code) {
  const error = new Error(String(message || 'Retryable delivery error.'));
  error.code = String(code || 'DELIVERY_RETRYABLE');
  error.retryable = true;
  return error;
}

function blockedDeliveryError(message, code) {
  const error = new Error(String(message || 'ChatGPT upload limit is blocking this delivery.'));
  error.code = String(code || 'DELIVERY_BLOCKED');
  error.blocked = true;
  return error;
}

// Distinct from blocked/retryable on purpose: a cooldown is not this delivery's
// fault and burning an attempt on it would be a lie. The batch goes back to
// pending untouched and the whole session stops sending until the window ends.
function cooldownDeliveryError(message, retryAfterMs) {
  const error = new Error(String(message || 'Provider is throttling deliveries.'));
  error.code = 'DELIVERY_PROVIDER_COOLDOWN';
  error.cooldown = true;
  error.retryAfterMs = Number(retryAfterMs) > 0 ? Number(retryAfterMs) : 0;
  return error;
}

// Scans page chrome — toasts, alerts, live regions — for a provider banner,
// skipping the transcript itself: an agent that quotes "Too many requests" back
// at us must never read as the real thing.
function chatGptBannerText(matches) {
  if (String(currentProfile().id || '').trim().toLowerCase() !== 'chatgpt') return '';

  const transcriptSelector = [
    '[data-turn-key]',
    '[data-conversation-role]',
    '[data-chatgpt-selection-message-id]',
    '[data-markdown-text-style]',
    '[data-message-author-role]',
    '[data-turn-role]',
    '[data-testid^="conversation-turn"]',
    'pre',
    'code'
  ].join(',');
  const textOf = (element) => String(element?.innerText || element?.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
  const blockerText = (element) => {
    if (!element || !elementVisible(element) || element.closest?.(transcriptSelector)) return '';
    const text = textOf(element);
    if (!text || text.length > 1000 || !matches(text)) return '';
    return text;
  };

  const selectors = [
    '[role="alert"]',
    '[role="alertdialog"]',
    '[aria-live="assertive"]',
    '[aria-live="polite"]',
    '[data-sonner-toast]',
    '[data-testid*="toast" i]',
    '[class*="toast" i]'
  ];
  for (const element of selectorElements(selectors)) {
    const text = blockerText(element);
    if (text) return text;
  }

  const root = document.body;
  if (!root) return '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  let node = walker.nextNode();
  while (node) {
    let element = node.parentElement;
    for (let depth = 0; element && element !== root && depth < 4; depth += 1) {
      if (!seen.has(element)) {
        seen.add(element);
        const text = blockerText(element);
        if (text) return text;
      }
      element = element.parentElement;
    }
    node = walker.nextNode();
  }
  return '';
}

const UPLOAD_BLOCKER_PATTERNS = [
  /\bMax\s+0\s+uploads\s+at\s+a\s+time\b/i,
  /\bYou(?:'|’)re\s+out\s+of\s+attachments\s+for\s+now\b/i
];

function chatGptUploadBlockerText() {
  return chatGptBannerText((text) => UPLOAD_BLOCKER_PATTERNS.some((pattern) => pattern.test(text)));
}

function chatGptCooldownBanner() {
  const dom = providerDomApi();
  if (!dom?.cooldownBannerMatches) return null;
  const text = chatGptBannerText((value) => dom.cooldownBannerMatches(value));
  if (!text) return null;
  return { text, retryAfterMs: dom.cooldownBannerRetryAfterMs(text) };
}

function base64ToBytes(base64 = '') {
  const binary = atob(String(base64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function attachmentSpecToFile(spec = {}) {
  const fileName = String(spec.fileName || spec.name || 'attachment.txt').trim() || 'attachment.txt';
  const mimeType = String(spec.mimeType || spec.type || 'application/octet-stream').trim() || 'application/octet-stream';
  if (spec.encoding === 'base64' || typeof spec.contentBase64 === 'string') {
    return new File([base64ToBytes(spec.contentBase64 || '')], fileName, { type: mimeType });
  }
  return new File([String(spec.content ?? spec.text ?? '')], fileName, { type: mimeType });
}

function fileInputCandidates(composer) {
  const profile = currentProfile();
  const roots = [
    ...profile.fileInputHostSelectors.map((selector) => closestMatching(composer, [selector])),
    composer?.parentElement,
    document
  ].filter(Boolean);
  const seen = new Set();
  const inputs = [];
  for (const root of roots) {
    for (const input of selectorElements(['input[type="file"]'], root)) {
      if (seen.has(input) || input.disabled) continue;
      seen.add(input);
      inputs.push(input);
    }
  }
  return inputs;
}

// A composer usually exposes more than one input[type=file] — an image-only
// one behind the camera button, a generic one behind "add files", sometimes a
// dead leftover. Feeding a .txt to an accept="image/*" input is dropped without
// any error, which is indistinguishable from a rejected upload. Rank by what
// each input actually declares it takes.
function fileInputAcceptsFiles(input, files = []) {
  const accept = String(input?.getAttribute?.('accept') || '').trim().toLowerCase();
  if (!accept) return true;
  const tokens = accept.split(',').map((token) => token.trim()).filter(Boolean);
  if (!tokens.length) return true;
  return files.every((file) => {
    const name = String(file.name || '').toLowerCase();
    const type = String(file.type || '').toLowerCase().split(';')[0];
    return tokens.some((token) => {
      if (token === '*' || token === '*/*') return true;
      if (token.startsWith('.')) return name.endsWith(token);
      if (token.endsWith('/*')) return type.startsWith(token.slice(0, -1));
      return type === token;
    });
  });
}

function describeFileInput(input, index) {
  const accept = String(input?.getAttribute?.('accept') || '').trim();
  return [
    `#${index}`,
    accept ? `accept=${accept}` : 'accept=*',
    input?.multiple ? 'multiple' : 'single',
    input?.id ? `id=${input.id}` : '',
    input?.closest?.('form') ? 'in-form' : 'outside-form'
  ].filter(Boolean).join(' ');
}

function setInputFiles(input, files = []) {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
  if (setter) setter.call(input, transfer.files);
  else input.files = transfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function attachmentEvidenceElements(composer) {
  const profile = currentProfile();
  const roots = [
    ...profile.fileInputHostSelectors.map((selector) => closestMatching(composer, [selector])),
    composer?.parentElement
  ].filter(Boolean);
  const seen = new Set();
  const evidence = [];
  const selectors = [
    ...ATTACHMENT_EVIDENCE_SELECTORS,
    ...profile.attachmentChipSelectors
  ];

  for (const root of roots) {
    for (const element of selectorElements(selectors, root)) {
      if (seen.has(element) || !elementVisible(element)) continue;
      seen.add(element);
      evidence.push(element);
    }
  }

  return evidence;
}

function attachmentNamesAccepted(_input, composer, fileNames = [], evidenceBefore = null) {
  const roots = [
    composer?.closest?.('form'),
    composer?.parentElement
  ].filter(Boolean);
  const visibleText = roots.map((root) => root.innerText || root.textContent || '').join('\n');
  if (fileNames.every((name) => visibleText.includes(name))) return true;

  const evidence = attachmentEvidenceElements(composer);
  if (!(evidenceBefore instanceof Set)) {
    return evidence.length >= Math.max(1, fileNames.length);
  }

  const newEvidence = evidence
    .filter((element) => !evidenceBefore.has(element));
  return newEvidence.length > 0;
}

async function attachDeliveryFiles(specs = [], composer, expectedSession = {}) {
  let files;
  try {
    files = (Array.isArray(specs) ? specs : []).filter(Boolean).map(attachmentSpecToFile);
  } catch (error) {
    throw fatalDeliveryError(error.message || 'Delivery attachment is invalid.', 'DELIVERY_ATTACHMENT_INVALID');
  }
  if (!files.length) return { ok: true, attached: false, fileCount: 0, files: [] };

  const fileNames = files.map((file) => file.name);
  if (attachmentNamesAccepted(null, composer, fileNames)) {
    return {
      ok: true,
      attached: true,
      accepted: true,
      reused: true,
      method: 'composer-existing',
      fileCount: files.length,
      files: files.map((file) => ({ fileName: file.name, fileSize: file.size, fileType: file.type || null }))
    };
  }

  const candidates = fileInputCandidates(composer);
  if (!candidates.length) throw fatalDeliveryError('Composer file input not found.', 'DELIVERY_ATTACHMENT_INPUT_MISSING');

  const ordered = [
    ...candidates.filter((input) => fileInputAcceptsFiles(input, files)),
    ...candidates.filter((input) => !fileInputAcceptsFiles(input, files))
  ];
  const inventory = ordered.map((input, index) => describeFileInput(input, index)).join('; ');

  const deadline = Date.now() + 40_000;
  for (let index = 0; index < ordered.length; index += 1) {
    const input = ordered[index];
    const evidenceBefore = new Set(attachmentEvidenceElements(composer));
    assertDeliveryTargetSession(expectedSession);
    setInputFiles(input, files);

    // The last candidate keeps whatever is left of the budget: if every input
    // looked equally plausible, a slow upload should still get its full wait.
    const lastCandidate = index === ordered.length - 1;
    const waitUntil = lastCandidate ? deadline : Math.min(deadline, Date.now() + 8_000);
    while (Date.now() < waitUntil) {
      const blocker = chatGptUploadBlockerText();
      if (blocker) throw blockedDeliveryError(blocker, 'DELIVERY_UPLOAD_LIMIT_BLOCKED');
      if (attachmentNamesAccepted(input, composer, fileNames, evidenceBefore)) {
        return {
          ok: true,
          attached: true,
          accepted: true,
          method: 'file-input-single-shot',
          fileInput: describeFileInput(input, index),
          fileCount: files.length,
          files: files.map((file) => ({ fileName: file.name, fileSize: file.size, fileType: file.type || null }))
        };
      }
      await sleep(250);
    }
    if (Date.now() >= deadline) break;
  }

  const blocker = chatGptUploadBlockerText();
  if (blocker) throw blockedDeliveryError(blocker, 'DELIVERY_UPLOAD_LIMIT_BLOCKED');
  throw retryableDeliveryError(
    `Attachment was not accepted by the composer: ${fileNames.join(', ')} `
      + `[inputs tried: ${inventory || 'none'}]`,
    'DELIVERY_ATTACHMENT_REJECTED'
  );
}

async function attachActivityFiles(files = [], expectedSession = {}) {
  assertDeliveryTargetSession(expectedSession);
  const composer = composerElement();
  if (!composer) throw new Error('Composer not found for Activity files.');
  const attachment = await attachDeliveryFiles(files, composer, expectedSession);
  composer.focus();
  return {
    ok: true,
    attached: attachment.attached === true,
    fileCount: attachment.fileCount,
    attachment
  };
}

async function deliverText(text, options = {}) {
  const value = String(text || '').trim();
  if (!value) return { ok: false, error: 'Delivery text is empty.' };

  assertDeliveryTargetSession(options.expectedSession);
  const confirmNeedles = (Array.isArray(options.confirmNeedles) && options.confirmNeedles.length ? options.confirmNeedles : deliveryNeedlesForText(value))
    .map((needle) => String(needle || '').trim())
    .filter(Boolean);
  const deliveryFiles = (Array.isArray(options.files) ? options.files : []).filter(Boolean);
  if (deliveryConfirmed(confirmNeedles) && deliveryFiles.length === 0) {
    return {
      ok: true,
      delivered: true,
      submitted: true,
      confirmed: true,
      reused: true,
      textLength: value.length,
      attachedFiles: 0,
      attachment: { ok: true, attached: false, fileCount: 0, files: [] },
      confirmNeedles
    };
  }

  // Checked before the composer is touched: uploading attachments and typing
  // into a chat that is already throttled only adds requests to the window that
  // caused the throttle.
  const cooldownBefore = chatGptCooldownBanner();
  if (cooldownBefore) throw cooldownDeliveryError(cooldownBefore.text, cooldownBefore.retryAfterMs);

  const composer = composerElement();
  if (!composer) return { ok: false, error: 'Composer not found.' };

  // Snapshot the turn count before sending so we can prove a new one appeared.
  const turnsBeforeSend = transcriptTurnCount();

  const attachment = await attachDeliveryFiles(deliveryFiles, composer, options.expectedSession);
  if (attachment.attached) {
    await sleep(500);
    await randomSleep(350, 1100);
  }
  assertDeliveryTargetSession(options.expectedSession);
  setComposerText(composer, value);
  await sleep(80);

  // Guard the phantom-send path: the submit heuristic below treats an emptied
  // composer as proof the message went out, but a ProseMirror editor that
  // rejected the text leaves the composer empty from the start. Confirm the
  // text actually landed first, otherwise fail honestly so the delivery is
  // requeued instead of marked sent with nothing in the chat.
  if (!composerAcceptedText(composer, value)) {
    return {
      ok: false,
      submitted: false,
      confirmed: false,
      error: 'Composer did not accept the delivery text (editor stayed empty after insert).'
    };
  }

  let submitted = false;
  let confirmed = false;
  if (options.autoSubmit !== false) {
    await randomSleep(300, 900);
    const button = await waitForSendButton(options.sendTimeoutMs);
    if (!button) return { ok: false, error: 'Send button did not become ready after attachment upload.' };
    assertDeliveryTargetSession(options.expectedSession);
    try {
      button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch {}
    button.click();

    // A delivery counts as submitted only when a new turn actually appears in
    // the transcript. If the composer empties but no new turn shows up, the send
    // was a phantom (the editor cleared without posting) — fail honestly so Gate
    // requeues instead of marking the delivery sent with nothing in the chat.
    const landed = await waitForDeliveryLanded(turnsBeforeSend, confirmNeedles, options.confirmTimeoutMs);
    if (!landed.posted) {
      // The throttle banner is the usual reason a click produces no turn. Name
      // it, so the batch is paused rather than requeued into the same wall.
      const cooldownAfter = chatGptCooldownBanner();
      if (cooldownAfter) throw cooldownDeliveryError(cooldownAfter.text, cooldownAfter.retryAfterMs);
      return {
        ok: false,
        submitted: false,
        confirmed: false,
        error: 'Send did not add a new message to the conversation (composer cleared without posting).'
      };
    }
    submitted = true;
    confirmed = landed.confirmed || deliveryConfirmedSince(turnsBeforeSend, confirmNeedles);
  } else {
    confirmed = deliveryConfirmedInLatestTurn(confirmNeedles);
  }

  return {
    ok: true,
    delivered: true,
    submitted,
    confirmed,
    textLength: value.length,
    attachedFiles: attachment.fileCount,
    attachment,
    confirmNeedles
  };
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', observeCommandBlocks, { once: true });
} else {
  observeCommandBlocks();
}

chrome.runtime.onMessage.addListener((message = {}, _sender, sendResponse) => {
  (async () => {
    const type = String(message.type || '');
    if (type === 'ITERA_NEXT_PING') return { ok: true, content: 'extension-next' };
    if (type === 'ITERA_NEXT_PROVIDER_STATE') return providerState();
    if (type === 'ITERA_NEXT_SCAN') return scan();
    if (type === 'ITERA_NEXT_EVAL_SNAPSHOT') return evalDomSnapshot();
    if (type === 'ITERA_NEXT_ATTACH_FILES') return attachActivityFiles(message.files, message.expectedSession);
    if (type === 'ITERA_NEXT_DELIVER_TEXT') return deliverText(message.text, { expectedSession: message.expectedSession, files: message.files, autoSubmit: message.autoSubmit !== false, sendTimeoutMs: message.sendTimeoutMs, confirmNeedles: message.confirmNeedles, confirmTimeoutMs: message.confirmTimeoutMs });
    return { ok: false, error: `Unknown content message: ${type || '(missing)'}` };
  })()
    .then(sendResponse)
    .catch((error) => sendResponse({
      ok: false,
      error: error.message,
      code: error.code || null,
      fatal: error.fatal === true,
      retryable: error.retryable === true,
      blocked: error.blocked === true,
      cooldown: error.cooldown === true,
      retryAfterMs: Number(error.retryAfterMs) || 0,
      deferred: error.deferred === true
    }));
  return true;
});
}
})();