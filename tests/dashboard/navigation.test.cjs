const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {createServer} = require('node:http');
const {readFile} = require('node:fs/promises');
const path = require('node:path');
const {chromium} = require('playwright');
let server, browser, endpoint;
before(async () => {
  const directory = path.resolve(__dirname, '../../crates/agentdrive-mcp/dashboard');
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const name = ['/', '/archive', '/dashboard', '/mounts', '/branches', '/settings'].includes(pathname) ? 'index.html' : pathname.slice(1);
    if (!/^[a-z.-]+$/.test(name)) return response.writeHead(404).end();
    try {
      const body = await readFile(path.join(directory, name));
      response.writeHead(200, {'Content-Type':{'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}[path.extname(name)]}).end(body);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({headless:true});
});
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.close(resolve)); });
async function setup(t, options = {}) {
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const errors = [], requests = [];
  const data = {workspaces:[{id:'first',name:'项目 Alpha'},{id:'second',name:'项目 Beta'}], ...options};
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    requests.push(url);
    assert.equal(request.headers().authorization, undefined);
    if (url.pathname === '/api/settings') return route.fulfill({json:{revision:'config',config_path:'/config',runtime:{cache:{max_bytes:2147483648},allowed_origins:[],workspace_remotes:{}},startup:{listen:'127.0.0.1:7421',data_dir:'/state',mount_roots:[],directory_roots:[]}}});
    if (url.pathname === '/api/workspaces' && request.method() === 'GET') return data.listError ? route.fulfill({status:503,json:{error:{message:'Workspaces unavailable'}}}) : route.fulfill({json:data.workspaces});
    if (url.pathname === '/api/workspaces' && request.method() === 'POST') {
      const input = request.postDataJSON(); (data.creations ||= []).push(input);
      if (data.createPending) await data.createPending();
      if (data.createFailure) return route.fulfill({json:{phase:'failed',local_saved:false,error:{message:data.createFailure,retryable:true}}});
      if (data.createError) return route.fulfill({status:data.createStatus || 503,json:{error:{message:data.createError}}});
      const workspace = {id:'created',name:input.name};
      if (!data.workspaces.some(item=>item.id===workspace.id)) data.workspaces.push(workspace);
      return route.fulfill({json:{local_saved:true,phase:'local_saved',error:null,result:{workspace}}});
    }
    if (url.pathname === '/api/commands/workspace_delete') {
      const input = request.postDataJSON();
      (data.deletions ||= []).push(input);
      if (data.deleteError) return route.fulfill({json:{error:{message:data.deleteError},local_saved:false}});
      data.workspaces = data.workspaces.filter(w => w.id !== input.request.workspace);
      return route.fulfill({json:{phase:'complete',local_saved:true,error:null}});
    }
    const workspace = data.workspaces.find(workspace => url.pathname.split('/')[3] === workspace.id);
    if (!workspace) return route.fulfill({status:404,json:{error:{message:'Not found'}}});
    if (data.pending && url.pathname.endsWith('/archive')) await data.pending(workspace.id);
    const status = {workspace,branches:[],mounts:[],capabilities:{},location:'local',pending_jobs:0};
    if (url.pathname.endsWith('/archive')) return route.fulfill({json:status});
    if (url.pathname.endsWith('/relationships')) return route.fulfill({json:{entries:[],total:0,next:null}});
    return route.fulfill({json:{status,branches:[],revisions:[],origins:[],summary:{branch_count:0,mount_count:0,ready_mount_count:0,mounted_branch_count:0}}});
  });
  return {page,data,requests};
}
async function settled(page) { await page.waitForFunction(() => document.querySelector('#updated').textContent.includes('已刷新') && !document.querySelector('#refresh').disabled); }

