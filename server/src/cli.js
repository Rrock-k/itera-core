'use strict';

const path = require('node:path');
const { ProjectRegistry } = require('./config');
const { WorkspaceRegistry } = require('./workspace-registry');
const { ChangeEngine } = require('./engine');
const { ProjectRunnerClient } = require('./project-runner-client');
const { Store } = require('./store');
const { ChangeValidator } = require('./validator');

const CONFIG_FILE = process.env.ITERA_CONFIG_PATH || process.env.ITERA_PROJECTS_FILE || process.env.CONFIG_FILE || path.resolve(__dirname, '../../config/projects.json');
const WORKSPACES_CONFIG_FILE = process.env.ITERA_WORKSPACES_CONFIG_PATH || process.env.WORKSPACES_CONFIG_FILE || path.resolve(__dirname, '../../config/workspaces.json');
const DATA_DIR = process.env.ITERA_DATA_DIR || process.env.DATA_DIR || path.resolve(__dirname, '../../data');

async function runtime() {
  const registry = await new ProjectRegistry(CONFIG_FILE).load();
  const workspaceRegistry = await new WorkspaceRegistry(WORKSPACES_CONFIG_FILE).load();
  const store = await new Store(DATA_DIR).init();
  const validator = new ChangeValidator();
  const runnerClient = new ProjectRunnerClient();
  const engine = new ChangeEngine({ registry, workspaceRegistry, store, validator, runnerClient });
  return { registry, workspaceRegistry, store, engine };
}

function printHelp() {
  console.log(`itera CLI\n\nCommands:\n  verify\n  changes [status] [workspaceId]\n  backups [projectId] [workspaceId]\n  rollback latest <workspaceId> [projectId] [--force]\n  rollback <changeId> [--force]`);
}

async function main() {
  const [command, ...rawArgs] = process.argv.slice(2);
  const force = rawArgs.includes('--force');
  const args = rawArgs.filter((arg) => arg !== '--force');
  const [first, second, third] = args;

  if (!command || command === 'help') {
    printHelp();
    return;
  }
  const app = await runtime();
  if (command === 'verify') {
    console.log(`Projects config: ${CONFIG_FILE}`);
    for (const project of app.registry.listPublic()) console.log(`✓ ${project.id}${project.type ? ` (${project.type})` : ''}`);
    console.log(`Workspaces config: ${WORKSPACES_CONFIG_FILE}`);
    for (const workspace of app.workspaceRegistry.listPublic()) {
      const runnerName = workspace.runner?.container?.name || '(missing-runner)';
      console.log(`✓ workspace ${workspace.id} -> ${runnerName}`);
    }
    console.log(`Data directory: ${DATA_DIR}`);
    return;
  }
  if (command === 'changes') {
    const records = await app.engine.listChanges({ status: first || undefined, workspaceId: second || undefined, limit: 500 });
    for (const record of records) console.log(`${record.id}\t${record.status}\t${record.workspaceId || '-'}\t${record.projectId}\t${record.summary}`);
    return;
  }
  if (command === 'backups') {
    const backups = await app.engine.listBackups({ projectId: first || undefined, workspaceId: second || undefined, limit: 500 });
    for (const backup of backups) console.log(`${backup.id}\t${backup.workspaceId || '-'}\t${backup.projectId}\t${backup.changeId}\t${backup.createdAt}`);
    return;
  }
  if (command === 'rollback') {
    let changeId = first;
    if (first === 'latest') {
      const workspaceId = second;
      const projectId = third || 'itera';
      if (!workspaceId) throw new Error('Usage: rollback latest <workspaceId> [projectId] [--force]');
      app.workspaceRegistry.get(workspaceId);
      const backups = await app.engine.listBackups({ projectId, workspaceId, limit: 1 });
      if (!backups.length) throw new Error(`No backups found for ${projectId} in workspace ${workspaceId}.`);
      changeId = backups[0].changeId;
    }
    if (!changeId) throw new Error('A change id is required.');
    const record = await app.engine.rollback(changeId, { force });
    console.log(`Rolled back ${record.id} (${record.projectId}).`);
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
