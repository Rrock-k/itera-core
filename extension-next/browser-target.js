(() => {
  'use strict';

  const previous = globalThis.__iteraBrowserTargetContext;
  let previousAlive = false;
  try {
    previousAlive = previous?.runtimeGetURL?.('') === chrome.runtime.getURL('');
  } catch {}
  if (previousAlive) return;

  globalThis.__iteraBrowserTargetContext = Object.freeze({
    runtimeGetURL(file = '') {
      return chrome.runtime.getURL(file);
    }
  });

  let revision = 0;
  let handleRevision = 0;
  const handles = new Map();

  function compactText(value = '', limit = 240) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    return text.length <= limit
      ? text
      : `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
  }

  function visible(element) {
    if (!element?.getBoundingClientRect) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      style.opacity !== '0';
  }

  function roleFor(element) {
    const explicit = String(element.getAttribute?.('role') || '').trim();
    if (explicit) return explicit;
    const tag = String(element.tagName || '').toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      const type = String(element.type || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (['button', 'submit', 'reset'].includes(type)) return 'button';
      return 'textbox';
    }
    return element.isContentEditable ? 'textbox' : tag || 'element';
  }

  function labelText(element) {
    const id = String(element.id || '').trim();
    if (!id) return '';
    try {
      return compactText(
        document.querySelector(`label[for="${CSS.escape(id)}"]`)?.innerText || '',
        160
      );
    } catch {
      return '';
    }
  }

  function accessibleName(element) {
    const inputValue = String(element.type || '').toLowerCase() === 'password'
      ? ''
      : element.value || '';
    return compactText(
      element.getAttribute?.('aria-label') ||
      element.getAttribute?.('title') ||
      labelText(element) ||
      element.getAttribute?.('placeholder') ||
      element.getAttribute?.('alt') ||
      element.innerText ||
      inputValue ||
      element.textContent ||
      '',
      180
    );
  }

  function elementFingerprint(element) {
    return JSON.stringify({
      tag: String(element.tagName || '').toLowerCase(),
      role: roleFor(element),
      name: accessibleName(element),
      type: String(element.getAttribute?.('type') || '').trim(),
      href: element.tagName === 'A' ? String(element.href || '') : ''
    });
  }

  function safeValue(element) {
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName)) return null;
    if (String(element.type || '').toLowerCase() === 'password') return null;
    return compactText(element.value || '', 120);
  }

  function candidateElements() {
    const selector = [
      'a[href]',
      'button',
      'input:not([type="hidden"])',
      'textarea',
      'select',
      '[contenteditable="true"]',
      '[role="button"]',
      '[role="link"]',
      '[role="textbox"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[tabindex]:not([tabindex="-1"])'
    ].join(',');
    const seen = new Set();
    const result = [];
    for (const element of document.querySelectorAll(selector)) {
      if (seen.has(element) || !visible(element)) continue;
      if (element.disabled || element.getAttribute?.('aria-disabled') === 'true') continue;
      seen.add(element);
      result.push(element);
      if (result.length >= 80) break;
    }
    return result;
  }

  function pageState(extra = {}) {
    return {
      ok: true,
      url: location.href,
      title: document.title || '',
      revision,
      ...extra
    };
  }

  function observe(extra = {}) {
    revision += 1;
    handles.clear();
    handleRevision = revision;
    const elements = candidateElements().map((element, index) => {
      const handle = `e${index + 1}`;
      handles.set(handle, {
        element,
        fingerprint: elementFingerprint(element)
      });
      return {
        handle,
        role: roleFor(element),
        name: accessibleName(element),
        tag: String(element.tagName || '').toLowerCase(),
        type: String(element.getAttribute?.('type') || '').trim() || null,
        href: element.tagName === 'A' ? String(element.href || '') : null,
        value: safeValue(element)
      };
    });
    return pageState({
      ...extra,
      text: compactText(document.body?.innerText || '', 12_000),
      elements,
      elementCount: elements.length
    });
  }

  function targetElement(handle = '', expectedRevision = 0) {
    const wantedRevision = Number(expectedRevision || 0);
    if (!wantedRevision || wantedRevision !== revision || handleRevision !== revision) {
      const error = new Error('The page changed after the last observation. Observe again.');
      error.code = 'BROWSER_STALE_OBSERVATION';
      throw error;
    }
    const key = String(handle || '').trim();
    const entry = handles.get(key) || null;
    const element = entry?.element || null;
    if (!element?.isConnected) {
      const error = new Error(`Browser element is unavailable: ${key || '(missing)'}.`);
      error.code = 'BROWSER_TARGET_MISSING';
      throw error;
    }
    if (entry.fingerprint !== elementFingerprint(element)) {
      const error = new Error('The browser element changed after observation. Observe again.');
      error.code = 'BROWSER_STALE_OBSERVATION';
      throw error;
    }
    return element;
  }

  function nativeValueSetter(element) {
    let prototype = element;
    while (prototype) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
      if (descriptor?.set) return descriptor.set;
      prototype = Object.getPrototypeOf(prototype);
    }
    return null;
  }

  function replaceText(element, text = '') {
    const value = String(text ?? '');
    element.focus();
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    ) {
      const setter = nativeValueSetter(element);
      if (setter) setter.call(element, value);
      else element.value = value;
      element.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: value
      }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    if (element.isContentEditable || element.getAttribute?.('role') === 'textbox') {
      element.textContent = value;
      element.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: value
      }));
      return;
    }
    const error = new Error('Browser target does not accept text input.');
    error.code = 'BROWSER_TARGET_NOT_EDITABLE';
    throw error;
  }

  chrome.runtime.onMessage.addListener((message = {}, _sender, sendResponse) => {
    (async () => {
      const type = String(message.type || '');
      if (type === 'ITERA_BROWSER_TARGET_PING') {
        return pageState({ content: 'itera-browser-target' });
      }
      if (type === 'ITERA_BROWSER_TARGET_OBSERVE') return observe();
      if (type === 'ITERA_BROWSER_TARGET_CLICK') {
        const element = targetElement(message.handle, message.revision);
        element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const result = pageState({ accepted: true, handle: String(message.handle || '') });
        handles.clear();
        handleRevision = 0;
        setTimeout(() => element.click(), 0);
        return result;
      }
      if (type === 'ITERA_BROWSER_TARGET_TYPE') {
        const element = targetElement(message.handle, message.revision);
        replaceText(element, message.text);
        await Promise.resolve();
        return observe({
          accepted: true,
          handle: String(message.handle || ''),
          typedLength: String(message.text ?? '').length
        });
      }
      return {
        ok: false,
        error: `Unknown browser target message: ${type || '(missing)'}.`
      };
    })()
      .then(sendResponse)
      .catch((error) => sendResponse({
        ok: false,
        error: error.message,
        code: error.code || null,
        revision
      }));
    return true;
  });
})();