test('root opens the first workspace archive without sign-in or remembered selection', async t => {
  const {page,requests} = await setup(t);
  await page.addInitScript(() => { sessionStorage.setItem('agentdrive-workspace','second'); sessionStorage.setItem('agentdrive-token','obsolete'); });
  await page.goto(endpoint+'/#token=obsolete'); await settled(page);
  assert.equal(new URL(page.url()).pathname,'/archive');
  assert.equal(new URL(page.url()).searchParams.get('workspace'),'first');
  assert.equal(new URL(page.url()).hash,'');
  assert.equal(await page.locator('#login').count(),0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('agentdrive-token')),null);
  assert.equal(await page.locator('#archive-nav').getAttribute('aria-current'),'page');
  assert.equal(await page.locator('[data-workspace=first]').getAttribute('aria-current'),'true');
  assert(requests.some(url => url.pathname === '/api/workspaces/first/archive'));
  const beforeSkip = page.url();
  await page.locator('.skip-link').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#main-content').evaluate(node => node === document.activeElement),true);
  assert.equal(page.url(),beforeSkip);
});

test('workspace selection resets the view and browser history restores workspace and page', async t => {
  const {page} = await setup(t);
  await page.goto(endpoint+'/dashboard?workspace=first&branch=old&view=merges&merge=old'); await settled(page);
  await page.locator('[data-workspace=second]').click(); await settled(page);
  assert.equal(new URL(page.url()).pathname,'/archive');
  assert.equal(new URL(page.url()).search,'?workspace=second');
  await page.locator('#branches-nav').click(); await settled(page);
  assert.equal(await page.locator('#branches-page').isVisible(),true);
  assert.equal(await page.locator('#branches-nav').getAttribute('aria-current'),'page');
  await page.goBack(); await settled(page);
  assert.equal(new URL(page.url()).pathname,'/archive');
  await page.goBack(); await settled(page);
  assert.equal(new URL(page.url()).searchParams.get('workspace'),'first');
  assert.equal(await page.locator('#history-nav').getAttribute('aria-current'),'page');
});

test('two-second refresh preserves workspace search, collapse and scroll state', async t => {
  const {page,data} = await setup(t);
  await page.clock.install();
  data.workspaces.push(...Array.from({length:40},(_,i)=>({id:`extra-${i}`,name:`项目 ${i}`})));
  await page.goto(endpoint+'/'); await settled(page);
  await page.locator('#workspace-search').fill('Beta');
  assert.equal(await page.locator('.workspace-link:visible').count(),1);
  await page.locator('#workspace-search').fill('');
  await page.locator('#workspace-list').evaluate(list => list.scrollTop = 700);
  const scroll = await page.locator('#workspace-list').evaluate(list=>list.scrollTop);
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/workspaces');
  await page.clock.runFor(2000); await refreshed; await settled(page);
  assert.equal(await page.locator('#workspace-list').evaluate(list=>list.scrollTop),scroll);
  await page.locator('#workspace-toggle').click();
  assert.equal(await page.locator('#workspace-toggle').getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('#settings-nav').isVisible(),true);
  await page.reload(); await settled(page);
  assert.equal(await page.locator('#workspace-toggle').getAttribute('aria-expanded'),'false');
  await page.locator('#workspace-toggle').click();
  assert.equal(await page.locator('#workspace-search').isVisible(),true);
});

test('global settings work with no workspaces and do not load workspace contents', async t => {
  const {page,requests} = await setup(t,{workspaces:[]});
  await page.goto(endpoint+'/settings?workspace=missing&branch=old');
  await page.locator('#settings-values').waitFor();
  await page.locator('#storage-empty').waitFor();
  assert.equal(await page.locator('#storage-details').isVisible(), false);
  await page.waitForFunction(()=>!document.querySelector('#refresh').disabled);
  assert.equal(new URL(page.url()).search,'');
  assert.equal(await page.locator('#workspace-menu').isVisible(),false);
  assert.equal(await page.locator('#settings-nav').getAttribute('aria-current'),'page');
  assert(!requests.some(url => url.pathname.startsWith('/api/workspaces/')));
  const box = await page.locator('#settings-nav').boundingBox();
  assert(box.y > 750 && box.x < 250);
});

