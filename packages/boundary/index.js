'use strict';

function cleanString(value) {
  return String(value || '').trim();
}

function slugify(value) {
  return cleanString(value)
    .toLowerCase()
    .replace(/[/\\]+/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'component';
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === '') return [];
  return [value];
}

function unique(values) {
  return Array.from(new Set(asArray(values).map(cleanString).filter(Boolean)));
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function normalizePlanned(value) {
  if (value === true || value === false) return value;
  if (plainObject(value)) return { ...value };
  return undefined;
}

function normalizeCoverage(value) {
  if (!plainObject(value)) return {};
  return {
    methodSendSources: unique(value.methodSendSources),
    methodReceiveSources: unique(value.methodReceiveSources),
    eventSendSources: unique(value.eventSendSources),
    eventReceiveSources: unique(value.eventReceiveSources),
    methodLiteralSources: unique(value.methodLiteralSources),
    eventLiteralSources: unique(value.eventLiteralSources),
    routeSources: unique(value.routeSources),
    routeOwnerSources: unique(value.routeOwnerSources),
    routes: unique(value.routes),
    localStateSources: unique(value.localStateSources),
    localStateKeys: unique(value.localStateKeys)
  };
}

function normalizeComponent(value) {
  if (typeof value === 'string') {
    const label = cleanString(value);
    return {
      id: slugify(label),
      label,
      kind: 'component',
      description: '',
      does: [],
      not: []
    };
  }

  if (!plainObject(value)) throw new Error('Boundary component must be a string or object.');

  const label = cleanString(value.label || value.name || value.id);
  const id = cleanString(value.id) || slugify(label);
  if (!id || !label) throw new Error('Boundary component needs id or label.');

  return {
    id,
    label,
    kind: cleanString(value.kind || 'component'),
    description: cleanString(value.description || ''),
    does: unique(value.does || value.responsibilities || []),
    not: unique(value.not || value.notResponsibilities || []),
    planned: normalizePlanned(value.planned)
  };
}

function mergeComponent(previous, next) {
  if (!previous) return next;
  if (!next) return previous;

  return {
    id: previous.id || next.id,
    label: previous.label || next.label,
    kind: next.kind && (!previous.kind || previous.kind === 'component' || next.kind.length > previous.kind.length)
      ? next.kind
      : previous.kind || next.kind || 'component',
    description: previous.description || next.description || '',
    does: unique([...(previous.does || []), ...(next.does || [])]),
    not: unique([...(previous.not || []), ...(next.not || [])]),
    planned: next.planned !== undefined ? next.planned : previous.planned
  };
}

function serializeSchema(value, seen = new WeakSet()) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'function') return undefined;
  if (typeof value !== 'object') return value;

  if (seen.has(value)) {
    if (value._def?.typeName) return { kind: 'zod', typeName: value._def.typeName };
    return { kind: 'circular' };
  }

  if (typeof value.safeParse === 'function') {
    return {
      kind: 'zod',
      typeName: value._def?.typeName || value.constructor?.name || 'unknown'
    };
  }

  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => serializeSchema(item, seen)).filter((item) => item !== undefined);
  }

  const output = {};
  for (const [key, child] of Object.entries(value)) {
    const serialized = serializeSchema(child, seen);
    if (serialized !== undefined) output[key] = serialized;
  }
  return output;
}

function normalizeContractMember(name, input = {}) {
  const value = plainObject(input) ? input : {};
  return {
    name,
    label: cleanString(value.label || name),
    group: cleanString(value.group || 'General'),
    subgroup: cleanString(value.subgroup || value.section || ''),
    direction: cleanString(value.direction || 'bidirectional'),
    description: cleanString(value.description || ''),
    input: serializeSchema(value.input),
    output: serializeSchema(value.output),
    payload: serializeSchema(value.payload),
    evidence: asArray(value.evidence).map(cleanString).filter(Boolean),
    planned: normalizePlanned(value.planned)
  };
}

function normalizeContractMap(value = {}) {
  const input = plainObject(value) ? value : {};
  return Object.fromEntries(
    Object.entries(input)
      .filter(([name]) => cleanString(name))
      .map(([name, member]) => [name, normalizeContractMember(name, member)])
  );
}

