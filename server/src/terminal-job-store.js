'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { HttpError } = require('./util');
const { normalizeRelativePath } = require('./security');

const TERMINAL_JOB_STATES = new Set(['queued', 'running', 'completed', 'failed', 'lost']);
const TERMINAL_JOB_SPAWN_GRACE_MS = 5000;

function cleanExecutionId(value = '') {
  const executionId = String(value || '').trim();
  if (!/^[A-Za-z0-9._:-]{1,180}$/.test(executionId)) {
    throw new HttpError(400, 'executionId must contain only letters, numbers, dot, underscore, colon, or dash.', undefined, 'RUNNER_EXECUTION_ID_INVALID');
  }
  return executionId;
}

function cleanTerminalCommand(value = '') {
  const command = String(value || '').trim();
  if (!command) {
    throw new HttpError(400, 'Terminal job command is required.', undefined, 'RUNNER_TERMINAL_COMMAND_REQUIRED');
  }
  if (!/^[A-Za-z0-9_./:@+-]+$/.test(command)) {
    throw new HttpError(
      400,
      'Terminal command must be one executable token. Put arguments in args; for shell syntax use command "/bin/sh" with args ["-lc", "..."].',
      { command: command.slice(0, 240) },
      'RUNNER_TERMINAL_COMMAND_INVALID'
    );
  }
  return command;
}

function cleanTerminalRequest(request = {}, projectRoot = '') {
  const requestId = cleanExecutionId(request.requestId || request.commandId || request.id || request.executionId);
  const executionId = request.executionId
    ? cleanExecutionId(request.executionId)
    : `terminal-${crypto.createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`;
  const command = cleanTerminalCommand(request.command);

  const args = Array.isArray(request.args) ? request.args.map((value) => String(value)) : [];
  const cwdRelative = String(request.cwd || '').trim();
  const normalizedCwd = cwdRelative ? normalizeRelativePath(cwdRelative) : '';
  const cwd = normalizedCwd ? path.resolve(projectRoot, normalizedCwd) : path.resolve(projectRoot);
  const relation = path.relative(path.resolve(projectRoot), cwd);
  if (relation.startsWith('..') || path.isAbsolute(relation)) {
    throw new HttpError(403, 'Terminal job cwd escapes the project root.', undefined, 'RUNNER_TERMINAL_CWD_OUTSIDE_ROOT');
  }

  return {
    requestId,
    executionId,
    command,
    args,
    cwd,
    cwdRelative: normalizedCwd || null,
    timeoutMs: Math.max(100, Math.min(Number(request.timeoutMs || 120000) || 120000, 10 * 60 * 1000)),
    stdin: request.stdin === undefined || request.stdin === null ? null : String(request.stdin)
  };
}

function requestHash(request = {}) {
  return crypto.createHash('sha256').update(JSON.stringify({
    command: request.command,
    args: request.args,
    cwd: request.cwd,
    timeoutMs: request.timeoutMs,
    stdin: request.stdin
  })).digest('hex');
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJsonAtomic(filePath, value) {
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(temporaryPath, filePath);
}

async function writeJsonExclusive(filePath, value) {
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx'
  });
}

