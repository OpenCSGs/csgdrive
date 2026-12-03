const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');

async function run() {
  const profile = await mkdtemp(path.join(tmpdir(), 'agentdrive-desktop-'));
  try {
    for (const first of [true, false]) {
      const host = !first && process.platform === 'linux' ? '127.0.0.2' : '127.0.0.1';
      if (!first && process.platform === 'linux') {
        const file = path.join(profile, 'drive', 'agentdrive.json');
        const config = JSON.parse(await readFile(file, 'utf8'));
        config.listen = host + ':0';
        await writeFile(file, JSON.stringify(config));
      }
      const desktop = await _electron.launch({
        executablePath: process.argv[2], chromiumSandbox: true, args: ['--user-data-dir=' + profile],
      });
      let closed = false;
      desktop.on('close', () => { closed = true; });
      try {
        const page = await desktop.firstWindow();
        page.setDefaultTimeout(30_000);
        await page.waitForFunction(() => location.protocol === 'http:' || document.querySelector('a[href="#continue"], a[href="#retry"]'));
        if (await page.locator('a[href="#retry"]').count()) throw new Error(await page.locator('main').innerText());
        const next = page.locator('a[href="#continue"]');
        if (await next.count()) await next.click();
        await page.waitForURL((url) => url.protocol === 'http:' && url.hostname === host);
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
        await page.getByRole('link', { name: 'OpenCSG Drive' }).click();
        await page.getByLabel('S3 地址', { exact: true }).waitFor();
        const exiting = desktop.waitForEvent('close', { timeout: 30_000 });
        const deferred = await desktop.evaluate(({ app }) => {
          const results = [];
          app.on('before-quit', (event) => results.push(event.defaultPrevented));
          app.quit();
          app.quit();
          return results;
        });
        await exiting;
        assert.deepEqual(deferred, [true, true]);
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
