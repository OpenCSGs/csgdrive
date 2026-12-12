export function openCustomTemplate({ element, base, saved }) {
  const api = window.rubberTemplates;
  const dialog = element('dialog', 'revision-dialog sandbox-create-dialog');
  dialog.setAttribute('aria-label', '从现有模板创建');
  const header = element('div', 'revision-dialog-heading');
  header.append(element('h2', '', '从现有模板创建'));
  const form = element('form', 'sandbox-create-form');
  function field(title, control) {
    const label = element('label', 'management-field');
    label.append(element('span', '', title), control);
    form.append(label);
    return label;
  }
  const name = element('input');
  name.required = true; name.maxLength = 80;
  name.placeholder = '例如 CSGClaw 开发版';
  field('模板名称', name);
  const source = element('select');
  function option(select, value, title) {
    const node = element('option', '', title); node.value = value; select.append(node);
  }
  option(source, 'release', 'GitHub Release'); option(source, 'local', '本地二进制');
  field('CSGClaw 来源', source);
  const tags = element('select');
  const tagsField = field('GitHub Release 版本', tags);
  const more = element('button', 'secondary', '加载更多版本');
  more.type = 'button'; form.append(more);
  const files = {};
  function fileField(key, label) {
    const button = element('button', 'secondary', '选择文件'); button.type = 'button';
    button.onclick = async () => {
      try {
        const selected = await api.choose();
        if (selected) { files[key] = selected.id; button.textContent = selected.name; }
      } catch (error) { status.textContent = error.message; }
    };
    return field(label, button);
  }
  const binary = fileField('binary', 'csgclaw');
  const cli = fileField('cli', 'csgclaw-cli（可选）');
  const hint = element('p', 'sandbox-note'); form.append(hint);
  const resources = [];
  for (const [title, value] of [['CPU 核数', base.vcpus], ['内存（GiB）', base.memory_gib]]) {
    const input = element('input'); input.type = 'number'; input.min = '1'; input.step = '1'; input.value = value; input.required = true;
    field(title, input); resources.push(input);
  }
  const status = element('p', 'sandbox-create-feedback'); status.setAttribute('role', 'status');
  const actions = element('div', 'sandbox-actions');
  const cancel = element('button', 'secondary', '取消'); cancel.type = 'button';
  const submit = element('button', 'primary', '创建模板'); submit.type = 'submit'; submit.disabled = true;
  actions.append(cancel, submit); form.append(status, actions); dialog.append(header, form);
  document.body.append(dialog); dialog.showModal(); name.focus();
  let page = 1, hasMore = true, loading = false, building = false, limits;
  cancel.onclick = () => dialog.close();
  dialog.addEventListener('cancel', event => { if (building) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  async function fetchPage() {
    if (loading || !hasMore) return;
    loading = true; more.disabled = true; tags.disabled = !tags.length;
    more.textContent = '正在读取版本…';
    try {
      const result = await api.releases(page);
      for (const tag of result.tags) option(tags, tag, tag);
      page++; hasMore = result.more;
      more.textContent = '加载更多版本';
      if (source.value === 'release') status.textContent = tags.length ? '' : '本页没有适用的 Linux 发布包。';
    } catch (error) {
      more.textContent = '重新读取版本';
      if (source.value === 'release') status.textContent = error.message;
    } finally { loading = false; more.disabled = false; update(); }
  }
  function update() {
    const local = source.value === 'local';
    binary.hidden = cli.hidden = !local;
    tagsField.hidden = local; tags.disabled = local || !tags.length; tags.required = !local;
    more.hidden = local || !hasMore;
    hint.textContent = local ? '选择沙盒使用的 Linux ' + (limits?.arch || '') + ' 文件。未选择 CLI 时沿用基础模板中的版本。' : '安装与沙盒架构匹配的完整发布包。';
    submit.disabled = building || !limits || (!local && !tags.value);
  }
  source.onchange = () => { status.textContent = ''; update(); };
  tags.onchange = update; more.onclick = fetchPage;
  form.onsubmit = async event => {
    event.preventDefault();
    if (building || submit.disabled) return;
    if (source.value === 'local' && !files.binary) { status.textContent = '请选择 csgclaw 二进制文件。'; return; }
    building = true;
    const request = { name: name.value, base: base.id, source: source.value, tag: tags.value, ...files,
      cpu: resources[0].valueAsNumber, memory: resources[1].valueAsNumber };
    for (const control of form.elements) control.disabled = true;
    status.textContent = '正在准备镜像并启动助手验证，请稍候。';
    const unsubscribe = api.onProgress(message => { status.textContent = message; });
    try {
      const result = await api.create(request);
      saved(result);
      building = false; submit.hidden = true; cancel.disabled = false; cancel.textContent = '完成';
      status.textContent = '模板已创建。CSGClaw ' + result.version + (result.shared_drive ? '，共享云盘接口已验证。' : '，此模板未启用共享云盘。');

    } catch (error) {
      building = false;
      for (const control of form.elements) control.disabled = false;
      status.textContent = error.message; update();
    } finally { unsubscribe(); }
  };
  update();
  api.limits().then(value => {
    limits = value;
    resources[0].max = value.cpu; resources[1].max = value.memory;
    update(); void fetchPage();
  }).catch(error => { status.textContent = error.message; });
}
