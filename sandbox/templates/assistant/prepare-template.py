"""Install and check CSGClaw inside a disposable clone of a template disk."""
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import tempfile
import time
import urllib.request

PAYLOAD = Path('/mnt')
BIN = Path('/opt/csgclaw/bin')
ORIGIN = 'http://csgclaw.00000000-0000-4000-8000-000000000001.00000000-0000-4000-8000-000000000002.localhost:18080'


def install():
    for name in ('assistant-service.py', 'guest-helper.py'):
        shutil.copyfile(PAYLOAD / name, Path('/usr/local/bin') / name)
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
    with tempfile.TemporaryDirectory(dir='/run') as home:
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
        process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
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
        finally:
            process.terminate()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        return version.removeprefix('csgclaw version ').strip()


if __name__ == '__main__':
    try:
        install()
        result = dict(version=check())
        manifest = json.loads(Path('/opt/agentdrive-template.json').read_text())
        manifest.update(json.loads((PAYLOAD / 'metadata.json').read_text()))
        manifest.pop('csgclaw_commit', None)
        manifest['tools'] = [s for s in manifest['tools'] if not s.startswith(('CSGClaw ', '共享云盘入口', '云盘入口随'))]
        manifest['tools'].append('CSGClaw ' + result['version'])
        Path('/opt/agentdrive-template.json').write_text(json.dumps(manifest, ensure_ascii=False))
        result['manifest'] = manifest
    except Exception as exc:
        result = dict(error=str(exc))
    print('RUBBER_TEMPLATE_RESULT ' + json.dumps(result), flush=True)
