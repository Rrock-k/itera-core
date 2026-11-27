const PREVIEW_HOST_SUFFIX = '.webcontainer-api.io';

function previewTargetUrl(value = '') {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:') return null;
    if (!url.hostname.endsWith(PREVIEW_HOST_SUFFIX)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function showError(message = '') {
  const node = document.createElement('div');
  node.className = 'preview-error';
  node.textContent = String(message || 'Preview URL is unavailable.');
  document.body.appendChild(node);
}

const params = new URLSearchParams(window.location.search);
const workspaceId = String(params.get('workspaceId') || '').trim();
document.title = workspaceId ? `Itera preview · ${workspaceId}` : 'Itera preview';

const targetUrl = previewTargetUrl(params.get('url'));
if (!targetUrl) {
  showError('Preview URL is missing or is not a WebContainer preview URL.');
} else {
  const frame = document.createElement('iframe');
  frame.src = targetUrl;
  document.body.appendChild(frame);
}
