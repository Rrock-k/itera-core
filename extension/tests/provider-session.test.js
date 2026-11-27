'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AI_CHAT_URL_PREFIXES,
  chatSessionFromUrl,
  isBindableChatSession,
  isSupportedAiChatUrl,
  providerFromUrl
} = require('../provider-session');

test('detects supported LLM provider urls', () => {
  assert.equal(isSupportedAiChatUrl('https://chatgpt.com/c/abc'), true);
  assert.equal(isSupportedAiChatUrl('https://chat.deepseek.com/a/chat/s/xyz'), true);
  assert.equal(isSupportedAiChatUrl('https://example.com/c/abc'), false);
  assert.equal(providerFromUrl('https://gemini.google.com/app/123').id, 'gemini');
  assert.equal(providerFromUrl('https://aistudio.google.com/prompts/abc123').id, 'google-aistudio');
  assert.equal(AI_CHAT_URL_PREFIXES.includes('https://chat.deepseek.com/'), true);
  assert.equal(AI_CHAT_URL_PREFIXES.includes('https://aistudio.google.com/'), true);
});

test('creates stable provider-prefixed session keys', () => {
  assert.deepEqual(
    chatSessionFromUrl('https://chatgpt.com/c/abc?model=gpt', 'Core chat'),
    {
      ok: true,
      providerId: 'chatgpt',
      providerLabel: 'ChatGPT',
      key: 'chatgpt:chatgpt.com/c/abc',
      host: 'chatgpt.com',
      path: '/c/abc',
      conversation: true,
      url: 'https://chatgpt.com/c/abc?model=gpt',
      title: 'Core chat'
    }
  );

  assert.deepEqual(
    chatSessionFromUrl('https://chatgpt.com/g/g-p-123/c/abc?model=gpt', 'Project chat'),
    {
      ok: true,
      providerId: 'chatgpt',
      providerLabel: 'ChatGPT',
      key: 'chatgpt:chatgpt.com/c/abc',
      host: 'chatgpt.com',
      path: '/c/abc',
      conversation: true,
      url: 'https://chatgpt.com/g/g-p-123/c/abc?model=gpt',
      title: 'Project chat'
    }
  );

  assert.equal(
    chatSessionFromUrl('https://chat.deepseek.com/a/chat/s/xyz?foo=1').key,
    'deepseek:chat.deepseek.com/a/chat/s/xyz'
  );

  assert.deepEqual(
    chatSessionFromUrl('https://aistudio.google.com/prompts/abc123?model=gemini', 'AI Studio prompt'),
    {
      ok: true,
      providerId: 'google-aistudio',
      providerLabel: 'Google AI Studio',
      key: 'google-aistudio:aistudio.google.com/prompts/abc123',
      host: 'aistudio.google.com',
      path: '/prompts/abc123',
      conversation: true,
      url: 'https://aistudio.google.com/prompts/abc123?model=gemini',
      title: 'AI Studio prompt'
    }
  );
});

test('marks home and project pages as non-bindable, conversations as bindable', () => {
  assert.equal(chatSessionFromUrl('https://chatgpt.com/').conversation, false);
  assert.equal(chatSessionFromUrl('https://chatgpt.com/g/g-p-123/project').conversation, false);
  assert.equal(chatSessionFromUrl('https://chatgpt.com/codex/cloud/settings/analytics').conversation, false);
  assert.equal(chatSessionFromUrl('https://chatgpt.com/g/g-p-123/c/abc').conversation, true);
  assert.equal(chatSessionFromUrl('https://chatgpt.com/g/g-p-123/c/abc').key, 'chatgpt:chatgpt.com/c/abc');
  assert.equal(chatSessionFromUrl('https://claude.ai/chat/xyz').conversation, true);
  assert.equal(chatSessionFromUrl('https://claude.ai/new').conversation, false);
  assert.equal(chatSessionFromUrl('https://aistudio.google.com/').conversation, false);
  assert.equal(chatSessionFromUrl('https://aistudio.google.com/prompts/new_chat').conversation, false);
  assert.equal(chatSessionFromUrl('https://aistudio.google.com/prompts/abc123').conversation, true);

  assert.equal(isBindableChatSession(chatSessionFromUrl('https://chatgpt.com/')), false);
  assert.equal(isBindableChatSession(chatSessionFromUrl('https://chatgpt.com/codex/cloud/settings/analytics')), false);
  assert.equal(isBindableChatSession(chatSessionFromUrl('https://chatgpt.com/c/abc')), true);
  assert.equal(isBindableChatSession(chatSessionFromUrl('https://aistudio.google.com/')), false);
  assert.equal(isBindableChatSession(chatSessionFromUrl('https://aistudio.google.com/prompts/new_chat')), false);
  assert.equal(isBindableChatSession(chatSessionFromUrl('https://aistudio.google.com/prompts/abc123')), true);
  // Legacy session objects without the flag but with a url are recomputed.
  assert.equal(isBindableChatSession({ key: 'chatgpt:chatgpt.com/', url: 'https://chatgpt.com/' }), false);
  // Unknown shapes stay permissive.
  assert.equal(isBindableChatSession({ key: 'custom:opaque-key' }), true);
});

test('rejects unsupported urls without throwing', () => {
  const session = chatSessionFromUrl('not a url', 'bad');
  assert.equal(session.ok, false);
  assert.equal(session.key, null);
  assert.equal(session.title, 'bad');
});

test('google AI mode counts as a chat only for udm=50 search pages', () => {
  assert.equal(isSupportedAiChatUrl('https://www.google.com/search?q=test&udm=50'), true);
  assert.equal(isSupportedAiChatUrl('https://www.google.com/search?q=test'), false);
  assert.equal(isSupportedAiChatUrl('https://www.google.com/'), false);
  assert.equal(isSupportedAiChatUrl('https://www.google.com/maps'), false);

  const thread = chatSessionFromUrl('https://www.google.com/search?q=test&udm=50&mtid=abc123', 'AI mode');
  assert.equal(thread.ok, true);
  assert.equal(thread.providerId, 'google-ai-mode');
  assert.equal(thread.key, 'google-ai-mode:www.google.com/search/ai/abc123');
  assert.equal(thread.conversation, true);
  assert.equal(isBindableChatSession(thread), true);

  const fresh = chatSessionFromUrl('https://www.google.com/search?q=test&udm=50', 'AI mode');
  assert.equal(fresh.ok, true);
  assert.equal(fresh.key, 'google-ai-mode:www.google.com/');
  assert.equal(fresh.conversation, false);
  assert.equal(isBindableChatSession(fresh), false);
});
