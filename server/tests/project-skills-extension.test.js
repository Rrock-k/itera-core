'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const projectSkills = fs.readFileSync(path.join(root, 'server', 'src', 'project-skills.js'), 'utf8');
const background = fs.readFileSync(path.join(root, 'extension-next', 'background.js'), 'utf8');
const sidepanel = fs.readFileSync(path.join(root, 'extension-next', 'sidepanel.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'extension-next', 'sidepanel.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'extension-next', 'sidepanel.css'), 'utf8');
// Task title/notes markup lives in the shared task renderer, not in sidepanel.html.
const tasksUi = fs.readFileSync(path.join(root, 'extension-next', 'tasks-ui.js'), 'utf8');

test('extension-next exposes Gate-owned skills through one slash autocomplete without parallel state', () => {
  assert.match(background, /async function projectSkills\(session = \{\}\)/);
  assert.match(background, /ITERA_NEXT_SKILLS/);
  assert.match(background, /\/api\/v2\/skills/);

  assert.match(html, /data-skill-target="#userMessageInput"/);
  assert.match(html, /data-skill-target="#threadCreateInput"/);
  assert.match(tasksUi, /data-skill-target="#taskTitleInput"/);
  assert.match(tasksUi, /data-skill-target="#taskNotesInput"/);
  assert.match(sidepanel, /data-skill-target="\[name=title\]"/);
  assert.match(sidepanel, /data-skill-target="\[name=userNotes\]"/);
  assert.match(sidepanel, /data-skill-target="\[data-thread-reply-input\]"/);
  assert.match(sidepanel, /data-skill-target="\[data-activity-thread-reply-input\]"/);
  assert.match(sidepanel, /message\('ITERA_NEXT_SKILLS'/);

  assert.match(sidepanel, /function projectSkillQuery\(input = null\)/);
  assert.match(sidepanel, /\(\^\|\\s\)\\\/\(\[a-z0-9-\]\*\)\$/i);
  assert.match(sidepanel, /const token = `\/\$\{id\}\$\{suffix\}`/);
  assert.match(sidepanel, /event\.key === 'ArrowDown' \|\| event\.key === 'ArrowUp'/);
  assert.match(sidepanel, /event\.key === 'Enter' \|\| event\.key === 'Tab'/);
  assert.match(sidepanel, /event\.key === 'Escape'/);
  assert.match(css, /\.project-skill-field\s*\{[^}]*position:\s*relative/s);
  assert.match(css, /\.project-skill-picker\s*\{[^}]*position:\s*absolute/s);
  assert.match(css, /button\[aria-selected="true"\]/);

  assert.doesNotMatch(html, /\/ for skills/);
  const productSurface = `${background}\n${sidepanel}\n${html}\n${tasksUi}`;
  assert.doesNotMatch(productSurface, /skillIds|selectedSkills|SKILLS_KEY|skillsJson/);
  assert.doesNotMatch(productSurface, /skillBody|skillContent|injectSkill|skillPrompt/);
  assert.doesNotMatch(productSurface, /projectSkillMentioned|aria-pressed="\$\{active/);
  assert.doesNotMatch(sidepanel, /const token = `\$\$\{id\}`/);
});

test('extension-next edits AGENTS.md and skills only through the Gate-owned guidance API', () => {
  assert.match(background, /async function projectGuidance\(session = \{\}\)/);
  assert.match(background, /async function mutateProjectGuidance\(session = \{\}, mutation = \{\}\)/);
  assert.match(background, /\/api\/v2\/guidance/);
  assert.match(background, /ITERA_NEXT_GUIDANCE/);
  assert.match(background, /ITERA_NEXT_MUTATE_GUIDANCE/);

  assert.match(html, /id="guidanceForm"/);
  assert.match(html, /id="guidanceFileSelect"/);
  assert.match(html, /id="guidanceSkillIdInput"/);
  assert.match(html, /id="guidanceContentInput"/);
  assert.match(html, /id="guidanceNewSkillButton"/);
  assert.match(html, /id="guidanceDeleteButton"/);
  assert.match(html, />Project guidance</);

  assert.match(sidepanel, /async function refreshProjectGuidance\(\)/);
  assert.match(sidepanel, /async function saveProjectGuidance\(\)/);
  assert.match(sidepanel, /async function deleteProjectGuidanceSkill\(\)/);
  assert.match(sidepanel, /message\('ITERA_NEXT_GUIDANCE'/);
  assert.match(sidepanel, /message\('ITERA_NEXT_MUTATE_GUIDANCE'/);
  assert.match(sidepanel, /baseHash: record\.hash/);
  assert.match(sidepanel, /mutationId: `\$\{Date\.now\(\)\}-sidepanel-project-guidance`/);
  assert.match(sidepanel, /refreshProjectSkills\(\)\.catch\(\(\) => null\)/);
  assert.match(sidepanel, /refreshProjectGuidance\(\)/);
  assert.match(sidepanel, /guidanceDraftDirty/);
  assert.match(sidepanel, /guidanceDraftBaseHash/);

  assert.match(css, /\.project-guidance-form\s*\{/);
  assert.match(css, /\.project-guidance-form textarea\s*\{[^}]*font-family:\s*ui-monospace/s);

  const guidanceSurface = [
    background.match(/async function projectGuidance[\s\S]*?async function taskRecords/)?.[0] || '',
    sidepanel.match(/function projectGuidanceSkills[\s\S]*?function runtimeStatePresentation/)?.[0] || ''
  ].join('\n');
  assert.doesNotMatch(guidanceSurface, /chrome\.storage|storageGet|storageSet/);
  assert.doesNotMatch(background, /GUIDANCE_KEY|AGENTS_KEY|SKILLS_CONTENT_KEY/);
  assert.doesNotMatch(html, /contenteditable/i);
});

test('extension-next highlights valid Gate skills without owning editor state', () => {
  function patternLiteral(source, functionName) {
    const start = source.indexOf(`function ${functionName}`);
    assert.notEqual(start, -1, `${functionName} must exist`);
    return source.slice(start).match(/const pattern = (\/[^\n]+\/[a-z]*);/)?.[1] || '';
  }

  assert.equal(
    patternLiteral(sidepanel, 'projectSkillTagRanges'),
    patternLiteral(projectSkills, 'projectSkillMentionIds')
  );
  assert.match(sidepanel, /const validIds = new Set\(projectSkillItems\(\)/);
  assert.match(sidepanel, /function projectSkillTextHtml\(value = '', mirror = false\)/);
  assert.match(sidepanel, /function syncProjectSkillHighlight\(input = null\)/);
  assert.match(sidepanel, /field\.classList\.toggle\('has-skill-highlight', highlighted\)/);
  assert.match(sidepanel, /projectSkillTextHtml\(message\.text\)/);
  assert.match(sidepanel, /projectSkillTextHtml\(previewText\)/);
  assert.match(sidepanel, /projectSkillTextHtml\(preview\)/);
  assert.match(sidepanel, /projectSkillTextHtml\(fullText\)/);

  assert.match(css, /\.project-skill-highlight\s*\{[^}]*pointer-events:\s*none/s);
  assert.match(css, /\.project-skill-field\.has-skill-highlight > input,[^}]*caret-color:\s*var\(--text\)/s);
  assert.match(css, /\.project-skill-token\s*\{[^}]*font-weight:\s*650/s);

  const productSurface = `${sidepanel}\n${html}`;
  assert.doesNotMatch(productSurface, /contenteditable/i);
  assert.doesNotMatch(productSurface, /selectedSkill|activeSkillIds|skillSelection/);
});
