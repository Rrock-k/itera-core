import fs from 'node:fs/promises';
import path from 'node:path';
import { ReadableStream, WritableStream } from 'node:stream/web';

export function nodeBackedWebFs(root) {
  function resolve(webPath) {
    const raw = String(webPath || '/').replace(/\\/g, '/');
    if (!raw.startsWith('/')) throw new Error(`expected absolute web path: ${webPath}`);
    const relative = path.posix.normalize(raw).replace(/^\/+/, '');
    const absolute = path.resolve(root, ...relative.split('/').filter(Boolean));
    const rootResolved = path.resolve(root);
    if (absolute !== rootResolved && !absolute.startsWith(`${rootResolved}${path.sep}`)) {
      throw new Error(`path escapes fake web root: ${webPath}`);
    }
    return absolute;
  }

  return {
    async stat(webPath) {
      return fs.lstat(resolve(webPath));
    },
    async readFile(webPath, encoding) {
      const buffer = await fs.readFile(resolve(webPath));
      return encoding ? buffer.toString(encoding) : new Uint8Array(buffer);
    },
    async writeFile(webPath, data) {
      await fs.writeFile(resolve(webPath), data);
    },
    async mkdir(webPath, opts) {
      await fs.mkdir(resolve(webPath), opts);
    },
    async rm(webPath, opts) {
      await fs.rm(resolve(webPath), opts);
    },
    async readdir(webPath, opts) {
      return fs.readdir(resolve(webPath), opts);
    },
    async rename(oldPath, newPath) {
      await fs.rename(resolve(oldPath), resolve(newPath));
    }
  };
}

export function streamFromChunks(chunks = []) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  });
}

export function writableSink(onWrite = () => {}) {
  return new WritableStream({
    write(chunk) {
      onWrite(chunk);
    }
  });
}

export function mockContainer({ fs: webFs = null, spawn = null } = {}) {
  const listeners = new Map();
  return {
    fs: webFs,
    on(event, callback) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(callback);
      return () => listeners.get(event)?.delete(callback);
    },
    emit(event, ...args) {
      for (const callback of listeners.get(event) || []) callback(...args);
    },
    async spawn(command, args = [], opts = {}) {
      if (spawn) return spawn(command, args, opts);
      return {
        output: streamFromChunks([`${command} ${args.join(' ')}\n`]),
        input: writableSink(),
        exit: Promise.resolve(0),
        kill() {}
      };
    }
  };
}
