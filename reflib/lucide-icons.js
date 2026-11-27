(function initReflibLucideIcons(globalScope) {
  'use strict';

  const ICONS = Object.freeze({
    archive: [
      '<rect width="20" height="5" x="2" y="3" rx="1"></rect>',
      '<path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"></path>',
      '<path d="M10 12h4"></path>'
    ],
    chevronUp: [
      '<path d="m18 15-6-6-6 6"></path>'
    ],
    circleDot: [
      '<circle cx="12" cy="12" r="10"></circle>',
      '<circle cx="12" cy="12" r="3"></circle>'
    ],
    folder: [
      '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"></path>'
    ],
    globe: [
      '<circle cx="12" cy="12" r="10"></circle>',
      '<path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"></path>',
      '<path d="M2 12h20"></path>'
    ],
    library: [
      '<path d="m16 6 4 14"></path>',
      '<path d="M12 6v14"></path>',
      '<path d="M8 8v12"></path>',
      '<path d="M4 4v16"></path>'
    ],
    mousePointer2: [
      '<path d="m4 4 7.07 17 2.51-7.39L21 11.07z"></path>'
    ],
    save: [
      '<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"></path>',
      '<path d="M17 21v-8H7v8"></path>',
      '<path d="M7 3v5h8"></path>'
    ],
    search: [
      '<circle cx="11" cy="11" r="8"></circle>',
      '<path d="m21 21-4.3-4.3"></path>'
    ],
    square: [
      '<rect width="16" height="16" x="4" y="4" rx="2"></rect>'
    ],
    tag: [
      '<path d="M12.6 2.5H2.5v10.1l8.9 8.9a2.1 2.1 0 0 0 3 0l7.1-7.1a2.1 2.1 0 0 0 0-3z"></path>',
      '<path d="M7.5 7.5h.01"></path>'
    ],
    trash2: [
      '<path d="M3 6h18"></path>',
      '<path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"></path>',
      '<path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>',
      '<path d="M10 11v6"></path>',
      '<path d="M14 11v6"></path>'
    ],
    undo2: [
      '<path d="M9 14 4 9l5-5"></path>',
      '<path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"></path>'
    ],
    x: [
      '<path d="M18 6 6 18"></path>',
      '<path d="m6 6 12 12"></path>'
    ]
  });

  function svg(name, label) {
    const content = ICONS[name];
    if (!content) return '';
    const aria = label ? `role="img" aria-label="${escapeAttribute(label)}"` : 'aria-hidden="true"';
    return [
      `<svg class="lucide" ${aria} xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">`,
      content.join(''),
      '</svg>'
    ].join('');
  }

  function hydrate(root) {
    const scope = root || document;
    scope.querySelectorAll('[data-lucide]').forEach((node) => {
      const name = node.getAttribute('data-lucide');
      const label = node.getAttribute('data-lucide-label') || '';
      node.innerHTML = svg(name, label);
    });
  }

  function escapeAttribute(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  globalScope.ReflibIcons = { svg, hydrate };
})(typeof globalThis !== 'undefined' ? globalThis : window);
