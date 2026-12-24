import { icon } from './ui.js';
import { createFileBrowser } from './file-browser.js';
import { branchSyncStatus } from './sync-status.js';

export function createArchivePage({api, element, container}) {
  const empty = element('div','empty-state'); empty.hidden = true;
  empty.append(icon('archive'), element('h2','','暂无可浏览的分支'),element('p','','创建工作区或同步已有分支后，文件会显示在这里。'));
  const workspace = element('div','archive-workspace');
  const branchHeader = element('div','archive-branch-header');
  const branchHeading = element('h2');
  const picker = element('button','small-action branch-picker');
  const branchTitle = element('span','truncate');
  picker.type = 'button'; picker.append(icon('branch'), branchTitle, icon('chevronDown'));
  branchHeading.append(picker);
  const branchesPanel = element('section','workspace-popover archive-branches');
  branchesPanel.id = 'archive-branches'; branchesPanel.popover = 'auto';
  branchesPanel.setAttribute('aria-label', '切换浏览分支');
  picker.popoverTargetElement = branchesPanel;
  const listHeading = element('div','archive-list-heading');
  const branchCount = element('span','count-badge');
  listHeading.append(element('h2','','选择分支'),branchCount);
  const searchLabel = element('label','search-field');
  const search = element('input','archive-branch-search');
  search.type = 'search'; search.placeholder = '查找分支'; search.setAttribute('aria-label','查找分支');
  searchLabel.append(icon('search'),search);
  const branches = element('div','archive-branch-list');
  const note = element('p','archive-branch-note','仅切换浏览内容，已挂载的目录保持原有分支。');
  branchesPanel.append(listHeading, searchLabel, branches, note);
  branchesPanel.onbeforetoggle = event => {
    if (event.newState === 'open') { search.value = ''; renderBranches(); }
  };
  search.autofocus = true;
  branchesPanel.ontoggle = event => {
    if (event.newState === 'open') branches.querySelector('.active')?.scrollIntoView({block:'nearest'});
  };
  const history = element('a','small-action archive-history-link');
  history.append(icon('history'),'版本历史');
  const directoryHost = element('div','archive-directory');
  branchHeader.append(branchHeading, directoryHost, history);
  const states = element('div','archive-states');
  const files = element('div','archive-files');
  workspace.append(branchHeader,files,states);
  container.append(empty,workspace,branchesPanel);
  let snapshot = null, selected = null, project = null, currentPath = '/';
  const s3Mounts = new Map();
  const browser = createFileBrowser({api, element, container:files, directoryHost, onMounts:(id, mounts) => {
    s3Mounts.set(id, mounts);
    if (id === selected) renderContext(snapshot.branches.find(branch => branch.id === id));
  }, onNavigate:path => {
    currentPath = path;
    if (!selected || location.pathname !== '/archive') return;
    const url = new URL(location.href); url.searchParams.set('workspace',project); url.searchParams.set('branch',selected); url.searchParams.set('path',path);
    globalThis.history.replaceState(null,'',url.pathname+url.search);
  }});
  function status(branch) {
    return branchSyncStatus(snapshot, branch);
  }
  function renderBranches() {
    const focused = branches.contains(document.activeElement) ? document.activeElement.dataset.branch : null;
    const active = snapshot.branches.filter(branch => branch.state !== 'deleted');
    branchCount.textContent = active.length; branches.replaceChildren();
    const visible = active.filter(branch => branch.name.toLocaleLowerCase().includes(search.value.toLocaleLowerCase()))
      .sort((a,b) => Number(b.name === 'main')-Number(a.name === 'main') || a.name.localeCompare(b.name));
    for (const branch of visible) {
      const button = element('button',`archive-branch${branch.id === selected ? ' active' : ''}`); button.type = 'button'; button.dataset.branch = branch.id;
      button.setAttribute('aria-pressed',String(branch.id === selected));
      const line = element('span','archive-branch-name'); line.append(element('span','archive-branch-symbol','⑂'),element('span','',branch.name));
      const mounts = snapshot.mounts.filter(mount => mount.branch === branch.id && mount.state === 'ready').length;
      const meta = element('span','archive-branch-meta');
      meta.append(element('span',status(branch).saved ? '' : 'archive-warning',status(branch).saved ? branch.dirty ? '已保存 · 未提交' : '已提交' : '有未保存修改'));
      if (mounts) meta.append(element('span','archive-mount',`${mounts} 个目录使用中`));
      button.append(line,meta); button.title = branch.name;
      if (branch.id === selected) button.append(icon('check'));
      button.onclick = () => {
        branchesPanel.hidePopover(); picker.focus({preventScroll:true});
        if (selected !== branch.id) select(branch.id,'/');
      };
      branches.append(button);
    }
    if (focused) [...branches.children].find(button => button.dataset.branch === focused)?.focus({preventScroll:true});
    if (!visible.length) branches.append(element('p','panel-empty','没有匹配的分支。'));
  }
  function renderContext(branch) {
    branchTitle.textContent = branch.name;
    const source = snapshot.branches.find(value => value.id === branch.source_branch);
    picker.title = source ? `${branch.name} · 来自 ${source.name}` : branch.name;
    picker.setAttribute('aria-label', `切换浏览分支，当前为 ${branch.name}`);
    history.href = '/dashboard?'+new URLSearchParams({workspace:project,branch:branch.id});
    const state = status(branch);
    const mounted = snapshot.mounts.filter(mount => mount.branch === branch.id && mount.state === 'ready');
    const csi = s3Mounts.get(branch.id) || [];
    const indicator = (symbol, value, description, warning = false) => {
      const item = element('span',`archive-state${warning ? ' attention' : ''}`);
      item.append(icon(symbol),element('strong','',value)); item.title = description;
      return item;
    };
    const local = indicator('save',state.saved ? '本机已保存' : '有未保存修改',
      !state.saved ? '正在等待本机保存' : branch.dirty ? '工作内容尚未提交' : '工作内容已提交',!state.saved);
    if (state.saved && branch.dirty) local.append(' · 未提交');
    const remote = indicator('cloud',state.remote,state.confirmed ? '上次确认时与本机内容一致' :
      snapshot.capabilities.remote_configured ? '交接前请确认远端保存结果' : '文件和版本保存在本机',
      snapshot.capabilities.remote_configured && !state.confirmed);
    const mounts = indicator('drive', mounted.length ? `${mounted.length} 个目录使用中` : '当前未挂载',
      mounted.map(mount => mount.path).join('\n') || '查看分支与挂载关系');
    const link = element('a','archive-mount-link');
    link.href = '/mounts?' + new URLSearchParams({workspace:project,branch:branch.id,rel_branch:branch.id});
    link.append(mounts);
    states.replaceChildren(local,remote);
    if (csi.length) {
      const buckets = csi.map(mount => mount.bucket).join(' · ');
      const s3 = indicator('drive', `${csi.length} 个挂载已绑定`, buckets);
      s3.append(element('span', 'archive-buckets', buckets)); states.append(s3);
    }
    if (!csi.length || mounted.length) states.append(link);
  }
  function select(id,path='/') {
    const branch = snapshot.branches.find(value => value.id === id && value.state !== 'deleted');
    if (!branch) return;
    selected = id; renderContext(branch); browser.show(project,branch,path);
  }
  function show(status) {
    const previousProject = project;
    snapshot = status; project = status?.workspace.id || null;
    const active = status?.branches.filter(branch => branch.state !== 'deleted') || [];
    empty.hidden = active.length > 0; workspace.hidden = !active.length;
    if (!active.length) { clear(); empty.hidden = false; return; }
    if (previousProject !== project) { s3Mounts.clear(); selected = null; search.value = ''; }
    const query = new URLSearchParams(location.search);
    const requested = query.get('workspace') === project ? query.get('branch') : null;
    const id = active.find(branch => branch.id === requested)?.id || active.find(branch => branch.id === selected)?.id || active.find(branch => branch.id === status.selected_branch)?.id || active[0].id;
    const path = query.get('workspace') === project && requested === id ? query.get('path') || '/' : '/';
    if (selected !== id || path !== currentPath) select(id,path);
    else { if (branchesPanel.matches(':popover-open')) renderBranches(); renderContext(active.find(branch => branch.id === id)); browser.update(project,active); }
  }
  search.oninput = renderBranches;
  function clear() {
    if (branchesPanel.matches(':popover-open')) branchesPanel.hidePopover();
    s3Mounts.clear(); snapshot = null; selected = null; project = null; browser.clear();
    branches.replaceChildren(); states.replaceChildren(); branchTitle.textContent = '';
    workspace.hidden = true; empty.hidden = true;
  }
  return {show,clear,refresh:browser.refresh};
}
