'use strict';

const { HttpError, sha256 } = require('./util');

const PROJECT_SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PROJECT_SKILL_CONTEXT_MARKER = 'ITERA_PROJECT_SKILLS_V1';
const PROJECT_SKILL_CONTEXT_END_MARKER = 'END_ITERA_PROJECT_SKILLS';
const PROJECT_SKILL_TREE_LIMIT = 500;

function projectSkillPath(skillId = '') {
  const id = String(skillId || '').trim();
  if (!PROJECT_SKILL_ID_PATTERN.test(id)) {
    throw new HttpError(
      422,
      `Invalid project skill id: ${id || '(missing)'}`,
      { skillId: id || null },
      'PROJECT_SKILL_ID_INVALID'
    );
  }
  return `skills/${id}/SKILL.md`;
}

function projectSkillFrontmatter(source = '', filePath = '') {
  const text = String(source || '');
  const match = /^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/.exec(text);
  if (!match) {
    throw new HttpError(
      422,
      `Project skill has no YAML frontmatter: ${filePath}`,
      { filePath },
      'PROJECT_SKILL_FRONTMATTER_REQUIRED'
    );
  }

  const fields = {};
  for (const line of match[1].split('\n')) {
    const field = /^([a-zA-Z][a-zA-Z0-9_-]*):\s*(.*?)\s*$/.exec(line);
    if (!field) continue;
    let value = field[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[field[1]] = value.trim();
  }
  return fields;
}

function projectSkillBody(source = '') {
  return String(source || '')
    .replace(/^---\s*\n[\s\S]*?\n---(?:\s*\n|$)/, '')
    .trim();
}

function projectSkillMentionIds(values = []) {
  const result = [];
  const seen = new Set();
  const pattern = /(^|[\s([{"'])\/([a-z0-9][a-z0-9-]{0,63})(?=$|[\s)\]}",.!?;:])/gim;
  for (const value of Array.isArray(values) ? values : [values]) {
    const text = String(value || '');
    let match;
    while ((match = pattern.exec(text))) {
      const id = String(match[2] || '').toLowerCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

function projectSkillContextText(skills = []) {
  const items = Array.isArray(skills) ? skills : [];
  if (!items.length) return '';
  return [
    PROJECT_SKILL_CONTEXT_MARKER,
    'Явно подключённые project skills. Применяй эти инструкции только к текущей доставке:',
    ...items.flatMap((skill) => [
      '',
      `skill: /${skill.id}`,
      `description: ${skill.description}`,
      skill.body
    ]),
    '',
    PROJECT_SKILL_CONTEXT_END_MARKER
  ].join('\n');
}

function projectSkillRecord(skillId = '', source = '', file = {}) {
  const id = String(skillId || '').trim();
  const filePath = projectSkillPath(id);
  const content = String(source || '');
  const frontmatter = projectSkillFrontmatter(content, filePath);
  const declaredName = String(frontmatter.name || '').trim();
  const description = String(frontmatter.description || '').trim();

  if (declaredName !== id) {
    throw new HttpError(
      422,
      `Project skill name must match its directory: ${id}`,
      { directory: id, declaredName: declaredName || null },
      'PROJECT_SKILL_NAME_MISMATCH'
    );
  }
  if (!description) {
    throw new HttpError(
      422,
      `Project skill description is required: ${id}`,
      { skillId: id },
      'PROJECT_SKILL_DESCRIPTION_REQUIRED'
    );
  }

  return {
    id,
    description,
    body: projectSkillBody(content),
    content,
    filePath,
    hash: file.hash || sha256(content),
    bytes: Number(file.bytes || Buffer.byteLength(content, 'utf8')) || 0
  };
}

function requireProjectSkillFiles(workspace = {}, files = null) {
  const workspaceId = String(workspace.id || workspace.workspaceId || '').trim();
  if (!workspaceId) {
    throw new HttpError(
      500,
      'Project skills require a resolved workspace.',
      undefined,
      'PROJECT_SKILL_WORKSPACE_INVALID'
    );
  }
  if (!files || typeof files.list !== 'function' || typeof files.read !== 'function') {
    throw new HttpError(
      500,
      'Project skills require a workspace FilesPort.',
      { workspaceId },
      'PROJECT_SKILL_FILES_PORT_MISSING'
    );
  }
  return workspaceId;
}

async function readProjectSkills(workspace = {}, { files = null } = {}) {
  const workspaceId = requireProjectSkillFiles(workspace, files);
  const tree = await files.list({ depth: 3, maxLines: PROJECT_SKILL_TREE_LIMIT });
  if (tree?.unavailable === true) {
    throw new HttpError(
      502,
      `Project skills are unavailable for workspace ${workspaceId}.`,
      { workspaceId },
      'PROJECT_SKILL_TREE_UNAVAILABLE'
    );
  }

  const skillIds = new Set();
  for (const entry of Array.isArray(tree?.entries) ? tree.entries : []) {
    if (String(entry?.type || '') !== 'file') continue;
    const match = /^skills\/([a-z0-9][a-z0-9-]{0,63})\/SKILL\.md$/.exec(String(entry.path || ''));
    if (match) skillIds.add(match[1]);
  }

  const skills = [];
  for (const id of [...skillIds].sort((left, right) => left.localeCompare(right))) {
    const filePath = projectSkillPath(id);
    const file = await files.read(filePath);
    if (file?.exists !== true) continue;
    skills.push(projectSkillRecord(id, file.content, file));
  }
  return skills;
}

async function listProjectSkills(workspace = {}, options = {}) {
  return (await readProjectSkills(workspace, options)).map(({ id, description }) => ({ id, description }));
}

async function resolveProjectSkillContext(workspace = {}, values = [], options = {}) {
  const mentionIds = projectSkillMentionIds(values);
  if (!mentionIds.length) return { ids: [], text: '', items: [] };

  const skills = await readProjectSkills(workspace, options);
  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const unknownIds = mentionIds.filter((id) => !byId.has(id));
  if (unknownIds.length) {
    throw new HttpError(
      422,
      `Unknown project skill: /${unknownIds[0]}`,
      { skillId: unknownIds[0], availableSkillIds: skills.map((skill) => skill.id) },
      'PROJECT_SKILL_NOT_FOUND'
    );
  }

  const items = mentionIds.map((id) => byId.get(id)).filter(Boolean);
  return {
    ids: items.map((skill) => skill.id),
    text: projectSkillContextText(items),
    items
  };
}

module.exports = {
  PROJECT_SKILL_CONTEXT_END_MARKER,
  PROJECT_SKILL_CONTEXT_MARKER,
  PROJECT_SKILL_ID_PATTERN,
  listProjectSkills,
  projectSkillBody,
  projectSkillContextText,
  projectSkillFrontmatter,
  projectSkillMentionIds,
  projectSkillPath,
  projectSkillRecord,
  readProjectSkills,
  resolveProjectSkillContext
};
