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
