// Сборка полного RuntimeAdapter из пяти node-портов + декларация capabilities.
// Проходит через assertAdapter (громкая проверка полноты) — если порт неполон,
// падаем на сборке, а не в рантайме.

import { assertAdapter, portError } from '@itera/core';
import { createNodeFilesPort } from './files.js';
import { createNodeGitPort } from './git.js';
import { createNodePreviewPort } from './preview.js';
import { createNodeProcessPort } from './process.js';
import { createNodeStorePort } from './store.js';

/**
 * @param {{root: string, dataDir: string, commitPrefix?: string, runtime?: 'node'|'container'}} options
 * @returns {import('@itera/core/ports').RuntimeAdapter}
 */
export function createNodeAdapter({ root, dataDir, commitPrefix = 'itera', runtime = 'container' } = {}) {
  if (!root) throw portError('ADAPTER_ROOT_REQUIRED', 'createNodeAdapter requires { root }.');
  if (!dataDir) throw portError('ADAPTER_DATADIR_REQUIRED', 'createNodeAdapter requires { dataDir }.');

  const adapter = {
    capabilities: {
      runtime,
      git: 'host',
      process: 'full',
      persistence: 'disk',
      preview: { enabled: true, kind: 'script' },
      commitPrefix
    },
    files: createNodeFilesPort({ root }),
    git: createNodeGitPort({ root }),
    preview: createNodePreviewPort({ root }),
    process: createNodeProcessPort({ root }),
    store: createNodeStorePort({ dataDir })
  };

  return assertAdapter(adapter, { label: 'node' });
}
