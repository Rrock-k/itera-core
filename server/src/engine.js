'use strict';

const {
  ChangeEngine: CoreChangeEngine,
  failingChecksSummary,
  stripWorkspaceRootPrefix,
} = require('../../packages/core/src/index.js');
const { createWorkspaceRuntimeAdapter } = require('./runner-adapter');
const { regenerateBoundaryArchitectureForRecord } = require('./boundary-architecture-hook');

class ChangeEngine extends CoreChangeEngine {
  constructor(options = {}) {
    const store = options.store || options.runtime?.store || null;
    const runnerClient = options.runnerClient || null;
    super({
      ...options,
      store,
      runtimeForProject: options.runtimeForProject || ((project) => createWorkspaceRuntimeAdapter({ workspace: project, store, runnerClient })),
    });
  }

  publicRecord(record, options = {}) {
    const result = super.publicRecord(record, options);
    if (record?.boundaryArchitecture) result.boundaryArchitecture = record.boundaryArchitecture;
    return result;
  }

  async apply(id, confirmed) {
    const record = await super.apply(id, confirmed);

    if (record?._alreadyApplied === true) return record;

    const project = this.projectForRecord(record);
    const runtime = await this.runtimeFor(project);

    const boundaryArchitecture = await regenerateBoundaryArchitectureForRecord(record, { runtime }).catch((error) => ({
      ok: false,
      skipped: false,
      reason: 'boundary-architecture-hook-exception',
      error: error.message,
      generatedAt: new Date().toISOString()
    }));

    if (boundaryArchitecture.skipped === true) return record;

    record.boundaryArchitecture = boundaryArchitecture;
    record.updatedAt = new Date().toISOString();

    if (runtime?.store && typeof runtime.store.saveChange === 'function') {
      await runtime.store.saveChange(record).catch(() => {});
    }

    return record;
  }
}

module.exports = { ChangeEngine, failingChecksSummary, stripWorkspaceRootPrefix };