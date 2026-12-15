"""Linux-only test carrier. Runs only fixed plugin commands against a test tmux socket."""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios

pid, master = pty.fork()
if pid == 0:
    os.environ['TERM'] = 'xterm-256color'
    os.execl('/bin/sh', 'sh', '-c', sys.argv[1])

pending = b''
try:
    while True:
        readable, _, _ = select.select([master, sys.stdin.buffer], [], [])
        if master in readable:
            try:
                data = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        if sys.stdin.buffer in readable:
            data = os.read(sys.stdin.fileno(), 65536)
            if not data:
                break
            pending += data
            while b'\n' in pending:
                line, pending = pending.split(b'\n', 1)
                frame = json.loads(line)
                if 'data' in frame:
                    os.write(master, frame['data'].encode())
                if 'width' in frame and 'height' in frame:
                    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', frame['height'], frame['width'], 0, 0))
finally:
    os.close(master)
    try:
        os.kill(pid, signal.SIGHUP)
    except ProcessLookupError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass
