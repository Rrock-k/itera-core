'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  listProjectSkills,
  projectSkillMentionIds,
  resolveProjectSkillContext
} = require('../src/project-skills');

function skillSource(id, description = '', body = `# ${id}\n`) {
  const descriptionLine = description ? `\ndescription: ${description}` : '';
  return `---\nname: ${id}${descriptionLine}\n---\n\n${body}`;
}

function projectSkillFixture(initialFiles = {}) {
  const filesByPath = new Map(Object.entries(initialFiles));
  const workspace = { id: 'demo-workspace', workspaceId: 'demo-workspace' };
  const files = {
    async list() {
      const entries = [...filesByPath.keys()]
        .sort()
        .map((filePath) => ({ path: filePath, type: 'file' }));
      return {
        text: entries.map((entry) => entry.path).join('\n'),
        entries,
        empty: entries.length === 0,
        unavailable: false,
        truncated: false,
        depth: 3
      };
    },
    async read(filePath) {
      if (!filesByPath.has(filePath)) {
        return { path: filePath, exists: false, content: '', hash: null, bytes: 0, mode: null };
      }
      const content = filesByPath.get(filePath);
      return {
        path: filePath,
        exists: true,
        content,
        hash: null,
        bytes: Buffer.byteLength(content, 'utf8'),
        mode: 0o644
      };
    }
  };
  return { workspace, files, filesByPath };
}

test('discovers canonical project skills from skills/*/SKILL.md in stable order', async () => {
  const { workspace, files } = projectSkillFixture({
    'skills/zeta-skill/SKILL.md': skillSource('zeta-skill', 'Last skill'),
    'skills/alpha-skill/SKILL.md': skillSource('alpha-skill', 'First skill'),
    'skills/.hidden-skill/SKILL.md': skillSource('.hidden-skill', 'Hidden')
  });

  assert.deepEqual(await listProjectSkills(workspace, { files }), [
    { id: 'alpha-skill', description: 'First skill' },
    { id: 'zeta-skill', description: 'Last skill' }
  ]);
});

test('returns an empty catalog when the project has no skills', async () => {
  const { workspace, files } = projectSkillFixture();
  assert.deepEqual(await listProjectSkills(workspace, { files }), []);
});

test('detects only standalone project skill tags in stable first-seen order', () => {
  assert.deepEqual(projectSkillMentionIds([
    'Use /alpha-skill, then /beta-skill.',
    'Repeat /alpha-skill and ignore /api/v2 plus https://example.test/path.',
    'Parenthesized (/gamma-skill) is explicit.'
  ]), ['alpha-skill', 'beta-skill', 'gamma-skill']);
});

test('resolves exact skill bodies without frontmatter and rejects unknown tags', async () => {
  const { workspace, files } = projectSkillFixture({
    'skills/alpha-skill/SKILL.md': skillSource(
      'alpha-skill',
      'Alpha instructions',
      '# Alpha\n\nApply the alpha contract.\n'
    ),
    'skills/beta-skill/SKILL.md': skillSource(
      'beta-skill',
      'Beta instructions',
      '# Beta\n\nApply the beta contract.\n'
    )
  });

  const context = await resolveProjectSkillContext(workspace, [
    'Run /beta-skill and /alpha-skill. Repeat /beta-skill.'
  ], { files });

  assert.deepEqual(context.ids, ['beta-skill', 'alpha-skill']);
  assert.match(context.text, /^ITERA_PROJECT_SKILLS_V1/m);
  assert.match(context.text, /skill: \/beta-skill/);
  assert.match(context.text, /Apply the beta contract\./);
  assert.match(context.text, /skill: \/alpha-skill/);
  assert.match(context.text, /Apply the alpha contract\./);
  assert.doesNotMatch(context.text, /^---$/m);
  assert.match(context.text, /END_ITERA_PROJECT_SKILLS$/);

  await assert.rejects(
    () => resolveProjectSkillContext(workspace, ['Use /missing-skill.'], { files }),
    (error) => {
      assert.equal(error.status, 422);
      assert.equal(error.code, 'PROJECT_SKILL_NOT_FOUND');
      assert.equal(error.details.skillId, 'missing-skill');
      assert.deepEqual(error.details.availableSkillIds, ['alpha-skill', 'beta-skill']);
      return true;
    }
  );
});

test('rejects a project skill whose declared name differs from its directory', async () => {
  const { workspace, files } = projectSkillFixture({
    'skills/actual-name/SKILL.md': skillSource('other-name', 'Wrong name')
  });

  await assert.rejects(
    () => listProjectSkills(workspace, { files }),
    (error) => {
      assert.equal(error.status, 422);
      assert.equal(error.code, 'PROJECT_SKILL_NAME_MISMATCH');
      return true;
    }
  );
});

test('rejects a project skill without a description', async () => {
  const { workspace, files } = projectSkillFixture({
    'skills/missing-description/SKILL.md': skillSource('missing-description')
  });

  await assert.rejects(
    () => listProjectSkills(workspace, { files }),
    (error) => {
      assert.equal(error.status, 422);
      assert.equal(error.code, 'PROJECT_SKILL_DESCRIPTION_REQUIRED');
      return true;
    }
  );
});

test('rejects a project skill without YAML frontmatter', async () => {
  const { workspace, files } = projectSkillFixture({
    'skills/plain-markdown/SKILL.md': '# Plain markdown\n'
  });

  await assert.rejects(
    () => listProjectSkills(workspace, { files }),
    (error) => {
      assert.equal(error.status, 422);
      assert.equal(error.code, 'PROJECT_SKILL_FRONTMATTER_REQUIRED');
      return true;
    }
  );
});
