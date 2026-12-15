"""无模型的终端菜单：用真实 raw PTY 接收方向键、提交及括号粘贴。"""
import os
import sys
import termios
import tty


def interaction(kind):
    fd = sys.stdin.fileno()
    previous = termios.tcgetattr(fd)
    selected = 1
    try:
        tty.setraw(fd)
        sys.stdout.write('\x1b[?1h\x1b[?2004h\x1b[2J\x1b[H')
        if kind == 'busy':
            sys.stdout.write('Working\r\n❯\r\nesc to interrupt\x1b[1;1H')
        else:
            if kind == 'trust':
                sys.stdout.write('Accessing workspace:\r\n/home/coder/team-ai-runtime\r\nYes, I trust this folder\r\nNo, exit\r\n')
            else:
                sys.stdout.write('开放范围\r\n❯ 1. 当前组织\r\n  2. 所有组织\r\n')
            sys.stdout.write('Enter to select · ↑/↓ to navigate')
        sys.stdout.flush()
        text = b''
        while True:
            char = os.read(fd, 1)
            if not char:
                return 'EOF'
            if char == b'\r':
                if kind == 'busy':
                    answer = text.replace(b'\x1b[200~', b'').replace(b'\x1b[201~', b'').decode('utf-8')
                    return 'FOLLOWUP_ACK=' + answer
                return ('TRUSTED=' if kind == 'trust' else 'CHOICE=') + str(selected)
            if kind == 'busy':
                text += char
            elif char == b'\x1b':
                sequence = os.read(fd, 2)
                if sequence in (b'OB', b'[B'):
                    selected = 2
                elif sequence in (b'OA', b'[A'):
                    selected = 1
                sys.stdout.write('\r\x1b[2KSelected=' + str(selected) + ' · Enter to select')
                sys.stdout.flush()
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, previous)
        sys.stdout.write('\x1b[?1l\x1b[?2004l\r\n')
        sys.stdout.flush()


while True:
    try:
        command = input('fixture> ').strip()
        if command in ('menu', 'trust', 'busy'):
            print(interaction(command), flush=True)
        elif command == 'confirm':
            answer = input('Allow fixture action? [y/n] ').strip()
            print('APPROVED' if answer == 'y' else 'REJECTED', flush=True)
        else:
            print('ECHO=' + command, flush=True)
    except EOFError:
        break
