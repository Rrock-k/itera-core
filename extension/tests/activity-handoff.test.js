const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(
  path.join(__dirname, '..', '..', 'extension-next', 'sidepanel.js'),
  'utf8'
);
const start = source.indexOf('function activityHandoffRecords(records = [])');
const end = source.indexOf('\nfunction activityHandoffBundle(records = [])', start);
assert.notEqual(start, -1);
assert.notEqual(end, -1);
const activityHandoffRecords = new Function(
  'activityKindLabel',
  'activityTimestamp',
  'activityReportReady',
  'activityReportText',
  'activityDeliveryComplete',
  `${source.slice(start, end)}; return activityHandoffRecords;`
)(
  (item) => item.kind,
  (item) => item.at,
  (item) => item.ready === true,
  (item) => item.text || '',
  (item) => item.complete === true
);

function report(index) {
  return {
    id: `report-${index}`,
    kind: 'Terminal',
    at: `2026-08-02T${String(index).padStart(2, '0')}:00:00.000Z`,
    ready: true,
    text: `report ${index}`,
    complete: false
  };
}

const expectedIds = Array.from({ length: 8 }, (_, index) => `report-${index + 4}`);

test('handoff tray caps reports after one old Message', () => {
  const records = [
    { id: 'old-message', kind: 'Message', at: '2026-08-01T00:00:00.000Z' },
    ...Array.from({ length: 12 }, (_, index) => report(index))
  ];
  assert.deepEqual(activityHandoffRecords(records).map((item) => item.id), expectedIds);
});

test('handoff tray preserves the latest-eight behavior without Message records', () => {
  const records = Array.from({ length: 12 }, (_, index) => report(index));
  assert.deepEqual(activityHandoffRecords(records).map((item) => item.id), expectedIds);
});
