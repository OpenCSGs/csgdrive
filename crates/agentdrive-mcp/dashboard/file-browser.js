import { icon } from './ui.js';
import { renderDocument } from './file-preview.js';

export function createFileBrowser({api, element, container, directoryHost, onNavigate, onMounts}) {
  const body = element('section', 'branch-files-body');
  const toolbar = element('div', 'branch-files-toolbar');
  const refresh = element('button', 'secondary', '刷新文件'); refresh.type = 'button';
  const directory = element('nav', 'branch-directory'); directory.setAttribute('aria-label', '目录路径');
  const count = element('span', 'count-badge', '0');
  if (directoryHost) {
    directoryHost.append(directory);
    refresh.replaceChildren(icon('refresh')); refresh.title = '刷新文件'; refresh.setAttribute('aria-label', '刷新文件');
    toolbar.append(element('h2', '', '文件'), count, refresh);
  } else toolbar.append(directory, refresh);
  const status = element('p', 'changes-status'); status.setAttribute('role', 'status');
  const mountPolicy = element('p', 'changes-status'); mountPolicy.hidden = true;
  const layout = element('div', 'changes-layout');
  const sidebar = element('div', 'changed-files');
  const list = element('div', 'branch-file-list'); list.setAttribute('aria-label', '分支文件列表');
  const more = element('button', 'secondary', '加载更多文件'); more.type = 'button'; more.hidden = true;
  const filter = element('input', 'file-filter'); filter.type = 'search'; filter.placeholder = '筛选当前目录'; filter.setAttribute('aria-label', '筛选已载入的当前目录文件');
  const hiddenLabel = element('label', 'hidden-files-toggle');
  const hiddenFiles = element('input'); hiddenFiles.type = 'checkbox'; hiddenLabel.append(hiddenFiles, document.createTextNode('显示隐藏文件'));
  const filterLabel = element('label','search-field');
  filterLabel.append(icon('search'),filter);
  if (directoryHost) sidebar.append(toolbar, filterLabel, list, more, hiddenLabel);
  else sidebar.append(filter, hiddenLabel, list, more);
  const preview = element('div', 'diff-preview branch-file-preview'); preview.setAttribute('aria-live', 'polite');
  layout.append(sidebar, preview);
  if (!directoryHost) body.append(toolbar);
  body.append(mountPolicy, status, layout); container.append(body);
  let context = null, path = '/', version = null, cursor = null, request = null, fileRequest = null, selected = null, changed = false, entries = [];
  let previewPath = null, previewMode = 'reading', loadedPages = 0, restoreSelection = null;
  let imageURL = null, mountRequest = null;
  const imageTypes = {png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',bmp:'image/bmp',avif:'image/avif',ico:'image/x-icon'};
  function releaseImage() { if (imageURL) { URL.revokeObjectURL(imageURL); imageURL = null; } }
  function clear() {
    mountRequest?.abort(); mountPolicy.hidden = true; mountPolicy.textContent = '';
    context = null; entries = []; selected = null; request?.abort(); fileRequest?.abort();
    releaseImage();
    previewPath = null; previewMode = 'reading'; loadedPages = 0; restoreSelection = null;
    list.replaceChildren(); preview.replaceChildren(); status.replaceChildren(); directory.replaceChildren();
    more.hidden = true;
  }
  function base() { return `/api/workspaces/${encodeURIComponent(context.workspace)}/branches/${encodeURIComponent(context.branch.id)}`; }
  function failure(target, error, retry) {
    if (error.name === 'AbortError') return;
    const message = error.status === 409 ? '分支内容已更新，请点击“刷新文件”重新读取。' : error.message;
    target.replaceChildren(element('p', 'changes-error', message));
    const button = element('button', 'secondary', error.status === 409 ? '刷新文件' : '重新加载'); button.type = 'button';
    button.onclick = error.status === 409 ? () => navigate(path, true) : retry; target.append(button);
  }
  function hex(bytes, offset) {
    const lines = [];
    for (let i = 0; i < bytes.length; i += 16) {
      const chunk = bytes.subarray(i, i + 16);
      lines.push((offset+i).toString(16).padStart(8, '0') + '  ' + Array.from(chunk, value => value.toString(16).padStart(2, '0')).join(' '));
    }
    return lines.join('\n');
  }
  function metadata(entry) {
    const heading = element('div','preview-heading');
    const title = element('h3','branch-file-path',entry.path);
    title.title = entry.path;
    const bytes = entry.inode.size.toLocaleString() + ' 字节';
    const saved = entry.dirty ? '当前工作内容' : '本机已保存';
    heading.append(title,element('p','diff-metadata', directoryHost && !entry.dirty ? bytes : `${bytes} · ${saved}`));
    preview.replaceChildren(heading); preview.scrollTop = 0;
  }
  async function viewImage(entry, current, type) {
    metadata(entry);
    if (entry.inode.size > 20 * 1024 * 1024) {
      preview.append(element('p', 'changes-status', '图片超过 20 MiB，请在 Sandbox 桌面中打开。'));
      return;
    }
    const progress = element('p', 'changes-status', '正在读取图片…'); preview.append(progress);
    const endpoint = base(), expectedVersion = version, chunks = [];
    let offset = 0;
    while (offset < entry.inode.size) {
      const size = Math.min(262144, entry.inode.size - offset);
      const query = new URLSearchParams({path:entry.path, version:expectedVersion, offset, size});
      const bytes = new Uint8Array(await api(`${endpoint}/file?${query}`, {signal:current.signal, binary:true}));
      if (current.signal.aborted) return;
      if (!bytes.length || bytes.length > size) throw new Error('图片内容不完整，请刷新文件后重试。');
      chunks.push(bytes); offset += bytes.length;
      progress.textContent = `正在读取图片… ${Math.round(offset / entry.inode.size * 100)}%`;
    }
    const image = element('img'); image.alt = entry.path.split('/').at(-1);
    imageURL = URL.createObjectURL(new Blob(chunks, {type})); image.src = imageURL;
    try { await image.decode(); }
    catch { if (!current.signal.aborted) throw new Error('图片无法显示，文件可能已损坏或格式不受支持。'); }
    if (current.signal.aborted) return;
    progress.textContent = `${image.naturalWidth} × ${image.naturalHeight} 像素`;
    const frame = element('div', 'branch-image-frame'); frame.append(image);
    const actions = element('div', 'branch-image-actions');
    const download = element('a', 'secondary', '下载图片'); download.href = imageURL; download.download = image.alt;
    actions.append(download); preview.append(frame, actions);
  }
  async function view(entry, button, offsets = [0]) {
    if (previewPath !== entry.path) previewMode = 'reading';
    previewPath = entry.path;
    button = [...list.children].find(node => node.dataset.path === entry.path) || button;
    selected?.classList.remove('active'); selected?.setAttribute('aria-pressed', 'false');
    selected = button; button.classList.add('active'); button.setAttribute('aria-pressed', 'true');
    fileRequest?.abort(); fileRequest = new AbortController(); const current = fileRequest;
    releaseImage();
    const offset = offsets.at(-1);
    preview.replaceChildren(element('p', 'changes-status', '正在读取文件…'));
    try {
      const extension = entry.path.split('.').at(-1).toLowerCase();
      const imageType = Object.hasOwn(imageTypes, extension) ? imageTypes[extension] : null;
      if (imageType) { await viewImage(entry, current, imageType); return; }
      const query = new URLSearchParams({path:entry.path, version, offset, size:65536});
      const bytes = new Uint8Array(await api(`${base()}/file?${query}`, {signal:current.signal, binary:true}));
      if (current.signal.aborted) return;
      const inode = entry.inode;
      const final = offset + bytes.length >= inode.size;
      let text = null, consumed = bytes.length;
      if (!bytes.includes(0)) {
        for (let trim = 0; trim <= (final ? 0 : 3) && trim < bytes.length + 1; trim++) {
          try { text = new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, bytes.length-trim)); consumed -= trim; break; }
          catch { /* Try a complete UTF-8 character boundary at the end of this chunk. */ }
        }
      }
      metadata(entry);
      const range = inode.size === 0 ? '空文件（0 字节）' : `字节 ${offset + 1}–${offset + consumed} / ${inode.size}`;
      if (text === null || !final || offset > 0 || inode.size === 0) preview.append(element('p', 'changes-status', `${range}${text === null ? ' · 二进制或非 UTF-8 内容，显示十六进制' : ''}`));
      const source = element('pre', 'branch-file-content', text === null ? hex(bytes, offset) : text);
      if (text !== null && /\.(md|markdown)$/i.test(entry.path)) {
        const document = renderDocument(text, element);
        const switcher = element('div', 'preview-switcher');
        const reading = element('button', 'preview-mode active', '阅读'); reading.type = 'button'; reading.setAttribute('aria-pressed','true');
        const raw = element('button', 'preview-mode', '源码'); raw.type = 'button'; raw.setAttribute('aria-pressed','false');
        const toggle = value => { previewMode = value ? 'reading' : 'source'; document.hidden = !value; source.hidden = value; reading.classList.toggle('active',value); raw.classList.toggle('active',!value); reading.setAttribute('aria-pressed',String(value)); raw.setAttribute('aria-pressed',String(!value)); };
        reading.onclick = () => toggle(true); raw.onclick = () => toggle(false); switcher.append(reading, raw);
        toggle(previewMode === 'reading');
        if (directoryHost) preview.firstChild.append(switcher);
        else preview.append(switcher);
        preview.append(document);
      }
      preview.append(source);
      const navigation = element('div', 'branch-file-navigation');
      if (offsets.length > 1) {
        const previous = element('button', 'secondary', '上一段'); previous.type = 'button'; previous.onclick = () => view(entry, button, offsets.slice(0,-1)); navigation.append(previous);
      }
      if (consumed > 0 && offset + consumed < inode.size) {
        const next = element('button', 'secondary', '下一段'); next.type = 'button'; next.onclick = () => view(entry, button, [...offsets, offset + consumed]); navigation.append(next);
      }
      preview.append(navigation);
    } catch (error) { if (!current.signal.aborted) { releaseImage(); failure(preview, error, () => view(entry, button, offsets)); } }
  }
  function renderEntries() {
    const previousPath = selected?.dataset.path || restoreSelection?.path;
    const filterText = filter.value.toLocaleLowerCase();
    const visible = entries.filter(entry => (hiddenFiles.checked || !entry.path.split('/').at(-1).startsWith('.')) && entry.path.split('/').at(-1).toLocaleLowerCase().includes(filterText))
      .sort((a,b) => Number(b.inode.kind === 'directory') - Number(a.inode.kind === 'directory') || a.path.localeCompare(b.path));
    list.replaceChildren(); selected = null;
    const files = [];
    for (const entry of visible) {
      const isDirectory = entry.inode.kind === 'directory';
      const button = element('button', 'changed-file branch-file'); button.type = 'button'; button.setAttribute('aria-pressed','false'); button.dataset.path = entry.path;
      const symbol = element('span', `file-symbol ${isDirectory ? 'folder' : 'document'}`, isDirectory ? '▰' : /\.(md|txt|markdown)$/i.test(entry.path) ? 'Aa' : /\.(csv|json)$/i.test(entry.path) ? '{}' : '≡'); symbol.setAttribute('aria-hidden','true');
      button.append(symbol, element('span', 'changed-path', entry.path.split('/').at(-1)));
      if (isDirectory && directoryHost) button.append(icon('chevronRight'));
      button.title = isDirectory ? entry.path : `${entry.path} · ${entry.inode.size.toLocaleString()} 字节`;
      button.onclick = isDirectory ? () => navigate(entry.path) : () => view(entry, button);
      list.append(button);
      if (!isDirectory) files.push({entry,button});
      if (!isDirectory && entry.path === previousPath) { selected = button; button.classList.add('active'); button.setAttribute('aria-pressed','true'); }
    }
    count.textContent = visible.length + (cursor ? '+' : '');
    count.title = `已载入 ${entries.length} 项 · 显示 ${visible.length} 项`;
    status.textContent = directoryHost && !changed ? '' : changed ? '分支内容已更新，可点击“刷新文件”读取最新内容。' : `已载入 ${entries.length} 项 · 显示 ${visible.length} 项${cursor ? ' · 还有更多文件' : ''}`;
    if (restoreSelection && cursor && loadedPages < restoreSelection.pages && !selected) return;
    if (selected && restoreSelection) view(files.find(({entry}) => entry.path === previousPath).entry, selected);
    else if (!selected && files.length) { const first = files.find(({entry}) => /\/readme\.md$/i.test(entry.path)) || files.find(({entry}) => /\.(md|txt|json|csv|py)$/i.test(entry.path)) || files[0]; view(first.entry, first.button); }
    else if (!selected) {
      fileRequest?.abort();
      releaseImage();
      const message = entries.length ? visible.length ? '选择目录浏览其中的文件。' : '没有符合筛选条件的文件，可调整筛选或显示隐藏文件。' : '此目录为空。';
      const placeholder = element('div','file-placeholder');
      placeholder.append(icon('folder'), element('p', 'changes-status', message));
      if (!entries.length && directoryHost) placeholder.append(element('small','','在工作目录中添加文件后，点击“刷新文件”。'));
      preview.replaceChildren(placeholder);
    }
  }
  async function page(append = false) {
    request?.abort(); request = new AbortController(); const current = request;
    more.disabled = true;
    try {
      for (;;) {
        const query = new URLSearchParams({path}); if (version) query.set('version', version); if (append && cursor) query.set('after', cursor);
        const data = await api(`${base()}/files?${query}`, {signal:current.signal});
        if (current.signal.aborted) return;
        version = data.version; cursor = data.next; more.hidden = !cursor;
        entries.push(...data.entries); loadedPages++;
        // Restore only previously loaded pages, keeping refresh work bounded.
        if (restoreSelection && cursor && loadedPages < restoreSelection.pages && !entries.some(entry => entry.path === restoreSelection.path)) { append = true; continue; }
        renderEntries(); restoreSelection = null; break;
      }
    } catch (error) { if (!current.signal.aborted) failure(status, error, () => page(append)); }
    finally { if (!current.signal.aborted) more.disabled = false; }
  }
  function renderDirectory() {
    const focused = directory.contains(document.activeElement) ? document.activeElement.dataset.path : null;
    directory.replaceChildren();
    const segment = (name, destination) => {
      const button = element('button', 'directory-segment', name); button.type = 'button';
      button.dataset.path = destination; button.title = destination;
      if (destination === '/') button.setAttribute('aria-label', '根目录');
      if (destination === path) button.setAttribute('aria-current', 'location');
      button.onclick = () => navigate(destination);
      directory.append(button);
      if (focused === destination) button.focus({preventScroll:true});
    };
    segment('/', '/');
    let destination = '';
    path.split('/').filter(Boolean).forEach((name, index) => {
      if (index) { const separator = element('span', 'directory-separator', '/'); separator.setAttribute('aria-hidden', 'true'); directory.append(separator); }
      destination += '/' + name; segment(name, destination);
    });
  }
  async function refreshMountPolicy() {
    mountRequest?.abort();
    const current = new AbortController(); mountRequest = current;
    try {
      const mounts = await api(`${base()}/s3-mounts`, {signal:current.signal});
      if (current.signal.aborted) return;
      onMounts?.(context.branch.id, mounts);
      mountPolicy.hidden = !mounts.length;
      if (!mounts.length) return;
      const session = mounts[0];
      if (session.write_mode === 'serialized') {
        mountPolicy.textContent = `S3 挂载 · ${mounts.length} 个挂载可写。每次写入依次保存；同时修改同一文件时，显示最后一次成功写入的内容。`;
      } else {
        mountPolicy.textContent = session.holder ? `S3 挂载 · 独占写入。当前写入方为 ${session.holder}，其余挂载只读。` : 'S3 挂载 · 独占写入。当前没有写入方。';
      }
    } catch (error) {
      if (current.signal.aborted) return;
      mountPolicy.textContent = `无法读取 S3 挂载状态：${error.message}`;
      mountPolicy.hidden = false;
    }
  }
  function navigate(destination, latest = false) {
    restoreSelection = latest && destination === path && previewPath ? restoreSelection || {path:previewPath, pages:loadedPages} : null;
    if (!restoreSelection) { previewPath = null; previewMode = 'reading'; filter.value = ''; }
    request?.abort(); fileRequest?.abort(); path = destination; cursor = null; selected = null; entries = []; loadedPages = 0;
    releaseImage();
    if (latest) { version = null; changed = false; refreshMountPolicy(); }
    renderDirectory(); onNavigate?.(path);
    count.textContent = '0'; list.replaceChildren(); preview.replaceChildren(); more.hidden = true; status.textContent = '正在读取目录…'; page();
  }
  function show(workspace, branch, destination = '/') {
    clear(); context = {workspace, branch}; navigate(destination, true);
  }
  function update(workspace, branches) {
    if (!context) return;
    const branch = branches.find(value => value.id === context.branch.id && value.state !== 'deleted');
    if (workspace !== context.workspace || !branch) { clear(); return; }
    const expected = `${branch.id}:${branch.authority_epoch}:${branch.generation}:${branch.mutation_seq}`;
    if (version && expected !== version && !changed) { changed = true; status.textContent = '分支内容已更新，可点击“刷新文件”读取最新内容。'; }
  }
  filter.oninput = renderEntries; hiddenFiles.onchange = renderEntries;
  refresh.onclick = () => navigate(path, true); more.onclick = () => page(true);
  return {show, update, clear, refresh:() => context && navigate(path, true)};
}
