import { assertAdapter, portError } from '@itera/core';
import { createWebContainerFilesPort } from './files.js';
import { createWebContainerGitPort, createIsoGitFsFromWebContainerFs } from './git.js';
import { createWebContainerPreviewPort } from './preview.js';
import { createWebContainerProcessPort } from './process.js';
import { createWebContainerStorePort } from './store.js';

/**
 * @param {{
 *   container: Object,
 *   root?: string,
 *   storeBackend?: Object,
 *   storePrefix?: string,
 *   git?: Object,
 *   gitFs?: Object,
 *   gitAuthor?: {name?: string, email?: string},
 *   commitPrefix?: string
 * }} options
 * @returns {import('@itera/core/ports').RuntimeAdapter}
 */
export function createWebContainerAdapter({
  container,
  root = '/',
  storeBackend = null,
  storePrefix = 'itera:webcontainer',
  git = null,
  gitFs = null,
  gitAuthor = null,
  commitPrefix = 'itera'
} = {}) {
  if (!container) throw portError('WEBCONTAINER_REQUIRED', 'createWebContainerAdapter requires { container }.');
  if (!container.fs) throw portError('WEBCONTAINER_FS_REQUIRED', 'createWebContainerAdapter requires container.fs.');

  const files = createWebContainerFilesPort({ fs: container.fs, root });
  const process = createWebContainerProcessPort({ container, root });
  const store = createWebContainerStorePort({ backend: storeBackend, prefix: storePrefix });
  const isoGitFs = gitFs || (git ? createIsoGitFsFromWebContainerFs(container.fs, { root }) : null);
  const gitPort = createWebContainerGitPort({ git, fs: isoGitFs, dir: root, author: gitAuthor || undefined });
  const preview = createWebContainerPreviewPort({ container, files, process });

  const adapter = {
    capabilities: {
      runtime: 'webcontainer',
      git: git ? 'isomorphic' : 'none',
      process: 'sandboxed',
      persistence: 'browser',
      preview: { enabled: true, kind: 'webcontainer' },
      commitPrefix
    },
    files,
    git: gitPort,
    preview,
    process,
    store
  };

  return assertAdapter(adapter, { label: 'webcontainer' });
}
