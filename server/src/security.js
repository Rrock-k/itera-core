'use strict';

const {
  assertNoSymlinkTraversal: adapterAssertNoSymlinkTraversal,
  normalizeRelativePath: adapterNormalizeRelativePath,
} = require('../../packages/adapter-node/src/index.js');
const { HttpError } = require('./util');

function toHttpError(error) {
  if (error instanceof HttpError) return error;
  if (error && (error.isPortError || error.status)) {
    return new HttpError(
      Number(error.status) || 500,
      error.message || String(error.code || 'Path error.'),
      error.details,
      error.code
    );
  }
  return error;
}

function normalizeRelativePath(input) {
  try {
    return adapterNormalizeRelativePath(input);
  } catch (error) {
    throw toHttpError(error);
  }
}

async function assertNoSymlinkTraversal(root, absolutePath) {
  try {
    await adapterAssertNoSymlinkTraversal(root, absolutePath);
  } catch (error) {
    throw toHttpError(error);
  }
}

module.exports = { assertNoSymlinkTraversal, normalizeRelativePath };
