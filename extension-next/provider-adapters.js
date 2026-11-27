(function (root, factory) {
  'use strict';

  const api = factory(root);

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.IteraProviderAdapters = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  // ChatGPT DOM as of Sep 2026 (verified against a saved production page):
  // turns live in [data-turn-key] containers, the assistant body in
  // div[data-chatgpt-selection-message-id] > [data-markdown-text-style],
  // code in div[data-markdown-copy="code-block"] code, the composer is a
  // ProseMirror editor inside form[data-chatgpt-composer], Send is
  // button[type="submit"][aria-label="Send"] and Stop is
  // button[aria-label="Stop"] (same .bg-composer-primary circle; the empty
  // composer shows "Start Voice" instead, which matches neither pattern).
  const CHATGPT = {
    id: 'chatgpt',
    label: 'ChatGPT',
    conversationSelectors: [
      '[data-turn-key]',
      '[data-conversation-role]',
      'div[data-chatgpt-selection-message-id]',
      'main article',
      'article'
    ],
    transcriptSelectors: [
      '[data-turn-key]',
      '[data-conversation-role]',
      'div[data-chatgpt-selection-message-id]',
      'main article',
      'article'
    ],
    assistantMessageSelectors: [
      'div[data-chatgpt-selection-message-id]:has([data-markdown-text-style="assistant-message"])',
      '[data-markdown-text-style="assistant-message"]'
    ],
    codeBlockSelectors: [
      'div[data-markdown-copy="code-block"] code',
      'div[data-markdown-copy="code-block"]',
      'code.whitespace-pre',
      'pre code',
      'pre'
    ],
    composerSelectors: [
      'form[data-chatgpt-composer] div.ProseMirror[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      '[aria-label="Ask ChatGPT"][contenteditable="true"]',
      'form[data-chatgpt-composer] [contenteditable="true"]',
      '[contenteditable="true"]',
      'textarea'
    ],
    composerAreaSelectors: [
      'form[data-chatgpt-composer]',
      'form',
      '[data-testid="composer"]'
    ],
    fileInputHostSelectors: [
      'form[data-chatgpt-composer]',
      'form',
      '[data-testid="composer"]'
    ],
    submitSelectors: [
      'form[data-chatgpt-composer] button[type="submit"][aria-label="Send"]',
      'button[type="submit"][aria-label="Send"]',
      'button[aria-label="Send"]',
      'button[aria-label="Send message"]',
      'button[aria-label="Send prompt"]',
      'button[aria-label="Submit"]'
    ],
    submitPattern: /\b(send|submit)\b/i,
    // The Stop control shares the send circle styling and carries no testid;
    // aria-label is the only stable signal. "Start Voice" (empty composer)
    // matches neither the stop list nor the submit pattern, so it is inert.
    stopButtonSelectors: [
      'form[data-chatgpt-composer] button[aria-label="Stop"]',
      'button[aria-label="Stop"]'
    ],
    excludedContainerSelectors: [],
    attachmentSupportSelectors: [],
    attachmentChipSelectors: []
  };

  const PROVIDER_ADAPTERS = {
    chatgpt: CHATGPT,
    'google-aistudio': {
      id: 'google-aistudio',
      label: 'Google AI Studio',
      conversationSelectors: [
        '[data-turn-role="Model"] ms-text-chunk',
        '[data-turn-role="Model"]',
        '.chat-turn-container.model.render',
        'main article',
        'article'
      ],
      transcriptSelectors: [
        '[data-turn-role="User"] ms-text-chunk',
        '[data-turn-role="User"]',
        '[data-turn-role="Model"] ms-text-chunk',
        '[data-turn-role="Model"]',
        '.chat-turn-container.user.render',
        '.chat-turn-container.model.render',
        'ms-text-chunk'
      ],
      assistantMessageSelectors: [
        '[data-turn-role="Model"] ms-text-chunk',
        '[data-turn-role="Model"]',
        '.chat-turn-container.model.render'
      ],
      composerSelectors: [
        'ms-prompt-input textarea',
        'ms-autosize-textarea textarea',
        'textarea[aria-label*="prompt" i]',
        'textarea[placeholder*="prompt" i]',
        'textarea[aria-label*="message" i]',
        '[role="textbox"][contenteditable="true"]',
        'div[contenteditable="true"]',
        'textarea'
      ],
      composerAreaSelectors: [
        'ms-prompt-input',
        'ms-autosize-textarea',
        '[class*="composer"]',
        'form'
      ],
      fileInputHostSelectors: [
        'ms-prompt-input',
        'ms-autosize-textarea',
        '[class*="composer"]',
        'form'
      ],
      submitSelectors: [
        'button[type="submit"].ctrl-enter-submits',
        'button[type="submit"]'
      ],
      submitPattern: /\brun\b/i,
      codeBlockSelectors: [
        'ms-text-chunk',
        'ms-cmark-node',
        'pre code',
        'pre'
      ],
      stopButtonSelectors: [
        'button[aria-label*="stop" i]',
        'button[title*="stop" i]'
      ],
      excludedContainerSelectors: [],
      attachmentSupportSelectors: [],
      attachmentChipSelectors: []
    },
    deepseek: {
      id: 'deepseek',
      label: 'DeepSeek',
      conversationSelectors: [
        '.ds-message',
        'main article',
        'article'
      ],
      transcriptSelectors: [
        '.ds-message'
      ],
      assistantMessageSelectors: [
        '.ds-message:has(.ds-assistant-message-main-content)',
        '.ds-markdown.ds-assistant-message-main-content'
      ],
      composerSelectors: [
        'textarea[placeholder]',
        'textarea'
      ],
      composerAreaSelectors: [
        'textarea'
      ],
      fileInputHostSelectors: [
        'div:has(textarea)',
        'form'
      ],
      submitSelectors: [
        'div[role="button"].ds-button--primary.ds-button--circle:not(.ds-button--disabled):not(:has(svg path[d^="M2 4.88"]))'
      ],
      submitPattern: null,
      stopButtonSelectors: [
        'div[role="button"].ds-button--primary.ds-button--circle:has(svg path[d^="M2 4.88"])'
      ],
      excludedContainerSelectors: [
        '.ds-think-content'
      ],
      attachmentSupportSelectors: [
        'input[type="file"]'
      ],
      attachmentChipSelectors: [
        '.ds-animated-size-item'
      ]
    }
  };

  function providerSessionApi() {
    if (root?.IteraProviderSession) return root.IteraProviderSession;
    if (typeof module === 'object' && module.exports) {
      try {
        return require('./provider-session.js');
      } catch {}
    }
    return null;
  }

  function adapterIdFromUrl(url) {
    try {
      return providerSessionApi()?.providerFromUrl?.(url)?.id || 'chatgpt';
    } catch {
      return 'chatgpt';
    }
  }

  function profileForAdapterId(id) {
    return PROVIDER_ADAPTERS[String(id || '').trim()] || CHATGPT;
  }

  function profileForUrl(url) {
    return profileForAdapterId(adapterIdFromUrl(url));
  }

  function currentProfile() {
    return profileForUrl(root?.location?.href || '');
  }

  return {
    PROVIDER_ADAPTERS,
    adapterIdFromUrl,
    currentProfile,
    profileForAdapterId,
    profileForUrl
  };
});