function normalizeBoundary(input = {}) {
  if (!plainObject(input)) throw new Error('defineBoundary() expects an object.');

  const id = cleanString(input.id);
  if (!id) throw new Error('Boundary id is required.');

  const from = normalizeComponent(input.from);
  const to = normalizeComponent(input.to);

  return {
    id,
    title: cleanString(input.title || input.label || id),
    from,
    to,
    direction: cleanString(input.direction || 'bidirectional'),
    transports: unique(input.transports || input.transport),
    methods: normalizeContractMap(input.methods),
    events: normalizeContractMap(input.events),
    evidence: asArray(input.evidence).map(cleanString).filter(Boolean),
    coverage: normalizeCoverage(input.coverage),
    planned: normalizePlanned(input.planned)
  };
}

function defineBoundary(input = {}) {
  return normalizeBoundary(input);
}

function withoutPlanned(value = {}) {
  if (!plainObject(value)) return value;
  const { planned, ...rest } = value;
  return rest;
}

function mergeDefinition(base, override) {
  const current = plainObject(base) ? base : {};
  if (override === undefined) return { ...current };
  if (override === true || override === false) return { ...current, planned: override };
  if (plainObject(override)) return { ...current, ...override };
  return { ...current };
}

function mergeDefinitionMap(base = {}, overrides = {}) {
  const result = { ...(plainObject(base) ? base : {}) };
  if (!plainObject(overrides)) return result;

  for (const [name, override] of Object.entries(overrides)) {
    result[name] = mergeDefinition(result[name], override);
  }
  return result;
}

function materializeItem(value, mode) {
  if (!plainObject(value)) return value;
  const planned = value.planned;

  if (mode === 'actual') {
    if (planned === true) return null;
    return withoutPlanned(value);
  }

  if (planned === false) return null;
  const base = withoutPlanned(value);
  return plainObject(planned) ? { ...base, ...planned } : base;
}

function materializeComponent(value, mode) {
  const materialized = materializeItem(value, mode);
  return materialized ? normalizeComponent(materialized) : null;
}

function materializeContractMap(value = {}, mode) {
  const result = {};

  for (const [name, member] of Object.entries(plainObject(value) ? value : {})) {
    const materialized = materializeItem(member, mode);
    if (!materialized) continue;
    result[name] = normalizeContractMember(name, materialized);
  }

  return result;
}

function materializeBoundary(boundary, mode) {
  const planned = boundary.planned;
  if (mode === 'actual' && planned === true) return null;
  if (mode === 'planned' && planned === false) return null;

  const overrides = mode === 'planned' && plainObject(planned) ? planned : {};
  const source = {
    ...withoutPlanned(boundary),
    ...overrides
  };

  const from = materializeComponent(mergeDefinition(boundary.from, overrides.from), mode);
  const to = materializeComponent(mergeDefinition(boundary.to, overrides.to), mode);
  if (!from || !to) return null;

  return normalizeBoundary({
    ...source,
    from,
    to,
    methods: materializeContractMap(
      mergeDefinitionMap(boundary.methods, overrides.methods),
      mode
    ),
    events: materializeContractMap(
      mergeDefinitionMap(boundary.events, overrides.events),
      mode
    )
  });
}

function materializeBoundaries(boundaries = [], mode = 'actual') {
  const view = mode === 'planned' ? 'planned' : 'actual';
  return asArray(boundaries)
    .map(normalizeBoundary)
    .map((boundary) => materializeBoundary(boundary, view))
    .filter(Boolean);
}

function addNode(nodes, component) {
  const previous = nodes.get(component.id) || null;
  nodes.set(component.id, mergeComponent(previous, component));
}

