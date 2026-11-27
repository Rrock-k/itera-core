'use strict';

// Теневые снапшоты рабочего дерева.
//
// Зачем: в папку воркспейса пишет не только Gate. Туда же ходят terminal/exec,
// сторонние агенты и человек руками, поэтому ловить надо не событие, а
// состояние — отсюда тикер, а не хук на apply.
//
// Снапшот кладётся в ref под refs/itera/snapshots/<workspace>/<epochMs> и
// собирается через плюмбинг на ОТДЕЛЬНОМ индексе. Рабочее дерево, индекс
// пользователя, HEAD и ветки не трогаются вообще — поэтому `git stash`,
// `git checkout --` и `git reset --hard` снапшот снести не могут.

const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_INTERVAL_MS = 120_000;
const DEFAULT_KEEP = 200;
const DEFAULT_KEEP_DAYS = 7;
const DEFAULT_GIT_TIMEOUT_MS = 20_000;
const REF_NAMESPACE = 'refs/itera/snapshots';
const INDEX_BASENAME = 'itera-snapshot-index';

// Снапшот не должен выглядеть как работа человека: у него своя подпись, чтобы
// `git log` не приписывал автоматические коммиты автору репозитория.
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'itera',
  GIT_AUTHOR_EMAIL: 'itera@local',
  GIT_COMMITTER_NAME: 'itera',
  GIT_COMMITTER_EMAIL: 'itera@local',
};

function cleanText(value, max = 4000) {
  return String(value || '').replace(/\0/g, '').trim().slice(0, max);
}

