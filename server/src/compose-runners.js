'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { HttpError, writeTextAtomic } = require('./util');

const SERVICE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

function runnerServiceName(workspace = {}) {
  const workspaceId = String(workspace.id || workspace.workspaceId || '').trim();
  const name = String(workspace?.runner?.container?.name || (workspaceId ? `itera-project-${workspaceId}` : '')).trim();
  if (!SERVICE_NAME_PATTERN.test(name)) {
    throw new HttpError(500, `Invalid runner service name: ${name || '(missing)'}.`, undefined, 'RUNNER_COMPOSE_SERVICE_INVALID');
  }
  return name;
}

function composeRelativePath(value = '.') {
  const raw = String(value || '.').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!raw || raw === '.') return '.';
  if (raw.includes('\0') || raw.split('/').includes('..')) {
    throw new HttpError(500, `Invalid runner workspaceRoot for compose: ${value}`, undefined, 'RUNNER_COMPOSE_PATH_INVALID');
  }
  return raw;
}

function runnerProjectVolume(workspace = {}) {
  const root = String(
    workspace?.runner?.container?.workspaceRoot ||
    workspace.root ||
    workspace.rootRelative ||
    '.'
  ).trim();
  if (path.isAbsolute(root)) return JSON.stringify(`${path.resolve(root)}:/project`);

  const relative = composeRelativePath(root);
  return relative === '.' ? '.:/project' : `./${relative}:/project`;
}

function runnerServiceBlock(workspace = {}) {
  const workspaceId = String(workspace.id || workspace.workspaceId || '').trim();
  if (!workspaceId) throw new HttpError(500, 'Workspace id is required for runner compose service.', undefined, 'WORKSPACE_REQUIRED');

  const serviceName = runnerServiceName(workspace);
  const runnerPort = Number(workspace?.runner?.http?.port || 17374);
  const port = Number.isInteger(runnerPort) && runnerPort > 0 && runnerPort <= 65535 ? runnerPort : 17374;
  const projectVolume = runnerProjectVolume(workspace);

  return [
    `  ${serviceName}:`,
    '    profiles: ["runners"]',
    '    build:',
    '      context: ./server',
    `    container_name: ${serviceName}`,
    '    init: true',
    '    restart: unless-stopped',
    '    command: ["node", "/runner-server/src/project-runner.js"]',
    '    expose:',
    `      - "${port}"`,
    '    environment:',
    '      HOST: "0.0.0.0"',
    `      ITERA_RUNNER_PORT: "${port}"`,
    `      ITERA_WORKSPACE_ID: "${workspaceId}"`,
    '      ITERA_PROJECT_ROOT: "/project"',
    '      ITERA_DATA_DIR: "/data"',
    '      pnpm_config_store_dir: "/data/pnpm-store"',
    '      ITERA_GIT_TOKEN: "${ITERA_GIT_TOKEN:-}"',
    '    volumes:',
    '      - ./server:/runner-server:ro',
    '      - ./packages:/packages:ro',
    '      - ./node_modules:/node_modules:ro',
    `      - ${projectVolume}`,
    `      - ./data/runners/${workspaceId}/node_modules:/project/node_modules`,
    `      - ./data/runners/${workspaceId}:/data`,
    '    security_opt:',
    '      - no-new-privileges:true',
    '    healthcheck:',
    `      test: ["CMD-SHELL", "node -e \\"fetch('http://127.0.0.1:${port}/api/runner/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))\\""]`,
    '      interval: 10s',
    '      timeout: 3s',
    '      retries: 5',
    '      start_period: 5s',
  ].join('\n');
}

function findServiceBlock(content, serviceName) {
  const header = new RegExp(`^  ${serviceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\n`, 'm');
  const match = header.exec(content);
  if (!match) return null;

  const start = match.index;
  const rest = content.slice(start + match[0].length);
  const next = /\n  [A-Za-z0-9][A-Za-z0-9_.-]*:\n/.exec(rest);
  const end = next ? start + match[0].length + next.index + 1 : content.length;
  return { start, end };
}

function upsertRunnerService(content, workspace = {}) {
  const services = /^services:\s*$/m.exec(content);
  if (!services) {
    throw new HttpError(500, 'docker-compose.yml must contain a top-level services: block.', undefined, 'RUNNER_COMPOSE_SERVICES_MISSING');
  }

  const servicesStart = services.index + services[0].length;
  const tail = content.slice(servicesStart);
  const nextTopLevel = /^[A-Za-z0-9][A-Za-z0-9_.-]*:\s*$/m.exec(tail);
  const servicesEnd = nextTopLevel ? servicesStart + nextTopLevel.index : content.length;

  const serviceName = runnerServiceName(workspace);
  const block = runnerServiceBlock(workspace);
  const existing = findServiceBlock(content.slice(0, servicesEnd), serviceName);

  if (existing) {
    const next = `${content.slice(0, existing.start)}${block}\n${content.slice(existing.end).replace(/^\n+/, '\n')}`;
    return { content: next.endsWith('\n') ? next : `${next}\n`, changed: next !== content, serviceName, action: 'updated' };
  }

  const before = content.slice(0, servicesEnd).replace(/\n+$/, '');
  const after = content.slice(servicesEnd).replace(/^\n+/, '');
  const next = `${before}\n\n${block}\n${after ? `\n${after}` : ''}`;
  return { content: next.endsWith('\n') ? next : `${next}\n`, changed: true, serviceName, action: 'added' };
}

async function ensureRunnerServiceForWorkspace({ composePath, workspace } = {}) {
  if (!composePath) throw new HttpError(500, 'composePath is required.', undefined, 'RUNNER_COMPOSE_PATH_REQUIRED');
  const absolutePath = path.resolve(composePath);
  const before = await fs.readFile(absolutePath, 'utf8');
  const result = upsertRunnerService(before, workspace);
  const workspaceId = String(workspace?.id || workspace?.workspaceId || '').trim();
  const nodeModulesPath = path.join(path.dirname(absolutePath), 'data', 'runners', workspaceId, 'node_modules');
  await fs.mkdir(nodeModulesPath, { recursive: true });
  if (result.changed) await writeTextAtomic(absolutePath, result.content, 0o644);
  return { ok: true, composePath: absolutePath, serviceName: result.serviceName, action: result.action, changed: result.changed };
}


module.exports = {
  ensureRunnerServiceForWorkspace,
  runnerProjectVolume,
  runnerServiceBlock,
  runnerServiceName,
  upsertRunnerService,
};