function groupBoundaryMembers(boundary) {
  const groups = new Map();

  function ensureGroup(name) {
    const key = cleanString(name || 'General');
    if (!groups.has(key)) groups.set(key, { title: key, methods: [], events: [], subgroups: [] });
    return groups.get(key);
  }

  function ensureSubgroup(group, name) {
    const key = cleanString(name || '');
    if (!key) return null;
    let subgroup = group.subgroups.find((item) => item.title === key);
    if (!subgroup) {
      subgroup = { title: key, methods: [], events: [] };
      group.subgroups.push(subgroup);
    }
    return subgroup;
  }

  function addMember(member, type) {
    const group = ensureGroup(member.group);
    const subgroup = ensureSubgroup(group, member.subgroup);
    const target = subgroup || group;
    target[type].push(member.label || member.name);
  }

  for (const method of Object.values(boundary.methods || {})) addMember(method, 'methods');
  for (const event of Object.values(boundary.events || {})) addMember(event, 'events');

  return Array.from(groups.values());
}

function buildViewModel(boundaries = []) {
  const nodes = new Map();

  boundaries.forEach((boundary) => {
    addNode(nodes, boundary.from);
    addNode(nodes, boundary.to);
  });

  return {
    schema: 'itera.architecture.v1',
    source: '@itera/boundary',
    nodes: Array.from(nodes.values()).map(withoutPlanned),
    edges: boundaries.map((boundary) => ({
      id: boundary.id,
      title: boundary.title,
      from: boundary.from.id,
      to: boundary.to.id,
      direction: boundary.direction,
      transports: boundary.transports,
      methodCount: Object.keys(boundary.methods).length,
      eventCount: Object.keys(boundary.events).length,
      groups: groupBoundaryMembers(boundary),
      evidence: boundary.evidence
    })),
    contracts: boundaries.map((boundary) => ({
      id: boundary.id,
      title: boundary.title,
      from: withoutPlanned(boundary.from),
      to: withoutPlanned(boundary.to),
      direction: boundary.direction,
      transports: boundary.transports,
      methods: Object.values(boundary.methods).map(withoutPlanned),
      events: Object.values(boundary.events).map(withoutPlanned),
      evidence: boundary.evidence
    }))
  };
}

function comparable(value) {
  if (Array.isArray(value)) return value.map(comparable);
  if (!plainObject(value)) return value;

  const result = {};
  for (const key of Object.keys(value).sort()) {
    if (['generatedAt', 'implementation', 'planned', 'views'].includes(key)) continue;
    result[key] = comparable(value[key]);
  }
  return result;
}

function itemDiff(actualItems = [], plannedItems = []) {
  const actual = new Map(actualItems.map((item) => [item.id, item]));
  const planned = new Map(plannedItems.map((item) => [item.id, item]));
  const ids = [...new Set([...actual.keys(), ...planned.keys()])];

  return ids.map((id) => {
    const actualItem = actual.get(id) || null;
    const plannedItem = planned.get(id) || null;
    let status = 'unchanged';

    if (!actualItem && plannedItem) status = 'added';
    else if (actualItem && !plannedItem) status = 'removed';
    else if (JSON.stringify(comparable(actualItem)) !== JSON.stringify(comparable(plannedItem))) status = 'changed';

    return { id, status };
  });
}

function diffSummary(collections = []) {
  const summary = {
    total: 0,
    added: 0,
    removed: 0,
    changed: 0,
    unchanged: 0
  };

  for (const entry of collections.flat()) {
    summary.total += 1;
    summary[entry.status] += 1;
  }

  return summary;
}

function buildArchitectureDiff(actual, planned) {
  const nodes = itemDiff(actual.nodes, planned.nodes);
  const edges = itemDiff(actual.edges, planned.edges);
  const contracts = itemDiff(actual.contracts, planned.contracts);

  return {
    nodes,
    edges,
    contracts,
    summary: diffSummary([nodes, edges, contracts])
  };
}

function buildArchitectureModel(boundaries = [], options = {}) {
  const actual = buildViewModel(materializeBoundaries(boundaries, 'actual'));
  const planned = buildViewModel(materializeBoundaries(boundaries, 'planned'));

  actual.views = {
    planned,
    diff: buildArchitectureDiff(actual, planned)
  };

  const generatedAt = cleanString(options.generatedAt);
  if (generatedAt) actual.generatedAt = generatedAt;

  return actual;
}

module.exports = {
  defineBoundary,
  buildArchitectureDiff,
  buildArchitectureModel,
  materializeBoundaries,
  normalizeBoundary,
  normalizeComponent,
  serializeSchema,
  slugify
};
