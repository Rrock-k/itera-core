'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  executeRunnerEnsure,
  readGateToken,
  runnerServiceForWorkspace
} = require('../../host/host-agent');

test('host-agent executes only fixed runner.ensure compose command', () => {
  let invocation = null;
  const result = executeRunnerEnsure(
    {
      type: 'runner.ensure',
      workspaceId: 'demo',
      service: 'itera-project-demo'
    },
    {
      dockerExecutable: '/docker',
      repoRoot: '/repo',
      spawnSync(executable, args, options) {
        invocation = { executable, args, options };
        return { status: 0, stdout: 'ok', stderr: '' };
      }
    }
  );

  assert.equal(result.ok, true);
  assert.equal(invocation.executable, '/docker');
  assert.deepEqual(invocation.args, [
    'compose',
    '--profile',
    'runners',
    'up',
    '-d',
    '--build',
    '--wait',
    '--wait-timeout',
    '120',
    'itera-project-demo'
  ]);
  assert.equal(invocation.options.cwd, '/repo');
  assert.equal(invocation.options.shell, false);
});

test('host-agent rejects arbitrary commands and service injection', () => {
  assert.throws(
    () => executeRunnerEnsure({
      type: 'browser.launch',
      workspaceId: 'demo',
      service: 'itera-project-demo'
    }),
    /unsupported host command/i
  );
  assert.throws(
    () => executeRunnerEnsure({
      type: 'runner.ensure',
      workspaceId: 'demo',
      service: 'itera-project-other'
    }),
    /service mismatch/i
  );
  assert.throws(() => runnerServiceForWorkspace('../demo'), /invalid workspace id/i);
});

test('host-agent reads only the Gate master token', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'itera-host-auth-'));
  const file = path.join(dir, 'auth.json');
  fs.writeFileSync(file, JSON.stringify({ token: 'master-token', pairCode: 'ignored' }));
  assert.equal(readGateToken(file), 'master-token');
});
