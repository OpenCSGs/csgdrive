"""Install and check CSGClaw inside a disposable clone of a template disk."""
import json
import os
from pathlib import Path
import pwd
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request

PAYLOAD = Path('/mnt')
BIN = Path('/opt/csgclaw/bin')
ORIGIN = 'http://csgclaw.00000000-0000-4000-8000-000000000001.00000000-0000-4000-8000-000000000002.localhost:18080'


def install():
    if (PAYLOAD / 'release.tar.gz').exists():
        # Only the verified official Linux release is supplied as an archive.
        shutil.rmtree(BIN.parent)
        subprocess.run(['tar', '--no-same-owner', '-xzf', PAYLOAD / 'release.tar.gz', '-C', '/opt'], check=True)
    else:
        for name in ('csgclaw', 'csgclaw-cli'):
            if (PAYLOAD / name).exists():
                shutil.copyfile(PAYLOAD / name, BIN / name)
                (BIN / name).chmod(0o755)


def check():
    user = pwd.getpwnam('user')
    with tempfile.TemporaryDirectory(dir='/run') as home, socket.socket(socket.AF_UNIX) as listener:
        os.chown(home, user.pw_uid, user.pw_gid)
        options = dict(user=user.pw_uid, group=user.pw_gid, extra_groups=[], cwd=home,
                       env=dict(HOME=home, PATH=str(BIN) + ':' + os.defpath, LANG='C.UTF-8'))
        version = subprocess.check_output([BIN / 'csgclaw', '--version'], text=True, timeout=20, **options).strip()
        subprocess.run([BIN / 'csgclaw-cli', '--version'], stdout=subprocess.DEVNULL, timeout=20, check=True, **options)
        config = Path(home, '.csgclaw')
        config.mkdir()
        (config / 'config.toml').write_text('[server]\nlisten_addr = "127.0.0.1:18080"\nno_auth = true\nshow_upgrade = false\n')
        for p in (config, config / 'config.toml'):
            os.chown(p, user.pw_uid, user.pw_gid)
        command = [str(BIN / 'csgclaw'), '--endpoint', ORIGIN, 'serve', '--no-browser']
        runtime_file = Path('/etc/agentdrive-runtime.json')
        runtime = json.loads(runtime_file.read_text())
        shared = False
        if runtime.get('shared_drive'):
            help_text = subprocess.run([BIN / 'csgclaw', 'serve', '--help'], capture_output=True, text=True, timeout=20, **options)
            # Some builds hide the internal flag in help. Probe the parser directly.
            if '--shared-drive-fd' in help_text.stdout or subprocess.run(
                    [BIN / 'csgclaw', 'serve', '--shared-drive-fd', '3', '--help'],
                    capture_output=True, timeout=20, **options).returncode == 0:
                shared = True
                listener.bind('/run/template-check.sock')
                listener.listen()
                command += ['--shared-drive-fd', str(listener.fileno())]
        process = subprocess.Popen(command, pass_fds=(listener.fileno(),) if shared else (),
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
        try:
            for _ in range(120):
                if process.poll() is not None:
                    raise ValueError('所选 CSGClaw 无法使用沙盒助手的启动参数')
                try:
                    with urllib.request.urlopen('http://127.0.0.1:18080/healthz', timeout=1) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(0.25)
            else:
                raise ValueError('CSGClaw 启动检查超时')
            if shared:
                from http.client import HTTPResponse
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(5)
                    client.connect('/run/template-check.sock')
                    client.sendall(('POST /api/v1/local/drive/personal HTTP/1.1\r\nHost: ' + ORIGIN[7:]
                                    + '\r\nOrigin: ' + ORIGIN + '\r\nSec-Fetch-Site: same-origin\r\n'
                                    + 'Content-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}').encode())
                    response = HTTPResponse(client)
                    response.begin()
                    # An empty template has no Hub account. This response identifies the
                    # account check reached after the shared listener accepted the request.
                    body = response.read(8192)
                    if response.status != 200 and not (response.status == 401 and b'drive_login_required' in body):
                        raise ValueError('共享云盘接口检查失败 (HTTP %d)' % response.status)
        finally:
            process.terminate()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        if runtime.get('shared_drive') and not shared:
            runtime['shared_drive'] = False
            runtime_file.write_text(json.dumps(runtime))
        return dict(version=version.removeprefix('csgclaw version ').strip(), shared_drive=shared)


if __name__ == '__main__':
    try:
        install()
        result = check()
        manifest = json.loads(Path('/opt/agentdrive-template.json').read_text())
        manifest.update(json.loads((PAYLOAD / 'metadata.json').read_text()))
        manifest.pop('csgclaw_commit', None)
        manifest['tools'] = [s for s in manifest['tools'] if not s.startswith(('CSGClaw ', '共享云盘入口', '云盘入口随'))]
        manifest['tools'].append('CSGClaw ' + result['version'])
        manifest['tools'].append('共享云盘入口已验证' if result['shared_drive'] else '云盘入口随 CSGClaw 版本提供')
        Path('/opt/agentdrive-template.json').write_text(json.dumps(manifest, ensure_ascii=False))
        result['manifest'] = manifest
    except Exception as exc:
        result = dict(error=str(exc))
    print('RUBBER_TEMPLATE_RESULT ' + json.dumps(result), flush=True)
