'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MESSAGE_PATTERN = /^ITERA_(?:NEXT|WEBCONTAINER)_[A-Z0-9_]+$/;
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const IGNORED_SOURCE_DIRS = new Set(['.git', '.itera', 'node_modules', 'vendor', 'dist', 'build', 'coverage']);

const MESSAGE_ROLES = [
  {
    id: 'method-send',
    coverageKey: 'methodSendSources',
    contractKey: 'methods',
    extractor: extractMessageSends,
    undeclaredCode: 'UNDECLARED_MESSAGE_SEND',
    missingCode: 'MISSING_MESSAGE_SEND'
  },
  {
    id: 'method-receive',
    coverageKey: 'methodReceiveSources',
    contractKey: 'methods',
    extractor: extractMessageReceives,
    undeclaredCode: 'UNDECLARED_MESSAGE_RECEIVE',
    missingCode: 'MISSING_MESSAGE_RECEIVE'
  },
  {
    id: 'event-send',
    coverageKey: 'eventSendSources',
    contractKey: 'events',
    extractor: extractMessageSends,
    undeclaredCode: 'UNDECLARED_MESSAGE_SEND',
    missingCode: 'MISSING_MESSAGE_SEND'
  },
  {
    id: 'event-receive',
    coverageKey: 'eventReceiveSources',
    contractKey: 'events',
    extractor: extractMessageReceives,
    undeclaredCode: 'UNDECLARED_MESSAGE_RECEIVE',
    missingCode: 'MISSING_MESSAGE_RECEIVE'
  }
];

const MESSAGE_LITERAL_ROLES = [
  { coverageKey: 'methodLiteralSources', contractKey: 'methods', kind: 'method-literal' },
  { coverageKey: 'eventLiteralSources', contractKey: 'events', kind: 'event-literal' }
];

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === '') return [];
  return [value];
}

function unique(values) {
  return [...new Set(asArray(values).map((value) => String(value || '').trim()).filter(Boolean))].sort();
}

function projectPath(rootDir, absolutePath) {
  return path.relative(rootDir, absolutePath).split(path.sep).join('/');
}

function sourceFiles(rootDir, entries = []) {
  const files = [];

  function visit(absolutePath) {
    if (!fs.existsSync(absolutePath)) return;
    const stat = fs.statSync(absolutePath);
    if (stat.isFile()) {
      if (SOURCE_EXTENSIONS.has(path.extname(absolutePath))) files.push(absolutePath);
      return;
    }
    if (!stat.isDirectory()) return;

    for (const entry of fs.readdirSync(absolutePath, { withFileTypes: true })) {
      if (entry.isDirectory() && IGNORED_SOURCE_DIRS.has(entry.name)) continue;
      visit(path.join(absolutePath, entry.name));
    }
  }

  for (const entry of unique(entries)) visit(path.resolve(rootDir, entry));
  return unique(files.map((file) => projectPath(rootDir, file)));
}

function readSource(rootDir, relativePath) {
  try {
    return fs.readFileSync(path.resolve(rootDir, relativePath), 'utf8');
  } catch {
    return '';
  }
}

