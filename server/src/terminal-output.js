'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_USER_MESSAGE_FILES = 8;
const MAX_USER_MESSAGE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_USER_MESSAGE_TOTAL_BYTES = 4 * 1024 * 1024;

function safePart(value = '', fallback = 'terminal') {
  return String(value || fallback)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || fallback;
}

function pathIsInside(rootPath, targetPath) {
  const root = path.resolve(rootPath);
  const target = path.resolve(targetPath);
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function binaryAttachmentDirectory(dataDir, kind = 'user') {
  return path.resolve(dataDir, 'attachments', kind);
}

function binaryAttachmentRelativePath(kind, fileName) {
  return path.posix.join('attachments', kind, fileName);
}

function userAttachmentDirectory(dataDir) {
  return binaryAttachmentDirectory(dataDir, 'user');
}

function userAttachmentRelativePath(fileName) {
  return binaryAttachmentRelativePath('user', fileName);
}

function contextAttachmentDirectory(dataDir) {
  return binaryAttachmentDirectory(dataDir, 'context');
}

function taskAttachmentDirectory(dataDir) {
  return binaryAttachmentDirectory(dataDir, 'task');
}

function taskAttachmentRelativePath(fileName) {
  return binaryAttachmentRelativePath('task', fileName);
}

function artifactAttachmentDirectory(dataDir) {
  return binaryAttachmentDirectory(dataDir, 'artifact');
}

function artifactAttachmentRelativePath(fileName) {
  return binaryAttachmentRelativePath('artifact', fileName);
}

function threadAttachmentDirectory(dataDir) {
  return binaryAttachmentDirectory(dataDir, 'thread');
}

function threadAttachmentRelativePath(fileName) {
  return binaryAttachmentRelativePath('thread', fileName);
}

function safeUserFileName(value = '', fallback = 'attachment.bin') {
  const base = path.basename(String(value || fallback).replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f]+/g, '')
    .trim();
  return (base || fallback).slice(0, 180);
}

function userAttachmentInput(spec = {}, index = 0) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    const error = new Error(`User attachment ${index + 1} is invalid.`);
    error.code = 'DELIVERY_USER_FILE_INVALID';
    error.status = 400;
    throw error;
  }

  const encoded = String(spec.contentBase64 || '').replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '');
  if (!encoded) {
    const error = new Error(`User attachment ${index + 1} has no base64 content.`);
    error.code = 'DELIVERY_USER_FILE_CONTENT_REQUIRED';
    error.status = 400;
    throw error;
  }

  const buffer = Buffer.from(encoded, 'base64');
  const normalizedInput = encoded.replace(/=+$/, '');
  const normalizedOutput = buffer.toString('base64').replace(/=+$/, '');
  if (!buffer.length || normalizedInput !== normalizedOutput) {
    const error = new Error(`User attachment ${index + 1} has invalid base64 content.`);
    error.code = 'DELIVERY_USER_FILE_BASE64_INVALID';
    error.status = 400;
    throw error;
  }
  if (buffer.length > MAX_USER_MESSAGE_FILE_BYTES) {
    const error = new Error(`User attachment ${index + 1} exceeds ${MAX_USER_MESSAGE_FILE_BYTES} bytes.`);
    error.code = 'DELIVERY_USER_FILE_TOO_LARGE';
    error.status = 413;
    throw error;
  }

  return {
    fileName: safeUserFileName(spec.fileName || spec.name, `attachment-${index + 1}.bin`),
    mimeType: String(spec.mimeType || spec.type || 'application/octet-stream').trim().slice(0, 160) || 'application/octet-stream',
    buffer
  };
}

function binaryAttachmentInputs(files = [], subject = 'User message') {
  const specs = Array.isArray(files) ? files : [];
  if (specs.length > MAX_USER_MESSAGE_FILES) {
    const error = new Error(`${subject} supports at most ${MAX_USER_MESSAGE_FILES} attachments.`);
    error.code = 'DELIVERY_USER_FILES_TOO_MANY';
    error.status = 413;
    throw error;
  }
  if (!specs.length) return [];

  const inputs = specs.map(userAttachmentInput);
  const totalBytes = inputs.reduce((sum, item) => sum + item.buffer.length, 0);
  if (totalBytes > MAX_USER_MESSAGE_TOTAL_BYTES) {
    const error = new Error(`${subject} attachments exceed ${MAX_USER_MESSAGE_TOTAL_BYTES} bytes in total.`);
    error.code = 'DELIVERY_USER_FILES_TOO_LARGE';
    error.status = 413;
    throw error;
  }
  return inputs;
}

