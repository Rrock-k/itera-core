'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const Schema = require('../reference-schema.js');
const RenderSnapshot = require('../render-snapshot.js');

test('schema preserves full HTML without truncation', () => {
  const html = '<main>' + 'reference'.repeat(100000) + '</main>';
  const preserved = Schema.preserveText(html);

  assert.equal(preserved.value, html);
  assert.equal(preserved.charCount, html.length);
  assert.equal(preserved.truncated, false);
});

test('references support multiple unique collections', () => {
  const reference = Schema.createReference({
    collections: 'Navigation, Dashboard, Navigation',
    sourceUrl: 'https://example.com/app'
  });

  assert.equal(reference.schemaVersion, 4);
  assert.deepEqual(reference.collections, ['Navigation', 'Dashboard']);
  assert.deepEqual(Schema.referenceCollections(reference), ['Navigation', 'Dashboard']);
});

test('v4 does not carry legacy board compatibility', () => {
  assert.deepEqual(Schema.referenceCollections({ board: 'Headers' }), []);
});

test('schema keeps the heavy state graph inside the page capsule', () => {
  const recording = {
    version: 2,
    states: [{ id: 'state_initial', label: 'Initial' }, { id: 'state_open', label: 'Open' }],
    transitions: [{ from: 'state_initial', to: 'state_open', action: { type: 'click' } }]
  };
  const capsule = { version: 1, page: { html: '<html></html>' }, recording };
  const reference = Schema.createReference({ capsule, recordingSummary: { stateCount: 2, transitionCount: 1 } });

  assert.equal(reference.capsule, capsule);
  assert.equal(reference.capsule.recording.states.length, 2);
  assert.equal(reference.recordingSummary.stateCount, 2);
  assert.equal(Schema.STORAGE_KEYS.references, 'reflib.references.v4');
});

test('preview URL normalization rejects executable schemes', () => {
  assert.equal(RenderSnapshot.normalizeUrl('javascript:alert(1)', 'https://example.com'), '');
  assert.equal(RenderSnapshot.normalizeUrl('data:text/html,<script>alert(1)</script>', 'https://example.com'), '');
  assert.equal(
    RenderSnapshot.normalizeUrl('/assets/logo.svg', 'https://example.com/products/page'),
    'https://example.com/assets/logo.svg'
  );
});

test('snapshot CSS keeps stylesheet-relative assets working after restore', () => {
  assert.equal(
    RenderSnapshot.absolutizeCssUrls(
      '@import "theme.css"; .card{background-image:url("../img/card.png")}',
      'https://example.com/assets/css/main.css'
    ),
    '@import "https://example.com/assets/css/theme.css"; .card{background-image:url("https://example.com/assets/img/card.png")}'
  );
});

test('preview policy blocks scripts, connections, frames, objects, and forms', () => {
  assert.match(RenderSnapshot.PREVIEW_CSP, /script-src 'none'/);
  assert.match(RenderSnapshot.PREVIEW_CSP, /connect-src 'none'/);
  assert.match(RenderSnapshot.PREVIEW_CSP, /frame-src 'none'/);
  assert.match(RenderSnapshot.PREVIEW_CSP, /object-src 'none'/);
  assert.match(RenderSnapshot.PREVIEW_CSP, /form-action 'none'/);
});

test('preview policy permits visual assets but not active network connections', () => {
  assert.match(RenderSnapshot.PREVIEW_CSP, /img-src data: blob: http: https:/);
  assert.match(RenderSnapshot.PREVIEW_CSP, /font-src data: blob: http: https:/);
  assert.match(RenderSnapshot.PREVIEW_CSP, /style-src 'unsafe-inline' http: https:/);
  assert.match(RenderSnapshot.PREVIEW_CSP, /connect-src 'none'/);
});

test('manifest permits the offline HTML library to exceed the default local storage quota', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'manifest.json'), 'utf8'));

  assert.equal(manifest.version, '0.5.1');
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('unlimitedStorage'));
});