function extractMessages(source) {
  return unique([...String(source || '').matchAll(/['"](ITERA_(?:NEXT|WEBCONTAINER)_[A-Z0-9_]+)['"]/g)].map((match) => match[1]));
}

function extractMessageSends(source) {
  const text = String(source || '');
  return unique([
    ...[...text.matchAll(/\bmessage\s*\(\s*['"](ITERA_(?:NEXT|WEBCONTAINER)_[A-Z0-9_]+)['"]/g)].map((match) => match[1]),
    ...[...text.matchAll(/\btype\s*:\s*['"](ITERA_(?:NEXT|WEBCONTAINER)_[A-Z0-9_]+)['"]/g)].map((match) => match[1])
  ]);
}

function extractMessageReceives(source) {
  return unique([
    ...String(source || '').matchAll(/(?:\bmessage\s*\.\s*)?\btype\s*(?:===|!==)\s*['"](ITERA_(?:NEXT|WEBCONTAINER)_[A-Z0-9_]+)['"]/g)
  ].map((match) => match[1]));
}

function extractRoutes(source) {
  return unique([...String(source || '').matchAll(/['"`]((?:\/api\/)[A-Za-z0-9_./:-]+)/g)].map((match) => match[1]));
}

function extractLocalStateKeys(source) {
  return unique([...String(source || '').matchAll(/const\s+[A-Z0-9_]*KEY\s*=\s*['"]([^'"]+)['"]/g)].map((match) => match[1]));
}

function valuesFromSources(rootDir, entries, extractor) {
  return unique(sourceFiles(rootDir, entries).flatMap((file) => extractor(readSource(rootDir, file))));
}

function compareSets({ boundaryId, kind, expected, actual, missingCode, staleCode }) {
  const expectedSet = new Set(unique(expected));
  const actualSet = new Set(unique(actual));
  const violations = [];

  for (const value of actualSet) {
    if (!expectedSet.has(value)) violations.push({ code: missingCode, boundaryId, kind, value });
  }
  for (const value of expectedSet) {
    if (!actualSet.has(value)) violations.push({ code: staleCode, boundaryId, kind, value });
  }

  return violations;
}

function routeExistsInOwner(rootDir, ownerSources, route) {
  const normalized = String(route || '').split('?')[0].replace(/\/+$/, '');
  if (!normalized) return false;
  return sourceFiles(rootDir, ownerSources).some((file) => {
    const source = readSource(rootDir, file).replace(/\\/g, '');
    return source.includes(normalized) || source.includes(`${normalized}/`);
  });
}

function contractNames(boundary, contractKey, messagesOnly = false) {
  const names = unique(Object.keys(boundary?.[contractKey] || {}));
  return messagesOnly ? names.filter((name) => MESSAGE_PATTERN.test(name)) : names;
}

function declaredMessages(boundaries) {
  return unique(asArray(boundaries).flatMap((boundary) => [
    ...contractNames(boundary, 'methods', true),
    ...contractNames(boundary, 'events', true)
  ]));
}

function expectedRoutes(boundary) {
  const explicit = unique(boundary.coverage?.routes);
  if (explicit.length) return explicit;
  return unique(Object.keys(boundary.methods || {}).filter((name) => name.startsWith('/api/')));
}

function sourceValueReader(rootDir) {
  const sourceCache = new Map();
  const valueCache = new Map();

  function source(relativePath) {
    if (!sourceCache.has(relativePath)) sourceCache.set(relativePath, readSource(rootDir, relativePath));
    return sourceCache.get(relativePath);
  }

  function values(relativePath, extractor) {
    const key = `${extractor.name}:${relativePath}`;
    if (!valueCache.has(key)) valueCache.set(key, new Set(extractor(source(relativePath))));
    return valueCache.get(key);
  }

  return { source, values };
}

function directionalMessageViolations(boundaries, rootDir, reader) {
  const claims = new Map();
  const literalAllowances = new Map();
  const violations = [];

  for (const boundary of boundaries) {
    const boundaryId = String(boundary.id || '').trim();
    const coverage = boundary.coverage || {};

    for (const role of MESSAGE_ROLES) {
      const names = contractNames(boundary, role.contractKey, true);
      const channel = role.id.endsWith('send') ? 'send' : 'receive';
      for (const source of unique(coverage[role.coverageKey])) {
        const key = `${channel}:${source}`;
        if (!claims.has(key)) {
          claims.set(key, {
            channel,
            extractor: role.extractor,
            source,
            expected: new Set(),
            owners: new Map()
          });
        }
        const claim = claims.get(key);
        const ownerKey = `${boundaryId}:${role.id}`;
        if (!claim.owners.has(ownerKey)) {
          claim.owners.set(ownerKey, { boundaryId, role, names: new Set() });
        }
        const owned = claim.owners.get(ownerKey).names;
        for (const name of names) {
          claim.expected.add(name);
          owned.add(name);
        }
      }
    }

    for (const literalRole of MESSAGE_LITERAL_ROLES) {
      const names = contractNames(boundary, literalRole.contractKey, true);
      for (const source of unique(coverage[literalRole.coverageKey])) {
        if (!literalAllowances.has(source)) literalAllowances.set(source, new Set());
        const allowed = literalAllowances.get(source);
        for (const name of names) allowed.add(name);
      }
    }
  }

  for (const claim of claims.values()) {
    const actual = reader.values(claim.source, claim.extractor);
    const boundaryIds = unique([...claim.owners.values()].map((owner) => owner.boundaryId));
    const allowedLiteral = literalAllowances.get(claim.source) || new Set();
    const undeclaredCode = claim.channel === 'send'
      ? 'UNDECLARED_MESSAGE_SEND'
      : 'UNDECLARED_MESSAGE_RECEIVE';

    for (const name of actual) {
      if (claim.expected.has(name) || allowedLiteral.has(name)) continue;
      violations.push({
        code: undeclaredCode,
        boundaryId: boundaryIds.join(','),
        kind: `message-${claim.channel}`,
        value: name,
        source: claim.source
      });
    }

    for (const owner of claim.owners.values()) {
      for (const name of owner.names) {
        if (actual.has(name)) continue;
        violations.push({
          code: owner.role.missingCode,
          boundaryId: owner.boundaryId,
          kind: owner.role.id,
          value: name,
          source: claim.source
        });
      }
    }
  }

  return violations;
}

function literalMessageViolations(boundaries, reader) {
  const violations = [];

  for (const boundary of boundaries) {
    const boundaryId = String(boundary.id || '').trim();
    const coverage = boundary.coverage || {};

    for (const role of MESSAGE_LITERAL_ROLES) {
      const names = contractNames(boundary, role.contractKey, true);
      for (const source of unique(coverage[role.coverageKey])) {
        const text = reader.source(source);
        for (const name of names) {
          if (text.includes(name)) continue;
          violations.push({
            code: 'MESSAGE_LITERAL_MISSING',
            boundaryId,
            kind: role.kind,
            value: name,
            source
          });
        }
      }
    }
  }

  return violations;
}

function boundaryMessageSummary(boundary, reader) {
  const coverage = boundary.coverage || {};
  const hasCoverage = [
    ...MESSAGE_ROLES.map((role) => unique(coverage[role.coverageKey]).length),
    ...MESSAGE_LITERAL_ROLES.map((role) => unique(coverage[role.coverageKey]).length)
  ].some(Boolean);
  if (!hasCoverage) return null;

  function coveredNames(contractKey) {
    const names = contractNames(boundary, contractKey, true);
    const directionalRoles = MESSAGE_ROLES.filter((role) => role.contractKey === contractKey);
    const literalRoles = MESSAGE_LITERAL_ROLES.filter((role) => role.contractKey === contractKey);

    const actual = names.filter((name) => {
      const requirements = [];

      for (const role of directionalRoles) {
        if (!MESSAGE_PATTERN.test(name)) continue;
        for (const source of unique(coverage[role.coverageKey])) {
          requirements.push(reader.values(source, role.extractor).has(name));
        }
      }

      for (const role of literalRoles) {
        for (const source of unique(coverage[role.coverageKey])) {
          requirements.push(reader.source(source).includes(name));
        }
      }

      return requirements.length > 0 && requirements.every(Boolean);
    });

    return { expected: names.length, actual: actual.length };
  }

  const methods = coveredNames('methods');
  const events = coveredNames('events');
  return {
    expected: methods.expected + events.expected,
    actual: methods.actual + events.actual,
    methods,
    events
  };
}

function scanArchitectureCompleteness(boundaries = [], options = {}) {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const actualBoundaries = asArray(boundaries);
  const violations = [];
  const reports = [];
  const reader = sourceValueReader(rootDir);

  for (const boundary of actualBoundaries) {
    const boundaryId = String(boundary.id || '').trim();
    const evidence = unique(boundary.evidence);
    const coverage = boundary.coverage || {};
    const report = {
      id: boundaryId,
      status: 'complete',
      evidence: { declared: evidence.length, missing: [] },
      messages: boundaryMessageSummary(boundary, reader),
      routes: null,
      localState: null
    };

    if (!evidence.length) {
      violations.push({ code: 'BOUNDARY_EVIDENCE_REQUIRED', boundaryId, kind: 'evidence' });
    }
    for (const evidencePath of evidence) {
      const absolutePath = path.resolve(rootDir, evidencePath);
      if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
        report.evidence.missing.push(evidencePath);
        violations.push({ code: 'BOUNDARY_EVIDENCE_MISSING', boundaryId, kind: 'evidence', value: evidencePath });
      }
    }

    const routeSources = unique(coverage.routeSources);
    const routes = expectedRoutes(boundary);
    if (routeSources.length || routes.length) {
      const actualRoutes = valuesFromSources(rootDir, routeSources, extractRoutes);
      report.routes = { expected: routes.length, actual: actualRoutes.length };
      violations.push(...compareSets({
        boundaryId,
        kind: 'route',
        expected: routes,
        actual: actualRoutes,
        missingCode: 'UNDECLARED_ROUTE',
        staleCode: 'STALE_ROUTE'
      }));

      const ownerSources = unique(coverage.routeOwnerSources);
      if (!ownerSources.length) {
        violations.push({ code: 'ROUTE_OWNER_REQUIRED', boundaryId, kind: 'route-owner' });
      } else {
        for (const route of routes) {
          if (!routeExistsInOwner(rootDir, ownerSources, route)) {
            violations.push({ code: 'ROUTE_OWNER_MISSING', boundaryId, kind: 'route-owner', value: route });
          }
        }
      }
    }

    const localStateSources = unique(coverage.localStateSources);
    const localStateKeys = unique(coverage.localStateKeys);
    if (localStateSources.length || localStateKeys.length) {
      const actualKeys = valuesFromSources(rootDir, localStateSources, extractLocalStateKeys);
      report.localState = { expected: localStateKeys.length, actual: actualKeys.length };
      violations.push(...compareSets({
        boundaryId,
        kind: 'local-state',
        expected: localStateKeys,
        actual: actualKeys,
        missingCode: 'UNDECLARED_LOCAL_STATE',
        staleCode: 'STALE_LOCAL_STATE'
      }));
    }

    reports.push(report);
  }

  violations.push(...directionalMessageViolations(actualBoundaries, rootDir, reader));
  violations.push(...literalMessageViolations(actualBoundaries, reader));

  for (const report of reports) {
    if (violations.some((item) => String(item.boundaryId || '').split(',').includes(report.id))) {
      report.status = 'incomplete';
    }
  }

  const completeBoundaries = reports.filter((item) => item.status === 'complete').length;
  return {
    ok: violations.length === 0,
    summary: {
      totalBoundaries: reports.length,
      completeBoundaries,
      incompleteBoundaries: reports.length - completeBoundaries,
      violations: violations.length
    },
    boundaries: reports,
    violations
  };
}

function attachCompletenessStatus(model, report) {
  const byId = new Map((report.boundaries || []).map((item) => [item.id, item]));
  const coverageFor = (id) => byId.get(id) || null;
  return {
    ...model,
    edges: (model.edges || []).map((edge) => ({ ...edge, coverage: coverageFor(edge.id) })),
    contracts: (model.contracts || []).map((contract) => ({ ...contract, coverage: coverageFor(contract.id) })),
    completeness: report
  };
}

function printCompletenessReport(report) {
  const summary = report.summary || {};
  console.log('Boundary architecture completeness');
  console.log(`- boundaries: ${Number(summary.completeBoundaries || 0)}/${Number(summary.totalBoundaries || 0)} complete`);
  console.log(`- violations: ${Number(summary.violations || 0)}`);
  for (const violation of (report.violations || []).slice(0, 50)) {
    console.log(`- ${violation.code}: ${violation.boundaryId || 'architecture'}${violation.value ? ` · ${violation.value}` : ''}${violation.source ? ` · ${violation.source}` : ''}`);
  }
}

module.exports = {
  attachCompletenessStatus,
  declaredMessages,
  extractLocalStateKeys,
  extractMessageReceives,
  extractMessageSends,
  extractMessages,
  extractRoutes,
  printCompletenessReport,
  scanArchitectureCompleteness,
  sourceFiles
};