async function saveBinaryAttachments(dataDir, ownerId, files = [], kind = 'user', subject = 'User message') {
  const inputs = binaryAttachmentInputs(files, subject);
  if (!inputs.length) return [];

  const directory = binaryAttachmentDirectory(dataDir, kind);
  await fs.mkdir(directory, { recursive: true });
  const written = [];
  const batchId = `${safePart(ownerId, kind)}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;

  try {
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index];
      const storedName = `${batchId}-${index + 1}-${safePart(input.fileName, `attachment-${index + 1}`)}`;
      const absolutePath = path.join(directory, storedName);
      await fs.writeFile(absolutePath, input.buffer);
      written.push(absolutePath);
    }
  } catch (error) {
    await Promise.all(written.map((filePath) => fs.rm(filePath, { force: true }).catch(() => {})));
    throw error;
  }

  return inputs.map((input, index) => ({
    fileName: input.fileName,
    mimeType: input.mimeType,
    encoding: 'server-file',
    serverFile: binaryAttachmentRelativePath(kind, path.basename(written[index])),
    size: input.buffer.length,
    originalBytes: input.buffer.length
  }));
}

function saveUserMessageAttachments(dataDir, messageId, files = []) {
  return saveBinaryAttachments(dataDir, messageId, files, 'user', 'User message');
}

function saveContextAttachments(dataDir, requestId, files = []) {
  return saveBinaryAttachments(dataDir, requestId, files, 'context', 'Context request');
}

function saveTaskAttachments(dataDir, taskId, files = []) {
  return saveBinaryAttachments(dataDir, taskId, files, 'task', 'Task');
}

function saveArtifactAttachments(dataDir, artifactId, files = []) {
  return saveBinaryAttachments(dataDir, artifactId, files, 'artifact', 'Artifact');
}

function saveThreadAttachments(dataDir, messageId, files = []) {
  return saveBinaryAttachments(dataDir, messageId, files, 'thread', 'Thread message');
}

async function deleteBinaryAttachments(dataDir, files = [], kind = 'task') {
  const root = binaryAttachmentDirectory(dataDir, kind);
  const prefix = `attachments/${kind}/`;
  const targets = (Array.isArray(files) ? files : [])
    .filter((file) => file?.encoding === 'server-file')
    .map((file) => String(file.serverFile || '').replace(/\\/g, '/').replace(/^\/+/, ''))
    .filter((relativePath) => relativePath.startsWith(prefix))
    .map((relativePath) => path.resolve(dataDir, relativePath))
    .filter((absolutePath) => pathIsInside(root, absolutePath));
  await Promise.all(targets.map((filePath) => fs.rm(filePath, { force: true }).catch(() => {})));
}

function deleteTaskAttachments(dataDir, files = []) {
  return deleteBinaryAttachments(dataDir, files, 'task');
}

function deleteArtifactAttachments(dataDir, files = []) {
  return deleteBinaryAttachments(dataDir, files, 'artifact');
}

function deleteThreadAttachments(dataDir, files = []) {
  return deleteBinaryAttachments(dataDir, files, 'thread');
}

async function hydrateServerFileAttachment(dataDir, spec = {}) {
  if (spec.encoding !== 'server-file') return spec;

  const relativePath = String(spec.serverFile || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const userFile = relativePath.startsWith('attachments/user/');
  const contextFile = relativePath.startsWith('attachments/context/');
  const taskFile = relativePath.startsWith('attachments/task/');
  const artifactFile = relativePath.startsWith('attachments/artifact/');
  const threadFile = relativePath.startsWith('attachments/thread/');
  if (!userFile && !contextFile && !taskFile && !artifactFile && !threadFile) {
    const error = new Error('Unsupported server attachment path.');
    error.code = 'DELIVERY_SERVER_FILE_INVALID';
    error.status = 500;
    throw error;
  }

  const root = contextFile
      ? contextAttachmentDirectory(dataDir)
      : taskFile
        ? taskAttachmentDirectory(dataDir)
        : artifactFile
          ? artifactAttachmentDirectory(dataDir)
          : threadFile
            ? threadAttachmentDirectory(dataDir)
            : userAttachmentDirectory(dataDir);
  const absolutePath = path.resolve(dataDir, relativePath);
  if (!pathIsInside(root, absolutePath)) {
    const error = new Error('Server attachment escaped its attachment directory.');
    error.code = 'DELIVERY_SERVER_FILE_OUTSIDE_ROOT';
    error.status = 500;
    throw error;
  }

  const stat = await fs.stat(absolutePath);
  if (stat.size > MAX_USER_MESSAGE_FILE_BYTES) {
    const error = new Error('Stored binary attachment exceeds the delivery limit.');
    error.code = 'DELIVERY_USER_FILE_TOO_LARGE';
    error.status = 413;
    throw error;
  }
  const content = await fs.readFile(absolutePath);
  return {
    ...spec,
    encoding: 'base64',
    contentBase64: content.toString('base64'),
    size: content.length,
    originalBytes: stat.size,
    serverFile: undefined
  };
}

async function hydrateDeliveryFiles(dataDir, files = []) {
  return Promise.all((Array.isArray(files) ? files : []).map((file) => {
    return hydrateServerFileAttachment(dataDir, file);
  }));
}

module.exports = {
  MAX_USER_MESSAGE_FILES,
  MAX_USER_MESSAGE_FILE_BYTES,
  MAX_USER_MESSAGE_TOTAL_BYTES,
  artifactAttachmentDirectory,
  contextAttachmentDirectory,
  deleteArtifactAttachments,
  deleteTaskAttachments,
  deleteThreadAttachments,
  hydrateDeliveryFiles,
  hydrateServerFileAttachment,
  saveArtifactAttachments,
  saveContextAttachments,
  saveTaskAttachments,
  saveThreadAttachments,
  saveUserMessageAttachments,
  taskAttachmentDirectory,
  threadAttachmentDirectory,
  userAttachmentDirectory
};