test('storage details follow the selected workspace during a dashboard refresh', async t => {
  const {page} = await setup(t);
  await page.goto(endpoint + '/archive?workspace=second'); await settled(page);
  await page.locator('#settings-nav').click();
  const scope = page.locator('#storage-scope');
  await page.waitForFunction(() => document.querySelector('#storage-scope')?.value === 'second');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/api/settings', async route => {
    entered.resolve();
    await release.promise;
    await route.fallback();
  }, {times:1});
  try {
    await page.locator('#refresh').click(); await entered.promise;
    assert.equal(await scope.isEnabled(), true);
    await scope.selectOption('first');
    assert.match(await page.locator('#storage-details').textContent(), /仅本地存储/);
  } finally { release.resolve(); }
  await page.waitForFunction(() => !document.querySelector('#refresh').disabled);
  assert.equal(await scope.inputValue(), 'first');
  assert.equal(await page.locator('#settings-page button').count(), 0);
});

test('settings remain available when listing workspaces fails', async t => {
  const {page} = await setup(t,{listError:true});
  await page.goto(endpoint+'/settings');
  await page.locator('#settings-values').waitFor();
  await page.locator('#error').filter({hasText:'Workspaces unavailable'}).waitFor();
  assert.equal(await page.locator('#cache-capacity').textContent(),'2 GiB');
});

test('missing workspace links fall back to the first workspace and clear scoped state', async t => {
  const {page} = await setup(t);
  await page.goto(endpoint+'/archive?workspace=missing&branch=wrong&path=%2Fwrong'); await settled(page);
  assert.equal(new URL(page.url()).search,'?workspace=first');
  assert.equal(await page.locator('#workspace-menu-name').textContent(),'项目 Alpha');
});

test('a delayed response cannot replace a newly selected workspace', async t => {
  const {page,data} = await setup(t);
  let release, entered;
  const waiting = new Promise(resolve => entered = resolve), gate = new Promise(resolve => release = resolve);
  data.pending = async id => { if(id === 'first') { entered(); await gate; } };
  await page.goto(endpoint+'/archive?workspace=first'); await waiting;
  await page.locator('[data-workspace=second]').click(); await settled(page);
  release();
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#workspace-name').textContent(),'项目 Beta');
  assert.equal(new URL(page.url()).searchParams.get('workspace'),'second');
});

test('compact navigation remains reachable after resizing and keyboard collapse', async t => {
  const {page} = await setup(t);
  await page.goto(endpoint+'/'); await settled(page);
  await page.setViewportSize({width:390,height:844});
  await page.waitForFunction(()=>document.querySelector('#workspace-toggle').getAttribute('aria-expanded') === 'false');
  await page.locator('#mounts-nav').click(); await settled(page);
  await page.locator('#workspace-toggle').click();
  await page.locator('#workspace-search').fill('Beta');
  await page.locator('[data-workspace=second]').click(); await settled(page);
  assert.equal(await page.locator('#workspace-toggle').getAttribute('aria-expanded'),'false');
  await page.locator('#workspace-toggle').click(); await page.keyboard.press('Escape');
  assert.equal(await page.locator('#workspace-toggle').getAttribute('aria-expanded'),'false');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
  await page.locator('#settings-nav').click(); await page.locator('#settings-values').waitFor();
  assert.equal(await page.locator('#workspace-menu').isVisible(),false);
});


test('workspace deletion requires the name, preserves its request on failure, and selects the next archive', async t => {
  const {page,data} = await setup(t);
  await page.goto(endpoint+'/branches?workspace=first'); await settled(page);
  await page.getByRole('button',{name:'删除工作区 项目 Alpha',exact:true}).click();
  const dialog = page.locator('.workspace-delete-dialog');
  const confirm = dialog.getByRole('button',{name:'删除工作区',exact:true});
  assert.equal(await confirm.isEnabled(),false);
  await dialog.getByLabel('输入工作区名称确认删除').fill('项目 Alpha');
  data.deleteError = '请先卸载目录';
  await confirm.click(); await dialog.getByRole('alert').filter({hasText:'请先卸载目录'}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('workspace'),'first');
  const original = data.deletions[0];
  await page.locator('#refresh').evaluate(button => button.click()); await settled(page);
  assert.equal(await dialog.getByLabel('输入工作区名称确认删除').inputValue(),'项目 Alpha');
  data.deleteError = null;
  await confirm.click(); await dialog.waitFor({state:'hidden'}); await settled(page);
  assert.deepEqual(data.deletions[1],original);
  assert.equal(new URL(page.url()).pathname,'/archive');
  assert.equal(new URL(page.url()).searchParams.get('workspace'),'second');
  assert.equal(await page.locator('#workspace-total').textContent(),'1');
});

