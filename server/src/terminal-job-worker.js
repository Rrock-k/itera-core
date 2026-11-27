'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const OUTPUT_PREVIEW_CHARS = 1600;
const OUTPUT_PREVIEW_HEAD_CHARS = Math.ceil(OUTPUT_PREVIEW_CHARS * 0.7);
const OUTPUT_PREVIEW_TAIL_CHARS = OUTPUT_PREVIEW_CHARS - OUTPUT_PREVIEW_HEAD_CHARS;

function createOutputSummary() {
  let chars = 0;
  let bytes = 0;
  let head = '';
  let tail = '';

  return {
    append(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8');
      const text = buffer.toString('utf8');
      chars += text.length;
      bytes += buffer.length;

      const headRemaining = Math.max(0, OUTPUT_PREVIEW_HEAD_CHARS - head.length);
      if (headRemaining) head += text.slice(0, headRemaining);
      const remainder = text.slice(headRemaining);
      if (remainder && OUTPUT_PREVIEW_TAIL_CHARS) {
        tail = `${tail}${remainder}`.slice(-OUTPUT_PREVIEW_TAIL_CHARS);
      }
    },
    result(prefix) {
      const retainedChars = head.length + tail.length;
      const truncated = chars > retainedChars;
      const omittedChars = Math.max(0, chars - retainedChars);
      const preview = truncated
        ? [head, `[... ${omittedChars} chars omitted; full output is stored in canonical runner logs ...]`, tail]
            .filter(Boolean)
            .join('\n')
        : `${head}${tail}`;
      return {
        [`${prefix}Preview`]: preview,
        [`${prefix}Chars`]: chars,
        [`${prefix}Bytes`]: bytes,
        [`${prefix}Truncated`]: truncated
      };
    }
  };
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function writeJsonAtomic(filePath, value) {
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(temporaryPath, filePath);
}

function finishStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.closed) {
      resolve();
      return;
    }
    stream.end(resolve);
  });
}

async function run(jobPath) {
  const absoluteJobPath = path.resolve(String(jobPath || ''));
  const jobDir = path.dirname(absoluteJobPath);
  let job = await readJson(absoluteJobPath);
  if (!job.executionId || !job.command) throw new Error('Terminal job metadata is incomplete.');

  const stdoutPath = path.join(jobDir, 'stdout.log');
  const stderrPath = path.join(jobDir, 'stderr.log');
  const exitPath = path.join(jobDir, 'exit.json');
  const stdout = fsSync.createWriteStream(stdoutPath, { flags: 'a' });
  const stderr = fsSync.createWriteStream(stderrPath, { flags: 'a' });
  const stdoutSummary = createOutputSummary();
  const stderrSummary = createOutputSummary();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  job = {
    ...job,
    state: 'running',
    workerPid: process.pid,
    startedAt,
    startedAtMs,
    updatedAt: startedAt,
    updatedAtMs: startedAtMs,
    output: { stdout: 'stdout.log', stderr: 'stderr.log' }
  };
  await writeJsonAtomic(absoluteJobPath, job);

  let child = null;
  let timer = null;
  let settled = false;
  let timedOut = false;

  const terminateChildProcessGroup = (signal) => {
    const processGroupId = child?.pid;
    if (!processGroupId) return;
    try {
      process.kill(-processGroupId, signal);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      // A non-POSIX runner cannot address a process group. It still needs to
      // stop the direct child rather than leave the timeout as a no-op.
      child?.kill(signal);
    }
  };

  const finalize = async ({ code = -1, signal = null, error = null } = {}) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    await Promise.all([finishStream(stdout), finishStream(stderr)]);

    const finishedAtMs = Date.now();
    const failed = Boolean(error) || timedOut || Number(code) !== 0;
    const result = {
      code: timedOut ? -1 : Number(code ?? -1),
      signal: signal || null,
      timedOut,
      error: error ? {
        name: error.name || 'Error',
        message: error.message || String(error),
        code: error.code || null
      } : null,
      ...stdoutSummary.result('stdout'),
      ...stderrSummary.result('stderr')
    };
    const finalJob = {
      ...job,
      state: failed ? 'failed' : 'completed',
      workerPid: process.pid,
      childPid: child?.pid || job.childPid || null,
      result,
      finishedAt: new Date(finishedAtMs).toISOString(),
      finishedAtMs,
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      updatedAt: new Date(finishedAtMs).toISOString(),
      updatedAtMs: finishedAtMs
    };
    await writeJsonAtomic(exitPath, finalJob);
    await writeJsonAtomic(absoluteJobPath, finalJob);
  };

  try {
    child = spawn(job.command, Array.isArray(job.args) ? job.args : [], {
      cwd: job.cwd,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Timeout must cover grandchildren such as npm -> vite too. Otherwise
      // they retain the pipes and keep this durable terminal job running.
      detached: true
    });
    const completion = new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });

    child.stdout?.on('data', (chunk) => {
      stdoutSummary.append(chunk);
      stdout.write(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderrSummary.append(chunk);
      stderr.write(chunk);
    });
    child.stdin?.on('error', () => {});

    job = {
      ...job,
      childPid: child.pid || null,
      updatedAt: new Date().toISOString(),
      updatedAtMs: Date.now()
    };
    await writeJsonAtomic(absoluteJobPath, job);

    if (job.stdin !== undefined && job.stdin !== null) child.stdin?.write(String(job.stdin));
    child.stdin?.end();

    const timeoutMs = Math.max(100, Number(job.timeoutMs || 120000) || 120000);
    timer = setTimeout(() => {
      timedOut = true;
      terminateChildProcessGroup('SIGKILL');
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    await finalize(await completion);
  } catch (error) {
    await finalize({ error });
  }
}

run(process.argv[2]).catch(async (error) => {
  try {
    const jobPath = path.resolve(String(process.argv[2] || ''));
    const job = await readJson(jobPath).catch(() => ({}));
    const nowMs = Date.now();
    const failed = {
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
        },
        stdoutPreview: '',
        stderrPreview: '',
        stdoutChars: 0,
        stderrChars: 0,
        stdoutBytes: 0,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false
      },
      finishedAt: new Date(nowMs).toISOString(),
      finishedAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
      updatedAtMs: nowMs
    };
    await writeJsonAtomic(path.join(path.dirname(jobPath), 'exit.json'), failed);
    await writeJsonAtomic(jobPath, failed);
  } catch {}
  process.exitCode = 1;
});
