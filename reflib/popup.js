'use strict';

const Schema = globalThis.ReflibSchema;
const Icons = globalThis.ReflibIcons;

const els = {
  captureButton: document.getElementById('capture-button'),
  libraryButton: document.getElementById('library-button'),
  countBadge: document.getElementById('count-badge'),
  pageDomain: document.getElementById('page-domain'),
  pageTitle: document.getElementById('page-title'),
  status: document.getElementById('status')
};

let activeTab = null;

document.addEventListener('DOMContentLoaded', init);
els.captureButton.addEventListener('click', startCapture);
els.libraryButton.addEventListener('click', openLibrary);

async function init() {
  if (Icons && typeof Icons.hydrate === 'function') Icons.hydrate(document);
  activeTab = await getActiveTab();
  renderActiveTab(activeTab);
  await renderCount(activeTab);
}

async function startCapture() {
  if (!activeTab || !isCapturableUrl(activeTab.url)) {
    setStatus('Open an http or https page first.');
    return;
  }

  els.captureButton.disabled = true;
  setStatus('Starting picker...');

  try {
    await ensureContentScript(activeTab.id);
    const response = await sendTabMessage(activeTab.id, { type: 'REFLIB_START_CAPTURE' });
    if (!response || !response.ok) throw new Error('Picker did not start');
    setStatus('Picker is active on the page.');
    window.close();
  } catch (error) {
    setStatus(error.message);
    els.captureButton.disabled = false;
  }
}

async function openLibrary() {
  setStatus('Opening library...');
  const response = await chromeSendMessage({ type: 'REFLIB_OPEN_LIBRARY' });
  if (!response || !response.ok) {
    setStatus(response && response.error ? response.error : 'Unable to open library.');
    return;
  }
  window.close();
}

async function ensureContentScript(tabId) {
  const ping = await sendTabMessage(tabId, { type: 'REFLIB_PING' });
  if (ping && ping.ok) {
    const expectedVersion = chrome.runtime.getManifest().version;
    if (ping.version === expectedVersion) return;
    throw new Error('Refresh the current page to load the latest Reflib.');
  }

  await chromeScriptingInsertCss(tabId, ['overlay.css']);
  await chromeScriptingExecuteScript(tabId, [
    'reference-schema.js',
    'lucide-icons.js',
    'render-snapshot.js',
    'content.js'
  ]);
}

function renderActiveTab(tab) {
  if (!tab || !isCapturableUrl(tab.url)) {
    els.pageDomain.textContent = 'No capturable page';
    els.pageTitle.textContent = 'Open an http or https tab to capture references.';
    els.captureButton.disabled = true;
    return;
  }

  els.pageDomain.textContent = Schema.domainFromUrl(tab.url) || 'Current tab';
  els.pageTitle.textContent = tab.title || tab.url;
  els.captureButton.disabled = false;
}

async function renderCount(tab) {
  const response = await chromeSendMessage({ type: 'REFLIB_LIST_REFERENCES' });
  const references = response && response.ok && Array.isArray(response.references) ? response.references : [];
  const count = Array.isArray(references) ? references.length : 0;
  els.countBadge.textContent = String(count);

  if (tab && tab.url) {
    const domain = Schema.domainFromUrl(tab.url);
    const pageCount = references.filter((reference) => reference.source && reference.source.domain === domain).length;
    setStatus(pageCount ? `${pageCount} saved from this domain.` : 'New references go to All saved.');
  }
}

function setStatus(text) {
  els.status.textContent = text;
}

function isCapturableUrl(url) {
  return /^https?:\/\//i.test(String(url || ''));
}

function getActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(tabs && tabs[0] ? tabs[0] : null);
    });
  });
}

function sendTabMessage(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const error = chrome.runtime.lastError;
      resolve(error ? null : response);
    });
  });
}

function chromeSendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      resolve(error ? { ok: false, error: error.message } : response);
    });
  });
}

function chromeScriptingExecuteScript(tabId, files) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript({ target: { tabId }, files }, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

function chromeScriptingInsertCss(tabId, files) {
  return new Promise((resolve, reject) => {
    chrome.scripting.insertCSS({ target: { tabId }, files }, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}