test('deleting an unselected workspace preserves the current page; deleting the last workspace shows empty state', async t => {
  const {page} = await setup(t);
  await page.goto(endpoint+'/branches?workspace=first'); await settled(page);
  for (const name of ['项目 Beta','项目 Alpha']) {
    await page.getByRole('button',{name:`删除工作区 ${name}`,exact:true}).click();
    const dialog = page.locator('.workspace-delete-dialog');
    await dialog.getByLabel('输入工作区名称确认删除').fill(name);
    await dialog.getByRole('button',{name:'删除工作区',exact:true}).click();
    await dialog.waitFor({state:'hidden'}); await settled(page);
    if (name==='项目 Beta') assert.equal(new URL(page.url()).pathname,'/branches');
  }
  assert.equal(await page.locator('#workspace-total').textContent(),'0');
  assert.equal(await page.locator('#workspace-menu-name').textContent(),'暂无工作区');
  assert.equal(new URL(page.url()).search,'');
});

test('failed remote discovery keeps local workspaces usable and cancel does not delete', async t => {
  const {page,data} = await setup(t);
  await page.route('**/api/workspaces?discover=true', route => route.fulfill({status:503,json:{error:{message:'Remote unavailable'}}}));
  await page.goto(endpoint+'/'); await settled(page);
  assert.equal(await page.locator('#workspace-total').textContent(),'2');
  assert.match(await page.locator('#error').textContent(),/Remote unavailable/);
  await page.getByRole('button',{name:'删除工作区 项目 Alpha',exact:true}).click();
  await page.locator('.workspace-delete-dialog').getByRole('button',{name:'取消',exact:true}).click();
  assert.equal(data.deletions,undefined);
});

test('initial loading has a reduced-motion placeholder and background refresh preserves content', async t => {
  const {page,data} = await setup(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  data.pending = () => gate;
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.goto(endpoint+'/archive?workspace=first');
  await page.locator('.page-loading').waitFor({state:'visible'});
  assert.equal(await page.locator('#main-content').getAttribute('aria-busy'),'true');
  assert.equal(await page.locator('.skeleton').first().evaluate(node => getComputedStyle(node).animationName),'none');
  release(); await settled(page);
  assert.equal(await page.locator('.page-loading').isVisible(),false);
  assert.equal(await page.locator('#main-content').getAttribute('aria-busy'),'false');
  await page.locator('#workspace-search').fill('Alpha');
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/workspaces');
  await page.locator('#refresh').click(); await refreshed; await settled(page);
  assert.equal(await page.locator('#workspace-search').inputValue(),'Alpha');
  assert.equal(await page.locator('.page-loading').isVisible(),false);
});

test('long workspace names fit all page layouts and compact navigation reveals the current page', async t => {
  const name = '工作区名称与跨机器协作资料'.repeat(12);
  const {page} = await setup(t,{workspaces:[{id:'first',name}]});
  for (const width of [320,390,768,1280,1920]) {
    await page.setViewportSize({width,height:900});
    for (const route of ['/archive','/dashboard','/branches','/mounts','/settings']) {
      await page.goto(endpoint+route+'?workspace=first'); await settled(page);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true,`${route} at ${width}px`);
      const content = await page.locator('.content:visible:not(.page-loading)').first().boundingBox();
      assert(content.width <= 1280,`${route} exceeds the content width limit`);
      if (width <= 900 && route !== '/settings') {
        const link = await page.locator('#workspace-menu [aria-current="page"]').boundingBox();
        assert(link.x >= 56 && link.x + link.width <= width + 1,`${route} current navigation is outside the viewport`);
      }
    }
  }
});

test('loading failure leaves an actionable refresh control and an accessible error', async t => {
  const {page} = await setup(t,{listError:true});
  await page.goto(endpoint+'/archive');
  await page.locator('#error').filter({hasText:'Workspaces unavailable'}).waitFor();
  await page.waitForFunction(()=>!document.querySelector('#refresh').disabled);
  assert.equal(await page.locator('.page-loading').isVisible(),false);
  assert.equal(await page.locator('#main-content').getAttribute('aria-busy'),'false');
  assert(await page.getByRole('alert').filter({hasText:'Workspaces unavailable'}).isVisible());
  assert(await page.getByRole('button',{name:'刷新数据'}).isEnabled());
});


