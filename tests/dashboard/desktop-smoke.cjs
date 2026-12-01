const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');

async function run() {
  const profile = await mkdtemp(path.join(tmpdir(), 'agentdrive-desktop-'));
  try {
    for (const first of [true, false]) {
      const desktop = await _electron.launch({ executablePath: process.argv[2], args: ['--user-data-dir=' + profile] });
      let closed = false;
      desktop.on('close', () => { closed = true; });
      try {
        const page = await desktop.firstWindow();
        page.setDefaultTimeout(30_000);
        await page.waitForFunction(() => location.protocol === 'http:' || document.querySelector('a[href="#continue"], a[href="#retry"]'));
        if (await page.locator('a[href="#retry"]').count()) throw new Error(await page.locator('main').innerText());
        const next = page.locator('a[href="#continue"]');
        if (await next.count()) await next.click();
        await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//);
        await page.getByRole('button', { name: '创建工作区' }).first().waitFor();
        const origin = new URL(page.url()).origin;
        assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
        if (first) {
          const created = await page.request.post(origin + '/api/commands/workspace_create', {
            data: { request_id: 'packaged-app', request: { name: 'Desktop smoke' } },
          });
          assert.equal(created.status(), 200, await created.text());
        }
        const response = await page.request.get(origin + '/api/workspaces');
        assert.ok((await response.json()).some((entry) => entry.name === 'Desktop smoke'));
        await desktop.close();
        await assert.rejects(fetch(origin + '/api/workspaces', { signal: AbortSignal.timeout(2000) }));
      } catch (error) {
        if (!closed) {
          const info = await desktop.evaluate(({ app, BrowserWindow }) => ({
            logs: app.getPath('logs'), url: BrowserWindow.getAllWindows()[0]?.webContents.getURL(),
          }));
          console.error(info.url, await readFile(path.join(info.logs, 'agentdrived.log'), 'utf8').catch(() => ''));
        }
        throw error;
      } finally {
        if (!closed) await desktop.close();
      }
    }
    console.log('Packaged dashboard, workspace persistence and daemon shutdown passed.');
  } finally { await rm(profile, { recursive: true, force: true }); }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
