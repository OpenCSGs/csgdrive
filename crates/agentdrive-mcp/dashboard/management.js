import { icon } from './ui.js';
import { createSandboxControl } from './sandbox.js';
import { createCommandPanel } from './commands.js';
import { createRevisionSource } from './history.js';
import { createCollaborationPanel } from './collaboration.js';

export function createManagementPage({api, element, container, kind, changed, onBusy = () => {}}) {
  const mounts = kind === 'mounts';
  const heading = element('div', 'page-heading management-heading'), intro = element('div');
  const locationLabel = element('span', 'location-label');
  const add = element('button', 'primary'), toggle = element('button','small-action collaboration-toggle');
  const indicator = element('span','connection-dot');
  const mountDialog = mounts && element('dialog','revision-dialog mount-create-dialog');
  if (mounts) {
    heading.classList.add('mount-heading');
    intro.append(element('h2','','本机挂载点'), locationLabel);
    add.id = 'mount-add'; add.type = 'button'; add.setAttribute('aria-haspopup','dialog');
    add.append(icon('plus'),'新增挂载点');
    add.onclick = () => openMount();
    toggle.type = 'button'; toggle.setAttribute('aria-expanded','false'); toggle.setAttribute('aria-controls','collaboration-panel');
    toggle.append(indicator, '自动协作', icon('chevronDown'));
    heading.append(intro, toggle, add);
  } else {
    intro.append(element('div','eyebrow','WORKSPACE BRANCHES'), element('h1','','分支管理'),
      element('p','','从已有成果创建分支，选择本机继续工作的分支。'));
    heading.append(intro,locationLabel);
  }
  const empty = element('div', 'empty-state'); empty.hidden = true;
  empty.append(element('h2', '', '暂无工作区'), element('p', '', '创建或同步工作区后，可以在这里管理挂载和分支。'));
  const content = element('div', 'management-content');
  const formPanel = element('section', 'panel management-create'), formHeader = element('div', 'panel-heading');
  formHeader.append(element('h2', '', mounts ? '新增挂载点' : '创建分支'));
  const form = element('form', 'management-form'); form.id = mounts ? 'mount-create-form' : 'branch-create-form';
  const inputs = {};
  function field(name, label, type = 'select') {
    const group = element('label', 'management-field', label), input = element(type === 'select' ? 'select' : 'input');
    input.id = `${kind}-${name}`; input.required = true;
    if (type !== 'select') { input.type = type; input.autocomplete = 'off'; }
    group.append(input); form.append(group); inputs[name] = input; return input;
  }
  const branchInput = field('branch', mounts ? '挂载分支' : '来源分支');
  const revisionInput = !mounts && field('revision', '来源内容');
  if (mounts) {
    field('path', '本机目录', 'text').placeholder = '/workspace/project';
    field('access', '访问方式');
    for (const [value, label] of [['read_write','读写'],['read_only','只读']]) inputs.access.append(new Option(label, value));
  } else { field('name', '分支名称', 'text').placeholder = 'feat/new-task'; inputs.name.maxLength = 256; }
  if (!mounts) form.insertBefore(inputs.name.closest('label'), revisionInput.closest('label'));
  const hint = element('p', 'management-hint');
  const submit = element('button', 'primary', mounts ? '创建挂载点' : '创建分支'); submit.type = 'submit';
  form.append(hint, submit); formPanel.append(formHeader, form);
  const operationHost = element('div');
  const listing = element('section', 'panel management-list');
  const count = element('span', 'count-badge');
  const rows = element('div', 'management-rows'); rows.id = `${kind}-list`;
  const collaborationHost = element('div');
  content.append(operationHost);
  if (mounts) {
    mountDialog.setAttribute('aria-labelledby','mount-create-title');
    formHeader.firstChild.id = 'mount-create-title';
    const cancel = element('button','secondary','取消'); cancel.type = 'button';
    cancel.onclick = () => mountDialog.close();
    const actions = element('div','mount-create-actions');
    actions.append(cancel,submit); form.append(actions);
    mountDialog.append(formPanel);
    collaborationHost.id = 'collaboration-panel'; collaborationHost.hidden = true;
    toggle.onclick = () => {
      collaborationHost.hidden = !collaborationHost.hidden;
      toggle.setAttribute('aria-expanded', String(!collaborationHost.hidden));
    };
    content.append(collaborationHost,mountDialog);
  } else {
    listing.setAttribute('aria-label','工作区分支');
    const listHeader = element('div','panel-heading');
    listHeader.append(element('h2','','工作区分支'),count); listing.append(listHeader,rows);
    content.append(formPanel,listing);
  }
  container.append(heading, empty, content);
  const collaboration = mounts && createCollaborationPanel({api, element, container:collaborationHost,
    onStatus:(state,description) => {
      indicator.dataset.state = state;
      toggle.title = description;
      toggle.setAttribute('aria-description',description);
    }});
  let snapshot = null, project = null, busy = false;
  const sandboxControls = new Map();
  const source = !mounts && createRevisionSource({api, element, select:revisionInput, form, changed:updateBusy});
  const runner = createCommandPanel({api, element, container:operationHost, scope:kind, changed,
    setBusy:value => { busy = value; updateBusy(); onBusy(value); }});
  const automatic = () => mounts && inputs.access.value === 'read_write' && snapshot?.status.capabilities.collaboration_enabled === true
    && snapshot.status.capabilities.remote_configured && snapshot.status.capabilities.automatic_collaboration;
  function updateBusy() {
    if (mounts) add.disabled = busy || !snapshot;
    for (const input of form.elements) input.disabled = busy || !snapshot;
    for (const button of rows.querySelectorAll('button')) button.disabled = busy || button.dataset.unavailable === 'true';
    if (snapshot && (!eligible().length || !mounts && !revisionInput.value)) submit.disabled = true;
  }
  function eligible() {
    if (!snapshot) return [];
    return snapshot.branches.filter(branch => branch.state !== 'deleted' &&
      (!mounts || automatic() || (branch.local_available ?? branch.local) && (inputs.access.value === 'read_only' || branch.owner === snapshot.status.location && branch.state === 'writable')));
  }
  function openMount(branchId) {
    if (!mounts || !snapshot || busy) return;
    inputs.path.value = '';
    inputs.access.value = 'read_write';
    const requested = new URLSearchParams(location.search).get('branch');
    const fallback = requested || snapshot.status.selected_branch;
    if (branchId) {
      if (!eligible().some(branch => branch.id === branchId)) inputs.access.value = 'read_only';
      const choices = eligible();
      if (!choices.some(branch => branch.id === branchId)) return;
      options(branchInput, choices.map(branch => [branch.id, branch.name]), branchId);
      branchInput.value = branchId;
    } else {
      const choices = eligible();
      options(branchInput, choices.map(branch => [branch.id, branch.name]), fallback);
      branchInput.value = choices.some(branch => branch.id === fallback) ? fallback : choices[0]?.id || '';
    }
    inputs.path.setCustomValidity('');
    sourceOptions(); updateBusy(); mountDialog.showModal(); inputs.path.focus();
  }
  function options(input, values, fallback) {
    const selected = input.value;
    const signature = JSON.stringify(values);
    if (input.dataset.options === signature) return;
    input.replaceChildren(...values.map(([id, label]) => new Option(label, id)));
    input.dataset.options = signature;
    input.value = values.some(([id]) => id === selected) ? selected : values.some(([id]) => id === fallback) ? fallback : values[0]?.[0] || '';
  }
  function sourceOptions() {
    if (!snapshot) return;
    const branch = snapshot.branches.find(branch => branch.id === branchInput.value);
    if (mounts) {
      hint.textContent = !branch ? '当前访问方式没有可用分支，请检查分支权限。' : automatic()
        ? '跟随所选分支，首次修改时申请写权限。'
        : inputs.access.value === 'read_only' && branch && !branch.local
        ? `只读挂载固定到保存版本 ${(branch.autosave_head || branch.formal_head).slice(0,8)}。`
        : inputs.access.value === 'read_only' ? '只读挂载可以查看文件，无法修改内容。'
        : '在这个目录中修改文件会更新对应分支。';
      return;
    }
    source.show(project, branch, snapshot.revisions);
  }
  function action(parent, label, callback, unavailable = false) {
    const button = element('button', 'secondary', label); button.type = 'button';
    button.dataset.unavailable = String(unavailable); button.onclick = callback; parent.append(button); return button;
  }
  function link(parent, label, path, branch) {
    const anchor = element('a', 'management-link', label);
    const params = new URLSearchParams({workspace:project,branch});
    if (path === '/mounts') params.set('create', '1');
    anchor.href = `${path}?${params}`; parent.append(anchor);
  }
  function renderRows() {
    const focusId = document.activeElement?.id;
    rows.replaceChildren();
    const values = snapshot.branches.filter(branch => branch.state !== 'deleted');
    count.textContent = values.length;
    if (!values.length) rows.append(element('p', 'panel-empty', '暂无分支。'));
    for (const item of values) {
      const row = element('article', 'management-row'); row.dataset.branch = item.id;
      const copy = element('div', 'management-row-copy');
      copy.append(element('h3', '', item.name));
      const source = snapshot.branches.find(value => value.id === item.source_branch);
      copy.append(element('p', '', `${item.state === 'available' ? '写权限可领取' : item.owner === snapshot.status.location ? '本机管理写入' : `其他 location ${item.owner.slice(0,8)}`} · ${source ? `来自 ${source.name}` : item.source_branch ? `来自 ${item.source_branch.slice(0,8)}` : '工作区初始分支'}`));
      if (snapshot.status.selected_branch === item.id) copy.append(element('span', 'pill', '本机默认分支'));
      const identifier = element('code', 'management-id', item.id.slice(0,8)); identifier.title = item.id; copy.append(identifier);
      const buttons = element('div', 'management-actions');
      action(buttons, '从此创建', () => { branchInput.value = item.id; sourceOptions(); inputs.name.focus(); formPanel.scrollIntoView({block:'nearest',behavior:'smooth'}); });
      if (item.local && item.owner === snapshot.status.location && item.state === 'writable') {
        action(buttons, '切换使用', () => runner.run('branch_switch', {workspace:project, branch:item.id}, `切换到 ${item.name}`), snapshot.status.selected_branch === item.id).id = `switch-${item.id}`;
        link(buttons, '挂载到目录', '/mounts', item.id);
      }
      link(buttons, '版本历史', '/dashboard', item.id);
      const sandboxKey = `${project}/${item.id}`;
      if (!sandboxControls.has(sandboxKey)) sandboxControls.set(sandboxKey, createSandboxControl({api, element, workspace:project, branch:item.id, branchName:item.name, workspaceName:snapshot.status.workspace.name}));
      const control = sandboxControls.get(sandboxKey); buttons.append(control); control.setBranchName(item.name, snapshot.status.workspace.name); control.refresh();
      row.append(copy, buttons); rows.append(row);
    }
    for (const [key, control] of sandboxControls) {
      if (!control.isConnected) { control.dispose(); sandboxControls.delete(key); }
    }
    if (focusId) document.getElementById(focusId)?.focus({preventScroll:true});
  }
  function show(data) {
    const previous = project; snapshot = data; project = data?.status.workspace.id || null;
    content.hidden = !data; empty.hidden = !!data;
    if (mounts) {
      heading.hidden = !data;
      document.getElementById('relationships-panel').hidden = !data;
      if (previous !== project) {
        mountDialog.close(); collaborationHost.hidden = true; toggle.setAttribute('aria-expanded','false');
      }
    }
    if (!data) { runner.clear(); if (source) source.clear(); if (collaboration) collaboration.clear(); return; }
    if (previous !== project) { form.reset(); for (const input of Object.values(inputs)) delete input.dataset.options; }
    if (mounts) {
      const ready = data.status.mounts.filter(mount => mount.state === 'ready').length;
      locationLabel.textContent = `${ready} 个已就绪`;
      locationLabel.title = `本机节点 ${data.status.location}`;
    } else locationLabel.textContent = `本机 location ${data.status.location.slice(0,8)}`;
    const requested = new URLSearchParams(location.search).get('branch');
    options(branchInput, eligible().map(branch => [branch.id, branch.name]), requested || data.status.selected_branch);
    if (!mounts) hint.textContent = '选择准确的来源内容；创建完成后，可以切换使用或挂载到本机目录。';
    sourceOptions(); if (!mounts) renderRows(); runner.show(project); updateBusy(); if (collaboration) collaboration.show(data);
    if (mounts && previous !== project) {
      const url = new URL(location.href);
      if (url.searchParams.get('create') === '1') {
        url.searchParams.delete('create'); history.replaceState(null,'',url.pathname + url.search);
        openMount(requested);
      }
    }
  }
  function clear() {
    if (mounts) { mountDialog.close(); collaborationHost.hidden = true; toggle.setAttribute('aria-expanded','false'); }
    for (const control of sandboxControls.values()) control.dispose();
    sandboxControls.clear(); snapshot = null; project = null; rows.replaceChildren(); form.reset();
    if (source) source.clear();
    if (collaboration) collaboration.clear();
    runner.clear(); content.hidden = true;
  }
  form.onsubmit = event => {
    event.preventDefault(); if (busy || !snapshot) return;
    const textInput = mounts ? inputs.path : inputs.name;
    textInput.setCustomValidity(textInput.value.trim() ? '' : '请填写有效内容。');
    if (!form.reportValidity()) return;
    if (mounts) {
      const branch = snapshot.branches.find(branch => branch.id === branchInput.value);
      const revision = inputs.access.value === 'read_only' && !branch.local ? branch.autosave_head || branch.formal_head : undefined;
      mountDialog.close();
      runMount('mount_prepare', {workspace:project, branch:branchInput.value, revision, path:inputs.path.value.trim(), access:inputs.access.value, durability:'local'}, '创建挂载点');
    }
    else {
      const source = revisionInput.value === 'working' ? {source_branch:branchInput.value} : {source:revisionInput.value};
      runner.run('branch_create', {workspace:project, name:inputs.name.value.trim(), ...source}, '创建分支');
    }
  };
  branchInput.onchange = sourceOptions;
  (mounts ? inputs.path : inputs.name).oninput = event => event.target.setCustomValidity('');
  if (mounts) {
    inputs.access.onchange = () => {
      options(branchInput, eligible().map(branch => [branch.id, branch.name]), snapshot.status.selected_branch);
      sourceOptions(); updateBusy();
    };
  }
  function runMount(tool, request, label) {
    if (busy || !snapshot) return;
    const pending = runner.run(tool, request, label);
    operationHost.scrollIntoView({block:'nearest'});
    return pending;
  }
  const saveMount = mount => runMount('mount_save', {mount:mount.id, expected_binding_generation:mount.generation, durability:snapshot.status.capabilities.remote_configured ? 'remote' : 'local'}, '保存挂载目录');
  const unmountMount = mount => runMount('mount_unmount', {mount:mount.id, generation:mount.generation}, '卸载本机目录');
  return {show, clear, openMount, saveMount, unmountMount};
}
