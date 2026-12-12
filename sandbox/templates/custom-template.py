"""Build a CSGClaw template with the configured worker and publish its tested disk."""
import datetime
import gzip
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import uuid

SCRIPTS = Path(__file__).resolve().parent / 'assistant'
API = 'https://api.github.com/repos/OpenCSGs/csgclaw/releases'
ARCH = {'arm64': 'arm64', 'aarch64': 'arm64', 'x86_64': 'amd64'}[platform.machine()]
MAC = sys.platform == 'darwin'


def github(url):
    request = urllib.request.Request(url, headers={'User-Agent': 'rubber-desktop', 'Accept': 'application/vnd.github+json',
                                                   'Accept-Encoding': 'gzip'})
    with urllib.request.urlopen(request, timeout=40) as response:
        if response.headers.get('Content-Encoding') == 'gzip':
            with gzip.GzipFile(fileobj=response) as stream:
                return json.load(stream)
        return json.load(response)


def asset(release):
    name = 'csgclaw_%s_linux_%s.tar.gz' % (release['tag_name'], ARCH)
    return next((a for a in release['assets'] if a['name'] == name and
                 re.fullmatch('sha256:[0-9a-f]{64}', a.get('digest') or '')), None)


def releases(page):
    entries = github(API + '?per_page=10&page=' + str(page))
    return dict(tags=[r['tag_name'] for r in entries if not r['draft'] and asset(r)], more=len(entries) == 10)


def file_digest(path):
    value = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def progress(message):
    print(message, file=sys.stderr, flush=True)


def download(tag, output, cache):
    release = github(API + '/tags/' + urllib.parse.quote(tag, safe=''))
    item = asset(release)
    if release['draft'] or not item:
        raise ValueError('该版本缺少对应的 Linux 发布包或 SHA-256 校验值')
    expected = item['digest'].split(':')[1]
    cache.mkdir(mode=0o700, exist_ok=True)
    cached = cache / expected
    if not cached.exists() or file_digest(cached) != expected:
        digest = hashlib.sha256()
        size, reported = 0, -1
        with urllib.request.urlopen(item['browser_download_url'], timeout=90) as response, output.open('xb') as target:
            for chunk in iter(lambda: response.read(1024 * 1024), b''):
                digest.update(chunk)
                target.write(chunk)
                size += len(chunk)
                percent = 100 * size // max(1, item['size'])
                if percent != reported:
                    progress('正在下载 GitHub Release：%d%%' % percent)
                    reported = percent
        if size != item['size'] or digest.hexdigest() != expected:
            raise ValueError('GitHub 发布包校验失败')
        output.replace(cached)
    os.link(cached, output)


def copy_binary(source, target):
    with Path(source).open('rb') as src, target.open('xb') as dest:
        head = src.read(20)
        machine = 183 if ARCH == 'arm64' else 62
        if len(head) != 20 or head[:6] != b'\x7fELF\x02\x01' or int.from_bytes(head[18:20], 'little') != machine:
            raise ValueError('请选择 Linux %s 的 %s 二进制文件' % (ARCH, target.name))
        dest.write(head)
        shutil.copyfileobj(src, dest)


