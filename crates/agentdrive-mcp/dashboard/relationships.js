import { createRelationshipDetail } from './relationship-detail.js';

export function createRelationshipsView({api, element, container, onMount, onSave, onUnmount}) {
  const details = createRelationshipDetail({element});
  const short = value => value?.slice(0, 8) || '—';
  const states = {preparing:'准备中', ready:'已挂载', paused:'已暂停', released:'已释放', recovery_required:'待恢复'};
  const heading = element('div', 'relationship-footer');

  const selection = element('p'); selection.id = 'relationship-selection';
  heading.append(selection);
  const form = element('form', 'relationship-filters');
  const fields = {};
  function field(name, label, options) {
    const wrapper = element('label'); wrapper.append(element('span','filter-label',label));
    const input = element(options ? 'select' : 'input');
    input.id = `relationship-${name}`;
    if (options) for (const [value, text] of options) {
      const option = element('option', '', text); option.value = value; input.append(option);
    }
    else { input.type = 'text'; input.placeholder = '全部'; input.spellcheck = false; input.autocomplete = 'off'; }
    fields[name] = input; wrapper.append(input); form.append(wrapper); return input;
  }
  const search = field('search', '搜索分支、目录或短 ID'); search.type = 'search'; search.maxLength = 256;
  search.placeholder = '搜索分支、目录、使用者或 ID';
  search.parentElement.className = 'relationship-search search-field';
  search.parentElement.prepend(element('span','search-icon'));
  field('branch', '分支', [['', '全部分支']]);
  field('mounted', '本机挂载情况', [['', '全部状态'], ['true', '已挂载'], ['false', '未挂载或未就绪']]);
  const apply = element('button', 'small-action', '查询'); apply.type = 'submit';
  const reset = element('button','secondary','清空筛选'); reset.type = 'button';
  const advanced = element('details', 'relationship-advanced');
  const summary = element('summary');
  summary.append(element('span','filter-icon'), element('span','','更多筛选'));
  advanced.append(summary);
  const advancedFields = element('div', 'relationship-advanced-fields');
  field('owner_location', '写入节点', [['', '全部节点']]);
  field('mount_state', '具体挂载状态', [['', '不限状态'], ...Object.entries(states)]);
  field('mount_location', '挂载位置', [['', '全部已知位置']]);
  field('mount', '完整挂载 ID');
  field('include_released', '历史挂载', [['', '隐藏已释放挂载'], ['true', '包含已释放挂载']]);
  const advancedNames = ['owner_location', 'mount_state', 'mount_location', 'mount', 'include_released'];
  for (const name of advancedNames) advancedFields.append(fields[name].parentElement);
  advanced.append(advancedFields); form.append(advanced,apply,reset);
  const confirm = element('dialog','revision-dialog unmount-dialog');
  confirm.setAttribute('aria-labelledby','unmount-title');
  const prompt = element('h2','','卸载本机目录？'); prompt.id = 'unmount-title';
  const path = element('p'), cancel = element('button','secondary','取消'), proceed = element('button','primary','确认卸载');
  cancel.type = proceed.type = 'button'; cancel.autofocus = true;
  const actions = element('div','mount-create-actions'); actions.append(cancel,proceed);
  confirm.append(prompt,path,actions); cancel.onclick = () => confirm.close();
  const note = element('p', 'relationship-note', '挂载目录和默认分支仅记录本机信息。远端挂载、远端默认分支及机器在线状态未知。');
  const status = element('p', 'relationship-status'); status.id = 'relationship-status'; status.setAttribute('role', 'status');
  const wrap = element('div', 'mount-table-wrap');
  const table = element('table', 'relationship-table'); table.id = 'relationship-table';
  const header = element('tr');
  for (const text of ['分支','挂载目录','状态','操作']) {
    const cell = element('th', '', text); cell.scope = 'col'; header.append(cell);
  }
  const head = element('thead'); head.append(header);
  const body = element('tbody'); body.id = 'relationship-list'; table.append(head, body); wrap.append(table);
  const more = element('button', 'secondary relationship-more', '继续加载'); more.type = 'button'; more.hidden = true;
  more.id = 'relationship-more';
  const reload = element('button', 'secondary', '重新载入关系'); reload.type = 'button'; reload.id = 'relationship-reload'; reload.hidden = true;
  heading.prepend(status); heading.append(note);
  container.replaceChildren(form, wrap, more, heading, reload, confirm);
  let workspace = null, current = null, next = null, generation = 0, controller = null, applied = {}, busy = false, loading = false;
  let rendered = new Map(), mountable = new Set();

  function clear() {
    generation++; controller?.abort(); controller = null;
    details.clear(); confirm.close();
    workspace = null; current = null; next = null; loading = false; rendered.clear(); body.replaceChildren();
    more.hidden = true; reload.hidden = true; status.textContent = ''; selection.textContent = '';
    for (const input of Object.values(fields)) input.value = '';
    applied = {};
  }
  function value(parent, text, className = '') {
    const node = element('small', className, text); parent.append(node); return node;
  }
  function row(entry, location) {
    const {branch, mount} = entry, owner = branch.ownership;
    const row = element('tr'); row.dataset.branch = branch.id;
    if (mount) row.dataset.mount = mount.id;
    const name = element('td','mount-branch'), title = element('strong','',branch.name || short(branch.id));
    title.title = branch.name || branch.id; name.append(title);
    if (current.selected_branch === branch.id) value(name,'本机默认分支');
    if (branch.state === 'stopped') value(name,'已停止写入');
    if (branch.state === 'deleted') value(name,'已删除');
    if (branch.state === 'available') {
      value(name,'写权限可领取');
      value(name,`最近持有权限的 location · ${short(owner.location)}`);
    } else if (owner.location !== location) {
      value(name, `${owner.source === 'remote_reference' ? '远端观测记录' : '其他节点'} · ${short(owner.location)}`);
    }
    const directory = element('td', 'mount-directory');
    const state = element('td', 'mount-status');
    if (mount) {
      const path = element('code','mount-path',mount.path); path.title = mount.path;
      directory.append(path);
      const info = [mount.access === 'read_only' ? '只读' : '读写', mount.principal];
      if (mount.revision) info.push(`固定版本 ${short(mount.revision)}`);
      value(directory,info.filter(Boolean).join(' · '));
      state.append(element('span',`mount-state ${mount.state}`, states[mount.state] || mount.state));
    } else {
      directory.append(element('span','mount-none',owner.location === location ? '—' : '远端挂载未知'));
      state.append(element('span','mount-state unmounted','未挂载'));
    }
    const actionCell = element('td'), buttons = element('div','relationship-actions');
    function action(label, fn, id) {
      const button = element('button','secondary',label); button.type = 'button'; button.disabled = busy;
      button.dataset.mountAction = 'true'; button.onclick = fn; button.id = id;
      buttons.append(button); return button;
    }
    if (mount && mount.state !== 'released' && mount.access === 'read_write' && onSave) {
      action('保存版本', () => onSave(mount), `save-${mount.id}`);
    } else if (!mount && onMount && mountable.has(branch.id)) {
      action('挂载', () => onMount(branch.id), `attach-${branch.id}`);
    }
    const detail = element('button','secondary','查看详情');
    details.bind(detail, workspace, entry); buttons.append(detail);
    if (mount && mount.state !== 'released' && onUnmount) {
      const button = action('卸载', () => {
        path.textContent = `${branch.name || short(branch.id)} · ${mount.path}`;
        proceed.onclick = () => { confirm.close(); onUnmount(mount); };
        confirm.dataset.key = `${branch.id}:${mount.id}`; confirm.showModal();
      }, `unmount-${mount.id}`);
      button.classList.add('unmount');
    }
    actionCell.append(buttons); row.append(name,directory,state,actionCell);
    return row;
  }
  function display(result, mode) {
    const previous = current;
    current = result; next = result.next;
    const selected = result.entries.find(entry => entry.branch.id === result.selected_branch)?.branch.name;
    selection.textContent = `本机节点 ${short(result.observing_location)} · 默认分支 ${selected || short(result.selected_branch)}`;
    selection.title = selection.textContent;
    const scroll = {left:window.scrollX, top:window.scrollY};
    const focus = document.activeElement;
    const updated = new Map();
    const nodes = result.entries.map(entry => {
      const key = `${entry.branch.id}:${entry.mount?.id || ''}`;
      const signature = JSON.stringify([entry, result.selected_branch, mountable.has(entry.branch.id)]);
      const old = rendered.get(key);
      const node = old?.signature === signature ? old.node : row(entry, result.observing_location);
      updated.set(key, {node, signature});
      return node;
    });
    const changed = rendered.size !== updated.size || [...updated].some(([key, value]) => rendered.get(key)?.signature !== value.signature);
    if (confirm.open && !updated.has(confirm.dataset.key)) confirm.close();
    if (changed || mode === 'replace') {
      body.replaceChildren(...nodes);
      if (focus?.isConnected) focus.focus({preventScroll:true});
      window.scrollTo(scroll);
    }
    rendered = updated;
    details.update(workspace, result.entries);
    const summary = result.total ? `已显示 ${result.entries.length} / ${result.total} 条已知关系` : '没有符合条件的已知关系。';
    const message = mode === 'refresh' && previous && changed ? `关系已更新，${summary}` : summary;
    if (status.textContent !== message) status.textContent = message;
    more.hidden = !next; reload.hidden = true;
  }
  async function load(mode = 'replace') {
    if (!workspace || mode === 'refresh' && loading) return;
    const append = mode === 'append';
    const request = ++generation; controller?.abort(); controller = new AbortController();
    const signal = controller.signal;
    const params = new URLSearchParams({limit:'50'});
    for (const [name, value] of Object.entries(applied)) if (value) params.set(name, value);
    if (append && next) params.set('cursor', next);
    if (mode === 'replace') { details.clear(); current = null; next = null; rendered.clear(); body.replaceChildren(); more.hidden = true; }
    if (mode !== 'refresh') status.textContent = '正在读取关系…';
    more.disabled = true; reload.disabled = true; loading = true;
    try {
      const endpoint = `/api/workspaces/${encodeURIComponent(workspace)}/relationships`;
      const result = await api(`${endpoint}?${params}`, {signal});
      if (request !== generation) return;
      if (mode === 'refresh') {
        const visible = current?.entries.length || 0;
        while (result.next && result.entries.length < visible) {
          params.set('cursor', result.next);
          const page = await api(`${endpoint}?${params}`, {signal});
          if (request !== generation) return;
          result.entries.push(...page.entries); result.next = page.next;
        }
      } else if (append) result.entries = [...(current?.entries || []), ...result.entries];
      display(result, mode);
    } catch (error) {
      if (request !== generation || error.name === 'AbortError') return;
      if (error.code === 'TARGET_MOVED' && current) {
        status.textContent = '关系已变化，当前列表保持显示，请重新载入。';
        reload.hidden = false; more.hidden = true;
      } else {
        status.textContent = `关系查询失败：${error.message}${current ? '；保留当前列表。' : ''}`;
        reload.hidden = false;
      }
    } finally { if (request === generation) { loading = false; more.disabled = false; reload.disabled = false; } }
  }
  async function show(snapshot) {
    if (!snapshot) { clear(); return; }
    const changed = workspace !== snapshot.workspace.id;
    if (changed) clear();
    workspace = snapshot.workspace.id;
    const automatic = snapshot.capabilities?.collaboration_enabled && snapshot.capabilities.remote_configured && snapshot.capabilities.automatic_collaboration;
    mountable = new Set(snapshot.branches.filter(b => b.state !== 'deleted' && (automatic || (b.local_available ?? b.local))).map(b => b.id));
    const selected = fields.branch.value;
    const options = new Map(snapshot.branches.map(branch => [branch.id, branch.name]));
    for (const branch of snapshot.remote_branches || []) if (!options.has(branch.branch)) options.set(branch.branch, branch.metadata?.name || branch.branch);
    fields.branch.replaceChildren();
    for (const [id, name] of [['', '全部分支'], ...options]) {
      const option = element('option', '', name); option.value = id; fields.branch.append(option);
    }
    fields.branch.value = options.has(selected) ? selected : '';
    const owners = new Set([snapshot.location, ...snapshot.branches.map(branch => branch.owner), ...(snapshot.remote_branches || []).map(branch => branch.owner)]);
    for (const [name, values] of [['owner_location', [['', '全部节点'], ...[...owners].filter(Boolean).map(id => [id, `${id === snapshot.location ? '本机' : '其他节点'} · ${short(id)}`])]], ['mount_location', [['', '全部已知位置'], [snapshot.location, '本机']]]]) {
      const value = fields[name].value;
      fields[name].replaceChildren(...values.map(([id, text]) => new Option(text, id)));
      if (values.some(([id]) => id === value)) fields[name].value = value;
    }
    if (changed) {
      const params = new URLSearchParams(location.search);
      for (const [name, input] of Object.entries(fields)) input.value = params.get(`rel_${name}`) || '';
      applied = Object.fromEntries(Object.entries(fields).map(([name, input]) => [name, input.value.trim()]));
      advanced.open = advancedNames.some(name => applied[name]);
      advanced.classList.toggle('filtered',advanced.open);
    }
    await load(changed || !current ? 'replace' : 'refresh');
  }
  function applyFilters() {
    applied = Object.fromEntries(Object.entries(fields).map(([name, input]) => [name, input.value.trim()]));
    advanced.classList.toggle('filtered',advancedNames.some(name => applied[name]));
    const url = new URL(location.href);
    for (const [name, value] of Object.entries(applied)) {
      if (value) url.searchParams.set(`rel_${name}`, value); else url.searchParams.delete(`rel_${name}`);
    }
    history.replaceState(null, '', url.pathname + url.search); load();
  }
  form.onsubmit = event => { event.preventDefault(); applyFilters(); };
  reset.onclick = () => { advanced.open = false; for (const input of Object.values(fields)) input.value = ''; applyFilters(); };
  more.onclick = () => load('append');
  reload.onclick = () => load(current ? 'refresh' : 'replace');
  function setBusy(value) { busy = value; for (const button of body.querySelectorAll('[data-mount-action]')) button.disabled = value; }
  return {show, clear, setBusy};
}
