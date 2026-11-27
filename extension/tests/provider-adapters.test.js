'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  adapterIdFromUrl,
  profileForAdapterId,
  profileForUrl
} = require('../provider-adapters');

test('resolves provider adapter profiles from urls', () => {
  assert.equal(adapterIdFromUrl('https://chatgpt.com/c/abc'), 'chatgpt');
  assert.equal(adapterIdFromUrl('https://claude.ai/chat/abc'), 'claude');
  assert.equal(adapterIdFromUrl('https://aistudio.google.com/prompts/abc123'), 'google-aistudio');
  assert.equal(adapterIdFromUrl('https://www.google.com/search?q=test&udm=50&mtid=abc123'), 'google-ai-mode');
  assert.equal(adapterIdFromUrl('https://chat.deepseek.com/a/chat/s/abc'), 'deepseek');
  assert.equal(adapterIdFromUrl('https://chat.deepseek.com/'), 'deepseek');
  assert.equal(adapterIdFromUrl('https://example.com/'), 'default');

  assert.equal(profileForUrl('https://aistudio.google.com/prompts/abc123').label, 'Google AI Studio');
  assert.equal(profileForUrl('https://www.google.com/search?q=test&udm=50&mtid=abc123').label, 'Google AI Mode');
  assert.equal(profileForUrl('https://chat.deepseek.com/a/chat/s/abc').label, 'DeepSeek');

  // Providers registered in provider-session without a dedicated DOM profile
  // resolve to their id but fall back to the default profile.
  assert.equal(adapterIdFromUrl('https://gemini.google.com/app/abc'), 'gemini');
  assert.equal(profileForAdapterId('gemini').id, 'default');
});

test('keeps provider DOM details in adapter profiles', () => {
  const aiStudio = profileForAdapterId('google-aistudio');
  assert.equal(aiStudio.contextCommandMode, 'all-blocks');
  assert.equal(aiStudio.htmlIncludeCodeBlocks, false);
  assert.ok(aiStudio.conversationSelectors.includes('[data-turn-role="Model"] ms-text-chunk'));
  assert.ok(aiStudio.transcriptSelectors.includes('[data-turn-role="User"] ms-text-chunk'));
  assert.ok(aiStudio.transcriptSelectors.includes('ms-text-chunk'));
  assert.ok(aiStudio.submitPattern.test('Run'));
  assert.ok(aiStudio.submitSelectors.includes('button[type="submit"].ctrl-enter-submits'));
  assert.equal(aiStudio.submitSelectors.includes('button[aria-label*="Run" i]'), false);
  assert.equal(aiStudio.submitSelectors.includes('button'), false);

  const googleAiMode = profileForAdapterId('google-ai-mode');
  assert.equal(googleAiMode.id, 'google-ai-mode');
  assert.equal(googleAiMode.attachmentFileFormat, 'pdf');
  assert.deepEqual(googleAiMode.contextDeliveryStrategies, ['attachment', 'inline']);
  assert.equal(googleAiMode.conversationSelectors[0], '[role="main"]');
  assert.ok(googleAiMode.conversationSelectors.includes('[role="main"] [data-ved]'));
  assert.ok(googleAiMode.transcriptSelectors.includes('#search'));
  assert.ok(googleAiMode.composerSelectors.includes('textarea[name="q"]'));
  assert.ok(googleAiMode.submitSelectors.includes('button[aria-label*="search" i]'));
  assert.ok(googleAiMode.submitSelectors.includes('button[aria-disabled]'));
  assert.ok(googleAiMode.submitPattern.test('Search'));
  assert.ok(googleAiMode.submitPattern.test('Submit'));
  assert.equal(googleAiMode.htmlCandidateRequiresSignal, true);

  const chatgpt = profileForAdapterId('chatgpt');
  assert.equal(chatgpt.contextCommandMode, 'latest-code-block-only');
  assert.ok(chatgpt.htmlCandidateSelectors.some((selector) => selector.includes('data-message-author-role')));

  const claude = profileForAdapterId('claude');
  assert.ok(claude.conversationSelectors.includes('.font-claude-message'));

  const deepseek = profileForAdapterId('deepseek');
  assert.ok(deepseek.conversationSelectors.includes('.ds-message'));
  assert.ok(deepseek.transcriptSelectors.includes('.ds-message'));
  assert.equal(deepseek.textBlockSelectors[0], '.ds-markdown.ds-assistant-message-main-content');
  assert.ok(deepseek.htmlCandidateSelectors.includes('.ds-markdown.ds-assistant-message-main-content'));
  // Send and stop share one circle button distinguished only by icon path;
  // the disabled state is a class, not a disabled/aria-disabled attribute.
  assert.ok(deepseek.submitSelectors.every((selector) => selector.includes(':not(.ds-button--disabled)')));
  assert.ok(deepseek.submitSelectors.every((selector) => selector.includes(':not(:has(')));
  assert.ok(deepseek.stopButtonSelectors.length > 0);
  assert.ok(deepseek.stopButtonSelectors.every((selector) => selector.includes('.ds-button--circle')));
  // Reasoning ("think") content must stay out of protocol/HTML scanning.
  assert.ok(deepseek.excludedContainerSelectors.includes('.ds-think-content'));
  // DeepSeek rejects ZIP uploads, so snapshot ZIPs must be filtered out of
  // attachment delivery instead of being silently claimed as attached.
  assert.deepEqual(deepseek.unsupportedAttachmentExtensions, ['.zip']);
  // Expert (R1) chats have no file input and silently swallow drops: the
  // support probe and chip confirmation make the attach fail loudly so
  // inline fallbacks deliver the content instead.
  assert.deepEqual(deepseek.attachmentSupportSelectors, ['input[type="file"]']);
  assert.deepEqual(deepseek.attachmentChipSelectors, ['.ds-animated-size-item']);
  // Context delivery composes reusable strategies per adapter: DeepSeek
  // attaches files where the page supports it and falls back to a pull
  // manifest in expert (R1) chats instead of burning the context window.
  assert.deepEqual(deepseek.contextDeliveryStrategies, ['attachment', 'manifest-inline']);
});

test('context delivery strategies are explicit per provider', () => {
  for (const id of ['default', 'claude', 'google-aistudio']) {
    assert.deepEqual(profileForAdapterId(id).contextDeliveryStrategies, ['attachment', 'inline'], id);
  }

  assert.deepEqual(profileForAdapterId('chatgpt').contextDeliveryStrategies, ['manifest-inline', 'inline']);
});

test('keeps selector-based stop detection opt-in per provider', () => {
  for (const id of ['default', 'chatgpt', 'claude', 'google-aistudio']) {
    assert.deepEqual(profileForAdapterId(id).stopButtonSelectors, [], id);
    assert.deepEqual(profileForAdapterId(id).excludedContainerSelectors, [], id);
    assert.deepEqual(profileForAdapterId(id).unsupportedAttachmentExtensions, [], id);
    assert.equal(profileForAdapterId(id).attachmentFileFormat, null, id);
    // Attachment probes are opt-in too: empty means "skip the check", so
    // providers without them keep the current attach behavior untouched.
    assert.deepEqual(profileForAdapterId(id).attachmentSupportSelectors, [], id);
    assert.deepEqual(profileForAdapterId(id).attachmentChipSelectors, [], id);
  }
});