function runGit(cwd, args, options = {}) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(
      'git',
      args,
      {
        cwd,
        timeout: options.timeoutMs || DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer || 16 * 1024 * 1024,
        env: { ...process.env, ...(options.env || {}) },
      },
      (error, stdout, stderr) => {
        if (error) {
          const gitError = new Error(cleanText(stderr || stdout || error.message) || 'Git command failed.');
          gitError.code = error.code || 'GIT_COMMAND_FAILED';
          gitError.stderr = cleanText(stderr);
          reject(gitError);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

// Идентификаторы воркспейсов уже ограничены конфигом, но ref-имя — это путь в
// .git, поэтому всё, что не [A-Za-z0-9._-], схлопывается, а точки по краям
// убираются: git отказывается от компонентов, начинающихся с точки.
function refSafeSegment(value) {
  const safe = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
  return safe || 'workspace';
}

function snapshotRefPrefix(workspaceId) {
  return `${REF_NAMESPACE}/${refSafeSegment(workspaceId)}`;
}

function snapshotConfig(workspace = {}) {
  const git = workspace.git && typeof workspace.git === 'object' ? workspace.git : {};
  const raw = git.snapshots && typeof git.snapshots === 'object' ? git.snapshots : {};
  const enabled = git.enabled !== false && raw.enabled !== false;
  return {
    enabled,
    intervalMs: Math.max(15_000, Number(raw.intervalMs) || DEFAULT_INTERVAL_MS),
    keep: Math.max(1, Number(raw.keep) || DEFAULT_KEEP),
    keepDays: Math.max(0, Number(raw.keepDays ?? DEFAULT_KEEP_DAYS)),
    // Тот же потолок, которым воркспейс уже ограничивает работу с файлами: если
    // itera отказывается читать файл такого размера, класть его в снапшот тем
    // более незачем.
    maxFileBytes: Math.max(0, Number(raw.maxFileBytes ?? workspace.maxFileBytes ?? 2 * 1024 * 1024)),
    exclude: Array.isArray(raw.exclude) ? raw.exclude.map((item) => String(item || '').trim()).filter(Boolean) : [],
  };
}

async function resolveRepo(root) {
  try {
    const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (cleanText(inside.stdout) !== 'true') return { ok: false, reason: 'not-a-git-worktree' };
    const gitDir = cleanText((await runGit(root, ['rev-parse', '--absolute-git-dir'])).stdout);
    if (!gitDir) return { ok: false, reason: 'git-dir-unresolved' };
    return { ok: true, gitDir };
  } catch (error) {
    return {
      ok: false,
      reason: error.code === 'ENOENT' ? 'git-binary-not-found' : 'not-a-git-repository',
      error: cleanText(error.message),
    };
  }
}

async function headCommit(root) {
  try {
    return cleanText((await runGit(root, ['rev-parse', '--verify', 'HEAD'])).stdout) || null;
  } catch {
    // Репозиторий без коммитов — законное состояние, снапшот просто будет без родителя.
    return null;
  }
}

async function treeOf(root, commit) {
  try {
    return cleanText((await runGit(root, ['rev-parse', '--verify', `${commit}^{tree}`])).stdout) || null;
  } catch {
    return null;
  }
}

// Файлы крупнее потолка исключаются пообъектно: пропускать их целыми каталогами
// нельзя — рядом лежит нормальный исходник, который защищать как раз надо.
async function oversizePathspecs(root, maxFileBytes) {
  if (!maxFileBytes) return [];
  const listing = await runGit(root, ['ls-files', '-co', '--exclude-standard', '-z']);
  const candidates = listing.stdout.split('\0').filter(Boolean);
  const oversize = [];
  for (const relativePath of candidates) {
    try {
      const stat = await fs.stat(path.join(root, relativePath));
      if (stat.isFile() && stat.size > maxFileBytes) oversize.push(relativePath);
    } catch {
      // Файл исчез между листингом и stat — для снапшота это просто «нет файла».
    }
  }
  return oversize;
}

async function listWorkspaceSnapshots(workspace) {
  const root = workspace.root;
  const repo = await resolveRepo(root);
  if (!repo.ok) return [];
  const prefix = snapshotRefPrefix(workspace.id);
  const listing = await runGit(root, ['for-each-ref', '--format=%(refname)%09%(objectname)', prefix]);
  return listing.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [refname, commit] = line.split('\t');
      const atMs = Number(String(refname || '').slice(prefix.length + 1)) || 0;
      return { ref: refname, commit, atMs };
    })
    .filter((entry) => entry.atMs > 0)
    .sort((a, b) => b.atMs - a.atMs);
}

/**
 * Снимает один снапшот рабочего дерева воркспейса.
 *
 * Ничего не создаёт, если дерево совпадает с прошлым снапшотом или, когда
 * снапшотов ещё нет, с HEAD: защищать нечего, а простаивающий воркспейс должен
 * стоить ноль.
 */
async function captureWorkspaceSnapshot(workspace, options = {}) {
  const config = { ...snapshotConfig(workspace), ...(options.config || {}) };
  if (!config.enabled) return { status: 'skipped', reason: 'disabled', workspaceId: workspace.id };

  const root = workspace.root;
  const repo = await resolveRepo(root);
  if (!repo.ok) return { status: 'skipped', reason: repo.reason, workspaceId: workspace.id };

  const indexFile = path.join(repo.gitDir, INDEX_BASENAME);
  const env = { ...SNAPSHOT_IDENTITY, GIT_INDEX_FILE: indexFile };
  const head = await headCommit(root);

  // Индекс засевается из HEAD, а не с нуля: воркспейс может быть подкаталогом
  // репозитория, и тогда пустой индекс превратил бы всё за его пределами в
  // «удалено».
  if (head) await runGit(root, ['read-tree', head], { env });
  else await runGit(root, ['read-tree', '--empty'], { env });

  const excludes = [
    ...config.exclude,
    ...(await oversizePathspecs(root, config.maxFileBytes)),
  ].map((item) => `:(exclude)${item}`);

  await runGit(root, ['add', '-A', '--', '.', ...excludes], { env });
  const tree = cleanText((await runGit(root, ['write-tree'], { env })).stdout);
  if (!tree) return { status: 'skipped', reason: 'empty-tree', workspaceId: workspace.id };

  const existing = await listWorkspaceSnapshots(workspace);
  const latest = existing[0] || null;
  const baseline = latest ? await treeOf(root, latest.commit) : head ? await treeOf(root, head) : null;
  if (baseline && baseline === tree) {
    return { status: 'skipped', reason: latest ? 'unchanged' : 'clean', workspaceId: workspace.id, tree };
  }

  const atMs = Number(options.nowMs) || Date.now();
  const at = new Date(atMs).toISOString();
  const message = `itera snapshot ${workspace.id} ${at}`;
  const commitArgs = ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message];
  const commit = cleanText((await runGit(root, commitArgs, { env })).stdout);
  if (!commit) return { status: 'skipped', reason: 'commit-failed', workspaceId: workspace.id };

  const ref = `${snapshotRefPrefix(workspace.id)}/${atMs}`;
  await runGit(root, ['update-ref', ref, commit]);
  return { status: 'created', workspaceId: workspace.id, ref, commit, tree, atMs };
}

