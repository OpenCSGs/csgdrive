"""验证两个内核版本的复制、校验记录和参数检查。"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[2] / 'sandbox/templates/install-kernels.sh'


class InstallKernelsTest(unittest.TestCase):
    def test_copies_both_variants_and_records_checksums(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output = root / 'output'
            output.mkdir()
            for name in ['vmlinux-bm', 'vmlinux-pvm']:
                (root / name).write_bytes(name.encode())
            subprocess.run(['bash', str(SCRIPT), str(root / 'vmlinux-bm'), str(output)], check=True)
            manifest = json.loads((output / 'kernels.json').read_text())
            for mode, name in [('kvm', 'vmlinux-bm'), ('pvm', 'vmlinux-pvm')]:
                self.assertEqual((output / name).read_bytes(), name.encode())
                self.assertEqual(manifest[mode], {
                    'file': name, 'sha256': hashlib.sha256(name.encode()).hexdigest(),
                })
            self.assertEqual((output / 'vmlinux').read_bytes(), b'vmlinux-bm')

    def test_kvm_only_and_invalid_explicit_pvm(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output = root / 'output'
            output.mkdir()
            kernel = root / 'vmlinux'
            kernel.write_bytes(b'kvm')
            command = ['bash', str(SCRIPT), str(kernel), str(output)]
            subprocess.run(command, check=True)
            self.assertEqual(set(json.loads((output / 'kernels.json').read_text())), {'kvm'})
            for invalid in [root / 'missing', root]:
                with self.subTest(pvm=invalid):
                    empty = root / ('out-' + invalid.name)
                    empty.mkdir()
                    result = subprocess.run(['bash', str(SCRIPT), str(kernel), str(empty), str(invalid)],
                                            capture_output=True)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(list(empty.iterdir()), [])

    def test_apple_worker_uses_only_the_supplied_native_kernel(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output = root / 'template'
            output.mkdir()
            kernel = root / 'Image'
            kernel.write_bytes(b'native-kernel')
            (root / 'vmlinux-pvm').write_bytes(b'pvm')
            env = dict(os.environ, SANDBOX_KERNEL_MODE='vz')
            command = ['bash', str(SCRIPT), str(kernel), str(output)]
            subprocess.run(command, env=env, check=True)
            self.assertEqual(json.loads((output / 'kernels.json').read_text()), {
                'vz': {'file': 'vmlinux', 'sha256': hashlib.sha256(kernel.read_bytes()).hexdigest()}})
            self.assertEqual((output / 'vmlinux').read_bytes(), kernel.read_bytes())
            self.assertFalse((output / 'vmlinux-pvm').exists())
            self.assertNotEqual(subprocess.run(command + [str(root / 'vmlinux-pvm')],
                                               env=env, capture_output=True).returncode, 0)

    def test_rejects_pvm_as_kvm(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pvm = root / 'vmlinux-pvm'
            pvm.write_bytes(b'pvm')
            result = subprocess.run(['bash', str(SCRIPT), str(pvm), str(root)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)


if __name__ == '__main__':
    unittest.main()
