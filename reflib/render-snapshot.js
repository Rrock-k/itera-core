(function initReflibRenderSnapshot(globalScope) {
  'use strict';

  const BLOCKED_SELECTOR = [
    'script',
    'noscript',
    'iframe',
    'frame',
    'frameset',
    'object',
    'embed',
    'portal',
    'base',
    'meta[http-equiv="refresh" i]',
    'link[rel="preload" i]',
    'link[rel="prefetch" i]',
    'link[rel="modulepreload" i]',
    '#reflib-capture-root'
  ].join(',');

  const URL_ATTRIBUTES = new Set([
    'action',
    'background',
    'cite',
    'data',
    'formaction',
    'href',
    'poster',
    'src',
    'xlink:href'
  ]);

  const PREVIEW_CSP = [
    "default-src 'none'",
    "script-src 'none'",
    "style-src 'unsafe-inline' http: https:",
    "img-src data: blob: http: https:",
    "font-src data: blob: http: https:",
    "media-src data: blob: http: https:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    'base-uri http: https:'
  ].join('; ');

  const PREVIEW_GUARD_CSS = [
    'html { min-height: 100%; }',
    'body { min-height: 100%; }'
  ].join('\n');
  const MAX_CANVAS_DATA_URL_CHARS = 4000000;

  function normalizeRelatedElements(root, relatedElements) {
    const result = [];
    const seen = new Set([root]);
    for (const element of Array.isArray(relatedElements) ? relatedElements : []) {
      if (!element || element.nodeType !== 1 || !element.isConnected) continue;
      if (seen.has(element) || root.contains(element) || element.closest('#reflib-capture-root')) continue;
      seen.add(element);
      result.push(element);
    }
    return result.slice(0, 8);
  }

  function createElementPatch(element, sourceUrl, relatedElements) {
    if (!element || element.nodeType !== 1) return null;
    const related = normalizeRelatedElements(element, relatedElements);
    const root = clonePatchElement(element, sourceUrl, 'r0');
    if (!root) return null;
    root.setAttribute('data-reflib-selection', '');

    return {
      html: root.outerHTML,
      textContent: element.textContent || '',
      nodeCount: root.querySelectorAll('*').length + 1,
      companions: related.map((source, index) => {
        const companion = clonePatchElement(source, sourceUrl, `r${index + 1}`);
        if (!companion) return null;
        companion.setAttribute('data-reflib-companion', '');
        return { html: companion.outerHTML, textContent: source.textContent || '' };
      }).filter(Boolean)
    };
  }

  function clonePatchElement(element, sourceUrl, nodePrefix) {
    const clone = cloneTreeWithShadow(element);
    const originals = [element, ...element.querySelectorAll('*')];
    const clones = getLightDomElements(clone);
    const count = Math.min(originals.length, clones.length);
    for (let index = 0; index < count; index += 1) {
      copyLiveState(originals[index], clones[index]);
      clones[index].setAttribute('data-reflib-node', `${nodePrefix}-${index}`);
    }
    return sanitizeTree(clone, sourceUrl);
  }

  function createPageSnapshot(sourceDocument, sourceUrl, selectionSelector, styleSources) {
    if (!sourceDocument || !sourceDocument.documentElement) return null;

    const clone = cloneTreeWithShadow(sourceDocument.documentElement);
    copyDocumentLiveState(sourceDocument.documentElement, clone);
    inlineStyleSources(clone, styleSources);
    let selected = null;
    if (selectionSelector) {
      try {
        selected = clone.querySelector(selectionSelector);
      } catch (_error) {
        selected = null;
      }
    }
    if (selected) {
      selected.setAttribute('data-reflib-selection', '');
      markSnapshotNodes(selected, 'r0');
    }
    sanitizeTree(clone, sourceUrl);
    configurePreviewRoot(clone, sourceUrl, PREVIEW_GUARD_CSS);

    return {
      html: `<!doctype html>\n${clone.outerHTML}`,
      nodeCount: clone.querySelectorAll('*').length + 1
    };
  }

  function inlineStyleSources(root, styleSources) {
    if (!root || !Array.isArray(styleSources) || !styleSources.length) return root;

    const document = root.ownerDocument;
    const styleNodes = Array.from(root.querySelectorAll('style,link[rel~="stylesheet" i]'));
    const appended = [];

    for (const source of styleSources) {
      const css = String(source && source.css || '');
      if (!css || source.disabled) continue;

      const style = document.createElement('style');
      style.setAttribute('data-reflib-snapshot-style', '');
      if (source.media) style.setAttribute('media', String(source.media));
      style.textContent = absolutizeCssUrls(css, source.baseUrl || '');

      const nodeIndex = Number.isInteger(source.nodeIndex) ? source.nodeIndex : -1;
      const originalNode = nodeIndex >= 0 ? styleNodes[nodeIndex] : null;
      if (originalNode) originalNode.replaceWith(style);
      else appended.push(style);
    }

    const head = root.querySelector('head') || root;
    appended.forEach((style) => head.appendChild(style));
    return root;
  }

  function cloneTreeWithShadow(source) {
    const clone = source.cloneNode(false);
    if (source.nodeType !== 1) return clone;

    if (source.tagName === 'CANVAS') captureCanvasPixels(source, clone);

    if (source.tagName === 'TEMPLATE') {
      for (const child of Array.from(source.content.childNodes || [])) {
        clone.content.appendChild(cloneTreeWithShadow(child));
      }
      return clone;
    }

    for (const child of Array.from(source.childNodes || [])) {
      clone.appendChild(cloneTreeWithShadow(child));
    }

    if (source.shadowRoot) {
      const template = source.ownerDocument.createElement('template');
      template.setAttribute('shadowrootmode', source.shadowRoot.mode || 'open');
      if (source.shadowRoot.delegatesFocus) template.setAttribute('shadowrootdelegatesfocus', '');
      for (const child of Array.from(source.shadowRoot.childNodes || [])) {
        template.content.appendChild(cloneTreeWithShadow(child));
      }
      clone.appendChild(template);
    }

    return clone;
  }

  function captureCanvasPixels(source, clone) {
    if (!source || !clone || typeof source.toDataURL !== 'function') return;
    try {
      const dataUrl = source.toDataURL('image/png');
      if (!dataUrl || dataUrl === 'data:,' || dataUrl.length > MAX_CANVAS_DATA_URL_CHARS) return;
      clone.setAttribute('data-reflib-canvas-image', '');
      clone.style.backgroundImage = `url("${dataUrl}")`;
      clone.style.backgroundPosition = '0 0';
      clone.style.backgroundRepeat = 'no-repeat';
      clone.style.backgroundSize = '100% 100%';
    } catch (_error) {
      // A tainted canvas cannot be read; the screenshot fallback can still preserve it.
    }
  }

  function getLightDomElements(root) {
    return [root, ...root.querySelectorAll('*')].filter((element) => !isDeclarativeShadowTemplate(element));
  }

  function isDeclarativeShadowTemplate(element) {
    return element && element.tagName === 'TEMPLATE' && element.hasAttribute('shadowrootmode');
  }

  function copyDocumentLiveState(sourceRoot, cloneRoot) {
    const originals = [sourceRoot, ...sourceRoot.querySelectorAll('*')];
    const clones = getLightDomElements(cloneRoot);
    const count = Math.min(originals.length, clones.length);
    for (let index = 0; index < count; index += 1) copyLiveState(originals[index], clones[index]);
  }

  function markSnapshotNodes(root, nodePrefix) {
    getLightDomElements(root).forEach((element, index) => {
      element.setAttribute('data-reflib-node', `${nodePrefix}-${index}`);
    });
  }

  function sanitizeTree(root, sourceUrl) {
    if (!root || root.nodeType !== 1) return root;

    if (root.matches(BLOCKED_SELECTOR)) {
      const placeholder = root.ownerDocument.createElement('div');
      placeholder.textContent = `Preview omitted for <${root.tagName.toLowerCase()}>`;
      return placeholder;
    }

    root.querySelectorAll(BLOCKED_SELECTOR).forEach((node) => node.remove());

    const elements = [root, ...root.querySelectorAll('*')];
    for (const element of elements) {
      sanitizeElement(element, sourceUrl);
    }

    elements
      .filter((element) => element.tagName === 'TEMPLATE')
      .forEach((template) => sanitizeTemplateContent(template.content, sourceUrl));

    return root;
  }

  function sanitizeTemplateContent(fragment, sourceUrl) {
    for (const child of Array.from(fragment.children || [])) {
      if (child.matches(BLOCKED_SELECTOR)) {
        child.remove();
        continue;
      }
      sanitizeTree(child, sourceUrl);
    }
  }

  function sanitizeElement(element, sourceUrl) {
    if (element.tagName === 'STYLE' && isUnsafeCss(element.textContent)) {
      element.textContent = stripUnsafeCss(element.textContent);
    }

    for (const attribute of Array.from(element.attributes || [])) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value;

      if (name.startsWith('on') || name === 'srcdoc' || name === 'nonce') {
        element.removeAttribute(attribute.name);
        continue;
      }

      if (name === 'style' && isUnsafeCss(value)) {
        element.setAttribute(attribute.name, stripUnsafeCss(value));
        continue;
      }

      if (name === 'srcset') {
        element.setAttribute(attribute.name, normalizeSrcset(value, sourceUrl));
        continue;
      }

      if (!URL_ATTRIBUTES.has(name)) continue;

      if (name === 'action' || name === 'formaction' || (name === 'href' && element.tagName === 'A')) {
        element.removeAttribute(attribute.name);
        continue;
      }

      const normalized = normalizeUrl(value, sourceUrl);
      if (normalized) element.setAttribute(attribute.name, normalized);
      else element.removeAttribute(attribute.name);
    }

    if (element.hasAttribute('contenteditable')) element.setAttribute('contenteditable', 'false');
    element.removeAttribute('autofocus');
  }

  function copyLiveState(source, target) {
    const tag = source.tagName;
    if (tag === 'INPUT') {
      target.setAttribute('value', source.value || '');
      if (source.checked) target.setAttribute('checked', '');
      else target.removeAttribute('checked');
    } else if (tag === 'TEXTAREA') {
      target.textContent = source.value || '';
    } else if (tag === 'OPTION') {
      if (source.selected) target.setAttribute('selected', '');
      else target.removeAttribute('selected');
    } else if (tag === 'DETAILS') {
      if (source.open) target.setAttribute('open', '');
      else target.removeAttribute('open');
    }
  }

  function configurePreviewRoot(root, sourceUrl, cssText) {
    const document = root.ownerDocument;
    let head = Array.from(root.children).find((child) => child.tagName === 'HEAD');
    if (!head) {
      head = document.createElement('head');
      root.insertBefore(head, root.firstChild);
    }

    head.querySelectorAll('meta[http-equiv="Content-Security-Policy" i], base').forEach((node) => node.remove());
    prependSecurityHead(head, sourceUrl, cssText);
  }

  function prependSecurityHead(head, sourceUrl, cssText) {
    const document = head.ownerDocument;
    const charset = document.createElement('meta');
    charset.setAttribute('charset', 'utf-8');

    const csp = document.createElement('meta');
    csp.setAttribute('http-equiv', 'Content-Security-Policy');
    csp.setAttribute('content', PREVIEW_CSP);

    const baseUrl = normalizeUrl(sourceUrl, sourceUrl);
    const base = document.createElement('base');
    if (baseUrl) base.setAttribute('href', baseUrl);

    const style = document.createElement('style');
    style.textContent = cssText;

    head.prepend(style);
    if (baseUrl) head.prepend(base);
    head.prepend(csp);
    head.prepend(charset);
  }

  function normalizeSrcset(value, sourceUrl) {
    return String(value || '')
      .split(',')
      .map((candidate) => {
        const parts = candidate.trim().split(/\s+/);
        const normalized = normalizeUrl(parts.shift(), sourceUrl);
        return normalized ? [normalized, ...parts].join(' ') : '';
      })
      .filter(Boolean)
      .join(', ');
  }

  function absolutizeCssUrls(css, sourceUrl) {
    const text = String(css || '');
    const withUrlFunctions = text.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (match, _quote, value) => {
      const normalized = normalizeUrl(value, sourceUrl);
      return normalized ? `url(${JSON.stringify(normalized)})` : match;
    });

    return withUrlFunctions.replace(/(@import\s+)(['"])(.*?)\2/gi, (match, prefix, quote, value) => {
      const normalized = normalizeUrl(value, sourceUrl);
      return normalized ? `${prefix}${quote}${normalized}${quote}` : match;
    });
  }

  function normalizeUrl(value, sourceUrl) {
    const raw = String(value || '').trim();
    if (!raw || raw.startsWith('#')) return raw;
    if (/^(?:javascript|vbscript):/i.test(raw)) return '';
    if (/^data:/i.test(raw) && !/^data:(?:image|audio|video|font)\//i.test(raw)) return '';

    try {
      const url = new URL(raw, sourceUrl);
      return /^(?:https?:|data:|blob:)$/.test(url.protocol) ? url.href : '';
    } catch (_error) {
      return '';
    }
  }

  function isUnsafeCss(value) {
    return /(?:expression\s*\(|javascript\s*:|vbscript\s*:)/i.test(String(value || ''));
  }

  function stripUnsafeCss(value) {
    return String(value || '')
      .replace(/expression\s*\([^)]*\)/gi, '')
      .replace(/(?:javascript|vbscript)\s*:/gi, '');
  }

  function serializeDocument(document) {
    return `<!doctype html>\n${document.documentElement.outerHTML}`;
  }

  const api = {
    PREVIEW_CSP,
    createElementPatch,
    createPageSnapshot,
    inlineStyleSources,
    absolutizeCssUrls,
    sanitizeTree,
    normalizeUrl,
    isUnsafeCss
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    globalScope.ReflibRenderSnapshot = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
