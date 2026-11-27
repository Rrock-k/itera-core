'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  nowIso,
  randomHex,
  randomId,
  safeEqual,
  sha256,
  stableStringify,
} = require('../../packages/core/src/index.js');
const {
  ensureDir,
  readJson,
  safeFileName,
  writeJsonAtomic,
  writeTextAtomic,
} = require('../../packages/adapter-node/src/index.js');

class HttpError extends Error {
  constructor(status, message, details = undefined, code = 'ERROR') {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
    this.code = code;
  }
}

function randomDigits(length = 6) { return crypto.randomInt(0, 10 ** length).toString().padStart(length, '0'); }

// A runner process loads these files once, at startup. The repo is bind-mounted
// into the container, so the files on disk can move forward while a live runner
// keeps serving the code it loaded — that is how a runner ends up missing a
// route the Gate already calls. The runner reports the hash of what it loaded,
// the Gate hashes what is on disk now, and a mismatch means the process is
// stale. Both sides read this one list so they cannot disagree.
// terminal-job-worker.js is deliberately absent: it is spawned fresh per job,
// so it is never stale.
const RUNNER_CODE_FILES = [
  'project-runner.js',
  'terminal-job-store.js',
  'snapshot.js',
  'security.js',
  'glob.js',
  'websocket-proxy.js',
  'util.js',
];

function runnerCodeHash() {
  const hash = crypto.createHash('sha256');
  for (const name of RUNNER_CODE_FILES) {
    hash.update(name);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(__dirname, name)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

module.exports = { HttpError, RUNNER_CODE_FILES, ensureDir, nowIso, randomDigits, randomHex, randomId, readJson, runnerCodeHash, safeEqual, safeFileName, sha256, stableStringify, writeJsonAtomic, writeTextAtomic };
