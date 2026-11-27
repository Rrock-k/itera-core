// @itera/adapter-node — реализация портов @itera/core на node fs/git/child_process.
// Работает внутри per-project раннера (рядом с примонтированным воркспейсом).
//
// Реализует все пять портов и сборку полного RuntimeAdapter (createNodeAdapter).

export { createNodeAdapter } from './adapter.js';
export { createNodeFilesPort } from './files.js';
export { createNodeProcessPort } from './process.js';
export { createNodeGitPort } from './git.js';
export { createNodeStorePort, NodeStore, recordWorkspaceId, workspaceStateKey } from './store.js';
export { createNodePreviewPort } from './preview.js';
export { resolveSafe, resolveInsideRoot, normalizeRelativePath, assertNoSymlinkTraversal } from './paths.js';
export * from './fs-util.js';
