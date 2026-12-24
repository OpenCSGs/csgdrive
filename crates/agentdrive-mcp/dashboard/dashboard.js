import { decorateIcon, initializeIcons, icon } from './ui.js';
import { createSandboxesPage } from './sandboxes.js';
import { createWorkspaceActions, createWorkspaceCreator } from './workspace-actions.js';
import { createNavigation } from './navigation.js';
import { createManagementPage } from './management.js';
import { createArchivePage } from './archive.js';
import { createBranchFileViewer } from './branch-files.js';
import { createSettingsPage } from './settings.js';
import { createRevisionViewer } from './revisions.js';
import { createWorkspaceView } from './workspace.js';
import { createRelationshipsView } from './relationships.js';
import { createHistoryList } from './history.js';
import { workspaceSyncStatus } from './sync-status.js';
import { createMergesView } from './merges.js';
const $ = (id) => document.getElementById(id);
initializeIcons();
document.querySelector('.skip-link').onclick = event => { event.preventDefault(); $('main-content').focus(); };
sessionStorage.removeItem('agentdrive-token');
if (new URLSearchParams(location.hash.slice(1)).has('token')) history.replaceState(null, '', location.pathname + location.search);
let snapshot = null;
let currentWorkspace = null;
let selectedBranch = new URLSearchParams(location.search).get('branch');
let loading = false;
let generation = 0;
let remoteTimer = null;
let discoverWorkspaces = true;
const labels = {commit:'Commit', autosave:'自动保存', checkpoint:'检查点', candidate:'合并候选'};
const titles = {commit:'保存工作内容', autosave:'自动保存工作进度', checkpoint:'保存检查点', candidate:'准备合并内容'};
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  if (tag === 'h3' && text) node.title = text;
  decorateIcon(node, className, text);
  return node;
}
function short(id) { return id ? id.slice(0, 8) : '—'; }
function date(ns) { return new Date(ns / 1e6); }
function clock(ns) { return date(ns).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}); }
async function api(path, options = {}) {
  const {binary = false, ...fetchOptions} = options;
  const response = await fetch(path, {...fetchOptions, cache:'no-store'});
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw Object.assign(new Error(result?.error?.message || `请求失败：${response.status}`), {status:response.status, code:result?.error?.code});
  }
  return binary ? response.arrayBuffer() : response.json();
}
function chooseBranch(id) {
  revisionViewer.clear(); selectedBranch = id;
  const url = new URL(location.href); url.searchParams.set('workspace', snapshot.status.workspace.id); url.searchParams.set('branch', id); url.searchParams.delete('path');
  history.replaceState(null, '', url.pathname+url.search); render(false);
}
function branchHistory(branch, revisions) {
  return revisions.filter(revision => revision.branch === branch.id).sort((a,b) => b.created_ns - a.created_ns || a.id.localeCompare(b.id));
}
function branchSaveStatus(branch, revisions) {
  if (!branch.local) {
    return {text:'远端已保存', className:'pill', title:'显示最近一次同步取得的版本。'};
  }
  if (branch.mutation_seq !== branch.saved_seq) {
    return {text:'有未保存修改', className:'pill paused', title:'最新修改尚未保存到本机。'};
  }
  if (!branch.dirty) {
    return {text:'已提交', className:'pill', title:'当前内容与分支的提交基准一致。'};
  }
  const saved = revisions.find(revision => revision.id === (branch.autosave_head || branch.formal_head));
  const title = !saved ? '内容已保存到本机，版本状态暂不可确认。'
    : saved.root.id === branch.working_root.id ? '修改已保存为版本，尚未正式提交。'
    : '内容已保存到本机，正在等待生成自动保存版本。';
  return {text:'已自动保存 · 有未提交修改', className:'pill autosaved', title};
}
async function render(updateTree = true) {
  if (!snapshot) return;
  const focusId = document.activeElement?.id;
  const {status,revisions,summary} = snapshot;
  const branches = snapshot.branches.filter(branch => branch.state !== 'deleted');
  if (!branches.some(branch => branch.id === selectedBranch)) selectedBranch = branches.find(branch => branch.id === status.selected_branch)?.id || branches[0]?.id;
  $('workspace-name').textContent = status.workspace.name;
  $('location').textContent = `本地节点 ${short(status.location)}`;
  $('branch-count').textContent = summary.branch_count;
  $('mount-count').textContent = summary.mount_count;
  $('mount-detail').textContent = `${summary.ready_mount_count} 个就绪 · ${summary.mount_count - summary.ready_mount_count} 个未就绪`;
  $('mounted-branch-count').textContent = summary.mounted_branch_count;
  const sync = workspaceSyncStatus(status);
  $('sync-status').textContent = status.capabilities.remote_configured ? sync.text : '仅本机';
  $('sync-detail').textContent = sync.detail;
  showHistoryTab();
  if (isMerges()) { await mergesView.show(snapshot, selectedBranch); return; }
  if (updateTree) workspaceView.render(snapshot, selectedBranch);
  else workspaceView.select(selectedBranch);
  branchFileViewer.update(status.workspace.id, status.branches);
  const branch = branches.find(branch => branch.id === selectedBranch);
  if (!branch) {
    $('branch-preview').hidden = true;
    $('history-title').textContent = '暂无分支';
    $('history-title').removeAttribute('title');
    $('branch-meta').replaceChildren();
    $('branch-state').hidden = true;
    revisionViewer.clear();
    historyList.clear();
    $('revision-list').replaceChildren(element('div', 'no-revisions', '暂无保存的版本。'));
    $('history-count').textContent = '0';
    return;
  }
  $('history-title').textContent = branch.name;
  $('history-title').title = branch.name;
  $('branch-state').hidden = false;
  const preview = $('branch-preview');
  preview.hidden = !branch.local && !revisions.some(value => value.id === (branch.autosave_head || branch.formal_head));
  preview.replaceChildren(icon(branch.local ? 'folder' : 'history'), branch.local ? '查看文件' : '最近版本');
  preview.onclick = () => showBranch(branch, preview.id);
  $('branch-meta').replaceChildren(element('code','',short(branch.id)));
  const origin = snapshot.origins.find(value => value.branch === branch.id);
  const parent = snapshot.branches.find(value => value.id === origin?.source_branch);
  $('branch-meta').append(element('span','',origin?.workspace_root ? '工作区初始分支' : origin ? `来源 ${parent?.name || short(origin.source_branch)} · ${short(branch.base_revision)}` : '来源信息尚未同步'));
  $('branch-meta').append(element('span','',branch.state === 'available' ? '写权限可领取' : branch.owner === status.location ? '本机分支' : `所属节点 ${short(branch.owner)}`));
  if (branch.state === 'stopped') $('branch-meta').append(element('span', 'pill paused', '已停止写入'));
  const saveStatus = branchSaveStatus(branch, revisions);
  $('branch-state').textContent = saveStatus.text;
  $('branch-state').className = saveStatus.className;
  $('branch-state').title = saveStatus.title;
  await historyList.show(snapshot, branch);
  if (focusId) document.getElementById(focusId)?.focus({preventScroll:true});
}
async function refresh(force=false, automatic=false) {
  const selecting = () => automatic && document.getSelection()?.type === 'Range';
  if (selecting()) return;
  if (loading && !force) return;
  clearTimeout(remoteTimer);
  const request = ++generation; loading = true; $('refresh').disabled = true;
  try {
    let catalogError = null;
    const listing = discoverWorkspaces ? api('/api/workspaces?discover=true').catch(error => {
      catalogError = error; return api('/api/workspaces');
    }) : api('/api/workspaces');
    const [listed] = await Promise.allSettled([listing, isSettings() ? settingsPage.load() : null]);
    if (request !== generation || selecting()) return;
    if (listed.status === 'rejected') throw listed.reason;
    discoverWorkspaces = false;
    const workspaces = listed.value;
    const workspace = navigation.update(workspaces);
    $('error').hidden = !catalogError;
    if (catalogError) $('error').textContent = `远端工作区发现失败，当前显示本机记录：${catalogError.message}`;
    if (isSettings()) { settingsPage.setWorkspaces(workspaces, workspace); return; }
    if (location.pathname === '/sandboxes') {
      await sandboxesPage.load(workspaces.find(item => item.id === workspace) || null);
      if (request !== generation || selecting()) return;
      $('updated').textContent = `${new Date().toLocaleTimeString('zh-CN', {hour12:false})} 已刷新`;
      $('connection').textContent = '已连接本地服务';
      return;
    }
    if (currentWorkspace !== workspace) { clearWorkspace(); currentWorkspace = workspace; }
    $('empty').hidden = workspaces.length > 0; $('panels').hidden = !workspaces.length || isMerges(); $('merges-panel').hidden = !workspaces.length || !isMerges();
    if (!workspaces.length) { snapshot = null; historyList.clear(); revisionViewer.clear(); branchFileViewer.clear(); relationshipsView.clear(); mountsPage.show(null); branchesPage.show(null); archivePage.show(null); mergesView.clear(); $('workspace-name').textContent='暂无工作区'; ['branch-count','mount-count','mounted-branch-count'].forEach(id => $(id).textContent='0'); $('mount-detail').textContent='暂无挂载点'; $('sync-status').textContent='—'; $('sync-detail').textContent='暂无工作区'; }
    else {
      const archive = isArchive();
      const data = await api(`/api/workspaces/${encodeURIComponent(workspace)}${archive ? '/archive' : ''}`);
      if (request !== generation || selecting()) return;
      if (archive) { $('workspace-name').textContent = data.workspace.name; archivePage.show(data); }
      else {
        snapshot = data; $('workspace-name').textContent = data.status.workspace.name;
        if (location.pathname === '/mounts') { mountsPage.show(data); await relationshipsView.show({...data.status, branches:data.branches}); }
        else if (location.pathname === '/branches') branchesPage.show(data);
        else await render();
        if (request !== generation || selecting()) return;
      }
    }
    const remoteError = catalogError || (!isArchive() && snapshot?.remote_error);
    $('error').hidden = !remoteError;
    if (remoteError) $('error').textContent = `远端信息刷新失败，当前显示上次同步结果：${remoteError.message}`;
    const updated = `${new Date().toLocaleTimeString('zh-CN',{hour12:false})} 已刷新`;
    $('updated').textContent = updated;
    const remoteRefresh = !isArchive() && snapshot?.remote_refresh;
    if (remoteRefresh?.refreshing) $('updated').textContent += ' · 正在更新远端信息';
    if (remoteRefresh?.last_success_ns) $('updated').textContent += ` · 远端观察 ${new Date(remoteRefresh.last_success_ns / 1e6).toLocaleTimeString('zh-CN',{hour12:false})}`;
    $('updated').title = $('updated').textContent;
    if ($('app').classList.contains('workspace-view')) $('updated').textContent = updated;
    if (remoteRefresh?.refreshing && !document.hidden) remoteTimer = setTimeout(refreshAutomatically, 1000);
    $('connection').textContent = '已连接本地服务';
  } catch (error) {
    if (request !== generation || selecting()) return;
    $('error').textContent = error.message; $('error').hidden = false; $('connection').textContent = '连接需要检查';
  } finally { if (request === generation) { loading = false; $('refresh').disabled = false; $('app').classList.remove('is-loading'); $('main-content').setAttribute('aria-busy', 'false'); } }
}
const workspaceActions = createWorkspaceActions({api, element, changed: async id => {
  if (!isSettings() && currentWorkspace === id) history.replaceState(null, '', '/archive');
  showPage();
}});
const workspaceCreator = createWorkspaceCreator({api, element, created:workspace => {
  $('workspace-search').value = '';
  history.pushState(null, '', '/archive?'+new URLSearchParams({workspace:workspace.id}));
  showPage();
}});
$('workspace-create').onclick = () => workspaceCreator.show($('workspace-create'));
const navigation = createNavigation({element, $, navigate:showPage, deleteWorkspace:workspaceActions.show});
const sandboxesPage = createSandboxesPage({api, element, container:$('sandboxes-page')});
const settingsPage = createSettingsPage({api, element, $});
const revisionViewer = createRevisionViewer({api, element, onMerge:openMergeRevision});
const historyList = createHistoryList({api, element, list:$('revision-list'), count:$('history-count'), search:$('history-search'), viewer:revisionViewer});
const branchFileViewer = createBranchFileViewer({api, element});
const mountsPage = createManagementPage({api, element, container:$('mounts-management'), kind:'mounts', changed:() => refresh(true), onBusy:value => relationshipsView.setBusy(value)});
const branchesPage = createManagementPage({api, element, container:$('branches-page'), kind:'branches', changed:() => refresh(true)});
const relationshipsView = createRelationshipsView({api, element, container:$('relationships-panel'), onMount:mountsPage.openMount, onSave:mount => mountsPage.saveMount(mount), onUnmount:mount => mountsPage.unmountMount(mount)});
const archivePage = createArchivePage({api, element, container:$('archive-page')});
const mergesView = createMergesView({api, element, container:$('merges-panel'), viewRevision:context => revisionViewer.show(context)});
function isMerges() { return new URLSearchParams(location.search).get('view') === 'merges'; }
function showHistoryTab() {
  const merges = isMerges();
  for (const [id,active] of [['versions-tab',!merges],['merges-tab',merges]]) {
    $(id).setAttribute('aria-selected',String(active)); $(id).tabIndex = active ? 0 : -1;
  }
  document.querySelector('.summary-trigger').hidden = !snapshot;
  $('panels').hidden = merges || !snapshot; $('merges-panel').hidden = !merges || !snapshot;
}
function chooseHistoryTab(merges) {
  const url = new URL(location.href);
  if (merges) url.searchParams.set('view','merges'); else { url.searchParams.delete('view'); url.searchParams.delete('merge'); mergesView.clear(); }
  history.pushState(null,'',url.pathname+url.search); showHistoryTab(); render(!merges);
}
function openMergeRevision(revision) {
  const url = new URL(location.href); url.searchParams.set('view','merges'); url.searchParams.set('revision',revision.id); url.searchParams.delete('merge');
  for (const key of [...url.searchParams.keys()]) if (key.startsWith('merge_')) url.searchParams.delete(key);
  history.pushState(null,'',url.pathname+url.search); mergesView.clear(); showHistoryTab(); render(false);
}
function showBranch(branch, triggerId = `branch-${branch.id}`) {
  if (branch.local) { branchFileViewer.show(snapshot.status.workspace.id, branch, triggerId); return; }
  const revision = snapshot.revisions.find(value => value.id === (branch.autosave_head || branch.formal_head));
  if (revision) showRevision(revision, triggerId);
}
function showRevision(revision, triggerId) {
  const branch = snapshot.branches.find(value => value.id === revision.branch);
  revisionViewer.show({workspace:snapshot.status.workspace.id, revision,
    message:revision.message || titles[revision.kind] || revision.kind,
    sourceBranch:branch?.name || short(revision.branch), isHead:revision.id === branch?.formal_head,
    triggerId});
}
const workspaceView = createWorkspaceView({element, selectBranch:chooseBranch, showBranchFiles:showBranch, showRevision});
function isArchive() { return location.pathname === '/archive' || location.pathname === '/'; }
function isSettings() { return location.pathname === '/settings'; }
async function refreshPage() { await refresh(); }
function refreshAutomatically() { if (!document.hidden) void refresh(false, true); }
function clearWorkspace() {
  snapshot = null;
  historyList.clear(); revisionViewer.clear(); branchFileViewer.clear(); archivePage.clear(); relationshipsView.clear(); mountsPage.clear(); branchesPage.clear(); mergesView.clear();
}
function showPage() {
  $('app').classList.add('is-loading');
  $('main-content').setAttribute('aria-busy', 'true');
  clearTimeout(remoteTimer);
  generation++; loading = false; snapshot = null; $('refresh').disabled = false; $('error').hidden = true;
  clearWorkspace(); sandboxesPage.clear();
  selectedBranch = new URLSearchParams(location.search).get('branch');
  const settings = isSettings(), archive = isArchive(), mounts = location.pathname === '/mounts', branches = location.pathname === '/branches', sandboxes = location.pathname === '/sandboxes';
  $('archive-page').hidden = !archive;
  $('history-page').hidden = settings || archive || mounts || branches || sandboxes;
  $('mounts-page').hidden = !mounts; $('branches-page').hidden = !branches;
  $('settings-page').hidden = !settings;
  $('sandboxes-page').hidden = !sandboxes;
  $('history-breadcrumb').hidden = settings;
  $('global-breadcrumb').hidden = !settings;
  const focusedPage = archive || mounts || !$('history-page').hidden;
  $('app').classList.toggle('workspace-view', focusedPage);
  if (focusedPage) {
    $('page-name').setAttribute('role','heading');
    $('page-name').setAttribute('aria-level','1');
  } else {
    $('page-name').removeAttribute('role');
    $('page-name').removeAttribute('aria-level');
  }
  $('tree-search').value = '';
  if ($('history-summary').matches(':popover-open')) $('history-summary').hidePopover();
  navigation.page();
  $('view-mode').textContent = sandboxes ? '当前工作区' : mounts || branches ? '工作区管理' : '只读浏览';
  showHistoryTab();
  refreshPage();
}
window.addEventListener('popstate', showPage);
$('versions-tab').onclick = () => chooseHistoryTab(false);
$('merges-tab').onclick = () => chooseHistoryTab(true);
for (const id of ['versions-tab','merges-tab']) $(id).addEventListener('keydown',event => {
  if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
  event.preventDefault(); const merges = event.key === 'End' || (event.key !== 'Home' && id === 'versions-tab');
  chooseHistoryTab(merges); $(merges ? 'merges-tab' : 'versions-tab').focus();
});
$('refresh').addEventListener('click', async () => { discoverWorkspaces = true; await refreshPage(); if (isArchive()) archivePage.refresh(); });
if (location.pathname === '/') history.replaceState(null,'','/archive'+location.search);
showPage();
setInterval(refreshAutomatically, 2000);
