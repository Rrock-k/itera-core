(function (root, factory) {
  'use strict';

  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.IteraProviderSession = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PROVIDERS = [
    {
      id: 'chatgpt',
      label: 'ChatGPT',
      hosts: ['chatgpt.com', 'chat.openai.com'],
      prefixes: ['https://chatgpt.com/', 'https://chat.openai.com/'],
      // Matches both plain chats (/c/<id>) and project chats (/g/<project>/c/<id>).
      conversationPattern: /\/c\/[^/?#]+/,
      sessionPath(path) {
        const match = String(path || '').match(/(?:^|\/)c\/([^/?#]+)/);
        return match ? `/c/${match[1]}` : path || '/';
      }
    },
    {
      id: 'claude',
      label: 'Claude',
      hosts: ['claude.ai'],
      prefixes: ['https://claude.ai/'],
      conversationPattern: /^\/chat\/[^/?#]+/,
      sessionPath(path) {
        const match = String(path || '').match(/^\/chat\/([^/?#]+)/);
        return match ? `/chat/${match[1]}` : path || '/';
      }
    },
    {
      id: 'gemini',
      label: 'Gemini',
      hosts: ['gemini.google.com'],
      prefixes: ['https://gemini.google.com/'],
      conversationPattern: /^\/app\/[^/?#]+/,
      sessionPath(path) {
        const match = String(path || '').match(/^\/app\/([^/?#]+)/);
        return match ? `/app/${match[1]}` : path || '/';
      }
    },
    {
      id: 'google-aistudio',
      label: 'Google AI Studio',
      hosts: ['aistudio.google.com'],
      prefixes: ['https://aistudio.google.com/'],
      conversationPattern: /^\/prompts\/[^/?#]+/,
      isConversation(parsed) {
        const path = String(parsed?.pathname || '');
        return /^\/prompts\/[^/?#]+/.test(path) && path !== '/prompts/new_chat';
      },
      sessionPath(path) {
        const match = String(path || '').match(/^\/prompts\/([^/?#]+)/);
        return match ? `/prompts/${match[1]}` : path || '/';
      }
    },
    {
      id: 'deepseek',
      label: 'DeepSeek',
      hosts: ['chat.deepseek.com'],
      prefixes: ['https://chat.deepseek.com/'],
      conversationPattern: /^\/a\/chat\/s\/[^/?#]+/,
      sessionPath(path) {
        const match = String(path || '').match(/^\/a\/chat\/s\/([^/?#]+)/);
        return match ? `/a/chat/s/${match[1]}` : path || '/';
      }
    },
    {
      id: 'perplexity',
      label: 'Perplexity',
      hosts: ['www.perplexity.ai', 'perplexity.ai'],
      prefixes: ['https://www.perplexity.ai/', 'https://perplexity.ai/'],
      conversationPattern: /^\/search\/[^/?#]+/,
      sessionPath(path) {
        const match = String(path || '').match(/^\/search\/([^/?#]+)/);
        return match ? `/search/${match[1]}` : path || '/';
      }
    },
    {
      // Google Search AI Mode (udm=50). Only AI-mode result pages count as
      // chat sessions — ordinary Google searches are not a provider surface.
      // The AI thread id lives in the mtid query param, not in the path.
      id: 'google-ai-mode',
      label: 'Google AI Mode',
      hosts: ['www.google.com', 'google.com'],
      prefixes: ['https://www.google.com/search', 'https://google.com/search'],
      matches(parsed) {
        return parsed.pathname === '/search' && parsed.searchParams.get('udm') === '50';
      },
      conversationPattern: /^\/search\/ai\/[^/?#]+/,
      isConversation(parsed) {
        return Boolean(String(parsed?.searchParams?.get('mtid') || '').trim());
      },
      sessionPath(path, parsed) {
        const mtid = String(parsed?.searchParams?.get('mtid') || '').trim();
        return mtid ? `/search/ai/${mtid}` : '/';
      }
    }
  ];

  const AI_CHAT_URL_PREFIXES = PROVIDERS.flatMap((provider) => provider.prefixes);

  function normalizeTitle(title) {
    return String(title || '').trim().slice(0, 200);
  }

  function parseUrl(url) {
    try {
      return new URL(String(url || ''));
    } catch {
      return null;
    }
  }

  function providerFromHost(host) {
    const normalizedHost = String(host || '').toLowerCase();
    return PROVIDERS.find((provider) => provider.hosts.includes(normalizedHost)) || null;
  }

  // Some providers (Google AI Mode) share a host with non-chat pages and
  // need the full URL to decide whether the page is a chat surface.
  function providerForParsedUrl(parsed) {
    if (!parsed) return null;
    const provider = providerFromHost(parsed.hostname);
    if (!provider) return null;
    if (typeof provider.matches === 'function' && !provider.matches(parsed)) return null;
    return provider;
  }

  function providerFromUrl(url) {
    return providerForParsedUrl(parseUrl(url));
  }

  function isSupportedAiChatUrl(url) {
    return Boolean(providerForParsedUrl(parseUrl(url)));
  }

  function chatSessionFromUrl(url, title = '') {
    const parsed = parseUrl(url);
    if (!parsed) {
      return {
        ok: false,
        providerId: null,
        providerLabel: null,
        key: null,
        url: String(url || ''),
        title: normalizeTitle(title)
      };
    }

    const provider = providerForParsedUrl(parsed);
    if (!provider) {
      return {
        ok: false,
        providerId: null,
        providerLabel: null,
        key: null,
        host: parsed.hostname,
        path: parsed.pathname || '/',
        url: parsed.href,
        title: normalizeTitle(title)
      };
    }

    const rawPath = parsed.pathname || '/';
    const path = provider.sessionPath(rawPath, parsed);
    return {
      ok: true,
      providerId: provider.id,
      providerLabel: provider.label,
      key: `${provider.id}:${parsed.hostname}${path}`,
      host: parsed.hostname,
      path,
      // A transient page (home / new chat) has no conversation id yet; binding
      // its key would capture every future chat opened from that page.
      conversation: typeof provider.isConversation === 'function'
        ? provider.isConversation(parsed)
        : provider.conversationPattern.test(rawPath),
      url: parsed.href,
      title: normalizeTitle(title)
    };
  }

  function isBindableChatSession(session) {
    if (!session || typeof session !== 'object') return false;
    if (!session.key && !session.sessionKey) return false;
    if (typeof session.conversation === 'boolean') return session.conversation;
    if (session.url) {
      const recomputed = chatSessionFromUrl(session.url, session.title || '');
      if (recomputed.ok) return recomputed.conversation;
    }
    // Unknown shape (legacy callers): stay permissive.
    return true;
  }

  return {
    AI_CHAT_URL_PREFIXES,
    PROVIDERS,
    chatSessionFromUrl,
    isBindableChatSession,
    isSupportedAiChatUrl,
    providerFromHost,
    providerFromUrl
  };
});