/**
 * Убирает старые снапшоты: держит последние `keep` штук и всё моложе
 * `keepDays`. Снапшот удаляется, только если не проходит по обоим условиям.
 */
async function pruneWorkspaceSnapshots(workspace, options = {}) {
  const config = { ...snapshotConfig(workspace), ...(options.config || {}) };
  const nowMs = Number(options.nowMs) || Date.now();
  const snapshots = await listWorkspaceSnapshots(workspace);
  const youngerThanMs = config.keepDays > 0 ? nowMs - config.keepDays * 24 * 60 * 60 * 1000 : nowMs;

  const doomed = snapshots.filter((entry, index) => index >= config.keep && entry.atMs < youngerThanMs);
  for (const entry of doomed) {
    await runGit(workspace.root, ['update-ref', '-d', entry.ref, entry.commit]);
  }

  // Удаление ref-а делает объекты недостижимыми, но место освобождает уже сборка
  // мусора. `--auto` — тот же механизм, который git запускает сам после
  // порцелайновых команд: он уважает пороги и блокировки, а мы ходим плюмбингом
  // и иначе не триггерим его никогда.
  if (doomed.length) {
    try {
      await runGit(workspace.root, ['gc', '--auto', '--quiet'], { timeoutMs: 60_000 });
    } catch (error) {
      return { deleted: doomed, gcError: cleanText(error.message) };
    }
  }
  return { deleted: doomed };
}

function createWorkspaceSnapshotWorker(options = {}) {
  const workspaceRegistry = options.workspaceRegistry;
  const logger = options.logger || console;
  const intervalMs = Math.max(15_000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS);
  const inFlight = new Set();
  let timer = null;

  function workspaces() {
    const all = workspaceRegistry?.workspaces;
    return all instanceof Map ? [...all.values()] : [];
  }

  async function tickWorkspace(workspace) {
    // Один воркспейс — один снапшот за раз: тик не должен наезжать на
    // предыдущий, если тот затянулся на большом дереве.
    if (inFlight.has(workspace.id)) return { status: 'skipped', reason: 'in-flight', workspaceId: workspace.id };
    inFlight.add(workspace.id);
    try {
      const captured = await captureWorkspaceSnapshot(workspace);
      if (captured.status !== 'created') return captured;
      const pruned = await pruneWorkspaceSnapshots(workspace);
      return { ...captured, pruned: pruned.deleted.length };
    } catch (error) {
      // Снапшоты — страховка, а не работа: их падение не должно ронять Gate.
      logger.warn(`[itera] snapshot failed for ${workspace.id}: ${cleanText(error.message, 400)}`);
      return { status: 'failed', workspaceId: workspace.id, error: cleanText(error.message, 400) };
    } finally {
      inFlight.delete(workspace.id);
    }
  }

  async function tick() {
    const results = [];
    for (const workspace of workspaces()) {
      results.push(await tickWorkspace(workspace));
    }
    return results;
  }

  return {
    tick,
    tickWorkspace,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch((error) => logger.warn(`[itera] snapshot tick failed: ${cleanText(error.message, 400)}`));
      }, intervalMs);
      // Тикер не должен держать процесс живым сам по себе.
      if (typeof timer.unref === 'function') timer.unref();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_KEEP,
  DEFAULT_KEEP_DAYS,
  REF_NAMESPACE,
  captureWorkspaceSnapshot,
  createWorkspaceSnapshotWorker,
  listWorkspaceSnapshots,
  pruneWorkspaceSnapshots,
  snapshotConfig,
  snapshotRefPrefix,
};