test('background font parser resolves font-face URLs and keeps safe descriptors', () => {
  const backgroundSource = fs.readFileSync(path.resolve(__dirname, '..', 'background.js'), 'utf8');
  const context = vm.createContext({
    URL,
    Set,
    Map,
    Uint8Array,
    btoa,
    fetch: async () => { throw new Error('not used'); },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: {}
    }
  });
  vm.runInContext(backgroundSource, context);

  const face = vm.runInContext(`parseFontFace(
    '@font-face{font-family:"Inter";src:local("Inter"),url("./inter.woff2") format("woff2");font-style:normal;font-weight:100 900}',
    'https://cdn.example.com/css/fonts.css'
  )`, context);

  assert.equal(face.family, 'Inter');
  assert.equal(face.sources[0].url, 'https://cdn.example.com/css/inter.woff2');
  assert.equal(face.sources[0].format, 'woff2');
  assert.equal(face.style, 'normal');
  assert.equal(face.weight, '100 900');
});

test('background stores capsule payloads in IndexedDB and only metadata in extension storage', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '..', 'background.js'), 'utf8');
  const harness = fs.readFileSync(path.resolve(__dirname, 'storage-harness.html'), 'utf8');

  assert.match(script, /REFLIB_SAVE_REFERENCE/);
  assert.match(script, /indexedDB\.open\(CAPSULE_DB_NAME, 1\)/);
  assert.match(script, /delete metadata\.capsule/);
  assert.match(script, /reflib\.references\.v4/);
  assert.match(script, /evicted\.map\(\(item\) => deleteCapsule\(item\.id\)\)/);
  assert.match(harness, /12 \* 1024 \* 1024/);
  assert.match(harness, /metadataHasCapsule/);
});

test('background can fetch stylesheet text for cross-origin CSSOM gaps', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '..', 'background.js'), 'utf8');

  assert.match(script, /REFLIB_CAPTURE_STYLES/);
  assert.match(script, /MAX_CAPTURE_CSS_CHARS = 8000000/);
  assert.match(script, /return \{ styles \};/);
});

test('library mounts HTML in a sandboxed iframe and has no fake Components filter', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'library.html'), 'utf8');
  const script = fs.readFileSync(path.join(root, 'library.js'), 'utf8');

  assert.doesNotMatch(html, />Components</);
  assert.match(html, /id="collection-filters"/);
  assert.match(html, /id="state-select"/);
  assert.match(script, /sandbox="allow-same-origin"/);
  assert.match(script, /const html = injectEmbeddedFonts/);
  assert.match(script, /iframe\.srcdoc = state\.previewMode === 'element' \? injectPlayerStyles\(html\) : html/);
  assert.match(script, /data-reflib-embedded-fonts/);
  assert.match(script, /configureCapsuleCrop/);
  assert.match(script, /applyCapsuleState/);
  assert.match(script, /getSelectedRecordedState/);
  assert.match(script, /mountRecordedStatePlayer/);
  assert.match(script, /findRecordedTransition/);
  assert.match(script, /setHTMLUnsafe/);
  assert.match(script, /function hydrateDeclarativeShadowRoots/);
  assert.match(script, /function restorePatchText/);
  assert.match(script, /function patchWithReferenceText/);
  assert.match(script, /function findSnapshotSelection/);
  assert.match(script, /function prepareCapsuleViewport/);
  assert.doesNotMatch(script, /document\.body\.innerHTML = ''/);
  assert.match(script, /parsePatchElement/);
  assert.match(script, /function addVisualFallback/);
  assert.doesNotMatch(script, /function componentName/);
});

test('library harness covers state patch shadow restoration', () => {
    const html = fs.readFileSync(path.resolve(__dirname, 'harness.html'), 'utf8');
    assert.match(html, /shadow-patch-test-result/);
    assert.match(html, /parsePatchElement/);
});

test('library harness covers visual fallback for non-DOM content', () => {
    const html = fs.readFileSync(path.resolve(__dirname, 'harness.html'), 'utf8');
    assert.match(html, /visual-fallback-test-result/);
    assert.match(html, /selectedImageDataUrl/);
  assert.match(html, /fallbackWidth/);
});