test('workspace creation is available without workspaces and selects the new project', async t => {
  const {page,data}=await setup(t,{workspaces:[]});
  await page.goto(endpoint+'/archive');await settled(page);
  await page.getByRole('button',{name:'创建工作区',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'创建工作区',exact:true});
  const input=dialog.getByLabel('工作区名称'),submit=dialog.getByRole('button',{name:'创建工作区',exact:true});
  assert(await input.evaluate(node=>node===document.activeElement));
  assert(await submit.isDisabled());
  await input.fill('   ');assert(await submit.isDisabled());
  await input.fill('项'.repeat(86));assert(await submit.isDisabled());
  await input.fill('  新项目  ');
  await page.locator('#refresh').evaluate(button=>button.click());await settled(page);
  assert.equal(await input.inputValue(),'  新项目  ');
  await input.press('Enter');await dialog.waitFor({state:'hidden'});await settled(page);
  assert.equal(new URL(page.url()).pathname,'/archive');
  assert.equal(new URL(page.url()).searchParams.get('workspace'),'created');
  assert.equal(await page.locator('#workspace-name').textContent(),'新项目');
  assert.equal(data.creations.length,1);assert.equal(data.creations[0].name,'新项目'); assert.equal(data.creations[0].storage,null);
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('agentdrive-workspace-create')),null);
});

