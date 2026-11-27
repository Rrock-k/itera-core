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

  const DEFAULT_CONVERSATION_SELECTORS = [
    '[data-testid^="conversation-turn"]',
    '[data-message-author-role]',
    'main article',
    'article'
  ];

  const DEFAULT_COMPOSER_SELECTORS = [
    '#prompt-textarea',
    '[data-testid="prompt-textarea"]',
    'div[contenteditable="true"][id="prompt-textarea"]',
    'form div[contenteditable="true"]',
    'main div[contenteditable="true"]',
    'textarea'
  ];

  const DEFAULT_PROFILE = {
    id: 'default',
    label: 'Chat',
    conversationSelectors: DEFAULT_CONVERSATION_SELECTORS,
    transcriptSelectors: [
      ...DEFAULT_CONVERSATION_SELECTORS,
      'main',
      'body'
    ],
    textBlockSelectors: [
      '.very-large-text-container',
      '[data-message-author-role="assistant"]',
      '[data-testid^="conversation-turn"]',
      'article',
      '[class*="assistant-message"]',
      '[class*="response"]',
      '[class*="model"] [class*="text"]',
      '[class*="response"] [class*="text"]'
    ],
    contextTextBlockSelectors: [
      '[data-message-author-role="user"]',
      '[data-message-author-role="assistant"]',
      '[data-testid^="conversation-turn"]',
      'article',
      '[class*="assistant-message"]',
      '[class*="response"]'
    ],
    messageContainerSelectors: [
      '[data-message-author-role="assistant"]',
      '[data-testid^="conversation-turn"]',
      'article',
      '[class*="assistant-message"]',
      '[class*="response"]'
    ],
    composerSelectors: DEFAULT_COMPOSER_SELECTORS,
    composerAreaSelectors: [
      '#prompt-textarea',
      '[data-testid="prompt-textarea"]',
      'textarea',
      '[contenteditable="true"]'
    ],
    fileInputHostSelectors: [
      'form',
      '[data-testid="composer"]',
      '[data-testid*="composer"]',
      '[class*="composer"]'
    ],
    submitSelectors: [
      '#composer-submit-button',
      'button[data-testid="send-button"]',
      'button[aria-label="Send message"]',
      'button[aria-label="Send prompt"]',
      'button[aria-label="Submit"]'
    ],
    stopPattern: /\b(stop|cancel|interrupt)\b|stop answering|stop generating/i,
    controlDebugPattern: /(^|\s)(send|submit|stop|composer|cancel|interrupt)(\s|$)|send message|send prompt|stop generating|stop answering/i,
    // CSS selectors that positively identify a visible "stop generating"
    // control. Needed for providers whose controls carry no text, aria-label,
    // or data-testid (DeepSeek), where stopPattern cannot match anything.
    stopButtonSelectors: [],
    // Containers whose content is model reasoning, not the answer (e.g.
    // DeepSeek think blocks). Blocks inside them are skipped when scanning
    // for protocol blocks and HTML artifacts.
    excludedContainerSelectors: [],
    // Attachment feature detection (both opt-in per provider; empty = skip
    // the check). supportSelectors: at least one must match for the chat
    // surface to accept files at all — DeepSeek expert (R1) chats render no
    // file input and silently ignore drops. chipSelectors: where attached
    // files appear in the composer; after a drop every file name must show
    // up there or the attach is treated as failed so inline fallbacks fire.
    attachmentSupportSelectors: [],
    attachmentChipSelectors: [],
    // Context delivery is COMPOSED per adapter from reusable strategies,
    // tried in order until one is available on the live page:
    //   'attachment'      — files attached to the message (needs page support)
    //   'manifest-inline' — large multi-file responses become a file manifest
    //                       the model pulls from via ITERA_CONTEXT_REQUEST_V1;
    //                       small responses go inline as-is
    //   'inline'          — response text inside the message
    contextDeliveryStrategies: ['attachment', 'inline'],
    // Above this size 'manifest-inline' sends the manifest instead of content.
    contextManifestThresholdChars: 60000,
    // File extensions the provider refuses to accept as chat attachments.
    // Attachment delivery filters these out up front (and says so in the
    // marker message) instead of silently claiming the file was attached.
    unsupportedAttachmentExtensions: [],
    // Some providers only accept one attachment family. When set to "pdf",
    // context delivery converts text attachments into PDF files before the
    // queue/driver sees them.
    attachmentFileFormat: null,
    htmlIncludeCodeBlocks: true,
    htmlCandidateSelectors: [],
    htmlCandidateRequiresSignal: true,
    contextCommandMode: 'all-blocks'
  };

  const PROVIDER_ADAPTERS = {
    chatgpt: {
      ...DEFAULT_PROFILE,
      id: 'chatgpt',
      label: 'ChatGPT',
      // ChatGPT file drops are not confirmed by stable upload/chip selectors.
      // Do not claim "attachment" delivery unless we can prove a file landed.
      contextDeliveryStrategies: ['manifest-inline', 'inline'],
      htmlCandidateSelectors: [
        '[data-message-author-role="assistant"] .markdown',
        '[data-message-author-role="assistant"] [data-testid="markdown"]',
        '[data-message-author-role="assistant"]',
        '[data-testid^="conversation-turn"] [data-message-author-role="assistant"]',
        '[data-testid^="conversation-turn"] .markdown'
      ],
      contextCommandMode: 'latest-code-block-only'
    },
    claude: {
      ...DEFAULT_PROFILE,
      id: 'claude',
      label: 'Claude',
      conversationSelectors: [
        '.font-claude-message',
        '[data-testid^="conversation-turn"]',
        'main article',
        'article'
      ],
      textBlockSelectors: [
        '.font-claude-message',
        ...DEFAULT_PROFILE.textBlockSelectors
      ],
      contextTextBlockSelectors: [
        '.font-claude-message',
        ...DEFAULT_PROFILE.contextTextBlockSelectors
      ],
      messageContainerSelectors: [
        '.font-claude-message',
        ...DEFAULT_PROFILE.messageContainerSelectors
      ]
    },
    'google-aistudio': {
      ...DEFAULT_PROFILE,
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
        'ms-text-chunk',
        '.chat-turn-container.model.render',
        ...DEFAULT_CONVERSATION_SELECTORS,
        'main',
        'body'
      ],
      textBlockSelectors: [
        'ms-text-chunk',
        'ms-cmark-node',
        '[data-turn-role="Model"] .turn-content',
        '[data-turn-role="Model"]',
        ...DEFAULT_PROFILE.textBlockSelectors
      ],
      contextTextBlockSelectors: [
        '[data-turn-role="Model"]',
        ...DEFAULT_PROFILE.contextTextBlockSelectors
      ],
      messageContainerSelectors: [
        '[data-turn-role="Model"]',
        ...DEFAULT_PROFILE.messageContainerSelectors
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
        '[class*="composer"]'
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
      stopPattern: /\b(stop|cancel|interrupt)\b|stop generating/i,
      controlDebugPattern: /(^|\s)(send|submit|stop|composer|run|generate|cancel|interrupt)(\s|$)|send message|send prompt|stop generating|play_arrow/i,
      htmlIncludeCodeBlocks: false,
      htmlCandidateSelectors: [
        '[data-turn-role="Model"] ms-text-chunk',
        'ms-text-chunk',
        '[data-turn-role="Model"] .model-prompt-container',
        '[data-turn-role="Model"]',
        '.chat-turn-container.model.render'
      ],
      htmlCandidateRequiresSignal: false
    },
    'google-ai-mode': {
      ...DEFAULT_PROFILE,
      id: 'google-ai-mode',
      label: 'Google AI Mode',
      conversationSelectors: [
        '[role="main"]',
        '#search',
        'main',
        '[data-attrid*="AI" i]',
        '[data-attrid*="SGE" i]',
        'main article',
        'article',
        '[role="main"] [data-ved]',
        '#search [data-ved]'
      ],
      transcriptSelectors: [
        '[role="main"] [data-ved]',
        '#search [data-ved]',
        '[data-attrid*="AI" i]',
        '[data-attrid*="SGE" i]',
        '[role="main"]',
        '#search',
        'main',
        'body'
      ],
      textBlockSelectors: [
        '[data-attrid*="AI" i]',
        '[data-attrid*="SGE" i]',
        '[role="main"] [data-ved]',
        '#search [data-ved]',
        '[role="main"]',
        ...DEFAULT_PROFILE.textBlockSelectors
      ],
      contextTextBlockSelectors: [
        '[role="main"]',
        '#search',
        ...DEFAULT_PROFILE.contextTextBlockSelectors
      ],
      messageContainerSelectors: [
        '[data-attrid*="AI" i]',
        '[data-attrid*="SGE" i]',
        '[role="main"] [data-ved]',
        '#search [data-ved]',
        '[role="main"]',
        ...DEFAULT_PROFILE.messageContainerSelectors
      ],
      composerSelectors: [
        'textarea[aria-label*="ask" i]',
        'textarea[placeholder*="ask" i]',
        'textarea[aria-label*="search" i]',
        'textarea[name="q"]',
        'input[aria-label*="ask" i]',
        'input[placeholder*="ask" i]',
        'input[aria-label*="search" i][name="q"]',
        'input[name="q"]',
        '[role="textbox"][contenteditable="true"]',
        'textarea'
      ],
      composerAreaSelectors: [
        'form[role="search"]',
        'form[action="/search"]',
        '[role="search"]',
        'textarea[name="q"]',
        'input[name="q"]'
      ],
      fileInputHostSelectors: [
        'form[role="search"]',
        'form[action="/search"]',
        '[role="search"]'
      ],
      submitSelectors: [
        'button[aria-label*="send" i]',
        'button[aria-label*="submit" i]',
        'button[aria-label*="search" i]',
        'button[type="submit"][aria-label]',
        'button[aria-disabled]',
        '[role="button"][aria-label*="send" i]',
        '[role="button"][aria-label*="submit" i]',
        '[role="button"][aria-label*="search" i]'
      ],
      submitPattern: /\b(send|submit|search|ask)\b|google search/i,
      stopPattern: /\b(stop|cancel|interrupt)\b|stop generating|stop response/i,
      controlDebugPattern: /(^|\s)(send|submit|search|ask|stop|cancel|interrupt)(\s|$)|google search|stop generating/i,
      // Google Search AI Mode rejects non-PDF attachments. Attach context as
      // PDF when the page accepts files; inline remains the fallback.
      attachmentFileFormat: 'pdf',
      contextDeliveryStrategies: ['attachment', 'inline'],
      htmlCandidateSelectors: [
        '[data-attrid*="AI" i]',
        '[data-attrid*="SGE" i]',
        '[role="main"] [data-ved]',
        '#search [data-ved]',
        '[role="main"]',
        'main'
      ],
      htmlCandidateRequiresSignal: true
    },
    deepseek: {
      ...DEFAULT_PROFILE,
      id: 'deepseek',
      label: 'DeepSeek',
      // DeepSeek renders messages with stable ds-* classes inside a virtual
      // list (off-screen turns are unmounted). The assistant answer lives in
      // .ds-markdown.ds-assistant-message-main-content; reasoning ("Думал N
      // секунд") lives in .ds-think-content and must not be treated as the
      // answer. Same DOM in fast and expert modes.
      conversationSelectors: [
        '.ds-message',
        ...DEFAULT_CONVERSATION_SELECTORS
      ],
      transcriptSelectors: [
        '.ds-message',
        ...DEFAULT_PROFILE.transcriptSelectors
      ],
      textBlockSelectors: [
        '.ds-markdown.ds-assistant-message-main-content',
        '.ds-message .ds-markdown',
        ...DEFAULT_PROFILE.textBlockSelectors
      ],
      contextTextBlockSelectors: [
        '.ds-markdown.ds-assistant-message-main-content',
        '.ds-message',
        ...DEFAULT_PROFILE.contextTextBlockSelectors
      ],
      messageContainerSelectors: [
        '.ds-message',
        ...DEFAULT_PROFILE.messageContainerSelectors
      ],
      // The composer is a single bare <textarea> with hashed classes and a
      // localized placeholder, so only structural selectors are reliable.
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
      // Send and stop are the SAME circle button (div[role="button"], no
      // text/aria/testid): the icon path is the only discriminator. Arrow
      // (send) starts with "M8.3125", square (stop) with "M2 4.88". While
      // the composer is empty the button carries ds-button--disabled.
      submitSelectors: [
        'div[role="button"].ds-button--primary.ds-button--circle:not(.ds-button--disabled):not(:has(svg path[d^="M2 4.88"]))'
      ],
      stopButtonSelectors: [
        'div[role="button"].ds-button--primary.ds-button--circle:has(svg path[d^="M2 4.88"])'
      ],
      excludedContainerSelectors: [
        '.ds-think-content'
      ],
      // DeepSeek rejects ZIP uploads with a "format not supported" toast
      // (it accepts txt/pdf/doc/xls/images), so snapshot ZIPs cannot be
      // delivered — only the plain-text index survives.
      unsupportedAttachmentExtensions: [
        '.zip'
      ],
      // Fast-mode chats have a hidden file input and show attachment chips;
      // expert (R1) chats have neither and silently swallow file drops.
      attachmentSupportSelectors: [
        'input[type="file"]'
      ],
      attachmentChipSelectors: [
        '.ds-animated-size-item'
      ],
      // Fast mode attaches files; expert (R1) has no attachments, and inlining
      // a whole snapshot would burn the 128K context window — send a manifest
      // and let the model pull the files it needs instead.
      contextDeliveryStrategies: ['attachment', 'manifest-inline'],
      htmlCandidateSelectors: [
        '.ds-markdown.ds-assistant-message-main-content'
      ]
    }
  };

  // Provider identity lives in provider-session.js — the single registry of
  // hosts and session URL shapes. Resolve it lazily so script load order in
  // the page does not matter; in Node (tests, itera-library) require it.
  function providerSessionApi() {
    if (root && root.IteraProviderSession) return root.IteraProviderSession;
    if (typeof module === 'object' && module.exports) {
      try {
        return require('./provider-session.js');
      } catch {}
    }
    return null;
  }

  function adapterIdFromUrl(url) {
    try {
      const provider = providerSessionApi()?.providerFromUrl?.(url);
      if (provider?.id) return provider.id;
    } catch {}
    return 'default';
  }

  function currentAdapterId() {
    return adapterIdFromUrl(root.location?.href || '');
  }

  function profileForAdapterId(adapterId) {
    return PROVIDER_ADAPTERS[String(adapterId || '').trim()] || DEFAULT_PROFILE;
  }

  function profileForUrl(url) {
    return profileForAdapterId(adapterIdFromUrl(url));
  }

  function currentProfile() {
    return profileForAdapterId(currentAdapterId());
  }

  return {
    DEFAULT_CONVERSATION_SELECTORS,
    DEFAULT_COMPOSER_SELECTORS,
    DEFAULT_PROFILE,
    PROVIDER_ADAPTERS,
    adapterIdFromUrl,
    currentAdapterId,
    currentProfile,
    profileForAdapterId,
    profileForUrl
  };
});
