// 在独立的 Coder PTY 中运行。只读取当前槽位的 Claude Code 文件，不在 Agent 写入脚本或数据。
export const transcriptReader = String.raw`
import base64
from collections import deque
from contextlib import ExitStack
from datetime import datetime, timezone
import json
import math
import os
import re
import stat
import subprocess
import sys

MAX_FILE = 128 * 1024 * 1024
MAX_LINE = 8 * 1024 * 1024
ROLES = {'user', 'assistant', 'system', 'attachment'}
PUBLIC_PARAMS = {'file_path', 'path', 'directory', 'glob', 'pattern', 'offset', 'limit', 'pages'}


class TranscriptError(Exception):
    pass


def owned_directory(path, parent=None):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    if os.fstat(fd).st_uid != os.getuid():
        os.close(fd)
        raise TranscriptError('transcript_unavailable')
    return fd


def owned_file(parent, name, max_size):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    source = os.fdopen(fd, 'rb')
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
        source.close()
        raise TranscriptError('transcript_unavailable')
    if info.st_size > max_size:
        source.close()
        raise TranscriptError('transcript_size')
    return source, info


def pane_identity(socket_name, target):
    command = ['tmux', '-L', socket_name] if socket_name else ['tmux']
    fields = '#{session_name}|#{pid}|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_dead}'
    try:
        result = subprocess.run(command + ['display-message', '-p', '-t', '=' + target + ':', fields],
                                capture_output=True, text=True, timeout=2)
    except (OSError, subprocess.SubprocessError):
        raise TranscriptError('transcript_unavailable') from None
    values = result.stdout.strip().split('|')
    if result.returncode or values[:1] != [target]:
        raise TranscriptError('not_started')
    if len(values) != 7 or not re.fullmatch(r'[0-9]+\|\$[0-9]+\|@[0-9]+\|%[0-9]+\|[0-9]+\|0', '|'.join(values[1:])):
        raise TranscriptError('transcript_unavailable')
    return values


def process_info(pid):
    try:
        root = '/proc/' + str(pid)
        if os.stat(root).st_uid != os.getuid():
            return None
        with open(root + '/stat', encoding='utf-8') as source:
            status = source.read().rsplit(')', 1)[1].split()
        if status[0] not in ('Z', 'X'):
            return int(status[1]), status[19]
    except (OSError, ValueError, IndexError):
        pass
    return None


def pane_process(pid, root):
    first = process_info(pid)
    current = first
    for _ in range(64):
        if current is None:
            break
        if pid == root:
            return first[1]
        parent = current[0]
        if parent <= 1 or parent == pid:
            break
        pid, current = parent, process_info(parent)
    return None


def session_record(directory, name):
    source, info = owned_file(directory, name, 16 * 1024)
    with source:
        value = json.loads(source.read(16 * 1024 + 1))
    if not isinstance(value, dict):
        raise ValueError('record')
    return value, info.st_mtime


def updated_at(value, fallback):
    if type(value) in (float, int) and 0 < value < 1e15 and math.isfinite(value):
        return value / 1000 if value > 1e11 else value
    if isinstance(value, str):
        try:
            stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
            return (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)).timestamp()
        except (ValueError, OverflowError, OSError):
            pass
    return fallback


def resolve_session(directory, pane):
    target, _, _, window, pane_id, root_pid, _ = pane
    matches = []
    with os.scandir(directory) as entries:
        for count, entry in enumerate(entries, 1):
            if count > 4096:
                raise TranscriptError('transcript_size')
            if not re.fullmatch(r'[1-9][0-9]{0,9}\.json', entry.name):
                continue
            pid = int(entry.name[:-5])
            try:
                value, mtime = session_record(directory, entry.name)
            except (OSError, ValueError, TranscriptError):
                continue
            if value.get('tmux') != f'{target}:{window}.{pane_id}':
                continue
            if value.get('pid', pid) != pid:
                continue
            session_id, cwd = value.get('sessionId'), value.get('cwd')
            if (not isinstance(session_id, str) or not re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', session_id)
                    or not isinstance(cwd, str) or not cwd.startswith('/') or len(cwd) > 4096
                    or os.path.normpath(cwd) != cwd or '\0' in cwd):
                continue
            process_start = pane_process(pid, int(root_pid))
            if process_start is not None:
                matches.append((updated_at(value.get('updatedAt'), mtime), pid, process_start, session_id, cwd, entry.name))
    if not matches:
        raise TranscriptError('transcript_session_missing')
    latest = max(match[0] for match in matches)
    current = [match for match in matches if match[0] == latest]
    if len({(match[3], match[4]) for match in current}) != 1:
        raise TranscriptError('transcript_ambiguous')
    return current[0][1:]


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def clean(value):
    value = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', value)
    return re.sub(r'[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]', '', value.replace('\r\n', '\n'))


def clip(value, limit):
    data = value.encode('utf-8')
    return value if len(data) <= limit else data[:limit - 3].decode('utf-8', 'ignore') + '…'


def plain_content(content):
    if isinstance(content, str):
        return clean(content)
    if isinstance(content, list):
        return '\n'.join(clean(block['text']) for block in content if isinstance(block, dict)
                         and block.get('type') == 'text' and isinstance(block.get('text'), str))
    return ''


def tool_summary(block):
    name = block.get('name')
    name = name if isinstance(name, str) and re.fullmatch(r'[\w.-]{1,100}', name) else '未知工具'
    args = block.get('input')
    fields = []
    if isinstance(args, dict):
        for key, value in list(args.items())[:8]:
            if not re.fullmatch(r'[a-zA-Z_][a-zA-Z0-9_-]{0,30}', key):
                continue
            if key in PUBLIC_PARAMS and type(value) in (str, int, bool):
                fields.append(key + '=' + clip(clean(str(value)).replace('\n', ' '), 100))
            else:
                fields.append(key)
    return '[工具调用] ' + name + (' (' + ', '.join(fields) + ')' if fields else '')


def render(value):
    role = value['type']
    if role == 'attachment':
        return '[附件记录]', False
    message = value.get('message')
    content = message.get('content') if isinstance(message, dict) else value.get('content')
    if not isinstance(content, list):
        fallback = value.get('text') if role == 'system' else None
        return plain_content(content if content is not None else fallback), False
    pieces = []
    shortened = False
    for block in content:
        if not isinstance(block, dict):
            continue
        if block.get('type') == 'text' and isinstance(block.get('text'), str):
            pieces.append(clean(block['text']))
        elif block.get('type') == 'tool_use':
            pieces.append(tool_summary(block))
        elif block.get('type') == 'tool_result':
            text = plain_content(block.get('content'))
            brief = clip(text, 768)
            shortened = shortened or brief != text
            pieces.append('[工具结果]' + (' ' + brief if brief else '（无文本）'))
    return '\n'.join(pieces), shortened


def scan(source, size, offset, limit):
    # 只统计已写完的 JSONL 记录；读取中追加的内容留给下一次调用。
    selected = deque(maxlen=limit)
    total = skipped = 0
    while source.tell() < size:
        position = source.tell()
        raw = source.readline(min(MAX_LINE + 1, size - position))
        if not raw:
            raise TranscriptError('transcript_changed')
        if len(raw) > MAX_LINE or not raw.endswith(b'\n'):
            skipped += 1
            while not raw.endswith(b'\n') and source.tell() < size:
                raw = source.readline(min(64 * 1024, size - source.tell()))
                if not raw:
                    raise TranscriptError('transcript_changed')
            continue
        if not raw.strip():
            continue
        try:
            value = json.loads(raw)
        except (ValueError, RecursionError):
            skipped += 1
            continue
        if isinstance(value, dict) and isinstance(value.get('type'), str) and value['type'] in ROLES:
            if offset is None or offset <= total < offset + limit:
                selected.append((total, position, len(raw)))
            total += 1
    return total, skipped, selected


def fit_text(entry, text, budget):
    lo, hi = 0, min(budget, len(text))
    while lo < hi:
        length = (lo + hi + 1) // 2
        if len(json_bytes({**entry, 'text': text[:length]})) <= budget:
            lo = length
        else:
            hi = length - 1
    return lo


def page(source, size, session_id, offset, text_offset, limit, max_bytes):
    total, skipped, selected = scan(source, size, offset, limit)
    start = max(0, total - limit) if offset is None else min(total, offset)
    result = {'sessionId': session_id, 'totalCount': total, 'offset': start, 'textOffset': text_offset,
              'records': [], 'nextOffset': None, 'nextTextOffset': 0, 'skippedLines': skipped,
              'truncated': bool(skipped or (offset is None and start > 0))}
    budget = max_bytes - len(json_bytes(result)) - 64
    if text_offset and not selected:
        raise TranscriptError('transcript_offset')
    following = start
    for index, position, length in selected:
        source.seek(position)
        raw = source.read(length)
        if len(raw) != length or not raw.endswith(b'\n'):
            raise TranscriptError('transcript_changed')
        value = json.loads(raw)
        text, shortened = render(value)
        skip = text_offset if index == start else 0
        if skip and skip >= len(text):
            raise TranscriptError('transcript_offset')
        text = text[skip:]
        entry = {'index': index, 'role': value['type'], 'text': text, 'toolResultTruncated': shortened}
        cost = len(json_bytes(entry)) + 1
        if cost <= budget:
            following = index + 1
            result['records'].append(entry)
            result['truncated'] = result['truncated'] or shortened
            budget -= cost
        elif result['records']:
            following = index
            break
        else:
            end = fit_text(entry, text, budget)
            entry['text'] = text[:end]
            result['records'].append(entry)
            result['nextTextOffset'] = skip + end
            result['truncated'] = True
            following = index
            break
    if following < total:
        result['nextOffset'] = following
        result['truncated'] = True
    return result


def run(socket_name, target, offset, text_offset, limit, max_bytes, expected):
    pane = pane_identity(socket_name, target)
    with ExitStack() as stack:
        def directory(path, parent=None):
            fd = owned_directory(path, parent)
            stack.callback(os.close, fd)
            return fd
        home = directory(os.path.expanduser('~'))
        claude = directory('.claude', home)
        sessions = directory('sessions', claude)
        pid, process_start, session_id, cwd, record_name = resolve_session(sessions, pane)
        if expected and expected != session_id:
            raise TranscriptError('transcript_changed')
        projects = directory('projects', claude)
        slug = re.sub(r'[^a-zA-Z0-9]', '-', cwd)
        project = directory(slug, projects)
        filename = session_id + '.jsonl'
        source, info = owned_file(project, filename, MAX_FILE)
        with source:
            result = page(source, info.st_size, session_id, offset, text_offset, limit, max_bytes)
            now = os.stat(filename, dir_fd=project, follow_symlinks=False)
            if (now.st_dev, now.st_ino) != (info.st_dev, info.st_ino) or now.st_size < info.st_size:
                raise TranscriptError('transcript_changed')
        current, _ = session_record(sessions, record_name)
        if ((current.get('sessionId'), current.get('cwd'), current.get('tmux')) != (session_id, cwd, f'{target}:{pane[3]}.{pane[4]}')
                or pane_process(pid, int(pane[5])) != process_start or pane_identity(socket_name, target) != pane):
            raise TranscriptError('transcript_changed')
        return result


nonce, socket_name, target, offset, text_offset, limit, max_bytes, expected = sys.argv[1:]
try:
    value = run(socket_name, target, int(offset) if offset else None, int(text_offset), int(limit), int(max_bytes), expected)
    payload = json_bytes(value)
    if len(payload) > int(max_bytes):
        raise TranscriptError('transcript_size')
except TranscriptError as error:
    payload = json_bytes({'error': str(error)})
except FileNotFoundError:
    payload = json_bytes({'error': 'transcript_missing'})
except (OSError, ValueError, RecursionError):
    payload = json_bytes({'error': 'transcript_unavailable'})
print('\nDSH_TRANSCRIPT_' + nonce)
print(base64.b64encode(payload).decode('ascii'))
print('DSH_TRANSCRIPT_END_' + nonce)
`