test('library harness covers text restoration when a patch parser returns an empty wrapper', () => {
  const html = fs.readFileSync(path.resolve(__dirname, 'harness.html'), 'utf8');
  assert.match(html, /text-fallback-test-result/);
  assert.match(html, /textRestored/);
  assert.match(html, /google-code-test-result/);
  assert.match(html, /textPreserved/);
  assert.match(html, /stale-marker-test-result/);
  assert.match(html, /preservedPageContext/);
  assert.match(html, /layout-context-test-result/);
});

test('content recorder captures unique settled states and related overlays', () => {
  const root = path.resolve(__dirname, '..');
  const script = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
  const harness = fs.readFileSync(path.join(root, 'tests', 'recorder-harness.html'), 'utf8');

  assert.match(script, /MAX_RECORDED_STATES = 32/);
  assert.match(script, /new MutationObserver\(onRecordedMutations\)/);
  assert.match(script, /RenderSnapshot\.createElementPatch\(root, location\.href, relatedElements\)/);
  assert.match(script, /recording\.fingerprints\.has\(fingerprint\)/);
  assert.match(script, /recording\.transitions\.push/);
  assert.match(script, /scheduleHoverState/);
  assert.match(script, /recording\.hoverTimer/);
  assert.match(script, /targetSelector/);
  assert.match(script, /function normalizePickerTarget/);
  assert.match(script, /element\.closest\('pre'\)/);
  assert.match(script, /REFLIB_CONTENT_VERSION/);
  assert.doesNotMatch(script, /target\.closest\('a\[href\]'\).*preventDefault/s);
  assert.match(harness, /id="component"/);
  assert.match(harness, /hasPageContext/);
  assert.match(harness, /hasEmbeddedStylesheet/);
  assert.match(harness, /hasSavedCapture/);
  assert.match(harness, /usesPatches/);
  assert.match(harness, /hasClickState/);
  assert.match(harness, /hasTargetSelectors/);
  assert.match(harness, /REFLIB_START_CAPTURE/);
});

test('page capsules mark the selected subtree and create compact live-state patches', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '..', 'render-snapshot.js'), 'utf8');

  assert.match(script, /function createElementPatch/);
  assert.match(script, /data-reflib-selection/);
  assert.match(script, /function copyDocumentLiveState/);
  assert.match(script, /function inlineStyleSources/);
  assert.match(script, /data-reflib-snapshot-style/);
  assert.match(script, /function cloneTreeWithShadow/);
  assert.match(script, /function captureCanvasPixels/);
  assert.match(script, /data-reflib-canvas-image/);
  assert.match(script, /textContent: element\.textContent \|\| ''/);
  assert.match(script, /shadowrootmode/);
  assert.match(script, /function sanitizeTemplateContent/);
  assert.match(script, /function markSnapshotNodes/);
  assert.doesNotMatch(script, /copySupportingStyles/);
});

test('content captures CSSOM and adopted styles when building a page capsule', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '..', 'content.js'), 'utf8');

  assert.match(script, /function captureStyleSources/);
  assert.match(script, /REFLIB_CAPTURE_STYLES/);
  assert.match(script, /document\.adoptedStyleSheets/);
  assert.match(script, /pageSnapshotPromise/);
  assert.match(script, /selectedImageDataUrl/);
});

test('browser snapshot harness covers an external stylesheet', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'tests', 'snapshot-harness.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'tests', 'snapshot-style.css'), 'utf8');

  assert.match(html, /createPageSnapshot/);
  assert.match(html, /data-reflib-snapshot-style/);
  assert.match(css, /\.snapshot-card/);
  assert.match(html, /code-patch-result/);
});

test('browser snapshot harness covers an open shadow root', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'tests', 'shadow-harness.html'), 'utf8');

  assert.match(html, /attachShadow\(\{ mode: 'open' \}\)/);
  assert.match(html, /snapshotHasShadowMarkup/);
});

test('edge content harness covers closed shadow and canvas boundaries', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'tests', 'edge-content-harness.html'), 'utf8');
  assert.match(html, /mode: 'closed'/);
  assert.match(html, /canvas\.toDataURL/);
  assert.match(html, /closedPatchText/);
  assert.match(html, /canvasPatchHasPixels/);
});
