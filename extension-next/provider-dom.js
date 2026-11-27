(function (root, factory) {
  'use strict';

  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.IteraProviderDom = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function asList(value = []) {
    return Array.isArray(value) ? value : [];
  }

  function selectorElements(selectors = [], root = null) {
    if (!root?.querySelectorAll) return [];
    const result = [];
    const seen = new Set();
    for (const selector of asList(selectors)) {
      try {
        for (const element of root.querySelectorAll(selector)) {
          if (seen.has(element)) continue;
          seen.add(element);
          result.push(element);
        }
      } catch {}
    }
    return result;
  }

  function closestMatching(element, selectors = []) {
    for (const selector of asList(selectors)) {
      try {
        const match = element?.closest?.(selector);
        if (match) return match;
      } catch {}
    }
    return null;
  }

  // The soft anti-abuse throttle a provider shows instead of accepting a
  // message. The first pattern is the wording ChatGPT shows today; the rest are
  // the older phrasings for the same block. They all mean one thing for the
  // caller — stop sending, because retrying inside the window extends it.
  const COOLDOWN_PATTERNS = Object.freeze([
    /\bquick\s+check\s+to\s+keep\s+ChatGPT\s+reliable\b/i,
    /\btry\s+again\s+in\s+(?:about\s+)?\d+\s*(?:second|minute|hour)s?\b/i,
    /\bunusual\s+activity\b[\s\S]{0,80}\btry\s+again\b/i,
    // Anchored: a banner leads with this, whereas prose that merely mentions
    // rate limiting buries it mid-sentence.
    /^\s*too\s+many\s+requests\b/i,
    /\byou(?:'|’)?ve\s+(?:hit|reached)\s+your\s+limit\b/i
  ]);

  function cooldownBannerMatches(text = '') {
    const value = String(text || '');
    if (!value) return false;
    return COOLDOWN_PATTERNS.some((pattern) => pattern.test(value));
  }

  // "Try again in 29 minutes" — the provider's own number is the only honest
  // input for how long to wait. Zero means the banner named no window, and the
  // caller falls back to its own default rather than guessing short.
  function cooldownBannerRetryAfterMs(text = '') {
    const match = /\btry\s+again\s+in\s+(?:about\s+)?(\d+)\s*(second|minute|hour)s?\b/i.exec(String(text || ''));
    if (!match) return 0;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    const unitMs = { second: 1_000, minute: 60_000, hour: 3_600_000 }[match[2].toLowerCase()] || 0;
    return amount * unitMs;
  }

  function outermostElements(candidates = []) {
    return candidates.filter((element) => !candidates.some(
      (other) => other !== element && other.contains?.(element)
    ));
  }

  function createContract(options = {}) {
    const profile = options.profile || {};
    const document = options.document;
    const window = options.window || {};
    const elementNode = Number(options.elementNode || 1) || 1;
    if (!document?.querySelectorAll) throw new Error('Provider DOM contract requires a document.');

    function insideComposer(node) {
      const element = node?.nodeType === elementNode ? node : node?.parentElement;
      return Boolean(closestMatching(element, [
        ...asList(profile.composerSelectors),
        ...asList(profile.composerAreaSelectors)
      ]));
    }

    function insideExcludedContainer(element) {
      return Boolean(closestMatching(element, asList(profile.excludedContainerSelectors)));
    }

    function elementText(element) {
      if (!element) return '';
      const excluded = asList(profile.excludedContainerSelectors);
      if (!excluded.length || typeof element.cloneNode !== 'function') {
        return element.innerText || element.textContent || '';
      }
      const clone = element.cloneNode(true);
      for (const excludedElement of selectorElements(excluded, clone)) excludedElement.remove?.();
      return clone.innerText || clone.textContent || '';
    }

    function transcriptElements() {
      const candidates = selectorElements(profile.transcriptSelectors, document)
        .filter((element) => !insideComposer(element))
        .filter((element) => !insideExcludedContainer(element));
      return outermostElements(candidates);
    }

    function visibleText() {
      return transcriptElements().map(elementText).filter(Boolean).join('\n');
    }

    function assistantMessageElements() {
      const selectors = asList(profile.assistantMessageSelectors);
      if (!selectors.length) return [];
      const candidates = selectorElements(selectors, document)
        .filter((element) => !insideComposer(element))
        .filter((element) => !insideExcludedContainer(element));
      return outermostElements(candidates);
    }

    function assistantVisibleText() {
      return assistantMessageElements().map(elementText).filter(Boolean).join('\n');
    }

    function elementVisible(element) {
      if (!element) return false;
      const rect = element.getBoundingClientRect?.();
      if (!rect || rect.width < 1 || rect.height < 1) return false;
      const style = typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(element)
        : { display: '', visibility: '', opacity: '' };
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    }

    function composerCandidates() {
      return selectorElements(profile.composerSelectors, document);
    }

    function composerElement() {
      return composerCandidates().find((element) => {
        const rect = element.getBoundingClientRect?.();
        if (!rect || rect.width < 20 || rect.height < 10) return false;
        const style = typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(element)
          : { display: '', visibility: '' };
        return style.display !== 'none' && style.visibility !== 'hidden';
      }) || null;
    }

    function controlRoots(composer, includeDocument = false) {
      if (!composer) return includeDocument ? [document] : [];
      const roots = [];
      const selectors = [
        ...asList(profile.composerAreaSelectors),
        ...asList(profile.fileInputHostSelectors)
      ];
      for (const selector of selectors) {
        const root = closestMatching(composer, [selector]);
        if (root && !roots.includes(root)) roots.push(root);
      }
      if (composer.parentElement && !roots.includes(composer.parentElement)) roots.push(composer.parentElement);
      if (includeDocument && !roots.includes(document)) roots.push(document);
      return roots;
    }

    function sendButtonControlText(button) {
      return [
        button?.id || '',
        button?.getAttribute?.('data-testid') || '',
        button?.getAttribute?.('aria-label') || '',
        button?.getAttribute?.('title') || '',
        button?.innerText || '',
        button?.textContent || ''
      ].join(' ');
    }

    function patternMatches(pattern, value) {
      if (!(pattern instanceof RegExp)) return true;
      pattern.lastIndex = 0;
      return pattern.test(value);
    }

    function sendButton() {
      const composer = composerElement();
      if (!composer) return null;
      const candidates = [];
      for (const root of controlRoots(composer, true)) {
        for (const button of selectorElements(profile.submitSelectors, root)) {
          if (!candidates.includes(button)) candidates.push(button);
        }
      }
      return candidates.find((button) => {
        const controlText = sendButtonControlText(button);
        if (button.disabled || button.getAttribute?.('aria-disabled') === 'true') return false;
        if (!elementVisible(button)) return false;
        if (/\b(stop|cancel|interrupt)\b|stop answering|stop generating/i.test(controlText)) return false;
        return patternMatches(profile.submitPattern, controlText);
      }) || null;
    }

    function chatGenerating() {
      const composer = composerElement();
      if (!composer) return false;
      return controlRoots(composer, false).some((root) => (
        selectorElements(profile.stopButtonSelectors, root).some(elementVisible)
      ));
    }

    function normalizeConfirmationText(value = '') {
      return String(value || '').replace(/\s+/g, ' ').trim();
    }

    function deliveryConfirmed(needles = []) {
      const required = asList(needles)
        .map(normalizeConfirmationText)
        .filter(Boolean);
      if (!required.length) return false;
      const chatText = normalizeConfirmationText(visibleText());
      if (!chatText) return false;
      return required.every((needle) => chatText.includes(needle));
    }

    // Confirmation scoped to the newest transcript turn. Matching needles
    // anywhere in the whole transcript (deliveryConfirmed) is unsafe as proof
    // that a *just-sent* message landed: the marker can pre-exist in an earlier
    // identical report, in the agent's own command echo, or in a stale/branched
    // conversation that a never-reloaded tab still shows. Any of those made a
    // delivery look confirmed while the canonical conversation never received
    // the message — a phantom delivery that silently stalls the agent. The
    // message we just posted is always the last turn, so scope the check there.
    function deliveryConfirmedInLatestTurn(needles = []) {
      const required = asList(needles)
        .map(normalizeConfirmationText)
        .filter(Boolean);
      if (!required.length) return false;
      const turns = transcriptElements();
      const last = turns[turns.length - 1];
      if (!last) return false;
      const text = normalizeConfirmationText(elementText(last));
      if (!text) return false;
      return required.every((needle) => text.includes(needle));
    }

    // Same anti-phantom guarantee as deliveryConfirmedInLatestTurn — only text
    // that appeared *after* we submitted can confirm — but scoped to every turn
    // past the pre-send baseline instead of the single last one. The provider
    // opens its own reply turn the moment a message is posted, so by the time
    // the transcript settles our message is second-to-last, not last: checking
    // only the last turn made confirmation fail for all but 0.6% of deliveries
    // and burned the whole confirmation timeout on every send.
    function deliveryConfirmedSince(baselineTurnCount = 0, needles = []) {
      const required = asList(needles)
        .map(normalizeConfirmationText)
        .filter(Boolean);
      if (!required.length) return false;
      const baseline = Math.max(0, Number(baselineTurnCount) || 0);
      const turns = transcriptElements().slice(baseline);
      if (!turns.length) return false;
      return turns.some((turn) => {
        const text = normalizeConfirmationText(elementText(turn));
        if (!text) return false;
        return required.every((needle) => text.includes(needle));
      });
    }

    return Object.freeze({
      profile,
      assistantMessageElements,
      assistantVisibleText,
      chatGenerating,
      closestMatching,
      composerCandidates,
      composerElement,
      controlRoots,
      deliveryConfirmed,
      deliveryConfirmedInLatestTurn,
      deliveryConfirmedSince,
      elementText,
      elementVisible,
      insideComposer,
      insideExcludedContainer,
      normalizeConfirmationText,
      selectorElements,
      sendButton,
      sendButtonControlText,
      transcriptElements,
      visibleText
    });
  }

  return Object.freeze({
    closestMatching,
    cooldownBannerMatches,
    cooldownBannerRetryAfterMs,
    createContract,
    selectorElements
  });
});