def prepare_disk(config, base, target, inputs, cpu, memory):
    disk = target / 'ubuntu.ext4'
    flags = ['-c'] if MAC else ['--reflink=auto', '--sparse=always']
    subprocess.run(['/bin/cp', *flags, base['image'], disk], check=True)
    kernel = Path(base['kernel'])
    if not MAC:
        pvm = Path('/sys/module/kvm_pvm').exists()
        selected = kernel.with_name('vmlinux-pvm' if pvm else 'vmlinux-bm')
        if pvm or selected.exists():
            kernel = selected
    console = 'hvc0' if MAC else 'ttyS0'
    cmdline = ('console=%s root=/dev/vda rw rootwait init=/bin/sh -- -c '
               '"/bin/mount -t virtiofs rubber-input /mnt && exec /bin/sh /mnt/prepare-template.sh"' % console)
    # Use a short private path for the worker socket on macOS.
    with tempfile.TemporaryDirectory(dir='/tmp', prefix='rubber-') as work:
        work = Path(work)
        serial = work / 'serial.log'
        serial.touch()
        vm = dict(cpus=dict(boot_vcpus=cpu, max_vcpus=cpu), memory=dict(size=memory << 30, shared=True),
                  payload=dict(kernel=str(kernel), cmdline=cmdline), disks=[dict(path=str(disk))],
                  serial=dict(mode='File', file=str(serial)), console=dict(mode='Null'),
                  fs=[dict(tag='rubber-input', socket='', backendfs_config=dict(shared_dir=str(inputs), read_only=True, writeback=False))],
                  vsock=dict(cid=3, socket=str(work / 'vsock.sock')))
        vm_file = work / 'vm.json'
        vm_file.write_text(json.dumps(vm))
        with (work / 'worker.log').open('w+') as log, subprocess.Popen(
                [config['worker'], vm_file], stdin=subprocess.PIPE, stdout=log, stderr=log) as worker:
            try:
                deadline = time.monotonic() + 240
                with serial.open(errors='replace') as stream:
                    while True:
                        for line in stream:
                            if line.startswith('RUBBER_TEMPLATE_RESULT '):
                                result = json.loads(line.partition(' ')[2])
                                if 'error' in result:
                                    raise ValueError(result['error'])
                                return result
                            if 'Kernel panic' in line:
                                raise ValueError('模板验证系统启动失败：' + line.strip()[:200])
                        if worker.poll() is not None:
                            log.seek(0)
                            raise ValueError('模板验证未完成：' + log.read()[-300:])
                        if time.monotonic() > deadline:
                            raise ValueError('模板验证超时')
                        time.sleep(0.25)
            finally:
                worker.stdin.close()
                try:
                    worker.wait(10)
                except subprocess.TimeoutExpired:
                    worker.kill()


def create(config, req):
    catalog = Path(config['directory']) / 'custom-templates'
    catalog.mkdir(mode=0o700, exist_ok=True, parents=True)
    bases = list(config.get('templates', []))
    bases.extend(json.loads(p.read_text()) for p in catalog.glob('custom-*/template.json'))
    base = next((b for b in bases if b['id'] == req['base'] and b['profile'] == 'ubuntu-csgclaw'), None)
    if not base:
        raise ValueError('请选择有效的 CSGClaw 基础模板')
    name = req['name'].strip()
    if not name or len(name) > 80:
        raise ValueError('模板名称需要包含 1 至 80 个字符')
    cpu, memory = req['cpu'], req['memory']
    if type(cpu) != int or not 1 <= cpu <= (os.cpu_count() or 1) or type(memory) != int or not 1 <= memory <= req['max_memory']:
        raise ValueError('CPU 或内存超出本机允许的范围')
    template_id = 'custom-' + uuid.uuid4().hex
    final = catalog / template_id
    with tempfile.TemporaryDirectory(dir=catalog, prefix='.prepare-') as staging:
        staging = Path(staging)
        inputs, output = staging / 'input', staging / 'output'
        inputs.mkdir()
        output.mkdir()
        for file in ['prepare-template.py', 'prepare-template.sh', 'assistant-service.py']:
            shutil.copyfile(SCRIPTS / file, inputs / file)
        shutil.copyfile(SCRIPTS.parent / 'guest-helper.py', inputs / 'guest-helper.py')
        metadata = dict(name=name, built_at=datetime.datetime.now(datetime.timezone.utc).isoformat())
        (inputs / 'metadata.json').write_text(json.dumps(metadata))
        if req['source'] == 'release':
            download(req['tag'], inputs / 'release.tar.gz', catalog / 'releases')
        elif req['source'] == 'local':
            copy_binary(req['binary'], inputs / 'csgclaw')
            if req.get('cli'):
                copy_binary(req['cli'], inputs / 'csgclaw-cli')
        else:
            raise ValueError('请选择 CSGClaw 来源')
        progress('正在使用指定的 CPU 和内存启动助手验证…')
        result = prepare_disk(config, base, output, inputs, cpu, memory)
        template = dict(base, id=template_id, version=result['version'], image=str(final / 'ubuntu.ext4'),
                        vcpus=cpu, memory_gib=memory)
        (output / 'ubuntu.template.json').write_text(json.dumps(result['manifest'], ensure_ascii=False))
        (output / 'template.json').write_text(json.dumps(template))
        output.rename(final)
    return dict(id=template_id, version=result['version'])


if __name__ == '__main__':
    def stop(signum, frame):
        raise SystemExit(1)
    signal.signal(signal.SIGTERM, stop)
    try:
        if sys.argv[1] == 'releases':
            print(json.dumps(releases(int(sys.argv[2]))))
        else:
            print(json.dumps(create(json.loads(Path(sys.argv[2]).read_text()), json.load(sys.stdin))))
    except Exception as error:
        sys.exit('创建模板失败：' + str(error))
