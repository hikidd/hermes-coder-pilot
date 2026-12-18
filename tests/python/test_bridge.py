"""Unix socket 桥接及子进程生命周期的隔离回归测试。"""
import asyncio
from contextlib import contextmanager, nullcontext
import importlib.util
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

import httpx

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import hermes_bridge as bridge


def worker(home):
    instance = bridge.Runtime(Path(home))
    try:
        value = instance.ensure()
        print(value['pid'], flush=True)
        sys.stdin.readline()
    finally:
        instance.close()


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='hc-')
        self.home = Path(self.temp.name) / 'home'
        self.home.mkdir()
        self.env = mock.patch.dict(os.environ, {'HOME': str(self.home), 'TMPDIR': self.temp.name,
                                                'HERMES_CODER_TERMINAL_CONFIG': '{}'})
        self.env.start()
        self.tmp = mock.patch.object(bridge.tempfile, 'gettempdir', return_value=self.temp.name)
        self.tmp.start()
        self.instances = []

    def tearDown(self):
        for instance in reversed(self.instances):
            try:
                instance.close()
            except (bridge.BridgeError, OSError):
                pass
            if instance.child and instance.child.poll() is None:
                instance.child.terminate()
                try:
                    instance.child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    instance.child.kill()
                    instance.child.wait()
        self.tmp.stop()
        self.env.stop()
        self.temp.cleanup()

    def instance(self, root=ROOT, *, home=None):
        result = bridge.Runtime(self.home if home is None else home, root)
        self.instances.append(result)
        return result

    def test_real_node_reuse_permissions_and_cleanup(self):
        first, second = self.instance(), self.instance()
        value = first.ensure()
        directory = self.home / 'plugin-data' / 'coder-pilot'
        name = hashlib.sha256(str(directory).encode()).hexdigest()[:24]
        self.assertEqual(Path(value['socket']), directory / 'run' / f'{name}.sock')
        self.assertLess(len(os.fsencode(value['socket'])), 100)
        self.assertFalse(first.legacy_socket_root.exists())
        self.assertEqual(value['pid'], second.ensure()['pid'])
        self.assertEqual(len(second.read_metadata()['clients']), 2)
        for path, mode in ((first.directory, 0o700), (first.socket_root, 0o700),
                           (first.metadata, 0o600), (first.lock_path, 0o600),
                           (first.socket, 0o600)):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
        with httpx.Client(transport=httpx.HTTPTransport(uds=str(first.socket))) as client:
            self.assertEqual(client.get('http://localhost/health').status_code, 401)
            health = client.get('http://localhost/health', headers={'Authorization': 'Bearer ' + value['secret']})
            self.assertEqual(health.json(), {'ready': True, 'pid': value['pid'], 'protocol': 1})
            state = client.get('http://localhost/api/plugins/coder-pilot/state', headers={
                'Authorization': 'Bearer ' + value['secret'],
                'X-Coder-Pilot-Context': bridge.Scope(self.home, 'p', 'u').context})
            self.assertEqual(state.status_code, 200)
            self.assertFalse(state.json()['authenticated'])
        first.close()
        self.assertTrue(second.probe(second.read_metadata()))
        second.close()
        first.child.wait(timeout=5)
        self.assertFalse(first.socket.exists())
        self.assertFalse(first.metadata.exists())

    def test_hermes_group_writable_plugin_data_uses_run_socket(self):
        instance = self.instance()
        parent = self.home / 'plugin-data'
        parent.mkdir()
        parent.chmod(0o775)

        value = instance.ensure()
        path = Path(value['socket'])
        self.assertEqual(path.parent, parent / 'coder-pilot' / 'run')
        self.assertTrue(instance.probe(value))
        for entry, mode in ((parent, 0o775), (instance.directory, 0o700),
                            (path.parent, 0o700), (path, 0o600)):
            self.assertEqual(stat.S_IMODE(entry.stat().st_mode), mode)

    def test_separate_python_process_shares_lease(self):
        first = self.instance()
        value = first.ensure()
        child = subprocess.Popen([sys.executable, '-I', __file__, '--worker', str(self.home)],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 text=True, env=os.environ.copy())
        try:
            self.assertEqual(int(child.stdout.readline()), value['pid'])
            self.assertEqual(len(first.read_metadata()['clients']), 2)
            child.stdin.write('\n')
            child.stdin.flush()
            self.assertEqual(child.wait(timeout=10), 0)
            self.assertTrue(first.probe(first.read_metadata()))
            self.assertEqual(len(first.read_metadata()['clients']), 1)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            for stream in (child.stdin, child.stdout, child.stderr):
                stream.close()

    def test_unknown_socket_and_corrupt_metadata_are_preserved(self):
        instance = self.instance()
        with instance.locked():
            pass
        server = socket.socket(socket.AF_UNIX)
        try:
            server.bind(str(instance.socket))
            inode = instance.socket.stat().st_ino
            with self.assertRaises(bridge.BridgeError) as error:
                instance.ensure()
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertEqual(instance.socket.stat().st_ino, inode)
            instance.metadata.write_text('{broken', encoding='utf-8')
            with self.assertRaises(bridge.BridgeError) as error:
                instance.ensure()
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertEqual(instance.metadata.read_text(), '{broken')
            self.assertEqual(instance.socket.stat().st_ino, inode)
        finally:
            server.close()
            instance.socket.unlink(missing_ok=True)

    def test_failed_and_timed_out_start_reaps_child(self):
        root = Path(self.temp.name) / 'root'
        (root / 'lib').mkdir(parents=True)
        host = root / 'lib' / 'host.mjs'
        for source, timeout in (("process.exit(1)", False), ("setInterval(() => {}, 1000)", True)):
            with self.subTest(timeout=timeout):
                host.write_text(source, encoding='utf-8')
                instance = self.instance(root)
                if timeout:
                    clock = types.SimpleNamespace(monotonic=iter((0, 16)).__next__, sleep=time.sleep)
                    context = mock.patch.object(bridge, 'time', clock)
                else:
                    context = mock.patch.object(bridge, 'time', time)
                with context, self.assertRaises(bridge.BridgeError) as error:
                    instance.ensure()
                self.assertEqual(error.exception.code, 'runtime_start')
                self.assertIsNotNone(instance.child.poll())
                self.assertFalse(instance.metadata.exists())
                self.assertFalse(instance.socket.exists())

    def test_config_change_restarts_live_daemon(self):
        owner, client = self.instance(), self.instance()
        before = owner.ensure()
        self.assertEqual(client.ensure()['pid'], before['pid'])
        with mock.patch.dict(os.environ, {'HERMES_CODER_TERMINAL_CONFIG': '{"terminals":false}'}):
            after = client.ensure()
            self.assertNotEqual(after['pid'], before['pid'])
            self.assertTrue(client.probe(after))
            self.assertEqual(client.read_metadata()['clients'], {client.client_key: True})
            client.close()
        self.assertEqual(owner.child.wait(timeout=5), 0)

    def test_host_change_restores_remembered_contexts_for_multiple_clients(self):
        users = {f'synthetic-account-{index}': f'01000000-0000-4000-8000-{index:012d}' for index in range(2)}

        class MockCoder(BaseHTTPRequestHandler):
            def do_GET(self):
                token = self.headers.get('Coder-Session-Token')
                if self.path != '/api/v2/users/me' or token not in users:
                    self.send_error(401)
                    return
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'id': users[token], 'username': token, 'name': token}).encode())

            def log_message(self, *_):
                pass

        root = self.copy_root(Path(self.temp.name) / 'root')
        owner, client = self.instance(root), self.instance(root)
        before = owner.ensure()
        self.assertEqual(client.ensure()['pid'], before['pid'])
        self.assertEqual(len(owner.read_metadata()['clients']), 2)
        contexts = [bridge.Scope(self.home, 'p', user).context for user in ('alice', 'bob', 'guest')]
        credentials = {}
        api = 'http://localhost/api/plugins/coder-pilot'
        with ThreadingHTTPServer(('127.0.0.1', 0), MockCoder) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}'
                with httpx.Client(transport=httpx.HTTPTransport(uds=str(owner.socket))) as http:
                    for index, context in enumerate(contexts[:2]):
                        token = f'synthetic-account-{index}'
                        login = http.post(f'{api}/login', json={'url': url, 'token': token, 'remember': True},
                                          headers={'Authorization': 'Bearer ' + before['secret'],
                                                   'X-Coder-Pilot-Context': context})
                        self.assertEqual(login.status_code, 200)
                        path = owner.directory / 'contexts' / context / 'credential.json'
                        credentials[path] = path.read_bytes()
                with (root / 'lib' / 'host.mjs').open('ab') as host:
                    host.write(b'\n// synthetic upgrade\n')
                after = client.ensure()
                self.assertNotEqual(after['pid'], before['pid'])
                self.assertNotEqual(after['fingerprint'], before['fingerprint'])
                self.assertEqual(owner.child.wait(timeout=5), 0)
                self.assertEqual(client.read_metadata()['clients'], {client.client_key: True})
                self.assertEqual(owner.ensure()['pid'], after['pid'])
                with httpx.Client(transport=httpx.HTTPTransport(uds=str(client.socket))) as http:
                    for index, context in enumerate(contexts):
                        state = http.get(f'{api}/state', headers={'Authorization': 'Bearer ' + after['secret'],
                                                                 'X-Coder-Pilot-Context': context})
                        self.assertEqual(state.status_code, 200)
                        self.assertEqual(state.json()['authenticated'], index < 2)
                        if index < 2:
                            self.assertEqual(state.json()['user']['id'], users[f'synthetic-account-{index}'])
                self.assertEqual({path: path.read_bytes() for path in credentials}, credentials)
            finally:
                server.shutdown()
                thread.join(timeout=3)

    def test_host_change_with_wrong_start_rejects_without_signalling(self):
        root = self.copy_root(Path(self.temp.name) / 'root')
        owner, client = self.instance(root), self.instance(root)
        value = owner.ensure()
        bridge._atomic_json(owner.metadata, {**value, 'start': str(int(value['start']) + 1)})
        record = owner.metadata.read_bytes()
        inode = owner.socket.stat().st_ino
        with owner.host.open('ab') as host:
            host.write(b'\n')
        try:
            with mock.patch.object(bridge.signal, 'pidfd_send_signal') as send:
                with self.assertRaises(bridge.BridgeError) as error:
                    client.ensure()
                send.assert_not_called()
            self.assertEqual(error.exception.code, 'runtime_version')
            self.assertEqual(owner.metadata.read_bytes(), record)
            self.assertEqual(owner.socket.stat().st_ino, inode)
            self.assertTrue(owner.probe(value))
        finally:
            bridge._atomic_json(owner.metadata, value)

    def test_reload_without_ready_socket_does_not_reclaim_running_process(self):
        root = self.copy_root(self.home / 'plugins' / bridge.PLUGIN_ID)
        owner, client = self.instance(root), self.instance(root)
        value = owner.ensure()
        record = owner.metadata.read_bytes()
        moved_socket = owner.socket.with_suffix('.saved')
        owner.socket.rename(moved_socket)
        try:
            with owner.host.open('ab') as host:
                host.write(b'\n')
            with mock.patch.object(bridge.signal, 'pidfd_send_signal') as send:
                with self.assertRaises(bridge.BridgeError) as error:
                    client.ensure()
                send.assert_not_called()
            self.assertEqual(error.exception.code, 'runtime_version')
            self.assertEqual(owner.metadata.read_bytes(), record)
            self.assertIsNone(owner.child.poll())
            self.assertIsNone(client.child)
        finally:
            moved_socket.rename(owner.socket)
        self.assertTrue(owner.probe(value))

    def test_reload_cleanup_failure_retains_record_and_refuses_start(self):
        owner, client = self.instance(), self.instance()
        owner.ensure()
        record = owner.metadata.read_bytes()
        with mock.patch.dict(os.environ, {'HERMES_CODER_TERMINAL_CONFIG': '{"terminals":false}'}), \
                mock.patch.object(client, '_remove_stale_socket', side_effect=OSError('synthetic cleanup failure')):
            with self.assertRaises(bridge.BridgeError) as error:
                client.ensure()
        self.assertEqual(error.exception.code, 'runtime_version')
        self.assertEqual(owner.child.wait(timeout=5), 0)
        self.assertEqual(owner.metadata.read_bytes(), record)
        self.assertIsNone(client.child)

    def copy_root(self, root):
        (root / 'lib').mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / 'lib' / 'host.mjs', root / 'lib' / 'host.mjs')
        return root

    def test_old_plugin_storage_and_socket_are_not_trusted(self):
        instance = self.instance()
        old_directory = self.home / 'plugin-data' / 'hermes-coder'
        old_socket_root = Path(self.temp.name) / f'hermes-coder-{os.getuid()}'
        old_host = self.home / 'plugins' / 'hermes-coder'
        self.assertEqual(instance.directory, self.home / 'plugin-data' / 'coder-pilot')
        self.assertNotIn(old_host, instance._roots())
        self.assertNotIn(old_socket_root, instance._socket_roots())
        self.assertNotIn(old_socket_root / instance.socket_name, instance._socket_paths())
        self.assertNotEqual(instance.directory, old_directory)
        self.assertIn(self.home / 'cache' / 'scratch' / f'coder-pilot-{os.getuid()}',
                      instance._socket_roots())

    def test_socket_path_limit_counts_bytes(self):
        home = self.home / ('汉' * 8)
        instance = bridge.Runtime(home)
        primary = instance.directory / 'run' / instance.socket_name
        self.assertLess(len(str(primary)), 100)
        self.assertGreaterEqual(len(os.fsencode(primary)), 100)
        self.assertEqual(instance.socket, Path('/tmp') / f'coder-pilot-{os.getuid()}' / primary.name)

    def test_long_profile_uses_fixed_tmp_fallback(self):
        home = Path(self.temp.name) / 'hc' / 'profiles' / 'coder-manager'
        scratch = home / 'cache' / 'scratch'
        scratch.mkdir(parents=True)
        with mock.patch.dict(os.environ, {'TMPDIR': str(scratch)}), \
             mock.patch.object(bridge.tempfile, 'gettempdir', return_value=str(scratch)):
            first, second = bridge.Runtime(home), bridge.Runtime(home)
            self.instances.extend((first, second))
            name = hashlib.sha256(str(first.directory).encode()).hexdigest()[:24] + '.sock'
            primary = first.directory / 'run' / name
            expected = Path('/tmp') / f'coder-pilot-{os.getuid()}' / name
            self.assertGreaterEqual(len(os.fsencode(primary)), 100)
            self.assertLess(len(os.fsencode(expected)), 100)
            self.assertIn(expected.parent, first._socket_roots())

            value = first.ensure()
            self.assertEqual(Path(value['socket']), expected)
            self.assertEqual(second.read_metadata(), value)
            self.assertEqual(second.ensure()['pid'], value['pid'])
            self.assertTrue(second.probe(value))
            self.assertEqual(stat.S_IMODE(expected.parent.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(expected.stat().st_mode), 0o600)
            self.assertFalse(primary.parent.exists())
            self.assertFalse(first.legacy_socket_root.exists())
            second.close()
            first.close()
            self.assertFalse(expected.exists())

    def test_unresponsive_core_is_killed_and_restarted(self):
        root = self.copy_root(self.home / 'plugins' / bridge.PLUGIN_ID)
        instance = self.instance(root)
        value = instance.ensure()
        old_child = instance.child
        os.kill(old_child.pid, signal.SIGSTOP)
        _, status = os.waitpid(old_child.pid, os.WUNTRACED)
        self.assertTrue(os.WIFSTOPPED(status))
        try:
            with mock.patch.object(bridge.signal, 'pidfd_send_signal', wraps=signal.pidfd_send_signal) as send:
                replacement = instance.ensure()
            self.assertEqual([call.args[1] for call in send.call_args_list], [signal.SIGTERM, signal.SIGKILL])
            self.assertEqual(old_child.wait(timeout=5), -signal.SIGKILL)
            self.assertNotEqual(replacement['pid'], value['pid'])
            self.assertTrue(instance.probe(replacement))
        finally:
            if old_child.poll() is None:
                old_child.kill()
                old_child.wait(timeout=5)

    def test_killed_core_with_stale_socket_is_restarted(self):
        owner = self.instance()
        old = owner.ensure()
        owner.child.kill()
        self.assertEqual(owner.child.wait(timeout=5), -signal.SIGKILL)
        stale_fd = os.open(owner.socket, os.O_PATH | os.O_NOFOLLOW)
        self.addCleanup(os.close, stale_fd)
        with socket.socket(socket.AF_UNIX) as peer:
            with self.assertRaises(ConnectionRefusedError):
                peer.connect(str(owner.socket))

        borrower = self.instance()
        new = borrower.ensure()
        self.assertNotEqual(new['pid'], old['pid'])
        self.assertTrue(new['secret'] != old['secret'], '新核心必须轮换桥接密钥')
        self.assertNotIn(owner.client_key, new['clients'])
        self.assertNotEqual(borrower.socket.lstat().st_ino, os.fstat(stale_fd).st_ino)
        self.assertEqual(borrower.read_metadata(), new)
        self.assertTrue(borrower.probe(new))

    def write_incomplete_start(self, instance, **overrides):
        value = {'socket': str(instance.socket), 'pid': 2147483647, 'start': '1',
                 'secret': '0' * 64, 'clients': {}, 'inode': None, 'device': None, **overrides}
        bridge._atomic_json(instance.metadata, value)
        return instance.metadata.read_bytes()

    def assert_incomplete_start_conflict(self, instance, before):
        with mock.patch.object(bridge.subprocess, 'Popen') as spawn, \
             mock.patch.object(bridge.signal, 'pidfd_send_signal') as send:
            with self.assertRaises(bridge.BridgeError) as error:
                instance.ensure()
            spawn.assert_not_called()
            send.assert_not_called()
        self.assertEqual((error.exception.status, error.exception.code), (503, 'runtime_conflict'))
        self.assertEqual(instance.metadata.read_bytes(), before)

    def test_interrupted_start_recovers_with_or_without_stale_socket(self):
        for index, case in enumerate(('exited', 'reused-pid', 'no-socket', 'before-chmod')):
            with self.subTest(case=case):
                instance = self.instance(home=self.home / str(index))
                with instance.locked(), socket.socket(socket.AF_UNIX) as stale:
                    if case != 'no-socket':
                        stale.bind(str(instance.socket))
                        instance.socket.chmod(0o700 if case == 'before-chmod' else 0o600)
                        fd = os.open(instance.socket, os.O_PATH | os.O_NOFOLLOW)
                        self.addCleanup(os.close, fd)
                    identity = {}
                    if case == 'reused-pid':
                        identity = {'pid': os.getpid(), 'start': str(int(bridge._process_start(os.getpid())) + 1)}
                    before = self.write_incomplete_start(instance, **identity)

                value = instance.ensure()
                self.assertEqual(value, instance.read_metadata())
                self.assertIs(type(value['inode']), int)
                self.assertIs(type(value['device']), int)
                self.assertTrue(instance.probe(value))
                self.assertNotEqual(instance.metadata.read_bytes(), before)
                if case != 'no-socket':
                    self.assertNotEqual(value['inode'], os.fstat(fd).st_ino)
                instance.close()

    def test_interrupted_start_preserves_foreign_socket_handles(self):
        for index, case in enumerate(('listening', 'directory-fd', 'renamed')):
            with self.subTest(case=case), socket.socket(socket.AF_UNIX) as server:
                instance = self.instance(home=self.home / str(index))
                with instance.locked():
                    if case == 'directory-fd':
                        fd = os.open(instance.socket.parent, os.O_RDONLY | os.O_DIRECTORY)
                        try:
                            server.bind(f'/proc/self/fd/{fd}/{instance.socket.name}')
                        finally:
                            os.close(fd)
                    elif case == 'renamed':
                        original = instance.socket.with_name('foreign.sock')
                        server.bind(str(original))
                        original.rename(instance.socket)
                    else:
                        server.bind(str(instance.socket))
                        server.listen()
                    instance.socket.chmod(0o600)
                    info = instance.socket.lstat()
                    before = self.write_incomplete_start(instance)

                self.assert_incomplete_start_conflict(instance, before)
                self.assertEqual(instance.socket.lstat(), info)
                if case == 'listening':
                    server.settimeout(2)
                    connection, _ = server.accept()
                    with connection:
                        connection.settimeout(2)
                        self.assertEqual(connection.recv(1), b'')

    def test_interrupted_start_preserves_live_or_unverifiable_process(self):
        instance = self.instance()
        with instance.locked(), socket.socket(socket.AF_UNIX) as server:
            server.bind(str(instance.socket))
            instance.socket.chmod(0o600)
            info = instance.socket.lstat()
            before = self.write_incomplete_start(instance, pid=os.getpid(), start=bridge._process_start(os.getpid()))

        self.assert_incomplete_start_conflict(instance, before)
        self.assertEqual(instance.socket.lstat(), info)
        for error_type in (PermissionError, FileNotFoundError):
            with self.subTest(error_type=error_type), mock.patch.object(bridge, '_process_stat', side_effect=error_type):
                self.assert_incomplete_start_conflict(instance, before)
                self.assertEqual(instance.socket.lstat(), info)

    def test_interrupted_start_preserves_socket_replaced_during_probe(self):
        instance = self.instance()
        with instance.locked(), socket.socket(socket.AF_UNIX) as server:
            server.bind(str(instance.socket))
            instance.socket.chmod(0o600)
            before = self.write_incomplete_start(instance)
        connect = socket.socket.connect

        def replace_on_refusal(peer, path):
            try:
                connect(peer, path)
            except ConnectionRefusedError:
                instance.socket.rename(instance.socket.with_suffix('.saved'))
                with socket.socket(socket.AF_UNIX) as replacement:
                    replacement.bind(path)
                    instance.socket.chmod(0o600)
                raise

        with mock.patch.object(socket.socket, 'connect', new=replace_on_refusal):
            self.assert_incomplete_start_conflict(instance, before)
        self.assertNotEqual(instance.socket.lstat().st_ino, instance.socket.with_suffix('.saved').lstat().st_ino)

    def test_interrupted_start_keeps_metadata_and_socket_validation(self):
        instance = self.instance()
        with instance.locked(), socket.socket(socket.AF_UNIX) as server:
            server.bind(str(instance.socket))
        instance.socket.chmod(0o660)
        before = self.write_incomplete_start(instance)
        info = instance.socket.lstat()
        self.assert_incomplete_start_conflict(instance, before)
        self.assertEqual(instance.socket.lstat(), info)

        instance.socket.chmod(0o600)
        info = instance.socket.lstat()
        lstat = Path.lstat
        foreign = types.SimpleNamespace(st_mode=info.st_mode, st_uid=info.st_uid + 1,
                                        st_ino=info.st_ino, st_dev=info.st_dev)
        with mock.patch.object(Path, 'lstat', new=lambda path: foreign if path == instance.socket else lstat(path)):
            self.assert_incomplete_start_conflict(instance, before)
        self.assertEqual(instance.socket.lstat(), info)

        for mutation in ({'inode': info.st_ino}, {'device': info.st_dev}, {'secret': 'broken'},
                         {'inode': info.st_ino + 1, 'device': info.st_dev},
                         {'inode': info.st_ino, 'device': info.st_dev + 1}):
            with self.subTest(mutation=mutation):
                before = self.write_incomplete_start(instance, **mutation)
                self.assert_incomplete_start_conflict(instance, before)
                self.assertEqual(instance.socket.lstat(), info)

    def test_live_mismatched_pid_with_unlistened_socket_is_preserved(self):
        self.assert_untrusted_listener_is_preserved(os.getpid(), bridge._process_start(os.getpid()), listen=False)

    def test_dead_pid_with_live_listener_is_preserved(self):
        self.assert_untrusted_listener_is_preserved(2147483647, '1', listen=True)

    def assert_untrusted_listener_is_preserved(self, pid, start, *, listen):
        instance = self.instance()
        server = socket.socket(socket.AF_UNIX)
        self.addCleanup(server.close)
        with instance.locked():
            server.bind(str(instance.socket))
            instance.socket.chmod(0o600)
            if listen:
                server.listen()
            info = instance.socket.lstat()
            value = {'socket': str(instance.socket), 'pid': pid, 'start': start,
                     'secret': '0' * 64, 'clients': {}, 'inode': info.st_ino, 'device': info.st_dev}
            bridge._atomic_json(instance.metadata, value)
            before = instance.metadata.read_bytes()

        with mock.patch.object(bridge.signal, 'pidfd_send_signal') as send, \
             mock.patch.object(bridge.subprocess, 'Popen') as spawn:
            with self.assertRaises(bridge.BridgeError) as error:
                instance.ensure()
            send.assert_not_called()
            spawn.assert_not_called()
        self.assertEqual(error.exception.code, 'runtime_conflict')
        self.assertEqual(instance.socket.lstat().st_ino, info.st_ino)
        self.assertTrue(instance.metadata.read_bytes() == before, '记录保持不变')

        if listen:
            server.settimeout(2)
            connection, _ = server.accept()
            with connection:
                connection.settimeout(2)
                self.assertEqual(connection.recv(1), b'')

    def test_socket_replaced_after_connection_refusal_is_preserved(self):
        instance = self.instance()
        with instance.locked(), socket.socket(socket.AF_UNIX) as server:
            server.bind(str(instance.socket))
            instance.socket.chmod(0o600)
            info = instance.socket.lstat()
            value = {'socket': str(instance.socket), 'pid': 2147483647, 'start': '1',
                     'secret': '0' * 64, 'clients': {}, 'inode': info.st_ino, 'device': info.st_dev}
            bridge._atomic_json(instance.metadata, value)
        before = instance.metadata.read_bytes()
        connect = socket.socket.connect

        def connect_then_replace(peer, path):
            try:
                connect(peer, path)
            except ConnectionRefusedError:
                instance.socket.rename(instance.socket.with_suffix('.saved'))
                instance.socket.write_text('foreign', encoding='utf-8')
                raise

        with mock.patch.object(socket.socket, 'connect', new=connect_then_replace):
            with self.assertRaises(bridge.BridgeError) as error:
                instance.ensure()
        self.assertEqual(error.exception.code, 'runtime_conflict')
        self.assertEqual(instance.socket.read_text(encoding='utf-8'), 'foreign')
        self.assertTrue(instance.metadata.read_bytes() == before, '记录保持不变')

    def test_missing_socket_rejects_mismatched_process_identity(self):
        installed = self.copy_root(self.home / 'plugins' / bridge.PLUGIN_ID)
        foreign = self.copy_root(Path(self.temp.name) / 'other-home' / 'plugins' / bridge.PLUGIN_ID)
        for case, root in (('start', installed), ('node', installed), ('host', foreign)):
            with self.subTest(case=case):
                owner = self.instance(root)
                value = owner.ensure()
                owner.socket.unlink()
                if case == 'start':
                    value['start'] = str(int(value['start']) + 1)
                elif case == 'node':
                    value.update(pid=os.getpid(), start=bridge._process_start(os.getpid()))
                bridge._atomic_json(owner.metadata, value)
                before = owner.metadata.read_bytes()
                with mock.patch.object(bridge.signal, 'pidfd_send_signal') as send:
                    with self.assertRaises(bridge.BridgeError) as error:
                        self.instance(installed).ensure()
                    self.assertEqual(error.exception.code, 'runtime_unavailable')
                    send.assert_not_called()
                self.assertIsNone(owner.child.poll())
                self.assertEqual(owner.metadata.read_bytes(), before)
                owner.child.terminate()
                owner.child.wait(timeout=5)
                owner.metadata.unlink()

    def test_different_roots_share_stable_socket(self):
        default = self.copy_root(Path(self.temp.name) / 'first')
        other = self.copy_root(Path(self.temp.name) / 'other')
        first, second = self.instance(default), self.instance(other)
        value = first.ensure()
        self.assertEqual(first.socket, second.socket)
        self.assertEqual(second.ensure()['pid'], value['pid'])
        self.assertIsNone(second.child)
        self.assertEqual(len(first.read_metadata()['clients']), 2)

    def test_different_root_fingerprint_rejects_without_stopping(self):
        first_root = self.copy_root(Path(self.temp.name) / 'first')
        second_root = self.copy_root(Path(self.temp.name) / 'other')
        with (second_root / 'lib' / 'host.mjs').open('ab') as host:
            host.write(b'\n')
        first = self.instance(first_root)
        value = first.ensure()
        with self.assertRaises(bridge.BridgeError) as error:
            self.instance(second_root).ensure()
        self.assertEqual(error.exception.code, 'runtime_version')
        self.assertTrue(first.probe(value))

    def test_profiles_start_independent_sidecars(self):
        first = self.instance()
        second_home = Path(self.temp.name) / 'second-home'
        second_home.mkdir()
        second = bridge.Runtime(second_home)
        self.instances.append(second)
        one, two = first.ensure(), second.ensure()
        self.assertNotEqual(one['pid'], two['pid'])
        self.assertNotEqual(first.socket, second.socket)
        self.assertTrue(first.probe(one))
        self.assertTrue(second.probe(two))

    def test_moved_cross_profile_live_socket_is_rejected(self):
        first = self.instance()
        value = first.ensure()
        other_home = Path(self.temp.name) / 'other-home'
        other_home.mkdir()
        other = bridge.Runtime(other_home)
        self.instances.append(other)
        with other.locked():
            pass
        moved = dict(value, socket=str(other.socket))
        bridge._atomic_json(other.metadata, moved)
        first.socket.rename(other.socket)
        try:
            with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                with self.assertRaises(bridge.BridgeError) as error:
                    other.ensure()
                connect.assert_not_called()
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertEqual(other.socket.lstat().st_ino, value['inode'])
        finally:
            other.socket.rename(first.socket)
        self.assertTrue(first.probe(value))

    def test_cross_profile_metadata_rejected(self):
        first = self.instance()
        value = first.ensure()
        other_home = Path(self.temp.name) / 'other-home'
        other_home.mkdir()
        other = bridge.Runtime(other_home)
        self.instances.append(other)
        with other.locked():
            bridge._atomic_json(other.metadata, value)
        with self.assertRaises(bridge.BridgeError) as error:
            other.ensure()
        self.assertEqual(error.exception.code, 'runtime_conflict')
        self.assertTrue(first.probe(value))
        self.assertNotEqual(first.socket, other.socket)

    def test_incompatible_http_transport_fails_closed(self):
        instance = self.instance()
        with mock.patch.object(bridge.httpcore, '__version__', 'unsupported'):
            with self.assertRaises(bridge.BridgeError) as error:
                bridge._verified_transport(instance, {'socket': str(instance.socket)})
        self.assertEqual(error.exception.code, 'runtime_unavailable')

    def test_business_request_uses_verified_peer(self):
        instance = self.instance()
        instance.ensure()
        async def request():
            with mock.patch.object(bridge, 'runtime', return_value=instance):
                client, response = await bridge.open_response(bridge.Scope(self.home, 'p', 'u'), 'GET', '/health')
                try:
                    self.assertEqual(response.status_code, 200)
                finally:
                    await bridge.close_response(client, response)
        asyncio.run(request())

    def test_business_socket_swap_sends_no_bytes(self):
        instance = self.instance()
        value = instance.ensure()
        saved = instance.socket.with_name('saved.sock')
        received = []
        server = socket.socket(socket.AF_UNIX)
        original = instance._preflight
        thread = None
        def swap_after_preflight(record):
            nonlocal thread
            info = original(record)
            instance.socket.rename(saved)
            server.bind(str(instance.socket))
            os.chmod(instance.socket, 0o600)
            server.listen()
            server.settimeout(3)
            def receive():
                try:
                    peer, _ = server.accept()
                    with peer:
                        peer.settimeout(2)
                        received.append(len(peer.recv(4096)))
                except OSError:
                    pass
            thread = threading.Thread(target=receive)
            thread.start()
            return info
        async def request():
            with mock.patch.object(bridge, 'runtime', return_value=instance), \
                 mock.patch.object(instance, 'ensure', return_value=value), \
                 mock.patch.object(instance, '_preflight', side_effect=swap_after_preflight):
                with self.assertRaises(bridge.BridgeError) as error:
                    await bridge.open_response(bridge.Scope(self.home, 'p', 'u'), 'GET', '/health')
                self.assertEqual(error.exception.code, 'runtime_conflict')
        try:
            asyncio.run(request())
            thread.join(timeout=4)
            self.assertFalse(thread.is_alive())
            self.assertEqual(received, [0])
        finally:
            server.close()
            if thread:
                thread.join(timeout=4)
            if saved.exists():
                instance.socket.unlink(missing_ok=True)
                saved.rename(instance.socket)
        self.assertTrue(instance.probe(value))

    def test_dead_legacy_record_requires_connection_refusal_to_recover(self):
        instance = self.instance()
        with instance.locked():
            pass
        name = hashlib.sha256(f'{instance.directory}:{instance.root}'.encode()).hexdigest()[:24]
        instance.legacy_socket_root.mkdir(mode=0o700)
        legacy = instance.legacy_socket_root / (name + '.sock')
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(str(legacy))
            legacy.chmod(0o600)
            info = legacy.lstat()
            pid = os.getpid()
            previous_start = str(int(bridge._process_start(pid)) + 1)
            value = {'socket': str(legacy), 'pid': pid, 'start': previous_start,
                     'secret': '0' * 64, 'clients': {}, 'inode': info.st_ino, 'device': info.st_dev}
            bridge._atomic_json(instance.metadata, value)
            before = instance.metadata.read_bytes()
            saved = legacy.with_suffix('.saved')
            legacy.rename(saved)
            try:
                with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                    with self.assertRaises(bridge.BridgeError) as error:
                        instance.ensure()
                    connect.assert_not_called()
                self.assertEqual(error.exception.code, 'runtime_conflict')
                self.assertTrue(instance.metadata.read_bytes() == before, '记录保持不变')
            finally:
                saved.rename(legacy)

        with mock.patch.object(bridge.signal, 'pidfd_send_signal') as send:
            replacement = instance.ensure()
            send.assert_not_called()
        self.assertFalse(legacy.exists())
        self.assertEqual(replacement['socket'], str(instance.socket))
        self.assertEqual(instance.read_metadata(), replacement)
        self.assertTrue(instance.probe(replacement))

    def launch_scratch_sidecar(self, kind='stable'):
        launch = Path(self.temp.name) / kind
        home = launch / 'profiles' / 'alpha'
        home.mkdir(parents=True)
        root = self.copy_root(home / 'plugins' / 'coder-pilot')
        launch_tmp, profile_tmp = launch / 'cache' / 'scratch', home / 'cache' / 'scratch'
        launch_tmp.mkdir(parents=True)
        profile_tmp.mkdir(parents=True)
        with mock.patch.object(bridge.tempfile, 'gettempdir', return_value=str(launch_tmp)), \
             mock.patch.dict(os.environ, {'TMPDIR': str(launch_tmp)}):
            owner = bridge.Runtime(home, root)
            self.instances.append(owner)
            name = owner.socket.name
            if kind == 'legacy':
                name = hashlib.sha256(f'{owner.directory}:{root}'.encode()).hexdigest()[:24] + '.sock'
            owner.legacy_socket_root.mkdir(mode=0o700)
            owner.socket = owner.legacy_socket_root / name
            value = owner.ensure()
        return owner, value, launch, profile_tmp

    def test_removed_legacy_scratch_is_recovered_in_persistent_run(self):
        owner, value, launch, profile_tmp = self.launch_scratch_sidecar()
        with mock.patch.object(bridge.tempfile, 'gettempdir', return_value=str(profile_tmp)):
            instance = bridge.Runtime(owner.home, owner.root)
            self.instances.append(instance)
            self.assertEqual(instance.ensure(), value)
            self.assertTrue(instance.borrowed)
            shutil.rmtree(Path(value['socket']).parent)
            self.assertIsNone(owner.child.poll())
            replacement = instance.ensure()
        self.assertEqual(owner.child.wait(timeout=5), 0)
        self.assertNotEqual(replacement['pid'], value['pid'])
        self.assertEqual(Path(replacement['socket']), instance.directory / 'run' / Path(value['socket']).name)
        self.assertTrue(instance.probe(replacement))
        for scratch in (launch / 'cache' / 'scratch', profile_tmp):
            self.assertFalse((scratch / f'coder-pilot-{os.getuid()}').exists())
        instance.close()
        self.assertEqual(instance.child.wait(timeout=5), 0)
        self.assertFalse(instance.socket.exists())
        self.assertFalse(instance.metadata.exists())

    def test_launch_scratch_reuse_with_different_profile_tmpdir(self):
        for kind in ('stable', 'legacy'):
            with self.subTest(kind=kind):
                owner, value, launch, profile_tmp = self.launch_scratch_sidecar(kind)
                before = owner.metadata.read_bytes()
                original = owner.socket.lstat()
                with mock.patch.object(bridge.tempfile, 'gettempdir', return_value=str(profile_tmp)), \
                     mock.patch.dict(os.environ, {'TMPDIR': str(profile_tmp)}):
                    borrower = bridge.Runtime(owner.home)
                    self.instances.append(borrower)
                    with mock.patch.object(bridge.subprocess, 'Popen', side_effect=AssertionError('不得启动第二个 Node')):
                        reused = borrower.ensure()
                    self.assertEqual(reused['pid'], value['pid'])
                    self.assertEqual(reused['start'], value['start'])
                    self.assertEqual(reused['socket'], str(owner.socket))
                    self.assertIsNone(borrower.child)
                    self.assertTrue(borrower.borrowed)
                    borrower.close()
                current = owner.socket.lstat()
                self.assertEqual((current.st_ino, current.st_dev), (original.st_ino, original.st_dev))
                self.assertTrue(owner.metadata.read_bytes() == before, '借用不得改写 metadata')
                self.assertTrue(owner.probe(value))
                self.assertIsNone(owner.child.poll())

    def test_launch_scratch_rejects_other_profiles_and_socket_parents(self):
        owner, value, launch, profile_tmp = self.launch_scratch_sidecar()
        other_home = launch / 'profiles' / 'beta'
        other_home.mkdir()
        before = owner.metadata.read_bytes()
        with mock.patch.object(bridge.tempfile, 'gettempdir', return_value=str(profile_tmp)):
            borrower = bridge.Runtime(owner.home)
            other = bridge.Runtime(other_home)
            self.instances.extend((borrower, other))
            with other.locked():
                bridge._atomic_json(other.metadata, value)
            foreign_before = other.metadata.read_bytes()
            with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                with self.assertRaises(bridge.BridgeError) as error:
                    other.ensure()
                self.assertEqual(error.exception.code, 'runtime_conflict')
                connect.assert_not_called()
            self.assertTrue(other.metadata.read_bytes() == foreign_before, '跨 profile 记录必须保留')
            for parent in (Path(self.temp.name) / 'unrelated', other_home / 'cache' / 'scratch' / f'coder-pilot-{os.getuid()}'):
                bad = dict(value, socket=str(parent / owner.socket.name))
                bridge._atomic_json(owner.metadata, bad)
                bad_before = owner.metadata.read_bytes()
                try:
                    with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                        with self.assertRaises(bridge.BridgeError) as error:
                            borrower.ensure()
                        self.assertEqual(error.exception.code, 'runtime_conflict')
                        connect.assert_not_called()
                    self.assertTrue(owner.metadata.read_bytes() == bad_before, '拒绝后记录必须保留')
                finally:
                    bridge._atomic_json(owner.metadata, value)
        self.assertTrue(owner.metadata.read_bytes() == before, '原记录必须恢复为原字节')
        self.assertTrue(owner.probe(value))

    def test_launch_scratch_requires_direct_secondary_and_trusted_launch(self):
        launch = Path(self.temp.name) / 'routing'
        secondary = bridge.Runtime(launch / 'profiles' / 'alpha')
        expected = launch / 'cache' / 'scratch' / f'coder-pilot-{os.getuid()}'
        self.assertIn(expected, secondary._socket_roots())
        self.assertIn(expected, bridge.Runtime(launch)._socket_roots())  # default 自己的 scratch 原本合法。
        for home in (launch / 'other', launch / 'profiles' / 'alpha' / 'nested'):
            self.assertNotIn(expected, bridge.Runtime(home)._socket_roots())
        constants = types.ModuleType('hermes_constants')
        constants.get_routing_process_hermes_home = lambda: launch
        with mock.patch.dict(sys.modules, {'hermes_constants': constants}):
            self.assertIn(expected, secondary._socket_roots())
        constants.get_routing_process_hermes_home = lambda: launch / 'different'
        with mock.patch.dict(sys.modules, {'hermes_constants': constants}):
            self.assertNotIn(expected, secondary._socket_roots())

    def test_launch_scratch_symlink_parent_is_rejected(self):
        owner, value, launch, profile_tmp = self.launch_scratch_sidecar()
        with mock.patch.object(bridge.tempfile, 'gettempdir', return_value=str(profile_tmp)):
            borrower = bridge.Runtime(owner.home)
        before = owner.metadata.read_bytes()
        cache = launch / 'cache'
        moved = launch / 'old-cache'
        cache.rename(moved)
        cache.symlink_to(moved, target_is_directory=True)
        try:
            with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                with self.assertRaises(bridge.BridgeError) as error:
                    borrower.probe(value)
                self.assertEqual(error.exception.code, 'runtime_conflict')
                connect.assert_not_called()
            self.assertTrue(owner.metadata.read_bytes() == before, '拒绝符号链接不得修改记录')
        finally:
            cache.unlink()
            moved.rename(cache)
        self.assertTrue(owner.probe(value))

    def test_legacy_borrow_preserves_files(self):
        for kind in ('profile', 'default'):
            with self.subTest(kind=kind):
                home = Path(self.temp.name) / kind / 'profiles' / 'dev'
                home.mkdir(parents=True)
                root = self.copy_root((home if kind == 'profile' else home.parent.parent) / 'plugins' / 'coder-pilot')
                owner = bridge.Runtime(home, root)
                self.instances.append(owner)
                name = hashlib.sha256(f'{owner.directory}:{root}'.encode()).hexdigest()[:24]
                owner.legacy_socket_root.mkdir(mode=0o700, exist_ok=True)
                owner.socket = owner.legacy_socket_root / (name + '.sock')
                value = owner.ensure()
                before, inode = owner.metadata.read_bytes(), owner.socket.lstat().st_ino
                borrower = bridge.Runtime(home, ROOT)
                self.instances.append(borrower)
                self.assertEqual(borrower.ensure()['pid'], value['pid'])
                self.assertTrue(borrower.borrowed)
                borrower.close()
                self.assertTrue(owner.metadata.read_bytes() == before, '记录保持不变')
                self.assertEqual(owner.socket.lstat().st_ino, inode)
                self.assertTrue(owner.probe(value))

    def test_live_service_rejects_invalid_records_without_mutation(self):
        owner = self.instance()
        value = owner.ensure()
        for mutation in ('start', 'pid', 'dead_pid', 'inode', 'external', 'missing'):
            with self.subTest(mutation=mutation):
                bad = dict(value)
                if mutation == 'start':
                    bad['start'] = '1'
                elif mutation == 'pid':
                    bad['pid'] = os.getpid()
                elif mutation == 'dead_pid':
                    bad['pid'] = 2147483647
                elif mutation == 'inode':
                    bad['inode'] += 1
                elif mutation == 'external':
                    bad['socket'] = str(Path(self.temp.name) / 'outside.sock')
                else:
                    bad.pop('secret')
                bridge._atomic_json(owner.metadata, bad)
                before = owner.metadata.read_bytes()
                with self.assertRaises(bridge.BridgeError):
                    self.instance().ensure()
                self.assertTrue(owner.metadata.read_bytes() == before, '记录保持不变')
                self.assertTrue(owner.probe(value))
        bridge._atomic_json(owner.metadata, value)

    def test_socket_replacements_are_preserved(self):
        instance = self.instance()
        with instance.locked():
            pass
        for kind in ('file', 'symlink', 'socket'):
            with self.subTest(kind=kind):
                server = None
                if kind == 'file':
                    instance.socket.write_text('foreign')
                elif kind == 'symlink':
                    instance.socket.symlink_to(Path(self.temp.name) / 'missing')
                else:
                    server = socket.socket(socket.AF_UNIX)
                    server.bind(str(instance.socket))
                    os.chmod(instance.socket, 0o600)
                    server.listen()
                info = instance.socket.lstat()
                fake = {'socket': str(instance.socket), 'pid': os.getpid(),
                        'start': bridge._process_start(os.getpid()), 'secret': '0' * 64,
                        'clients': {}, 'inode': info.st_ino, 'device': info.st_dev}
                bridge._atomic_json(instance.metadata, fake)
                with self.assertRaises(bridge.BridgeError):
                    self.instance().ensure()
                self.assertEqual(instance.socket.lstat().st_ino, info.st_ino)
                if server:
                    server.close()
                instance.socket.unlink()
                instance.metadata.unlink()

    def test_legacy_scratch_and_fingerprint_mismatch(self):
        root = self.copy_root(self.home / 'plugins' / 'coder-pilot')
        owner = self.instance(root)
        scratch = self.home / 'cache' / 'scratch' / f'coder-pilot-{os.getuid()}'
        scratch.mkdir(mode=0o700, parents=True)
        name = hashlib.sha256(f'{owner.directory}:{root}'.encode()).hexdigest()[:24]
        owner.socket = scratch / (name + '.sock')
        value = owner.ensure()
        before = owner.metadata.read_bytes()
        borrower = self.instance()
        self.assertEqual(borrower.ensure()['pid'], value['pid'])
        borrower.close()
        with mock.patch.dict(os.environ, {'HERMES_CODER_TERMINAL_CONFIG': '{"changed":true}'}):
            with self.assertRaises(bridge.BridgeError) as error:
                self.instance().ensure()
        self.assertEqual(error.exception.code, 'runtime_version')
        self.assertTrue(owner.metadata.read_bytes() == before, '记录保持不变')
        self.assertTrue(owner.probe(value))

    def test_fake_json_health_does_not_authenticate_peer(self):
        instance = self.instance()
        with instance.locked():
            pass
        server = socket.socket(socket.AF_UNIX)
        server.bind(str(instance.socket))
        os.chmod(instance.socket, 0o600)
        server.listen()
        server.settimeout(2)
        info = instance.socket.lstat()
        fake = {'socket': str(instance.socket), 'pid': os.getpid(),
                'start': bridge._process_start(os.getpid()), 'secret': '0' * 64,
                'clients': {}, 'inode': info.st_ino, 'device': info.st_dev}
        bridge._atomic_json(instance.metadata, fake)
        def serve():
            try:
                connection, _ = server.accept()
                with connection:
                    connection.settimeout(1)
                    try:
                        connection.recv(4096)
                        payload = json.dumps({'ready': True, 'pid': os.getpid(), 'protocol': 1}).encode()
                        connection.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: ' + str(len(payload)).encode() + b'\r\n\r\n' + payload)
                    except OSError:
                        pass
            except OSError:
                pass
        thread = threading.Thread(target=serve)
        thread.start()
        try:
            with self.assertRaises(bridge.BridgeError) as error:
                instance.ensure()
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertEqual(instance.socket.lstat().st_ino, info.st_ino)
        finally:
            server.close()
            thread.join(timeout=3)

    def test_peer_pid_mismatch_rejects_fake_server(self):
        instance = self.instance()
        with instance.locked():
            pass
        server = socket.socket(socket.AF_UNIX)
        try:
            server.bind(str(instance.socket))
            os.chmod(instance.socket, 0o600)
            server.listen()
            info = instance.socket.lstat()
            fake = {'socket': str(instance.socket), 'pid': os.getppid(),
                    'start': bridge._process_start(os.getppid()) or '1', 'secret': '0' * 64,
                    'clients': {}, 'inode': info.st_ino, 'device': info.st_dev}
            bridge._atomic_json(instance.metadata, fake)
            with self.assertRaises(bridge.BridgeError) as error:
                instance.ensure()
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertEqual(instance.socket.lstat().st_ino, info.st_ino)
        finally:
            server.close()


class LaunchScratchTests(unittest.TestCase):
    """仅使用合成运行记录和临时 Node 服务，不依赖发行产物。"""

    @contextmanager
    def fixture(self, package='profile', peer_profile='dev', idle=False, profile_scratch=True, stable=False):
        with tempfile.TemporaryDirectory(prefix='hc-ls-') as directory:
            base = Path(directory)
            launch = base / 'h'
            home = launch / 'profiles' / 'dev'
            home.mkdir(parents=True)
            if profile_scratch:
                (home / 'cache' / 'scratch').mkdir(parents=True)
            current = base / 'current'
            root = current if package == 'current' else (home if package == 'profile' else launch) / 'plugins' / bridge.PLUGIN_ID
            source = """import http from 'node:http';
import fs from 'node:fs';
if (process.env.SYNTHETIC_IDLE === '1') {
  setInterval(() => {}, 1000);
} else {
  const path = process.env.HERMES_CODER_SOCKET;
  const server = http.createServer((request, response) => {
    const authenticated = request.headers.authorization === 'Bearer ' + process.env.HERMES_CODER_BRIDGE_SECRET;
    response.writeHead(authenticated ? 200 : 401);
    response.end(JSON.stringify({ready: true, pid: process.pid, protocol: 1}));
  });
  server.listen(path, () => fs.chmodSync(path, 0o600));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
"""
            for package_root in {root, current}:
                (package_root / 'lib').mkdir(parents=True)
                (package_root / 'lib' / 'host.mjs').write_text(source, encoding='utf-8')
            tmpdir = home / 'cache' / 'scratch' if profile_scratch else base
            with mock.patch.object(bridge.tempfile, 'tempdir', None), \
                 mock.patch.dict(os.environ, {'HOME': str(home), 'TMPDIR': str(tmpdir),
                                              'HERMES_CODER_TERMINAL_CONFIG': '{}'}):
                instance = bridge.Runtime(home, current)
                self.assertEqual(instance.socket_root, instance.directory / 'run')
                self.assertEqual(instance.legacy_socket_root, tmpdir / f'coder-pilot-{os.getuid()}')
                with instance.locked():
                    pass
                scratch = launch / 'cache' / 'scratch' / f'coder-pilot-{os.getuid()}'
                scratch.mkdir(mode=0o700, parents=True)
                identity = str(instance.directory) if stable else f'{instance.directory}:{root}'
                name = hashlib.sha256(identity.encode()).hexdigest()[:24]
                path = scratch / (name + '.sock')
                environment = {'HOME': str(home), 'PATH': os.defpath,
                               'HERMES_CODER_SOCKET': str(path),
                               'HERMES_CODER_STATE_DIR': str(launch / 'profiles' / peer_profile / 'plugin-data' / bridge.PLUGIN_ID / 'contexts'),
                               'HERMES_CODER_BRIDGE_SECRET': '0' * 64}
                node = os.environ.get('HERMES_CODER_NODE') or shutil.which('node')
                child = subprocess.Popen([node, str(root / 'lib' / 'host.mjs')], cwd=root,
                                         env=environment, stdin=subprocess.DEVNULL,
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                impostor = None
                try:
                    deadline = time.monotonic() + 5
                    while child.poll() is None and time.monotonic() < deadline:
                        if path.exists() and stat.S_IMODE(path.lstat().st_mode) == 0o600:
                            break
                        time.sleep(0.01)
                    self.assertTrue(path.exists(), '合成服务未创建临时 socket')
                    info = path.lstat()
                    self.assertEqual(stat.S_IMODE(info.st_mode), 0o600)
                    if idle:
                        impostor = subprocess.Popen([node, str(root / 'lib' / 'host.mjs')], cwd=root,
                                                    env={**environment, 'SYNTHETIC_IDLE': '1'},
                                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                                    stderr=subprocess.DEVNULL)
                    process = impostor or child
                    value = {'socket': str(path), 'pid': process.pid, 'start': bridge._process_start(process.pid),
                             'secret': '0' * 64, 'clients': {}, 'inode': info.st_ino, 'device': info.st_dev,
                             'protocol': bridge.PROTOCOL,
                             'fingerprint': hashlib.sha256(source.encode() + b'\0{}').hexdigest()}
                    bridge._atomic_json(instance.metadata, value)
                    yield instance, value, child
                finally:
                    for process in (impostor, child):
                        if process is not None:
                            if process.poll() is None:
                                process.terminate()
                            process.wait(timeout=5)

    def test_launch_scratch_legacy_borrow_preserves_record(self):
        for package in ('profile', 'default'):
            with self.subTest(package=package), self.fixture(package) as (instance, value, child):
                before = instance.metadata.read_bytes()
                info = Path(value['socket']).lstat()
                with mock.patch.object(bridge.subprocess, 'Popen') as spawn:
                    self.assertEqual(instance.ensure()['pid'], child.pid)
                    spawn.assert_not_called()
                self.assertTrue(instance.borrowed)
                self.assertTrue(instance.probe(value))
                with mock.patch.object(bridge.signal, 'pidfd_send_signal') as send_signal:
                    instance.close()
                    send_signal.assert_not_called()
                self.assertEqual(instance.metadata.read_bytes(), before)
                current = Path(value['socket']).lstat()
                self.assertEqual((current.st_dev, current.st_ino), (info.st_dev, info.st_ino))
                self.assertIsNone(child.poll())

    def test_launch_scratch_without_profile_cache(self):
        with self.fixture(profile_scratch=False) as (instance, value, child):
            self.assertFalse((instance.home / 'cache').exists())
            self.assertEqual(instance.ensure()['pid'], child.pid)
            self.assertTrue(instance.borrowed)
            self.assertTrue(instance.probe(value))

    def test_launch_scratch_rejects_symlink_ancestors(self):
        with self.fixture() as (instance, value, child):
            launch = instance.home.parent.parent
            for directory in (launch / 'cache', launch / 'cache' / 'scratch'):
                with self.subTest(directory=directory):
                    outside = launch / ('outside-' + directory.name)
                    directory.rename(outside)
                    directory.symlink_to(outside, target_is_directory=True)
                    try:
                        with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                            with self.assertRaises(bridge.BridgeError) as error:
                                instance.ensure()
                            connect.assert_not_called()
                        self.assertEqual(error.exception.code, 'runtime_conflict')
                        self.assertIsNone(child.poll())
                    finally:
                        directory.unlink()
                        outside.rename(directory)

    def test_launch_scratch_rejects_redirected_launch_home(self):
        with tempfile.TemporaryDirectory(prefix='hc-external-') as external, \
             self.fixture(package='current') as (instance, value, child):
            launch = instance.home.parent.parent
            outside = Path(external) / 'moved-home'
            before = instance.metadata.read_bytes()
            launch.rename(outside)
            launch.symlink_to(outside, target_is_directory=True)
            try:
                self.assertIn(Path(value['socket']), instance._socket_paths())
                with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                    with self.assertRaises(bridge.BridgeError) as error:
                        instance.ensure()
                    connect.assert_not_called()
                self.assertEqual(error.exception.code, 'runtime_conflict')
                self.assertEqual(instance.metadata.read_bytes(), before)
                self.assertIsNone(child.poll())
            finally:
                launch.unlink()
                outside.rename(launch)

    def test_nonstandard_tmpdir_rejects_symlink_ancestor(self):
        with tempfile.TemporaryDirectory(prefix='hc-custom-') as directory, \
             tempfile.TemporaryDirectory(prefix='hc-external-') as external, \
             self.fixture() as (instance, value, child):
            temporary = Path(directory) / 'tmp'
            temporary.mkdir()
            with mock.patch.dict(os.environ, {'TMPDIR': str(temporary)}), \
                 mock.patch.object(bridge.tempfile, 'tempdir', None):
                runtime = bridge.Runtime(instance.home, instance.root)
            runtime.legacy_socket_root.mkdir(mode=0o700)
            original = Path(value['socket'])
            legacy = runtime.legacy_socket_root / runtime.socket.name
            original.rename(legacy)
            record = dict(value, socket=str(legacy))
            try:
                self.assertIsNotNone(runtime._socket_info(record))
                outside = Path(external) / 'moved-tmp'
                temporary.rename(outside)
                temporary.symlink_to(outside, target_is_directory=True)
                try:
                    with self.assertRaises(bridge.BridgeError) as error:
                        runtime._socket_info(record)
                    self.assertEqual(error.exception.code, 'runtime_conflict')
                    self.assertIsNone(child.poll())
                finally:
                    temporary.unlink()
                    outside.rename(temporary)
            finally:
                legacy.rename(original)

    def test_real_runtime_reuses_launch_socket_with_profile_tmpdir(self):
        self.check_real_runtime_reuse(stable=False)

    def test_real_runtime_reuses_stable_launch_socket_with_profile_tmpdir(self):
        self.check_real_runtime_reuse(stable=True)

    def check_real_runtime_reuse(self, stable):
        with tempfile.TemporaryDirectory(prefix='hc-rt-') as directory:
            launch = Path(directory) / 'h'
            home = launch / 'profiles' / 'dev'
            dev_scratch = home / 'cache' / 'scratch'
            launch_scratch = launch / 'cache' / 'scratch'
            dev_scratch.mkdir(parents=True)
            launch_scratch.mkdir(parents=True)
            root = launch / 'plugins' / bridge.PLUGIN_ID
            (root / 'lib').mkdir(parents=True)
            shutil.copyfile(ROOT / 'lib' / 'host.mjs', root / 'lib' / 'host.mjs')
            with mock.patch.dict(os.environ, {'HOME': str(home), 'TMPDIR': str(launch_scratch),
                                              'HERMES_CODER_TERMINAL_CONFIG': '{}'}), \
                 mock.patch.object(bridge.tempfile, 'tempdir', None):
                owner = bridge.Runtime(home, root)
                name = owner.socket.name
                if not stable:
                    name = hashlib.sha256(f'{owner.directory}:{root}'.encode()).hexdigest()[:24] + '.sock'
                owner.legacy_socket_root.mkdir(mode=0o700)
                owner.socket = owner.legacy_socket_root / name
                try:
                    value = owner.ensure()
                    before = owner.metadata.read_bytes()
                    info = Path(value['socket']).lstat()
                    identity = (value['pid'], value['start'], info.st_ino, info.st_dev)
                    with mock.patch.dict(os.environ, {'TMPDIR': str(dev_scratch)}), \
                         mock.patch.object(bridge.tempfile, 'tempdir', None):
                        borrower = bridge.Runtime(home, root)
                        self.assertEqual(os.environ['TMPDIR'], str(home / 'cache' / 'scratch'))
                        self.assertEqual(borrower.socket_root, borrower.directory / 'run')
                        self.assertFalse(borrower.legacy_socket_root.exists())
                        self.assertEqual(Path(value['socket']).parent, launch_scratch / f'coder-pilot-{os.getuid()}')
                        self.assertNotEqual(borrower.socket_root, Path(value['socket']).parent)
                        if stable:
                            self.assertEqual(borrower.socket.name, Path(value['socket']).name)
                        self.assertEqual(borrower.read_metadata(), value)
                        checked = borrower._socket_info(value)
                        self.assertEqual((checked.st_ino, checked.st_dev), (info.st_ino, info.st_dev))
                        with mock.patch.object(bridge.subprocess, 'Popen') as spawn:
                            reused = borrower.ensure()
                            spawn.assert_not_called()
                        self.assertTrue(borrower.borrowed)
                        self.assertTrue(borrower.probe(reused))
                        async def request():
                            with mock.patch.object(bridge, 'runtime', return_value=borrower):
                                client, response = await bridge.open_response(bridge.Scope(home, 'dev', 'synthetic'),
                                                                            'GET', '/api/plugins/coder-pilot/state')
                                try:
                                    self.assertEqual(response.status_code, 200)
                                    self.assertFalse(json.loads(await response.aread())['authenticated'])
                                finally:
                                    await bridge.close_response(client, response)
                        asyncio.run(request())
                        with mock.patch.object(bridge.signal, 'pidfd_send_signal') as send_signal:
                            borrower.close()
                            send_signal.assert_not_called()
                        current = Path(value['socket']).lstat()
                        self.assertEqual((reused['pid'], bridge._process_start(reused['pid']),
                                          current.st_ino, current.st_dev), identity)
                        self.assertEqual(owner.metadata.read_bytes(), before)
                        self.assertIsNone(owner.child.poll())
                finally:
                    owner.close()
                    if owner.child is not None:
                        if owner.child.poll() is None:
                            owner.child.terminate()
                        owner.child.wait(timeout=5)

    def test_launch_scratch_rejects_foreign_paths(self):
        with self.fixture() as (instance, value, child):
            launch = instance.home.parent.parent
            parent = Path(value['socket']).parent
            other_data = launch / 'profiles' / 'other' / 'plugin-data' / bridge.PLUGIN_ID
            default_data = launch / 'plugin-data' / bridge.PLUGIN_ID
            candidates = [parent.parent / Path(value['socket']).name, parent / 'arbitrary.sock']
            for data, root in ((other_data, launch / 'profiles' / 'other' / 'plugins' / bridge.PLUGIN_ID),
                               (default_data, launch / 'plugins' / bridge.PLUGIN_ID),
                               (instance.directory, launch / 'external-package')):
                name = hashlib.sha256(f'{data}:{root}'.encode()).hexdigest()[:24]
                candidates.append(parent / (name + '.sock'))
            for path in candidates:
                with self.subTest(path=path):
                    bridge._atomic_json(instance.metadata, dict(value, socket=str(path)))
                    before = instance.metadata.read_bytes()
                    with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                        with self.assertRaises(bridge.BridgeError) as error:
                            instance.ensure()
                        connect.assert_not_called()
                    self.assertEqual(error.exception.code, 'runtime_conflict')
                    self.assertEqual(instance.metadata.read_bytes(), before)
                    self.assertIsNone(child.poll())

    def test_launch_scratch_keeps_identity_and_version_checks(self):
        with self.fixture() as (instance, value, child):
            mutations = {'pid': os.getpid(), 'start': '1', 'inode': value['inode'] + 1,
                         'device': value['device'] + 1, 'protocol': bridge.PROTOCOL + 1,
                         'secret': '1' * 64, 'fingerprint': 'f' * 64}
            for key, replacement in mutations.items():
                with self.subTest(field=key):
                    bridge._atomic_json(instance.metadata, {**value, key: replacement})
                    before = instance.metadata.read_bytes()
                    with self.assertRaises(bridge.BridgeError) as error:
                        instance.ensure()
                    self.assertEqual(error.exception.code, 'runtime_version' if key == 'fingerprint' else 'runtime_conflict')
                    self.assertEqual(instance.metadata.read_bytes(), before)
                    self.assertIsNone(child.poll())

    def test_launch_scratch_keeps_socket_permissions(self):
        with self.fixture() as (instance, value, child):
            path = Path(value['socket'])
            for target, wrong_mode, original_mode in ((path, 0o644, 0o600), (path.parent, 0o755, 0o700)):
                with self.subTest(target=target):
                    target.chmod(wrong_mode)
                    try:
                        with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                            with self.assertRaises(bridge.BridgeError) as error:
                                instance.ensure()
                            connect.assert_not_called()
                        self.assertEqual(error.exception.code, 'runtime_conflict')
                    finally:
                        target.chmod(original_mode)
            self.assertIsNone(child.poll())

    def test_launch_scratch_rejects_other_profile_process(self):
        with self.fixture(peer_profile='other') as (instance, value, child):
            with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                with self.assertRaises(bridge.BridgeError) as error:
                    instance.ensure()
                connect.assert_not_called()
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertIsNone(child.poll())

    def test_launch_scratch_verifies_actual_peer(self):
        with self.fixture(idle=True) as (instance, value, child):
            self.assertIsNotNone(instance._preflight(value))
            with self.assertRaises(bridge.BridgeError) as error:
                instance.probe(value)
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertIsNone(child.poll())

    def test_stable_launch_rejects_foreign_paths(self):
        with self.fixture(stable=True) as (instance, value, child):
            launch = instance.home.parent.parent
            parent = Path(value['socket']).parent
            other_data = launch / 'profiles' / 'other' / 'plugin-data' / bridge.PLUGIN_ID
            other_name = hashlib.sha256(str(other_data).encode()).hexdigest()[:24] + '.sock'
            paths = (parent / other_name, parent.parent / Path(value['socket']).name,
                     parent / 'forged.sock', launch / 'external' / Path(value['socket']).name)
            for path in paths:
                with self.subTest(path=path):
                    bridge._atomic_json(instance.metadata, dict(value, socket=str(path)))
                    before = instance.metadata.read_bytes()
                    with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                        with self.assertRaises(bridge.BridgeError) as error:
                            instance.ensure()
                        connect.assert_not_called()
                    self.assertEqual(error.exception.code, 'runtime_conflict')
                    self.assertEqual(instance.metadata.read_bytes(), before)
                    self.assertIsNone(child.poll())

    def test_stable_launch_keeps_identity_and_version_checks(self):
        with self.fixture(stable=True) as (instance, value, child):
            mutations = {'pid': os.getpid(), 'start': '1', 'inode': value['inode'] + 1,
                         'device': value['device'] + 1, 'protocol': bridge.PROTOCOL + 1,
                         'secret': '1' * 64, 'fingerprint': 'f' * 64}
            for key, replacement in mutations.items():
                with self.subTest(field=key):
                    bridge._atomic_json(instance.metadata, {**value, key: replacement})
                    before = instance.metadata.read_bytes()
                    with self.assertRaises(bridge.BridgeError) as error:
                        instance.ensure()
                    self.assertEqual(error.exception.code, 'runtime_version' if key == 'fingerprint' else 'runtime_conflict')
                    self.assertEqual(instance.metadata.read_bytes(), before)
                    self.assertIsNone(child.poll())

    def test_stable_launch_rejects_other_profile_process(self):
        with self.fixture(stable=True, peer_profile='other') as (instance, value, child):
            with mock.patch.object(socket.socket, 'connect', autospec=True) as connect:
                with self.assertRaises(bridge.BridgeError) as error:
                    instance.ensure()
                connect.assert_not_called()
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertIsNone(child.poll())

    def test_stable_launch_verifies_actual_peer(self):
        with self.fixture(stable=True, idle=True) as (instance, value, child):
            self.assertIsNotNone(instance._preflight(value))
            with self.assertRaises(bridge.BridgeError) as error:
                instance.probe(value)
            self.assertEqual(error.exception.code, 'runtime_conflict')
            self.assertIsNone(child.poll())

    def test_non_profile_home_does_not_trust_parent_scratch(self):
        with tempfile.TemporaryDirectory(prefix='hc-ls-') as directory:
            base = Path(directory)
            with mock.patch.object(bridge.tempfile, 'gettempdir', return_value=str(base)):
                for home in (base / 'h', base / 'h' / 'not-profiles' / 'dev'):
                    with self.subTest(home=home):
                        instance = bridge.Runtime(home, ROOT)
                        launch = home.parent.parent
                        name = hashlib.sha256(f'{instance.directory}:{instance.root}'.encode()).hexdigest()[:24]
                        outside = launch / 'cache' / 'scratch' / f'coder-pilot-{os.getuid()}' / (name + '.sock')
                        self.assertNotIn(outside, instance._socket_paths())
                        self.assertNotIn(outside.with_name(instance.socket.name), instance._socket_paths())


class WindowsReloadTests(unittest.TestCase):
    """在不支持 Windows 系统调用的环境验证重载控制流及拒绝条件。"""

    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory(prefix='hc-win-'))
        self.psutil = mock.Mock(Error=OSError, NoSuchProcess=ProcessLookupError, TimeoutExpired=TimeoutError,
                                CONN_ESTABLISHED='ESTABLISHED', CONN_LISTEN='LISTEN')
        self.process = self.psutil.Process.return_value
        self.process.create_time.return_value = 123.0
        self.process.username.return_value = 'synthetic-user'
        self.process.exe.return_value = sys.executable
        self.process.is_running.return_value = True
        self.psutil.pid_exists.return_value = True
        with mock.patch.object(bridge, '_windows_psutil', return_value=self.psutil):
            self.runtime = bridge._WindowsRuntime(Path(temp) / 'home', Path(temp) / 'root')
        self.runtime.host.parent.mkdir(parents=True)
        self.runtime.host.write_bytes(b'new host')
        self.runtime.directory.mkdir(parents=True, mode=0o700)
        self.process.cmdline.return_value = [sys.executable, str(self.runtime.host)]
        self.process.environ.return_value = {'HERMES_CODER_STATE_DIR': str(self.runtime.directory / 'contexts')}
        self.port = 3301
        self.client_address = ('127.0.0.1', 3302)
        self.connections = [types.SimpleNamespace(laddr=('127.0.0.1', self.port), raddr=address, status=status)
                            for address, status in (((), 'LISTEN'), (self.client_address, 'ESTABLISHED'))]
        self.process.net_connections.return_value = self.connections
        self.value = {'pid': 1234, 'start': '123', 'secret': 'a' * 64, 'port': self.port,
                      'protocol': bridge.PROTOCOL, 'fingerprint': 'b' * 64, 'host_sha256': 'c' * 64,
                      'clients': {self.runtime.client_key: True}}
        bridge._atomic_json(self.runtime.metadata, self.value)
        self.runtime.port_file.touch(mode=0o600)
        self.runtime.port_file.write_bytes(str(self.port).encode())
        self.enterContext(mock.patch.object(self.runtime, 'locked', side_effect=nullcontext))
        self.enterContext(mock.patch.object(bridge, '_node_executable', return_value=sys.executable))
        self.recorded_exited = self.enterContext(mock.patch.object(bridge, '_recorded_process_exited', return_value=False))
        peer = self.enterContext(mock.patch.object(bridge.socket, 'create_connection')).return_value.__enter__.return_value
        peer.getsockname.return_value = self.client_address
        self.http = self.enterContext(mock.patch.object(bridge.http.client, 'HTTPConnection')).return_value
        response = self.http.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({'ready': True, 'pid': self.value['pid'], 'protocol': bridge.PROTOCOL}).encode()
        self.start = self.enterContext(mock.patch.object(self.runtime, '_start', return_value={'pid': 4321}))

    def test_changed_host_rechecks_port_owner_terminates_and_starts(self):
        def start(*_):
            self.process.terminate.assert_called_once_with()
            self.process.wait.assert_called_once_with(timeout=3)
            self.assertFalse(self.runtime.port_file.exists())
            self.assertFalse(self.runtime.metadata.exists())
            return {'pid': 4321}

        self.start.side_effect = start
        self.assertEqual(self.runtime.ensure(), {'pid': 4321})
        self.http.request.assert_called_once()
        self.assertEqual(self.process.net_connections.call_count, 3)

    def assert_reload_refused(self):
        with self.assertRaises(bridge.BridgeError) as error:
            self.runtime.ensure()
        self.assertEqual(error.exception.code, 'runtime_version')
        self.assertEqual(self.runtime.read_metadata(), self.value)
        self.assertEqual(self.runtime.read_port(), self.port)
        self.start.assert_not_called()

    def test_wrong_established_port_owner_receives_no_credentials_or_signal(self):
        self.process.net_connections.return_value = self.connections[:1]
        self.assert_reload_refused()
        self.http.request.assert_not_called()
        self.process.terminate.assert_not_called()

    def test_port_owner_changes_after_probe_and_before_termination(self):
        self.process.net_connections.side_effect = [self.connections, self.connections, []]
        self.assert_reload_refused()
        self.process.terminate.assert_not_called()

    def test_wrong_start_time_preserves_record_without_signal(self):
        self.process.create_time.return_value = 124
        self.recorded_exited.return_value = True
        self.assert_reload_refused()
        self.http.request.assert_not_called()
        self.process.terminate.assert_not_called()

    def test_other_profile_is_not_stopped(self):
        self.process.environ.return_value = {'HERMES_CODER_STATE_DIR': str(self.runtime.directory.parent / 'contexts')}
        self.assert_reload_refused()
        self.http.request.assert_not_called()
        self.process.terminate.assert_not_called()

    def test_termination_failure_keeps_record_and_does_not_start(self):
        self.process.terminate.side_effect = PermissionError('synthetic denial')
        self.assert_reload_refused()


class ResponseTests(unittest.IsolatedAsyncioTestCase):
    async def test_close_client_even_when_response_close_fails(self):
        client = types.SimpleNamespace(aclose=mock.AsyncMock())
        response = types.SimpleNamespace(aclose=mock.AsyncMock(side_effect=RuntimeError('close')))
        with self.assertRaises(RuntimeError):
            await bridge.close_response(client, response)
        client.aclose.assert_awaited_once()

    async def test_cancelled_open_closes_client(self):
        client = mock.MagicMock()
        client.send = mock.AsyncMock(side_effect=asyncio.CancelledError())
        client.aclose = mock.AsyncMock()
        instance = types.SimpleNamespace(ensure=lambda: {'secret': 's', 'socket': '/tmp/not-used'})
        with mock.patch.object(bridge, 'runtime', return_value=instance), \
             mock.patch.object(bridge.httpx, 'AsyncClient', return_value=client):
            with self.assertRaises(asyncio.CancelledError):
                await bridge.open_response(bridge.Scope(Path('/tmp'), 'p', 'u'), 'GET', '/test')
        client.aclose.assert_awaited_once()

    async def test_write_disconnect_is_unknown_and_not_retried(self):
        for name in ('coder_send_task', 'coder_interrupt', 'coder_send_keys', 'coder_stop_session'):
            with self.subTest(name=name), mock.patch.object(bridge, 'open_response', new_callable=mock.AsyncMock,
                                                         side_effect=httpx.ReadError('disconnected')) as opened:
                result = await bridge.call_tool(bridge.Scope(Path('/tmp'), 'p', 'u'), name, {'requestId': 'r1'})
                self.assertEqual(result['delivery'], 'unknown')
                self.assertEqual(result['requestId'], 'r1')
                if name == 'coder_stop_session':
                    self.assertEqual(result['sessionState'], 'unknown')
                opened.assert_awaited_once()

    async def test_timeout_selection_and_response_closure(self):
        scope = bridge.Scope(Path('/tmp'), 'p', 'u')
        for name, expected in (('coder_upload_file', 75), ('coder_download_file', 75), ('coder_read_output', 35)):
            with self.subTest(name=name):
                client = mock.MagicMock()
                client.aclose = mock.AsyncMock()
                response = mock.MagicMock()
                response.aclose = mock.AsyncMock()
                async def chunks():
                    yield b'{}'
                response.aiter_bytes = chunks
                client.send = mock.AsyncMock(return_value=response)
                instance = types.SimpleNamespace(ensure=lambda: {'secret': 's', 'socket': '/tmp/not-used'})
                with mock.patch.object(bridge, 'runtime', return_value=instance), \
                     mock.patch.object(bridge.httpx, 'AsyncClient', return_value=client) as factory:
                    self.assertEqual(await bridge.call_tool(scope, name, {}), {})
                self.assertEqual(factory.call_args.kwargs['timeout'].read, expected)
                response.aclose.assert_awaited_once()
                client.aclose.assert_awaited_once()

    async def test_cancelled_tool_read_closes_without_retry(self):
        client = types.SimpleNamespace(aclose=mock.AsyncMock())
        response = mock.MagicMock()
        response.aclose = mock.AsyncMock()
        started = asyncio.Event()
        async def chunks():
            started.set()
            await asyncio.Event().wait()
            yield b''
        response.aiter_bytes = chunks
        with mock.patch.object(bridge, 'open_response', new_callable=mock.AsyncMock,
                               return_value=(client, response)) as opened:
            task = asyncio.create_task(bridge.call_tool(bridge.Scope(Path('/tmp'), 'p', 'u'), 'coder_upload_file', {}))
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            opened.assert_awaited_once()
        response.aclose.assert_awaited_once()
        client.aclose.assert_awaited_once()


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--worker':
        worker(sys.argv[2])
    else:
        unittest.main()
