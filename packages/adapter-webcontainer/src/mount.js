function normalizeMountPath(value) {
  const raw = String(value || '').replace(/\\/g, '/');
  if (!raw || raw.startsWith('/')) {
    throw new TypeError(`WebContainer mount path must be relative: ${value}`);
  }

  const parts = raw.split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..')) {
    throw new TypeError(`WebContainer mount path is unsafe: ${value}`);
  }

  return parts;
}

export function webContainerMountFile(contents = '') {
  return { file: { contents: String(contents ?? '') } };
}

export function addWebContainerMountFile(root, relativePath, contents = '') {
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    throw new TypeError('addWebContainerMountFile requires a mount root object.');
  }

  const parts = normalizeMountPath(relativePath);
  let node = root;

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const last = index === parts.length - 1;

    if (last) {
      node[part] = webContainerMountFile(contents);
      return root;
    }

    const current = node[part];
    if (!current || typeof current !== 'object' || !current.directory || Array.isArray(current.directory)) {
      node[part] = { directory: {} };
    }
    node = node[part].directory;
  }

  return root;
}

export function createWebContainerMountFromFiles(sources = []) {
  if (!Array.isArray(sources)) {
    throw new TypeError('createWebContainerMountFromFiles requires an array of source files.');
  }

  const mount = {};
  for (const source of sources) {
    if (!source || source.ok === false) continue;
    addWebContainerMountFile(mount, source.path, source.content ?? source.contents ?? source.text ?? '');
  }
  return mount;
}
