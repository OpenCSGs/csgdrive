import { renderDocument } from './file-preview.js';

const formats = {
  png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp',
  bmp:'image/bmp', avif:'image/avif', pdf:'application/pdf',
  mp3:'audio/mpeg', wav:'audio/wav', ogg:'audio/ogg', mp4:'video/mp4', webm:'video/webm',
};
function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}
function decodeText(bytes, partial) {
  try {
    const text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes, {stream:partial});
    return /[\u0000-\u0008\u000e-\u001f]/.test(text) ? null : text;
  } catch { return null; }
}
function editedText(original, value) {
  const endings = original.match(/\r\n|\r|\n/g) || [];
  const fallback = endings[0] || '\n';
  let line = 0;
  return value.replace(/\n/g, () => endings[line++] || fallback);
}

export function createFileViewer({read, save}) {
  const get = name => document.getElementById('drive-file-' + name);
  const dialog = get('dialog'), preview = get('preview'), editor = get('editor');
  const edit = get('edit'), replace = get('replace'), input = get('input'), submit = get('save');
  const status = get('status');
  let current, objectUrl, saving = false;

  function reset() {
    current = null;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    preview.replaceChildren();
    editor.value = ''; input.value = '';
    preview.hidden = false; editor.hidden = edit.hidden = replace.hidden = submit.hidden = true;
    status.textContent = ''; submit.disabled = true;
  }
  function close() {
    if (saving) return;
    if (!submit.hidden && !submit.disabled && !window.confirm('放弃未保存的修改？')) return;
    dialog.close();
  }
  get('close').onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  dialog.onclose = reset;
  edit.onclick = () => {
    preview.hidden = edit.hidden = true;
    editor.hidden = submit.hidden = false;
    editor.value = current.text;
    current.initial = editor.value;
    editor.focus();
  };
  editor.oninput = () => { submit.disabled = editor.value === current.initial; };
  input.onchange = () => {
    submit.hidden = false;
    submit.disabled = !input.files.length;
  };
  submit.onclick = async () => {
    const file = current;
    const body = editor.hidden ? input.files[0] : new Blob([editedText(file.text, editor.value)]);
    if (!body || saving) return;
    if (body.size > file.limit) { status.textContent = '文件超过网页保存大小限制，请使用 GeeseFS 编辑。'; return; }
    saving = true; dialog.inert = true;
    status.textContent = '正在保存…';
    try {
      await save(file.location, file.etag, body);
      if (current === file) dialog.close();
    } catch (error) {
      if (current === file) status.textContent = error.message;
    } finally { saving = false; dialog.inert = false; }
  };

  return async function openFile(bucket, path) {
    reset();
    const file = {location:{bucket, path}};
    current = file;
    get('name').textContent = bucket + '/' + path;
    status.textContent = '正在读取文件…';
    dialog.showModal();
    try {
      const response = await read(file.location);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (current !== file || !dialog.open) return;
      const size = Number(response.headers.get('x-file-size'));
      const partial = size > bytes.length;
      file.etag = response.headers.get('etag');
      file.limit = Number(response.headers.get('x-edit-limit'));
      const writable = file.etag && response.headers.get('x-file-writable') === 'true';
      status.textContent = (writable ? '读写' : '只读') + ' · ' + size.toLocaleString() + ' B';
      if (partial) status.textContent += ' · 仅预览文件开头，完整文件可通过 GeeseFS 打开。';
      const ext = path.split('.').pop().toLowerCase();
      const supplied = response.headers.get('x-file-type')?.split(';')[0];
      const mime = Object.values(formats).includes(supplied) ? supplied : Object.hasOwn(formats, ext) ? formats[ext] : null;
      file.text = mime ? null : decodeText(bytes, partial);
      if (file.text !== null) {
        const doc = ['md','markdown'].includes(ext) && bytes.length < 256 * 1024
          ? renderDocument(file.text, element) : element('pre', '', file.text);
        preview.append(doc);
        edit.hidden = !writable || partial;
      } else {
        if (mime && !partial) {
          objectUrl = URL.createObjectURL(new Blob([bytes], {type:mime}));
          if (mime === 'application/pdf') {
            const link = element('a', '', '打开 PDF 预览');
            link.href = objectUrl; link.target = '_blank'; link.rel = 'noopener noreferrer';
            preview.append(link);
          } else {
            const tag = mime.startsWith('image/') ? 'img' : mime.split('/')[0];
            const media = element(tag);
            if (tag === 'img') media.alt = path;
            else media.controls = true;
            media.src = objectUrl;
            preview.append(media);
          }
        } else {
          const hex = Array.from(bytes.subarray(0, 256), byte => byte.toString(16).padStart(2, '0')).join(' ');
          preview.append(element('p', 'note', '文件开头的十六进制内容'), element('pre', '', hex));
        }
        replace.hidden = !writable || partial;
      }
    } catch (error) { if (current === file) status.textContent = error.message; }
  };
}
