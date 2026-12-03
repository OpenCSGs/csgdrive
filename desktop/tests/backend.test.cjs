const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { startBackend } = require('../dist/backend.js');

test('stop completes when the daemon exits while a helper still owns stdout', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'drive-backend-'));
  const executable = path.join(directory, 'daemon');
  const pidFile = path.join(directory, 'helper.pid');
  let helper;
  try {
    await writeFile(executable, `#!/bin/sh
sleep 30 < /dev/null &
echo "$!" > "$HELPER_PID_FILE"
printf '{"type":"ready","pid":%s,"url":"http://127.0.0.1:8000/","version":"test"}\\n' "$$"
cat > /dev/null
`, { mode: 0o700 });
    const backend = startBackend({ executable, config: '', env: { ...process.env, HELPER_PID_FILE: pidFile } },
      path.join(directory, 'log'), 'test');
    await backend.ready;
    helper = Number(await readFile(pidFile, 'utf8'));
    const result = await Promise.race([backend.stop(), delay(3000, 'timeout', { ref: false })]);
    assert.equal(result, 'agentdrived exited (0).');
    process.kill(helper, 0);
  } finally {
    if (helper) process.kill(helper, 'SIGTERM');
    await rm(directory, { recursive: true, force: true });
  }
});

test('bundled CSGClaw uses the profile cache and the current app path', { skip: process.platform !== 'darwin' }, async () => {
  const { createHash } = require('node:crypto');
  const { execFileSync } = require('node:child_process');
  const { mkdir, rename } = require('node:fs/promises');
  const { bundledSandbox } = require('../dist/bundled-sandbox.js');
  const directory = await mkdtemp(path.join(tmpdir(), 'drive-template-'));
  try {
    const root = path.join(directory, 'backend');
    const assets = path.join(root, 'sandbox');
    await mkdir(assets, { recursive: true });
    const config = path.join(directory, 'config.json');
    await writeFile(config, JSON.stringify({ mount_roots: [path.join(directory, 'mounts')] }));
    await writeFile(path.join(assets, 'ubuntu.ext4'), 'test template');
    const archive = path.join(assets, 'csgclaw.tar.gz');
    execFileSync('/usr/bin/tar', ['-czf', archive, '-C', assets, 'ubuntu.ext4']);
    const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
    const manifest = path.join(assets, 'csgclaw.json');
    await writeFile(manifest, JSON.stringify({ version: 'test', sha256: '0'.repeat(64) }));
    await assert.rejects(bundledSandbox(root, directory, config), /校验失败/);
    await writeFile(manifest, JSON.stringify({ version: 'test', sha256 }));
    let installs = 0;
    const preparing = async () => { installs++; };
    const generated = await bundledSandbox(root, directory, config, preparing);
    const first = JSON.parse(await readFile(generated));
    assert.deepEqual(first.templates.map(template => template.id), ['ubuntu-csgclaw']);
    assert.equal(await readFile(first.templates[0].image, 'utf8'), 'test template');
    const moved = path.join(directory, 'moved');
    await rename(root, moved);
    await bundledSandbox(moved, directory, config, preparing);
    const second = JSON.parse(await readFile(generated));
    assert.equal(installs, 1);
    assert.deepEqual(second.templates, first.templates);
    assert.equal(second.worker, path.join(moved, 'bin', 'agentdrive-sandbox-worker'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