function processAlive(pid) {
  const numericPid = Number(pid || 0);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
  try {
    process.kill(numericPid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function publicJob(job = {}) {
  return {
    schema: 'itera.terminal-job.v1',
    requestId: job.requestId || null,
    executionId: job.executionId || null,
    state: TERMINAL_JOB_STATES.has(job.state) ? job.state : 'lost',
    command: job.command || null,
    args: Array.isArray(job.args) ? job.args : [],
    cwd: job.cwdRelative || null,
    timeoutMs: Number(job.timeoutMs || 0) || null,
    workerPid: Number(job.workerPid || 0) || null,
    childPid: Number(job.childPid || 0) || null,
    createdAt: job.createdAt || null,
    queuedAt: job.queuedAt || null,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    durationMs: Number(job.durationMs || 0) || null,
    result: job.result || null,
    output: job.output || { stdout: 'stdout.log', stderr: 'stderr.log' },
    updatedAt: job.updatedAt || null
  };
}

function createTerminalJobStore(options = {}) {
  const dataDir = path.resolve(options.dataDir || '/data');
  const projectRoot = path.resolve(options.projectRoot || '/project');
  const workerPath = path.resolve(options.workerPath || path.join(__dirname, 'terminal-job-worker.js'));
  const jobsDir = path.join(dataDir, 'terminal-jobs');

  function pathsFor(executionId) {
    const id = cleanExecutionId(executionId);
    const directory = path.join(jobsDir, id);
    return {
      directory,
      job: path.join(directory, 'job.json'),
      exit: path.join(directory, 'exit.json'),
      stdout: path.join(directory, 'stdout.log'),
      stderr: path.join(directory, 'stderr.log')
    };
  }

  async function current(executionId, options = {}) {
    const paths = pathsFor(executionId);
    const terminal = await readJson(paths.exit);
    let job = terminal || await readJson(paths.job);
    if (!job) {
      throw new HttpError(404, 'Terminal execution was not found.', { executionId }, 'RUNNER_TERMINAL_EXECUTION_NOT_FOUND');
    }

    if (options.detectLost !== false && ['queued', 'running'].includes(job.state)) {
      const workerAlive = processAlive(job.workerPid);
      const queuedAgeMs = Math.max(0, Date.now() - Number(job.queuedAtMs || job.createdAtMs || 0));
      const spawnHandoffPending = job.state === 'queued' && queuedAgeMs < TERMINAL_JOB_SPAWN_GRACE_MS;
      if (!workerAlive && !spawnHandoffPending) {
        const nowMs = Date.now();
        job = {
          ...job,
          state: 'lost',
          result: {
            code: -1,
            signal: null,
            timedOut: false,
            error: {
              name: 'Error',
              message: 'Runner lost the terminal worker before a durable result was written.',
              code: 'RUNNER_TERMINAL_EXECUTION_LOST'
            }
          },
          finishedAt: new Date(nowMs).toISOString(),
          finishedAtMs: nowMs,
          durationMs: Math.max(0, nowMs - Number(job.startedAtMs || job.queuedAtMs || nowMs)),
          updatedAt: new Date(nowMs).toISOString(),
          updatedAtMs: nowMs
        };
        await writeJsonAtomic(paths.exit, job);
        await writeJsonAtomic(paths.job, job);
      }
    }

    return job;
  }

  async function start(rawRequest = {}) {
    await fs.mkdir(jobsDir, { recursive: true });
    const request = cleanTerminalRequest(rawRequest, projectRoot);
    const paths = pathsFor(request.executionId);
    await fs.mkdir(paths.directory, { recursive: true });

    const hash = requestHash(request);
    const existing = await readJson(paths.exit) || await readJson(paths.job);
    if (existing) {
      if (existing.requestHash !== hash) {
        throw new HttpError(
          409,
          'executionId already belongs to a different terminal request.',
          { executionId: request.executionId },
          'RUNNER_TERMINAL_EXECUTION_CONFLICT'
        );
      }
      return { created: false, reused: true, job: publicJob(await current(request.executionId)) };
    }

    const nowMs = Date.now();
    let job = {
      schema: 'itera.terminal-job.v1',
      ...request,
      requestHash: hash,
      state: 'queued',
      workerPid: null,
      childPid: null,
      result: null,
      output: { stdout: 'stdout.log', stderr: 'stderr.log' },
      createdAt: new Date(nowMs).toISOString(),
      createdAtMs: nowMs,
      queuedAt: new Date(nowMs).toISOString(),
      queuedAtMs: nowMs,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      updatedAt: new Date(nowMs).toISOString(),
      updatedAtMs: nowMs
    };
    try {
      await writeJsonExclusive(paths.job, job);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const claimed = await readJson(paths.exit) || await readJson(paths.job);
      if (!claimed) throw error;
      if (claimed.requestHash !== hash) {
        throw new HttpError(
          409,
          'executionId already belongs to a different terminal request.',
          { executionId: request.executionId },
          'RUNNER_TERMINAL_EXECUTION_CONFLICT'
        );
      }
      return { created: false, reused: true, job: publicJob(await current(request.executionId)) };
    }

    let worker;
    try {
      await Promise.all([
        fs.writeFile(paths.stdout, '', { flag: 'a' }),
        fs.writeFile(paths.stderr, '', { flag: 'a' })
      ]);
      worker = spawn(process.execPath, [workerPath, paths.job], {
        cwd: projectRoot,
        detached: true,
        stdio: 'ignore',
        env: process.env
      });
      worker.unref();
      const latest = await readJson(paths.exit) || await readJson(paths.job) || job;
      job = {
        ...latest,
        workerPid: latest.workerPid || worker.pid || null,
        updatedAt: new Date().toISOString(),
        updatedAtMs: Date.now()
      };
      await writeJsonAtomic(paths.job, job);
    } catch (error) {
      const failedAtMs = Date.now();
      job = {
        ...job,
        state: 'failed',
        result: {
          code: -1,
          signal: null,
          timedOut: false,
          error: {
            name: error.name || 'Error',
            message: error.message || String(error),
            code: error.code || null
          }
        },
        finishedAt: new Date(failedAtMs).toISOString(),
        finishedAtMs: failedAtMs,
        durationMs: Math.max(0, failedAtMs - nowMs),
        updatedAt: new Date(failedAtMs).toISOString(),
        updatedAtMs: failedAtMs
      };
      await writeJsonAtomic(paths.exit, job);
      await writeJsonAtomic(paths.job, job);
    }

    return { created: true, reused: false, job: publicJob(job) };
  }

  async function list(options = {}) {
    let entries = [];
    try {
      entries = await fs.readdir(jobsDir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const states = new Set(
      (Array.isArray(options.states) ? options.states : [])
        .map((state) => String(state || '').trim())
        .filter(Boolean)
    );
    const jobs = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const job = publicJob(await current(entry.name));
        if (!states.size || states.has(job.state)) jobs.push(job);
      } catch (error) {
        if (error.code !== 'RUNNER_TERMINAL_EXECUTION_NOT_FOUND') throw error;
      }
    }
    return jobs.sort((left, right) => String(left.createdAt || '').localeCompare(String(right.createdAt || '')));
  }

  async function active() {
    return list({ states: ['queued', 'running'] });
  }

  async function status(executionId) {
    return publicJob(await current(executionId));
  }

  async function output(executionId, rawStream) {
    const stream = String(rawStream || '').trim().toLowerCase();
    if (!['stdout', 'stderr'].includes(stream)) {
      throw new HttpError(
        400,
        'Terminal output stream must be stdout or stderr.',
        { stream: rawStream || null },
        'RUNNER_TERMINAL_OUTPUT_STREAM_INVALID'
      );
    }
    const paths = pathsFor(executionId);
    const job = await current(executionId);
    if (!['completed', 'failed', 'lost'].includes(job.state)) {
      throw new HttpError(
        409,
        'Terminal execution is not finished yet.',
        { executionId: job.executionId, state: job.state },
        'RUNNER_TERMINAL_EXECUTION_PENDING'
      );
    }
    const filePath = paths[stream];
    await fs.writeFile(filePath, '', { flag: 'a' });
    const stat = await fs.stat(filePath);
    return {
      executionId: job.executionId,
      stream,
      filePath,
      bytes: stat.size
    };
  }

  return { start, status, output, list, active };
}

module.exports = {
  TERMINAL_JOB_STATES,
  cleanExecutionId,
  cleanTerminalCommand,
  createTerminalJobStore
};