test('workspace creation keeps scoped Codes settings across retries without storing the token', async t => {
  const {page,data}=await setup(t,{createError:'Offline'});
  await page.goto(endpoint+'/archive'); await settled(page);
  const trigger=page.locator('#workspace-create'), dialog=page.getByRole('dialog',{name:'创建工作区',exact:true});
  await trigger.click();
  await dialog.getByLabel('工作区名称').fill('语料库');
  await dialog.getByLabel('存储模式').selectOption('opencsg');
  await dialog.getByLabel('OpenCSG 域名').fill('https://codes.example');
  await dialog.getByLabel('Codes 仓库').fill('team/corpus');
  await dialog.getByLabel('Access Token',{exact:true}).fill('test-token-private');
  await dialog.getByLabel('通过 XNet 传输仓库的大文件').check();
  await dialog.getByRole('button',{name:'创建工作区',exact:true}).click();
  await dialog.getByRole('alert').filter({hasText:'Offline'}).waitFor();
  const original=data.creations[0];
  assert.equal(original.storage.token,'test-token-private');
  assert.equal(original.storage.xnet,true);
  assert(!JSON.stringify(await page.evaluate(()=>({...sessionStorage}))).includes('test-token-private'));
  await page.reload(); await settled(page); await trigger.click();
  const token=dialog.getByLabel('Access Token',{exact:true});
  assert.equal(await token.inputValue(),''); assert(await token.evaluate(node=>node.required));
  assert(await dialog.getByLabel('通过 XNet 传输仓库的大文件').isChecked());
  await token.fill('test-token-private'); data.createError=null;
  await dialog.getByRole('button',{name:'重试创建'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(data.creations[1],original);
});

test('workspace creation keeps Scion credentials out of retry storage', async t => {
  const {page,data} = await setup(t,{createError:'Offline'});
  await page.goto(endpoint+'/archive'); await settled(page);
  await page.locator('#workspace-create').click();
  const dialog = page.getByRole('dialog',{name:'创建工作区',exact:true});
  await dialog.getByLabel('工作区名称').fill('scion-files');
  await dialog.getByLabel('存储模式').selectOption('scion');
  await dialog.getByLabel('Scion 域名').fill('https://scion.example');
  await dialog.getByLabel('Scion 仓库').fill('org/files');
  await dialog.getByLabel('Scion Token').fill('scion-private-test');
  await dialog.getByRole('button',{name:'创建工作区',exact:true}).click();
  await dialog.getByRole('alert').filter({hasText:'Offline'}).waitFor();
  assert.deepEqual(data.creations[0].storage, {backend:'scion', enabled:true, endpoint:'https://scion.example',
    repository:'org/files', token:'scion-private-test', allow_http:false});
  assert(!JSON.stringify(await page.evaluate(()=>({...sessionStorage}))).includes('scion-private-test'));
});

test('workspace creation collects the S3 bucket and selected credentials before submitting', async t => {
  const {page,data} = await setup(t);
  await page.goto(endpoint+'/archive'); await settled(page);
  await page.locator('#workspace-create').click();
  const dialog = page.getByRole('dialog',{name:'创建工作区',exact:true});
  await dialog.getByLabel('工作区名称').fill('OSS 项目');
  await dialog.getByLabel('存储模式').selectOption('s3');
  await dialog.getByLabel('凭据来源').selectOption('saved');
  assert(await dialog.getByLabel('Bucket').evaluate(input => input.validity.valueMissing));
  assert(await dialog.getByLabel('Secret Access Key').evaluate(input => input.validity.valueMissing));
  await dialog.getByLabel('Bucket').fill('team-project');
  await dialog.getByLabel('Endpoint',{exact:true}).fill('https://oss.example');
  await dialog.getByLabel('Access Key ID').fill('test-key');
  await dialog.getByLabel('Secret Access Key').fill('test-secret');
  await dialog.getByRole('button',{name:'创建工作区',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  const remote = data.creations[0].storage;
  assert.equal(remote.backend,'s3');
  assert.equal(remote.bucket,'team-project');
  assert.equal(remote.endpoint,'https://oss.example');
  assert.equal(remote.credentials.access_key_id,'test-key');
  assert.equal(remote.credentials.secret_access_key,'test-secret');
});

test('a failed storage check lets the user correct the creation form', async t => {
  const {page,data} = await setup(t,{createFailure:'Storage unavailable'});
  await page.goto(endpoint+'/archive'); await settled(page);
  await page.locator('#workspace-create').click();
  const dialog = page.getByRole('dialog',{name:'创建工作区',exact:true});
  await dialog.getByLabel('工作区名称').fill('OSS');
  const mode = dialog.getByLabel('存储模式');
  await mode.selectOption('s3');
  await dialog.getByLabel('Bucket').fill('team');
  const submit = dialog.getByRole('button',{name:'创建工作区',exact:true});
  await submit.click();
  await dialog.getByRole('alert').filter({hasText:'Storage unavailable'}).waitFor();
  await mode.selectOption('local');
  data.createFailure = null;
  await submit.click(); await dialog.waitFor({state:'hidden'});
  assert.notEqual(data.creations[0].request_id, data.creations[1].request_id);
});

test('workspace creation can explicitly select local storage', async t => {
  const {page,data}=await setup(t); await page.goto(endpoint+'/archive'); await settled(page);
  await page.locator('#workspace-create').click();
  const dialog=page.getByRole('dialog',{name:'创建工作区',exact:true});
  await dialog.getByLabel('工作区名称').fill('仅本机使用');
  await dialog.getByLabel('存储模式').selectOption('local');
  await dialog.getByRole('button',{name:'创建工作区',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(data.creations[0].storage,null);
});

test('workspace creation retries the same request after failure and reload', async t => {
  const {page,data}=await setup(t,{createError:'Connection interrupted'});
  await page.goto(endpoint+'/archive');await settled(page);
  await page.getByRole('button',{name:'创建工作区',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'创建工作区',exact:true});
  await dialog.getByLabel('工作区名称').fill('重试项目');
  await dialog.getByRole('button',{name:'创建工作区',exact:true}).click();
  await dialog.getByRole('alert').filter({hasText:'Connection interrupted'}).waitFor();
  assert(await dialog.getByLabel('工作区名称').evaluate(input=>input.readOnly));
  const original=data.creations[0];
  await page.reload();await settled(page);
  await page.getByRole('button',{name:'创建工作区',exact:true}).click();
  assert.equal(await dialog.getByLabel('工作区名称').inputValue(),'重试项目');
  data.createError=null;
  await dialog.getByRole('button',{name:'重试创建'}).click();
  await dialog.waitFor({state:'hidden'});await settled(page);
  assert.deepEqual(data.creations[1],original);
  assert.equal(new URL(page.url()).searchParams.get('workspace'),'created');
});

test('rejected creation can be corrected and duplicate submissions are blocked', async t => {
  const {page,data}=await setup(t,{createError:'Invalid name',createStatus:400});
  await page.goto(endpoint+'/archive');await settled(page);
  await page.getByRole('button',{name:'创建工作区',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'创建工作区',exact:true}),input=dialog.getByLabel('工作区名称');
  await input.fill('Rejected');await dialog.getByRole('button',{name:'创建工作区',exact:true}).click();
  await dialog.getByRole('alert').filter({hasText:'Invalid name'}).waitFor();
  assert.equal(await input.evaluate(node=>node.readOnly),false);
  let release;const gate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  data.createError=null;data.createPending=()=>gate;
  await input.fill('Corrected');await dialog.getByRole('button',{name:'创建工作区',exact:true}).click();
  assert(await dialog.getByRole('button',{name:'正在创建…'}).isDisabled());
  assert(await dialog.getByRole('button',{name:'取消'}).isDisabled());
  await input.press('Enter');await page.keyboard.press('Escape');assert(await dialog.isVisible());
  release();await dialog.waitFor({state:'hidden'});await settled(page);
  assert.equal(data.creations.length,2);
  assert.notEqual(data.creations[0].request_id,data.creations[1].request_id);
});

test('collapsed and mobile navigation keep workspace creation accessible', async t => {
  const {page,data}=await setup(t);
  await page.goto(endpoint+'/archive');await settled(page);
  await page.locator('#workspace-toggle').click();
  for(const width of [1440,390,320]) {
    await page.setViewportSize({width,height:844});
    const trigger=page.locator('#workspace-create');assert(await trigger.isVisible());
    await trigger.click();const dialog=page.getByRole('dialog',{name:'创建工作区',exact:true});
    assert(await dialog.isVisible());assert(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth));
    await page.keyboard.press('Escape');assert(await trigger.evaluate(node=>node===document.activeElement));
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  assert.equal(data.creations,undefined);
});

test('OpenCSG Drive generates rclone commands for both terminal types and access modes', async t => {
  const {page} = await setup(t);
  await page.route('**/api/opencsg-drive/browse', route => route.fulfill({json:{
    bucket:'example', prefix:"editor's/", user_id:'example', writable:true,
    iam:'http://localhost:19851', s3:'http://localhost:7070', entries:[], sent_shares:[], received_shares:[]
  }}));
  await page.goto(endpoint+'/'); await settled(page);
  await page.locator('#opencsg-drive-nav').click();
  await page.locator('#connect [name=user]').fill('example');
  await page.locator('#connect button').click();
  await page.locator('[data-tab=mount]').click();
  const command = page.locator('#opencsg-drive-page #command');
  await page.locator('#mount-shell').selectOption('powershell');
  const powershell = await command.textContent();
  assert.ok(powershell.includes(String.raw`Join-Path $env:LOCALAPPDATA 'Programs\AgentDrive\app\resources\backend\bin\rclone.exe'`));
  const preflight = powershell.split('Invoke-RestMethod')[0];
  assert.ok(preflight.includes('Test-Path -LiteralPath $rclonePath -PathType Leaf'));
  assert.ok(preflight.includes('Get-Command rclone.exe -CommandType Application'));
  assert.ok(preflight.includes("if (!$rclone) { throw "));
  assert.match(powershell, /& \$rclonePath mount \(':s3:example\/editor''s\/'\)/);
  assert.match(powershell, /--dir-cache-time 250ms --attr-timeout 0s/);
  assert.match(powershell, /--vfs-cache-mode writes --vfs-write-back 0s --poll-interval 0s/);
  assert.match(powershell, /--read-only/);
  await page.locator('#mount-mode').selectOption('rw');
  assert.doesNotMatch(await command.textContent(), /--read-only/);
  await page.locator('#mount-shell').selectOption('sh');
  assert.match(await command.textContent(), /Darwin\) set -- nfsmount .* -o actimeo=1 -o nonegnamecache --dir-cache-time 1s/);
  assert.match(await command.textContent(), /Linux\) set -- mount2 --dir-cache-time 250ms --attr-timeout 250ms/);
});
