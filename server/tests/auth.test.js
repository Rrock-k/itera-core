'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { AuthManager } = require('../src/auth');

const ITERA_EXTENSION_ORIGIN = 'chrome-extension://gnnaibonndknjoppklgddgcgoahfnfkd';

test('auto-pairing hands the token to the trusted extension origin only', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-auth-'));
  const auth = await new AuthManager(dataDir).init();

  // Web pages (any http/https origin) must never get the token.
  await assert.rejects(() => auth.autoPair('https://evil.example'), (error) => error.status === 403);
  await assert.rejects(() => auth.autoPair(''), (error) => error.status === 403);
  // Unknown extensions are not trusted either — manual pairing is for them.
  await assert.rejects(() => auth.autoPair('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), (error) => error.status === 403);

  const result = await auth.autoPair(ITERA_EXTENSION_ORIGIN);
  assert.equal(result.token, auth.state.token);
  assert.equal(auth.isPaired, true);
  assert.ok(auth.state.extensionIds.includes('gnnaibonndknjoppklgddgcgoahfnfkd'));

  // Idempotent: repeated auto-pairs return the same token.
  const again = await auth.autoPair(ITERA_EXTENSION_ORIGIN);
  assert.equal(again.token, result.token);
});

test('manual pairing with the rotating code still works', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'itera-auth-'));
  const auth = await new AuthManager(dataDir).init();

  await assert.rejects(() => auth.pair('000000', 'someext'), (error) => error.status === 403);
  const result = await auth.pair(auth.pairingCode, 'someext');
  assert.equal(result.token, auth.state.token);
});
