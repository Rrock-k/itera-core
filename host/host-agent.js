'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const POLL_MS = 1500;
const WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function runnerServiceForWorkspace(workspaceId = '') {
  const id = String(workspaceId || '').trim();
  if (!WORKSPACE_ID_PATTERN.test(id)) {
    throw new Error(`Invalid workspace id: ${id || '(missing)'}.`);
  }
  return `itera-project-${id}`;
}

function resolveDockerExecutable(env = process.env, exists = fs.existsSync) {
  const explicit = String(env.ITERA_DOCKER_PATH || '').trim();
  if (explicit) return explicit;
  return [
    '/opt/homebrew/bin/docker',
    '/usr/local/bin/docker',
    '/Applications/Docker.app/Contents/Resources/bin/docker'
  ].find((candidate) => {
    try {
      return exists(candidate);
    } catch {
      return false;
    }
  }) || 'docker';
}

function dockerEnvironment(env = process.env, executable = 'docker') {
  const home = String(env.HOME || '').trim();
  const entries = [
    path.isAbsolute(executable) ? path.dirname(executable) : null,
    home ? path.join(home, '.docker', 'bin') : null,
    '/Applications/Docker.app/Contents/Resources/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    ...String(env.PATH || '').split(path.delimiter)
  ].filter(Boolean);
  return { ...env, PATH: [...new Set(entries)].join(path.delimiter) };
}

function executeRunnerEnsure(command = {}, options = {}) {
  if (command.type !== 'runner.ensure') {
    throw new Error(`Unsupported host command: ${command.type || '(missing)'}.`);
  }

  const workspaceId = String(command.workspaceId || '').trim();
  const service = runnerServiceForWorkspace(workspaceId);
  if (String(command.service || '').trim() !== service) {
    throw new Error(`Runner service mismatch: expected ${service}.`);
  }

  const executable = options.dockerExecutable || resolveDockerExecutable(
    options.env || process.env,
    options.exists || fs.existsSync
  );
  const args = [
    'compose',
    '--profile',
    'runners',
    'up',
    '-d',
    '--build',
    '--wait',
    '--wait-timeout',
    '120',
    service
  ];
  const result = (options.spawnSync || spawnSync)(executable, args, {
    cwd: options.repoRoot || path.resolve(__dirname, '..'),
    env: dockerEnvironment(options.env || process.env, executable),
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 2 * 1024 * 1024,
    shell: false
  });

  if (result.error || result.status !== 0) {
    const error = new Error(
      String(result.stderr || result.stdout || result.error?.message || 'docker compose failed').slice(-128 * 1024)
    );
    error.code = result.error?.code || 'HOST_COMPOSE_FAILED';
    throw error;
  }

  return {
    ok: true,
    workspaceId,
    service,
    exitCode: 0,
    stdout: String(result.stdout || '').slice(-128 * 1024),
    stderr: String(result.stderr || '').slice(-128 * 1024)
  };
}

function readGateToken(authFile) {
  const data = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  const token = String(data.token || '').trim();
  if (!token) throw new Error(`Gate auth token is missing in ${authFile}.`);
  return token;
}

async function requestJson(baseUrl, token, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(body || {})
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok !== true) {
    throw new Error(payload?.error?.message || payload?.error || `Gate returned HTTP ${response.status}.`);
  }
  return payload;
}

async function run(options = {}) {
  const repoRoot = options.repoRoot || path.resolve(__dirname, '..');
  const gateUrl = String(
    options.gateUrl || process.env.ITERA_GATE_URL || 'http://127.0.0.1:17373'
  ).replace(/\/+$/, '');
  const authFile = options.authFile ||
    process.env.ITERA_GATE_AUTH_FILE ||
    path.join(repoRoot, 'data', 'auth.json');
  const clientId = String(
    options.clientId || process.env.ITERA_HOST_CLIENT_ID || `${os.hostname()}:${process.pid}`
  ).slice(0, 200);
  const token = readGateToken(authFile);

  console.log(`[itera-host] connected to ${gateUrl} as ${clientId}`);

  while (true) {
    try {
      const claimed = await requestJson(
        gateUrl,
        token,
        '/api/host/commands/claim',
        { clientId }
      );
      if (!claimed.claimed || !claimed.command) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        continue;
      }

      const command = claimed.command;
      try {
        const result = executeRunnerEnsure(command, { repoRoot });
        await requestJson(
          gateUrl,
          token,
          '/api/host/commands/report',
          { commandId: command.id, clientId, ok: true, result }
        );
        console.log(`[itera-host] completed ${command.id}`);
      } catch (error) {
        await requestJson(
          gateUrl,
          token,
          '/api/host/commands/report',
          {
            commandId: command.id,
            clientId,
            ok: false,
            error: {
              code: error.code || 'HOST_COMMAND_FAILED',
              message: error.message || String(error)
            }
          }
        ).catch(() => null);
        console.error(`[itera-host] failed ${command.id}:`, error.message || error);
      }
    } catch (error) {
      console.error('[itera-host] poll failed:', error.message || error);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  dockerEnvironment,
  executeRunnerEnsure,
  readGateToken,
  resolveDockerExecutable,
  runnerServiceForWorkspace,
  run
};
