'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const providerDom = require('../../extension-next/provider-dom.js');

const { cooldownBannerMatches, cooldownBannerRetryAfterMs } = providerDom;

test('recognizes the throttle banner ChatGPT shows today', () => {
  assert.equal(
    cooldownBannerMatches("We're doing a quick check to keep ChatGPT reliable. Try again in 29 minutes."),
    true
  );
});

test('recognizes the older phrasings of the same soft block', () => {
  const banners = [
    'Unusual activity has been detected from your device. Try again later.',
    'Too many requests. Please slow down.',
    "You've hit your limit. Please try again later.",
    'You’ve reached your limit.'
  ];
  for (const banner of banners) {
    assert.equal(cooldownBannerMatches(banner), true, banner);
  }
});

test('does not fire on ordinary page or transcript wording', () => {
  const innocuous = [
    '',
    'Try again',
    'Something went wrong. Please try again.',
    'Regenerate response',
    'Max 0 uploads at a time',
    'The rate limiter allows too many requests per second to be configured.'
  ];
  for (const text of innocuous) {
    assert.equal(cooldownBannerMatches(text), false, JSON.stringify(text));
  }
});

test('reads the wait window the banner names', () => {
  const cases = [
    ["We're doing a quick check to keep ChatGPT reliable. Try again in 29 minutes.", 29 * 60_000],
    ['Try again in 1 minute.', 60_000],
    ['Try again in 45 seconds', 45_000],
    ['Try again in about 2 hours', 2 * 3_600_000]
  ];
  for (const [text, expected] of cases) {
    assert.equal(cooldownBannerRetryAfterMs(text), expected, text);
  }
});

test('reports zero when no window is named, so callers use their own default', () => {
  const cases = [
    'Unusual activity has been detected from your device. Try again later.',
    'Try again in 0 minutes',
    'Try again in a few minutes',
    ''
  ];
  for (const text of cases) {
    assert.equal(cooldownBannerRetryAfterMs(text), 0, JSON.stringify(text));
  }
});

test('matching is independent of casing and whitespace runs', () => {
  assert.equal(
    cooldownBannerMatches('we’re doing a QUICK   check\nto keep chatgpt reliable'),
    true
  );
});
