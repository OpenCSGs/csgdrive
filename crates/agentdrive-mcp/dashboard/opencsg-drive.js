import {createFileViewer} from './opencsg-drive-file.js';
import {icon} from './ui.js';

const page = document.getElementById('opencsg-drive-page');
const $ = id => page.querySelector('#' + id);
const form = $('connect');
let connection, view, selection;
let floor = '', busy = false;

function node(tag, value) {
  const el = document.createElement(tag);
  if (value !== undefined) el.textContent = value;
  return el;
}
function button(label, fn, style = '') {
  const el = node('button', label);
  el.type = 'button'; el.className = style; el.addEventListener('click', fn);
  return el;
}
function status(message = '', error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}
async function request(action, body) {
  const response = await fetch('/api/opencsg-drive/' + action, {
    method:'POST', headers:{'Content-Type':'application/json'}, cache:'no-store',
    body:JSON.stringify({...connection, ...body})
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Error(data?.error?.message || '请求失败，HTTP ' + response.status);
  }
  if (action === 'file') return response;
  return response.status === 204 ? null : response.json();
}
async function run(fn) {
  if (busy) return;
  busy = true; form.inert = true; $('connected').inert = true; $('disconnect').disabled = true;
  status('正在读取存储数据…');
  try { await fn(); status(); } catch (err) { status(err.message, true); }
  finally { busy = false; form.inert = false; $('connected').inert = false; $('disconnect').disabled = false; }
}
async function browse(bucket, prefix = '', base = '', more = false) {
  const data = await request('browse', {bucket, prefix, cursor:more ? view.cursor : null});
  if (more) data.entries = view.entries.concat(data.entries);
  view = data; floor = base;
  $('connect-panel').hidden = true; $('connected').hidden = false; $('disconnect').hidden = false;
  $('subtitle').textContent = data.user_id + ' · ' + data.iam;
  render();
}
function openDirectory(bucket, path, base = '') {
  run(async () => { await browse(bucket,path,base); tab('files'); });
}
function tab(id) {
  page.querySelectorAll('[data-tab]').forEach(b => {
    const active = b.dataset.tab === id;
    b.setAttribute('aria-pressed', String(active)); $(b.dataset.tab).hidden = !active;
  });
}
const openFile = createFileViewer({
  read: file => request('file', file),
  save: async (file, etag, body) => {
    const query = new URLSearchParams({...connection, ...file});
    const response = await fetch('/api/opencsg-drive/file?' + query, {
      method:'PUT', headers:{'If-Match':etag, 'Content-Type':'application/octet-stream'}, body
    });
    if (!response.ok) {
      const message = await response.json().catch(() => null);
      throw Error(message?.error?.message || '保存失败，HTTP ' + response.status);
    }
    run(() => browse(view.bucket, view.prefix, floor));
  }
});
function renderFiles() {
  const nav = $('crumbs');
  nav.replaceChildren(button(view.bucket + '/' + floor, () => openDirectory(view.bucket,floor,floor)));
  if (view.bucket !== view.user_id) {
    nav.prepend(button(view.user_id, () => openDirectory(view.user_id, '')), node('span', '/'));
  }
  let current = floor;
  for (const part of view.prefix.slice(floor.length).split('/').filter(Boolean)) {
    current += part + '/';
    const path = current;
    nav.append(node('span','/'), button(part, () => openDirectory(view.bucket,path,floor)));
  }
  const own = view.user_id === view.bucket;
  const body = $('entries'); body.replaceChildren();
  for (const entry of view.entries) {
    const row = node('tr'), title = node('td'), actions = node('td');
    const name = entry.path.slice(view.prefix.length).replace(/\/$/, '');
    const label = entry.type === 'directory'
      ? button(name, () => openDirectory(view.bucket,entry.path,floor), 'link') : button(name, () => openFile(view.bucket, entry.path), 'link');
    label.classList.add('filename'); label.prepend(icon(entry.type === 'directory' ? 'folder' : 'file'));
    title.append(label);
    const permissions = new Map();
    for (const grant of own ? view.sent_shares : view.received_shares) {
      if (grant.bucket !== view.bucket || !(grant.type === 'directory' ? entry.path.startsWith(grant.path) : grant.path === entry.path)) continue;
      if (permissions.get(grant.grantee_user_id) !== 'rw') permissions.set(grant.grantee_user_id,grant.permission);
    }
    if (own) actions.append(button('分享', () => edit(entry)));
    row.append(title, node('td', entry.type === 'directory' ? '—' : new Intl.NumberFormat('zh-CN').format(entry.size) + ' B'),
      node('td', Array.from(permissions, ([user,mode]) => user+' · '+mode).join('，') || '—'), actions);
    body.append(row);
  }
  $('empty-files').hidden = view.entries.length > 0;
  $('more').hidden = !view.cursor;
}
function renderShares(id, grants, sent) {
  const root = $(id); root.replaceChildren();
  if (!grants.length) { root.append(node('p',sent ? '还没有发出的分享。' : '还没有收到分享。')); return; }
  const table=node('table'), head=table.createTHead().insertRow(), body=table.createTBody();
  for (const text of ['桶 / 路径',sent?'接收人':'所有者','权限','操作']) head.append(node('th',text));
  for (const grant of grants) {
    const row=body.insertRow(), path=row.insertCell(), actions=node('td');
    const text=grant.bucket + '/' + grant.path;
    if (grant.type==='directory') path.append(button(text,()=>openDirectory(grant.bucket,grant.path,sent?'':grant.path),'link'));
    else path.append(button(text, () => openFile(grant.bucket, grant.path), 'link'));
    row.insertCell().textContent=sent ? grant.grantee_user_id : grant.owner_user_id;
    row.insertCell().textContent=grant.permission;
    if (sent) actions.append(button('修改',()=>edit(grant)),button('取消分享',()=>edit(grant,true)));
    row.append(actions);
  }
  const scroll=node('div'); scroll.className='scroll'; scroll.append(table); root.append(scroll);
}
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function mountCommand() {
  const windows = $('mount-shell').value === 'powershell';
  const readOnly = $('mount-mode').value === 'r';
  // PowerShell recognizes typographic quotes as string delimiters too.
  const literal = windows
    ? value => "'" + value.replaceAll("'", "''").replace(/[‘’‚‛]/g, c => "' + [char]" + c.charCodeAt(0) + " + '") + "'"
    : quote;
  const rclonePath = ':s3:' + view.bucket + (view.prefix ? '/' + view.prefix : '');
  const infoUrl = new URL(view.iam + '/opencsg/v1/getinfo');
  infoUrl.searchParams.set('user_id', view.user_id);
  const remote = literal(rclonePath), endpoint = literal(view.s3);
  const options = '--s3-provider Other --s3-env-auth --s3-force-path-style --s3-no-check-bucket --s3-directory-markers --s3-region us-east-1 --vfs-cache-mode writes --vfs-write-back 0s --poll-interval 0s' + (readOnly ? ' --read-only' : '');
  if (windows) return [
    '& {',
    "  $ErrorActionPreference = 'Stop'",
    "  $rclonePath = Join-Path $env:LOCALAPPDATA 'Programs\\AgentDrive\\app\\resources\\backend\\bin\\rclone.exe'",
    '  if (!(Test-Path -LiteralPath $rclonePath -PathType Leaf)) {',
    '    $rclone = Get-Command rclone.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1',
    "    if (!$rclone) { throw '找不到 rclone.exe。请安装或修复 AgentDrive，或将 rclone 加入 PATH。' }",
    '    $rclonePath = $rclone.Path',
    '  }',
    '  $keys = (Invoke-RestMethod -Uri (' + literal(infoUrl.href) + ')).credentials',
    "  if (!$keys.access_key_id -or !$keys.secret_access_key) { throw 'IAM returned incomplete S3 credentials' }",
    "  $parent = Join-Path $HOME 'mnt'",
    '  $mountDir = Join-Path $parent (' + literal(view.bucket) + ')',
    '  [IO.Directory]::CreateDirectory($parent) | Out-Null',
    '  $previousKey = $env:RCLONE_S3_ACCESS_KEY_ID',
    '  $previousSecret = $env:RCLONE_S3_SECRET_ACCESS_KEY',
    '  try {',
    '    $env:RCLONE_S3_ACCESS_KEY_ID = $keys.access_key_id',
    '    $env:RCLONE_S3_SECRET_ACCESS_KEY = $keys.secret_access_key',
    '    & $rclonePath mount (' + remote + ') $mountDir --config NUL --dir-cache-time 250ms --attr-timeout 0s --s3-endpoint (' + endpoint + ') ' + options,
    '  } finally {',
    '    $env:RCLONE_S3_ACCESS_KEY_ID = $previousKey',
    '    $env:RCLONE_S3_SECRET_ACCESS_KEY = $previousSecret',
    '  }',
    '}'
  ].join('\n');
  return [
    '(','  set -eu',
    '  keys=$(curl -fsS '+quote(infoUrl.href)+')',
    '  AWS_ACCESS_KEY_ID=$(printf "%s" "$keys" | jq -er '+quote('.credentials.access_key_id')+')',
    '  AWS_SECRET_ACCESS_KEY=$(printf "%s" "$keys" | jq -er '+quote('.credentials.secret_access_key')+')',
    '  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY','  unset keys AWS_SESSION_TOKEN',
    '  mount_dir="$HOME/mnt"/'+quote(view.bucket),'  mkdir -p "$mount_dir"',
    '  case "$(uname -s)" in',
    '    Darwin) set -- nfsmount --addr 127.0.0.1:0 -o locallocks -o actimeo=1 -o nonegnamecache --dir-cache-time 1s'+(readOnly?' -o ro':'')+' ;;',
    '    Linux) set -- mount2 --dir-cache-time 250ms --attr-timeout 250ms ;;',
    '    *) echo "Supported platforms: macOS and Linux" >&2; exit 1 ;;',
    '  esac',
    '  rclone "$@" '+remote+' "$mount_dir" --config /dev/null --s3-endpoint '+endpoint+' '+options,
    ')'
  ].join('\n');
}
function render() {
  renderFiles(); renderShares('sent',view.sent_shares,true); renderShares('received',view.received_shares,false);
  $('mount-path').textContent='挂载目录：'+view.bucket+'/'+view.prefix;
  const select=$('mount-mode'); select.querySelector('[value="rw"]').disabled=!view.writable;
  if (!view.writable) select.value='r';
  $('command').textContent=mountCommand();
}
function edit(item, revoke=false) {
  selection={item,revoke};
  $('dialog-title').textContent=revoke?'取消分享':item.share_id?'修改分享':'分享'+(item.type==='directory'?'目录':'文件');
  $('dialog-path').textContent=(item.bucket || view.bucket)+'/'+item.path+(revoke?' · '+item.grantee_user_id:'');
  $('grant-fields').hidden=revoke; $('grant-fields').disabled=revoke;
  $('grantee').value=item.grantee_user_id || ''; $('grantee').readOnly=Boolean(item.share_id);
  $('permission').value=item.permission || 'r'; $('form-error').textContent='';
  $('submit-share').textContent=revoke?'确认取消':'保存分享';
  $('dialog').showModal();
}
form.onsubmit = e => {
  e.preventDefault();
  connection = {
    user_id: form.elements.user.value.trim(),
    address: form.elements.address.value.trim(),
    s3_address: form.elements.s3_address.value.trim()
  };
  run(async () => { await browse(); tab('files'); });
};
$('disconnect').onclick=()=>{
  view=null; connection=null; floor=''; $('connected').hidden=true; $('disconnect').hidden=true; $('connect-panel').hidden=false;
  $('subtitle').textContent='连接 VersityGW，浏览个人桶和分享给你的文件。'; $('command').textContent=''; status(); form.elements.user.focus();
};
page.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>tab(b.dataset.tab));
$('drive-refresh').onclick=()=>run(()=>browse(view.bucket,view.prefix,floor));
$('more').onclick=()=>run(()=>browse(view.bucket,view.prefix,floor,true));
$('mount-shell').value = /Windows/i.test(navigator.userAgent) ? 'powershell' : 'sh';
$('mount-shell').onchange = $('mount-mode').onchange=()=>{$('command').textContent=mountCommand();};
$('copy').onclick=async()=>{try {await navigator.clipboard.writeText(mountCommand()); status('挂载命令已复制。');} catch {status('请选中命令并复制。');}};
$('dismiss').onclick=()=>$('dialog').close();
$('share-form').onsubmit=async e=>{
  e.preventDefault();
  if (busy) return;
  const {item,revoke}=selection;
  $('submit-share').disabled=true; $('dismiss').disabled=true; $('connected').inert=true; $('disconnect').disabled=true; busy=true;
  try {
    if (revoke) await request('revoke',{share_id:item.share_id});
    else await request('share',{path:item.path,type:item.type,permission:$('permission').value,grantee_user_id:$('grantee').value.trim()});
    try {await browse(view.bucket,view.prefix,floor);status(revoke?'已取消分享。':'分享已保存。');}
    catch(err) {status('分享操作已完成，刷新列表失败：'+err.message,true);}
    $('dialog').close();
  } catch(err) {$('form-error').textContent=err.message;}
  finally {busy=false; $('connected').inert=false; $('disconnect').disabled=false; $('submit-share').disabled=false; $('dismiss').disabled=false;}
};
$('dialog').oncancel=e=>{if(busy)e.preventDefault();};
