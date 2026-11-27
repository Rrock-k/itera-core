'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { loadZipUpdatePackageFromBuffer, parseUpdatePackageText, parseZipEntries } = require('../src/zip-update');

function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const content = Buffer.from(file.content, 'utf8');
    const method = file.deflate === false ? 0 : 8;
    const compressed = method === 0 ? content : zlib.deflateRawSync(content);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }

  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const centralOffset = offset;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, end]);
}

test('parseZipEntries reads stored and deflated entries', () => {
  const zip = makeZip([
    { name: 'a.txt', content: 'hello', deflate: false },
    { name: 'b.txt', content: 'world' },
  ]);

  const entries = parseZipEntries(zip);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].path, 'a.txt');
  assert.equal(entries[0].data.toString('utf8'), 'hello');
  assert.equal(entries[1].path, 'b.txt');
  assert.equal(entries[1].data.toString('utf8'), 'world');
});

test('parseUpdatePackageText reads simple itera update packages', () => {
  const envelope = parseUpdatePackageText([
    'ITERA_UPDATE_V1',
    'id: 001-zip-demo-1',
    'project: demo',
    'summary: zipped update',
    '',
    'FILE demo.txt write',
    '---BEGIN---',
    'hello',
    '---END---',
    '',
    'END_ITERA_UPDATE',
  ].join('\n'));

  assert.equal(envelope.payloadId, '001-zip-demo-1');
  assert.equal(envelope.projectId, 'demo');
  assert.equal(envelope.changes[0].mode, 'write');
  assert.equal(envelope.changes[0].content, 'hello');
});

test('loadZipUpdatePackageFromBuffer finds a deflated update package', async () => {
  const zip = makeZip([
    {
      name: 'package/ITERA_UPDATE_V1_FULL_REPLACE.txt',
      content: [
        'ITERA_UPDATE_V1',
        'id: 002-zip-demo-2',
        'project: demo',
        'summary: zipped update',
        '',
        'FILE nested/demo.txt write',
        '---BEGIN---',
        'zip hello',
        '---END---',
        '',
        'END_ITERA_UPDATE',
      ].join('\n'),
    },
    { name: 'notes.txt', content: 'ignore me' },
  ]);

  const entries = parseZipEntries(zip);
  assert.equal(entries.length, 2);

  const loaded = await loadZipUpdatePackageFromBuffer(zip);
  assert.equal(loaded.envelope.payloadId, '002-zip-demo-2');
  assert.equal(loaded.info.entryCount, 2);
  assert.equal(loaded.info.packageEntry.path, 'package/ITERA_UPDATE_V1_FULL_REPLACE.txt');
});