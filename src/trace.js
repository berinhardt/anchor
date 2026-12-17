import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

// Strace classes cover every path-based syscall plus descriptor and process
// operations. The explicit io_uring syscalls have no file descriptor argument
// at entry and are declared separately so they are always observed and then
// rejected by the fail-closed parser.
export const TRACE_FILTER =
  '%file,%desc,%process,io_uring_setup,io_uring_enter,io_uring_register,getcwd';

const STRACE_COMMON_ARGS = ['-f', '-qq', '-s', '8192', '-y'];

const MODELED_SYSCALLS = new Set([
  'open',
  'openat',
  'openat2',
  'creat',
  'close',
  'close_range',
  'dup',
  'dup2',
  'dup3',
  'fcntl',
  'read',
  'pread64',
  'readv',
  'preadv',
  'preadv2',
  'write',
  'pwrite64',
  'writev',
  'pwritev',
  'pwritev2',
  'mmap',
  'stat',
  'lstat',
  'fstat',
  'newfstatat',
  'statx',
  'statfs',
  'statfs64',
  'access',
  'faccessat',
  'faccessat2',
  'readlink',
  'readlinkat',
  'execve',
  'execveat',
  'chdir',
  'fchdir',
  'getcwd',
  'clone',
  'clone3',
  'fork',
  'vfork',
  'getdents',
  'getdents64',
  'unlink',
  'unlinkat',
  'rename',
  'renameat',
  'renameat2',
  'mkdir',
  'mkdirat',
  'rmdir',
  'chmod',
  'fchmod',
  'fchmodat',
  'fchmodat2',
  'chown',
  'lchown',
  'fchown',
  'fchownat',
  'utime',
  'utimes',
  'utimensat',
  'futimesat',
  'futimens',
  'truncate',
  'truncate64',
  'ftruncate',
  'ftruncate64',
  'link',
  'linkat',
  'symlink',
  'symlinkat',
  'mknod',
  'mknodat',
  'fallocate',
  'copy_file_range',
  'sendfile',
  'splice',
  'tee',
  'ioctl',
  'pipe',
  'pipe2',
  'socket',
  'socketpair',
  'accept',
  'accept4',
  'eventfd',
  'eventfd2',
  'timerfd_create',
  'signalfd',
  'signalfd4',
  'memfd_create',
  'epoll_create',
  'epoll_create1',
  'inotify_init',
  'inotify_init1',
]);

const DANGEROUS_SYSCALLS = new Set([
  'io_uring_setup',
  'io_uring_enter',
  'io_uring_register',
  'open_by_handle_at',
  'name_to_handle_at',
]);

// Syscalls that do not themselves read, probe, list, or mutate filesystem
// state. Unknown syscalls are rejected fail-closed; this list only admits
// process/signal/memory/anonymous-descriptor plumbing emitted by the traced
// classes.
const BENIGN_SYSCALLS = new Set([
  'wait4',
  'waitid',
  'waitpid',
  'exit',
  'exit_group',
  'kill',
  'tgkill',
  'tkill',
  'rt_sigaction',
  'rt_sigprocmask',
  'rt_sigreturn',
  'rt_sigsuspend',
  'rt_sigpending',
  'rt_sigtimedwait',
  'sigaltstack',
  'futex',
  'sched_yield',
  'sched_getaffinity',
  'sched_setaffinity',
  'sched_getparam',
  'sched_getscheduler',
  'getpid',
  'getppid',
  'gettid',
  'getuid',
  'geteuid',
  'getgid',
  'getegid',
  'set_tid_address',
  'set_robust_list',
  'rseq',
  'prctl',
  'arch_prctl',
  'getrlimit',
  'setrlimit',
  'prlimit64',
  'getrusage',
  'times',
  'sysinfo',
  'uname',
  'getrandom',
  'clock_gettime',
  'clock_getres',
  'clock_nanosleep',
  'nanosleep',
  'restart_syscall',
  'gettimeofday',
  'time',
  'capget',
  'capset',
  'getcpu',
  'setitimer',
  'getitimer',
  'alarm',
  'brk',
  'mmap',
  'munmap',
  'mprotect',
  'mremap',
  'madvise',
  'mlock',
  'munlock',
  'mincore',
  'membarrier',
  'msync',
  'lseek',
  'llseek',
  'poll',
  'ppoll',
  'select',
  'pselect6',
  'epoll_ctl',
  'epoll_wait',
  'epoll_pwait',
  'epoll_pwait2',
  'eventfd',
  'eventfd2',
  'pipe',
  'pipe2',
  'socket',
  'socketpair',
  'connect',
  'bind',
  'listen',
  'accept',
  'accept4',
  'sendto',
  'recvfrom',
  'sendmsg',
  'recvmsg',
  'sendmmsg',
  'recvmmsg',
  'shutdown',
  'getsockopt',
  'setsockopt',
  'getsockname',
  'getpeername',
  'fsync',
  'fdatasync',
  'sync',
  'syncfs',
  'fadvise64',
  'flock',
  'signalfd',
  'signalfd4',
  'timerfd_create',
  'timerfd_settime',
  'timerfd_gettime',
  'epoll_create',
  'epoll_create1',
  'inotify_init',
  'inotify_init1',
  'getcwd',
  'uname',
  'umask',
  'getpgid',
  'getpgrp',
  'setpgid',
  'setsid',
  'getpgrp',
  'rt_sigqueueinfo',
  'tgkill',
  'pidfd_open',
]);

class TraceParseError extends Error {}

function isPseudoOrDeleted(rawPath) {
  if (rawPath.includes(' (deleted)')) return true;
  for (const prefix of ['/proc', '/sys', '/dev']) {
    if (rawPath === prefix || rawPath.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function isExcludedPath(rawPath, excludedRoots) {
  if (isPseudoOrDeleted(rawPath)) return true;
  for (const root of excludedRoots) {
    if (rawPath === root || rawPath.startsWith(`${root}${path.sep}`)) return true;
  }
  return false;
}

function parseCString(token) {
  const value = token.trim();
  if (value === 'NULL') return null;
  if (!value.startsWith('"')) {
    throw new TraceParseError(`expected quoted path string, got ${value}`);
  }
  const bytes = [];
  let index = 1;
  let closed = false;
  while (index < value.length) {
    const character = value[index];
    if (character === '"') {
      closed = true;
      index += 1;
      break;
    }
    if (character === '\\') {
      index += 1;
      if (index >= value.length) throw new TraceParseError(`truncated escape in ${value}`);
      const escaped = value[index];
      const simple = {
        n: 0x0a,
        r: 0x0d,
        t: 0x09,
        v: 0x0b,
        f: 0x0c,
        a: 0x07,
        b: 0x08,
        e: 0x1b,
        '\\': 0x5c,
        '"': 0x22,
        "'": 0x27,
        '?': 0x3f,
      };
      if (Object.hasOwn(simple, escaped)) {
        bytes.push(simple[escaped]);
        index += 1;
        continue;
      }
      if (escaped === 'x' || escaped === 'X') {
        index += 1;
        let hex = '';
        while (hex.length < 2 && index < value.length && /[0-9a-fA-F]/.test(value[index])) {
          hex += value[index];
          index += 1;
        }
        if (hex.length === 0) throw new TraceParseError(`bad hex escape in ${value}`);
        bytes.push(Number.parseInt(hex, 16));
        continue;
      }
      if (/[0-7]/.test(escaped)) {
        let octal = '';
        while (octal.length < 3 && index < value.length && /[0-7]/.test(value[index])) {
          octal += value[index];
          index += 1;
        }
        bytes.push(Number.parseInt(octal, 8));
        continue;
      }
      for (const byte of Buffer.from(escaped, 'utf8')) bytes.push(byte);
      index += 1;
      continue;
    }
    for (const byte of Buffer.from(character, 'utf8')) bytes.push(byte);
    index += 1;
  }
  if (!closed) throw new TraceParseError(`unterminated quoted string in ${value}`);
  const trailing = value.slice(index).trim();
  if (trailing !== '') throw new TraceParseError(`unexpected text after path string: ${value}`);
  return Buffer.from(bytes).toString('utf8');
}

function splitTopLevelArgs(argsText) {
  const args = [];
  let current = '';
  let depth = 0;
  let angleDepth = 0;
  let inString = false;
  for (let index = 0; index < argsText.length; index += 1) {
    const character = argsText[index];
    if (inString) {
      current += character;
      if (character === '\\') {
        index += 1;
        if (index < argsText.length) current += argsText[index];
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (angleDepth > 0) {
      current += character;
      if (character === '>') angleDepth -= 1;
      continue;
    }
    if (character === '<') {
      angleDepth += 1;
      current += character;
      continue;
    }
    if (character === '"') {
      inString = true;
      current += character;
      continue;
    }
    if (character === '(' || character === '[' || character === '{') {
      depth += 1;
      current += character;
      continue;
    }
    if (character === ')' || character === ']' || character === '}') {
      depth -= 1;
      current += character;
      continue;
    }
    if (character === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += character;
  }
  if (current.trim() !== '' || argsText.trim() === '') args.push(current.trim());
  return args;
}

function parseCompletedRecord(text) {
  const openIndex = text.indexOf('(');
  if (openIndex <= 0) throw new TraceParseError(`malformed syscall line: ${text}`);
  const name = text.slice(0, openIndex).trim();
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    throw new TraceParseError(`invalid syscall name in line: ${text}`);
  }
  let depth = 0;
  let angleDepth = 0;
  let inString = false;
  let closeIndex = -1;
  for (let index = openIndex; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (character === '\\') {
        index += 1;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (angleDepth > 0) {
      if (character === '>') angleDepth -= 1;
      continue;
    }
    if (character === '<') {
      angleDepth += 1;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === '(') depth += 1;
    else if (character === ')') {
      depth -= 1;
      if (depth === 0) {
        closeIndex = index;
        break;
      }
    }
  }
  if (closeIndex === -1) throw new TraceParseError(`unterminated syscall line: ${text}`);
  const argsText = text.slice(openIndex + 1, closeIndex);
  const rest = text.slice(closeIndex + 1).trim();
  if (!rest.startsWith('=')) {
    throw new TraceParseError(`missing syscall result in line: ${text}`);
  }
  const result = rest.slice(1).trim();
  return { name, args: splitTopLevelArgs(argsText), result };
}

function parseResult(resultText) {
  const trimmed = resultText.trim();
  if (trimmed === '?' || trimmed.startsWith('?')) {
    return { success: false, unknown: true, value: null, error: null, fdPath: null };
  }
  if (trimmed.startsWith('-')) {
    const match = /^-1\s+(E[A-Z0-9]+)/.exec(trimmed);
    return {
      success: false,
      unknown: false,
      value: null,
      error: match ? match[1] : 'ERROR',
      fdPath: null,
    };
  }
  const fdMatch = /^(\d+)(?:<([\s\S]*)>)?$/.exec(trimmed);
  if (fdMatch) {
    const fdPath =
      fdMatch[2] === undefined
        ? null
        : unescapeFdAnnotation(fdMatch[2]).replace(/ \(deleted\)$/, '');
    return {
      success: true,
      unknown: false,
      value: Number(fdMatch[1]),
      error: null,
      fdPath,
    };
  }
  const token = trimmed.split(/[\s,]/)[0];
  if (/^0x[0-9a-fA-F]+$/.test(token)) {
    return { success: true, unknown: false, value: null, error: null, fdPath: null };
  }
  // Results such as `read(...) = 0` or `open(...) = 3` are numeric; pointers
  // and other non-error values are success.
  return {
    success: !trimmed.startsWith('-'),
    unknown: false,
    value: null,
    error: null,
    fdPath: null,
  };
}

function unescapeFdAnnotation(value) {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character !== '\\') {
      result += character;
      continue;
    }
    index += 1;
    if (index >= value.length) throw new TraceParseError('truncated escape in fd annotation');
    const escaped = value[index];
    const simple = {
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
      f: '\f',
      a: '\x07',
      b: '\b',
      e: '\x1b',
      '\\': '\\',
      '"': '"',
      "'": "'",
      '?': '?',
    };
    if (Object.hasOwn(simple, escaped)) {
      result += simple[escaped];
      continue;
    }
    if (escaped === 'x' || escaped === 'X') {
      let hex = '';
      index += 1;
      while (hex.length < 2 && index < value.length && /[0-9a-fA-F]/.test(value[index])) {
        hex += value[index];
        index += 1;
      }
      if (hex.length === 0) throw new TraceParseError('bad hex escape in fd annotation');
      result += String.fromCharCode(Number.parseInt(hex, 16));
      index -= 1;
      continue;
    }
    if (/[0-7]/.test(escaped)) {
      let octal = escaped;
      while (octal.length < 3 && index + 1 < value.length && /[0-7]/.test(value[index + 1])) {
        index += 1;
        octal += value[index];
      }
      result += String.fromCharCode(Number.parseInt(octal, 8));
      continue;
    }
    result += escaped;
  }
  return result;
}

function stripFdAnnotation(token) {
  const value = token.trim();
  const annotationIndex = value.indexOf('<');
  if (annotationIndex === -1) return value;
  if (!value.endsWith('>')) throw new TraceParseError(`malformed fd annotation: ${token}`);
  return value.slice(0, annotationIndex);
}

function parseFd(token) {
  const value = stripFdAnnotation(token);
  if (value === 'AT_FDCWD' || value === '-100') return -100;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^0x[0-9a-fA-F]+$/.test(value)) return Number.parseInt(value, 16);
  throw new TraceParseError(`invalid fd argument: ${token}`);
}

function hasFlagToken(token, name, bit) {
  if (!token) return false;
  if (token.split('|').some((part) => part.trim() === name)) return true;
  if (bit !== undefined) {
    for (const part of token.split('|')) {
      const trimmed = part.trim();
      let numeric = null;
      if (/^0x[0-9a-fA-F]+$/.test(trimmed)) numeric = Number.parseInt(trimmed, 16);
      else if (/^\d+$/.test(trimmed)) numeric = Number(trimmed);
      if (numeric !== null && (numeric & bit) === bit) return true;
    }
  }
  return false;
}

const O_FLAGS = {
  O_WRONLY: 0o1,
  O_RDWR: 0o2,
  O_CREAT: 0o100,
  O_EXCL: 0o200,
  O_TRUNC: 0o1000,
  O_APPEND: 0o2000,
  O_DIRECTORY: 0o200000,
  O_NOFOLLOW: 0o400000,
  O_CLOEXEC: 0o2000000,
  O_TMPFILE: 0o20200000,
  O_PATH: 0o10000000,
};

function parseOpenFlags(flagsToken) {
  const tokens = String(flagsToken ?? '')
    .split('|')
    .map((part) => part.trim());
  let accessMode = 0;
  let create = false;
  let exclude = false;
  let trunc = false;
  let append = false;
  let tmpfile = false;
  let cloexec = false;
  let directory = false;
  let pathOnly = false;
  let nofollow = false;
  for (const token of tokens) {
    if (token === 'O_WRONLY') accessMode = 1;
    else if (token === 'O_RDWR') accessMode = 2;
    else if (token === 'O_RDONLY') accessMode = 0;
    else if (token === 'O_CREAT') create = true;
    else if (token === 'O_EXCL') exclude = true;
    else if (token === 'O_TRUNC') trunc = true;
    else if (token === 'O_APPEND') append = true;
    else if (token === 'O_TMPFILE') tmpfile = true;
    else if (token === 'O_CLOEXEC') cloexec = true;
    else if (token === 'O_DIRECTORY') directory = true;
    else if (token === 'O_PATH') pathOnly = true;
    else if (token === 'O_NOFOLLOW') nofollow = true;
    else if (/^0x[0-9a-fA-F]+$/.test(token) || /^\d+$/.test(token)) {
      const numeric = /^0x/i.test(token) ? Number.parseInt(token, 16) : Number(token);
      const mode = numeric & 3;
      if (mode === 1 || mode === 2) accessMode = mode;
      if (numeric & O_FLAGS.O_CREAT) create = true;
      if (numeric & O_FLAGS.O_EXCL) exclude = true;
      if (numeric & O_FLAGS.O_TRUNC) trunc = true;
      if (numeric & O_FLAGS.O_APPEND) append = true;
      if (numeric & O_FLAGS.O_DIRECTORY) directory = true;
      if (numeric & O_FLAGS.O_CLOEXEC) cloexec = true;
      if (numeric & O_FLAGS.O_PATH) pathOnly = true;
      if (numeric & O_FLAGS.O_NOFOLLOW) nofollow = true;
      if ((numeric & O_FLAGS.O_TMPFILE) === O_FLAGS.O_TMPFILE) tmpfile = true;
    }
  }
  return {
    accessMode,
    create,
    exclude,
    trunc,
    append,
    tmpfile,
    cloexec,
    directory,
    pathOnly,
    nofollow,
  };
}

function parseCloneFlags(text) {
  const args = splitTopLevelArgs(text);
  let flagsToken = null;
  for (const arg of args) {
    const match = /flags=([^,\s}]+)/.exec(arg);
    if (match) {
      flagsToken = match[1];
      break;
    }
  }
  if (flagsToken === null) {
    // Old strace output can display clone flags as the first argument directly.
    const first = args[0]?.trim();
    if (first && (first.startsWith('0x') || /^\d+$/.test(first) || first.includes('CLONE_'))) {
      flagsToken = first;
    }
  }
  if (flagsToken === null) {
    throw new TraceParseError(`cannot parse clone flags from ${text}`);
  }
  let sharedFs = false;
  let sharedFiles = false;
  for (const part of flagsToken.split('|')) {
    const token = part.trim();
    if (token === 'CLONE_FS') sharedFs = true;
    else if (token === 'CLONE_FILES') sharedFiles = true;
    else if (/^0x[0-9a-fA-F]+$/.test(token) || /^\d+$/.test(token)) {
      const numeric = /^0x/i.test(token) ? Number.parseInt(token, 16) : Number(token);
      if (numeric & 0x200) sharedFs = true;
      if (numeric & 0x400) sharedFiles = true;
    }
  }
  return { sharedFs, sharedFiles };
}

function createRootProc(initialCwd) {
  return {
    fs: { cwd: path.resolve(initialCwd) },
    files: {
      fds: new Map([
        [0, { kind: 'inherited' }],
        [1, { kind: 'inherited' }],
        [2, { kind: 'inherited' }],
      ]),
    },
  };
}

function addObservation(state, rawPath, kind, options = {}) {
  if (!rawPath || isExcludedPath(rawPath, state.excludedRoots)) return;
  const event = {
    path: rawPath,
    kind,
    follow: kind === 'metadata' ? options.follow !== false : false,
    seq: state.seq,
  };
  if (typeof options.knownFollowPath === 'string') {
    event.knownFollowPath = options.knownFollowPath;
  }
  state.observationEvents.push(event);
}

function addPathChange(state, targetPath, change) {
  if (!targetPath || isExcludedPath(targetPath, state.excludedRoots)) return;
  let changes = state.pathChanges.get(targetPath);
  if (!changes) {
    changes = [];
    state.pathChanges.set(targetPath, changes);
  }
  changes.push({ ...change, seq: state.seq });
}

function recordOutputEvent(state, rawPath, options) {
  if (!rawPath || isExcludedPath(rawPath, state.excludedRoots)) return;
  const event = {
    path: rawPath,
    follow: Boolean(options.follow),
    seq: state.seq,
  };
  if (typeof options.knownFollowPath === 'string') {
    event.knownFollowPath = options.knownFollowPath;
  }
  state.outputEvents.push(event);
}

function addOutput(state, rawPath, options = {}) {
  if (!rawPath) return;
  if (isExcludedPath(rawPath, state.excludedRoots)) return;
  const existing = state.outputs.get(rawPath);
  if (existing) {
    if (options.follow) existing.follow = true;
  } else {
    state.outputs.set(rawPath, { follow: Boolean(options.follow) });
  }
  recordOutputEvent(state, rawPath, options);
  if (options.parent) {
    const parent = path.dirname(rawPath);
    if (parent && parent !== rawPath && !isExcludedPath(parent, state.excludedRoots)) {
      const existingParent = state.outputs.get(parent);
      if (existingParent) {
        existingParent.follow = existingParent.follow || Boolean(options.follow);
      } else {
        state.outputs.set(parent, { follow: Boolean(options.follow) });
      }
      recordOutputEvent(state, parent, {
        follow: Boolean(options.follow),
        knownFollowPath: undefined,
      });
    }
  }
}

function getProc(pid, state) {
  let proc = state.processes.get(pid);
  if (proc) return proc;
  if (state.rootPid === null) {
    state.rootPid = pid;
    proc = createRootProc(state.initialCwd);
    state.processes.set(pid, proc);
    return proc;
  }
  throw new TraceParseError(`untracked process ${pid}`);
}

function lookupFdEntry(proc, fdToken) {
  const fd = parseFd(fdToken);
  return { fd, entry: proc.files.fds.get(fd) };
}

function resolvePath(proc, state, dirfdToken, pathToken, flagsToken, options = {}) {
  const rawString = parseCString(pathToken);
  if (rawString === null) {
    throw new TraceParseError('NULL path argument');
  }
  if (rawString === '') {
    const emptyAllowed =
      options.emptyUsesFd ||
      hasFlagToken(flagsToken, 'AT_EMPTY_PATH', 0x1000) ||
      hasFlagToken(flagsToken, 'AT_EMPTY_PATH');
    if (!emptyAllowed) throw new TraceParseError('empty path without AT_EMPTY_PATH');
    const { entry } = lookupFdEntry(proc, dirfdToken);
    if (!entry || entry.kind !== 'file') {
      throw new TraceParseError(`unresolved empty-path fd ${dirfdToken}`);
    }
    return entry.path;
  }
  if (path.isAbsolute(rawString)) return path.resolve(rawString);
  let base;
  if (dirfdToken === undefined || dirfdToken === null) {
    base = proc.fs.cwd;
  } else {
    const dirfd = parseFd(dirfdToken);
    if (dirfd === -100) {
      base = proc.fs.cwd;
    } else {
      const { entry } = lookupFdEntry(proc, dirfdToken);
      if (!entry) throw new TraceParseError(`unresolved dirfd ${dirfdToken}`);
      if (entry.kind !== 'file') {
        throw new TraceParseError(`unresolved ${entry.kind} dirfd ${dirfdToken}`);
      }
      base = entry.path;
    }
  }
  return path.resolve(base, rawString);
}

function recordPathFailure(state, rawPath, result, follow) {
  if (result.error === 'ENOENT' || result.error === 'ENOTDIR') {
    addObservation(state, rawPath, 'existence');
  } else if (
    result.error === 'EACCES' ||
    result.error === 'EPERM' ||
    result.error === 'ELOOP'
  ) {
    addObservation(state, rawPath, 'metadata', { follow });
  }
}

function fdPathForResult(proc, fdToken, state, { allowNonFile = false } = {}) {
  const { entry } = lookupFdEntry(proc, fdToken);
  if (!entry) {
    throw new TraceParseError(`unknown fd ${fdToken}`);
  }
  if (entry.kind !== 'file') {
    if (allowNonFile) return null;
    return null;
  }
  return entry.path;
}

function handleOpen(record, parsed, proc, state, dirfdArg, pathArg, flagsArg) {
  const result = parseResult(record.result);
  const flags = parseOpenFlags(flagsArg);
  let rawPath;
  try {
    rawPath = resolvePath(proc, state, dirfdArg, pathArg, flagsArg);
  } catch (error) {
    if (!result.success && (result.error === 'EBADF' || result.error === 'EFAULT')) return;
    throw error;
  }
  if (!result.success) {
    recordPathFailure(state, rawPath, result, true);
    return;
  }
  if (result.value === null) throw new TraceParseError('open result is not an fd');
  proc.files.fds.set(result.value, {
    kind: 'file',
    path: rawPath,
    resolvedPath: result.fdPath ?? null,
    cloexec: flags.cloexec,
  });
  if (flags.create && flags.exclude) {
    addPathChange(state, rawPath, { op: 'nonsymlink' });
  }
  if (isExcludedPath(rawPath, state.excludedRoots)) return;
  if (!flags.directory && !flags.pathOnly && (flags.accessMode === 0 || flags.accessMode === 2)) {
    addObservation(state, rawPath, 'content', {
      knownFollowPath: result.fdPath ?? undefined,
    });
  }
  const createsOrTruncates = flags.trunc || flags.tmpfile || flags.create;
  if (createsOrTruncates) {
    addOutput(state, rawPath, {
      parent: flags.create || flags.tmpfile,
      follow: !flags.nofollow,
      knownFollowPath: !flags.nofollow ? result.fdPath ?? undefined : undefined,
    });
  }
}

function handleProbe(record, parsed, proc, state, rawPath, follow, kind = 'metadata') {
  const result = parseResult(record.result);
  if (result.success) {
    addObservation(state, rawPath, kind, { follow });
    return;
  }
  if (kind === 'metadata') {
    if (result.error === 'ENOENT' || result.error === 'ENOTDIR') {
      addObservation(state, rawPath, 'existence');
    } else if (result.error === 'EINVAL' && !follow) {
      addObservation(state, rawPath, 'metadata', { follow: false });
    } else {
      recordPathFailure(state, rawPath, result, follow);
    }
  }
}

function handleRead(record, args, proc, state) {
  const result = parseResult(record.result);
  const { fd, entry } = lookupFdEntry(proc, args[0]);
  if (!entry) {
    if (result.success) throw new TraceParseError(`read from unknown fd ${args[0]}`);
    return;
  }
  if (entry.kind !== 'file') return;
  if (result.success) {
    addObservation(state, entry.path, 'content', {
      knownFollowPath: entry.resolvedPath ?? undefined,
    });
  }
  void fd;
}

function handleWrite(record, args, proc, state) {
  const result = parseResult(record.result);
  const { entry } = lookupFdEntry(proc, args[0]);
  if (!entry) {
    if (result.success) throw new TraceParseError(`write to unknown fd ${args[0]}`);
    return;
  }
  if (entry.kind !== 'file') return;
  if (result.success) {
    addOutput(state, entry.path, {
      follow: true,
      knownFollowPath: entry.resolvedPath ?? undefined,
    });
  }
}

function handleFdMutation(record, args, proc, state) {
  const result = parseResult(record.result);
  const { entry } = lookupFdEntry(proc, args[0]);
  if (!entry) {
    if (result.success) throw new TraceParseError(`mutation on unknown fd ${args[0]}`);
    return;
  }
  if (entry.kind !== 'file') return;
  if (result.success) {
    addOutput(state, entry.path, {
      follow: true,
      knownFollowPath: entry.resolvedPath ?? undefined,
    });
  }
}

function handlePathMutation(record, rawPath, state, options = {}) {
  const result = parseResult(record.result);
  if (result.success) {
    addOutput(state, rawPath, {
      parent: Boolean(options.parent),
      follow: Boolean(options.follow),
    });
  } else {
    recordPathFailure(state, rawPath, result, true);
  }
}

function handleProbeSyscall(record, args, proc, state, spec) {
  const result = parseResult(record.result);
  const {
    dirfdArg,
    pathArg,
    flagsArg,
    follow = true,
    kind = 'metadata',
    emptyUsesFd = false,
  } = spec;
  let rawPath;
  try {
    rawPath = resolvePath(
      proc,
      state,
      dirfdArg === undefined ? undefined : args[dirfdArg],
      args[pathArg],
      flagsArg === undefined ? '' : args[flagsArg],
      { emptyUsesFd },
    );
  } catch (error) {
    if (!result.success && (result.error === 'EBADF' || result.error === 'EFAULT')) return;
    throw error;
  }
  let effectiveFollow = follow;
  if (flagsArg !== undefined) {
    const flagsToken = args[flagsArg] ?? '';
    if (
      hasFlagToken(flagsToken, 'AT_SYMLINK_NOFOLLOW', 0x100) ||
      hasFlagToken(flagsToken, 'AT_SYMLINK_NOFOLLOW')
    ) {
      effectiveFollow = false;
    }
  }
  handleProbe(record, null, proc, state, rawPath, effectiveFollow, kind);
}

function handleClone(record, parsed, proc, state) {
  const result = parseResult(record.result);
  if (!result.success) return;
  if (result.value === null) throw new TraceParseError('clone result is not a pid');
  const childPid = result.value;
  let sharing;
  if (parsed.name === 'fork' || parsed.name === 'vfork') {
    sharing = { sharedFs: false, sharedFiles: false };
  } else {
    sharing = parseCloneFlags(parsed.args.join(','));
  }
  const childFs = sharing.sharedFs ? proc.fs : { cwd: proc.fs.cwd };
  const childFiles = sharing.sharedFiles
    ? proc.files
    : { fds: new Map(proc.files.fds) };
  const existing = state.processes.get(childPid);
  if (existing) throw new TraceParseError(`duplicate process id ${childPid}`);
  state.processes.set(childPid, { fs: childFs, files: childFiles });
}

function handleRename(record, oldPath, newPath, state) {
  const result = parseResult(record.result);
  if (result.success) {
    addOutput(state, oldPath, { parent: true });
    addOutput(state, newPath, { parent: true });
  } else {
    recordPathFailure(state, oldPath, result, true);
  }
}

function recordRenameChange(state, name, args, oldPath, newPath, result) {
  if (!result.success) return;
  if (name === 'renameat2') {
    const flagsToken = args[4] ?? '';
    if (
      hasFlagToken(flagsToken, 'RENAME_EXCHANGE', 0x2) ||
      hasFlagToken(flagsToken, 'RENAME_EXCHANGE')
    ) {
      addPathChange(state, oldPath, { op: 'unknown' });
      addPathChange(state, newPath, { op: 'unknown' });
      return;
    }
  }
  addPathChange(state, oldPath, { op: 'removed' });
  addPathChange(state, newPath, { op: 'renameFrom', from: oldPath });
}

const PROBE_SYSCALL_SPECS = new Map([
  ['stat', { pathArg: 0, follow: true }],
  ['lstat', { pathArg: 0, follow: false }],
  ['newfstatat', { dirfdArg: 0, pathArg: 1, flagsArg: 3, follow: true }],
  ['statx', { dirfdArg: 0, pathArg: 1, flagsArg: 2, follow: true }],
  ['access', { pathArg: 0, follow: true }],
  ['faccessat', { dirfdArg: 0, pathArg: 1, flagsArg: 3, follow: true }],
  ['faccessat2', { dirfdArg: 0, pathArg: 1, flagsArg: 3, follow: true }],
  ['readlink', { pathArg: 0, follow: false }],
  ['readlinkat', { dirfdArg: 0, pathArg: 1, follow: false }],
]);

const PATH_MUTATION_SYSCALL_SPECS = new Map([
  ['unlink', { pathArg: 0, parent: true }],
  ['rmdir', { pathArg: 0, parent: true }],
  ['mkdir', { pathArg: 0, parent: true }],
  ['mknod', { pathArg: 0, parent: true }],
  ['unlinkat', { dirfdArg: 0, pathArg: 1, parent: true }],
  ['mkdirat', { dirfdArg: 0, pathArg: 1, parent: true }],
  ['mknodat', { dirfdArg: 0, pathArg: 1, parent: true }],
  ['truncate', { pathArg: 0, follow: true }],
  ['truncate64', { pathArg: 0, follow: true }],
  ['chmod', { pathArg: 0, follow: true }],
  ['chown', { pathArg: 0, follow: true }],
  ['lchown', { pathArg: 0 }],
  ['utime', { pathArg: 0, follow: true }],
  ['utimes', { pathArg: 0, follow: true }],
  ['fchmodat', { dirfdArg: 0, pathArg: 1, flagsArg: 3, emptyUsesFd: true, follow: true }],
  ['fchmodat2', { dirfdArg: 0, pathArg: 1, flagsArg: 3, emptyUsesFd: true, follow: true }],
  ['fchownat', { dirfdArg: 0, pathArg: 1, flagsArg: 4, emptyUsesFd: true, follow: true }],
]);

const EXEC_SYSCALL_SPECS = new Map([
  ['execve', { pathArg: 0, ignoreErrors: ['ENOENT', 'ENOTDIR', 'EBADF', 'EFAULT'] }],
  [
    'execveat',
    {
      dirfdArg: 0,
      pathArg: 1,
      flagsArg: 4,
      emptyUsesFd: true,
      ignoreErrors: ['ENOENT', 'ENOTDIR', 'EBADF', 'EFAULT'],
    },
  ],
]);

const SYMLINK_SYSCALL_SPECS = new Map([
  ['symlink', { pathArg: 1 }],
  ['symlinkat', { dirfdArg: 1, pathArg: 2 }],
]);

function resolveSyscallPath(proc, state, args, result, spec, ignoreErrors = ['EBADF', 'EFAULT']) {
  try {
    return resolvePath(
      proc,
      state,
      spec.dirfdArg === undefined ? undefined : args[spec.dirfdArg],
      args[spec.pathArg],
      spec.flagsArg === undefined ? '' : args[spec.flagsArg] ?? '',
      { emptyUsesFd: Boolean(spec.emptyUsesFd) },
    );
  } catch (error) {
    const effectiveIgnore = spec.ignoreErrors ?? ignoreErrors;
    if (!result.success && effectiveIgnore.includes(result.error)) return null;
    throw error;
  }
}

function processRecord(rawRecord, state) {
  const named = parseCompletedRecord(rawRecord.text);
  const name = named.name;
  const args = named.args;
  const record = { ...rawRecord, result: named.result };

  if (DANGEROUS_SYSCALLS.has(name)) {
    throw new TraceParseError(`untraceable syscall ${name}`);
  }
  if (!MODELED_SYSCALLS.has(name)) {
    if (BENIGN_SYSCALLS.has(name)) return;
    throw new TraceParseError(`unmodeled syscall ${name}`);
  }

  state.seq += 1;
  const proc = getProc(rawRecord.pid, state);
  const result = parseResult(record.result);

  const probeSpec = PROBE_SYSCALL_SPECS.get(name);
  if (probeSpec) {
    handleProbeSyscall(record, args, proc, state, probeSpec);
    return;
  }
  const mutationSpec = PATH_MUTATION_SYSCALL_SPECS.get(name);
  if (mutationSpec) {
    const rawPath = resolveSyscallPath(proc, state, args, result, mutationSpec);
    if (rawPath === null) return;
    let follow = Boolean(mutationSpec.follow);
    if (follow && mutationSpec.flagsArg !== undefined) {
      const flagsToken = args[mutationSpec.flagsArg] ?? '';
      if (hasFlagToken(flagsToken, 'AT_SYMLINK_NOFOLLOW', 0x100)) follow = false;
    }
    handlePathMutation(record, rawPath, state, {
      parent: Boolean(mutationSpec.parent),
      follow,
    });
    if (result.success) {
      if (name === 'unlink' || name === 'unlinkat' || name === 'rmdir') {
        addPathChange(state, rawPath, { op: 'removed' });
      } else if (
        name === 'mkdir' ||
        name === 'mkdirat' ||
        name === 'mknod' ||
        name === 'mknodat'
      ) {
        addPathChange(state, rawPath, { op: 'nonsymlink' });
      }
    }
    return;
  }

  switch (name) {
    case 'open':
      handleOpen(record, named, proc, state, undefined, args[0], args[1]);
      return;
    case 'openat':
      handleOpen(record, named, proc, state, args[0], args[1], args[2]);
      return;
    case 'openat2': {
      const how = args[2] ?? '';
      const flagsMatch = /flags=([^,}\s]+)/.exec(how);
      handleOpen(
        record,
        named,
        proc,
        state,
        args[0],
        args[1],
        flagsMatch ? flagsMatch[1] : '',
      );
      return;
    }
    case 'creat': {
      const flags = parseOpenFlags('O_WRONLY|O_CREAT|O_TRUNC');
      let rawPath;
      try {
        rawPath = resolvePath(proc, state, undefined, args[0], '');
      } catch (error) {
        if (!result.success && (result.error === 'EBADF' || result.error === 'EFAULT')) return;
        throw error;
      }
      if (!result.success) {
        recordPathFailure(state, rawPath, result, true);
        return;
      }
      if (result.value === null) throw new TraceParseError('creat result is not an fd');
      proc.files.fds.set(result.value, {
        kind: 'file',
        path: rawPath,
        resolvedPath: result.fdPath ?? null,
        cloexec: flags.cloexec,
      });
      addOutput(state, rawPath, {
        parent: true,
        follow: true,
        knownFollowPath: result.fdPath ?? undefined,
      });
      return;
    }
    case 'close': {
      const fd = parseFd(args[0]);
      proc.files.fds.delete(fd);
      return;
    }
    case 'close_range': {
      const first = parseFd(args[0]);
      const last = parseFd(args[1]);
      const flagsToken = args[2] ?? '0';
      const onlyCloexec = hasFlagToken(flagsToken, 'CLOSE_RANGE_CLOEXEC', 4);
      for (const [fd, entry] of [...proc.files.fds.entries()]) {
        if (fd < first || fd > last) continue;
        if (onlyCloexec) {
          if (entry.kind === 'file') {
            proc.files.fds.set(fd, { ...entry, cloexec: true });
          }
        } else {
          proc.files.fds.delete(fd);
        }
      }
      return;
    }
    case 'dup': {
      if (!result.success) return;
      const { entry } = lookupFdEntry(proc, args[0]);
      if (!entry) throw new TraceParseError(`dup of unknown fd ${args[0]}`);
      if (result.value === null) throw new TraceParseError('dup result is not an fd');
      proc.files.fds.set(result.value, { ...entry, cloexec: false });
      return;
    }
    case 'dup2': {
      if (!result.success) return;
      const { fd: oldFd, entry } = lookupFdEntry(proc, args[0]);
      if (!entry) throw new TraceParseError(`dup2 of unknown fd ${args[0]}`);
      const newFd = parseFd(args[1]);
      if (oldFd !== newFd) {
        proc.files.fds.set(newFd, { ...entry, cloexec: false });
      }
      return;
    }
    case 'dup3': {
      if (!result.success) return;
      const { fd: oldFd, entry } = lookupFdEntry(proc, args[0]);
      if (!entry) throw new TraceParseError(`dup3 of unknown fd ${args[0]}`);
      const newFd = parseFd(args[1]);
      const cloexec = hasFlagToken(args[2] ?? '', 'O_CLOEXEC', 0o2000000);
      if (oldFd !== newFd) {
        proc.files.fds.set(newFd, { ...entry, cloexec });
      }
      return;
    }
    case 'fcntl': {
      const { fd, entry } = lookupFdEntry(proc, args[0]);
      if (!entry) {
        if (!result.success) return;
        if (args[1]?.includes('F_DUPFD') || /^\d+$/.test(args[1] ?? '')) {
          throw new TraceParseError(`fcntl on unknown fd ${args[0]}`);
        }
        return;
      }
      const cmd = args[1] ?? '';
      if (cmd.includes('F_DUPFD')) {
        if (!result.success) return;
        if (result.value === null) throw new TraceParseError('fcntl duplicate result is not an fd');
        proc.files.fds.set(result.value, {
          ...entry,
          cloexec: cmd.includes('F_DUPFD_CLOEXEC'),
        });
      } else if (cmd.includes('F_SETFD')) {
        if (!result.success) return;
        if (entry.kind === 'file') {
          const cloexec = hasFlagToken(args[2] ?? '', 'FD_CLOEXEC', 1);
          proc.files.fds.set(fd, { ...entry, cloexec });
        }
      }
      return;
    }
    case 'read':
    case 'pread64':
    case 'readv':
    case 'preadv':
    case 'preadv2':
      handleRead(record, args, proc, state);
      return;
    case 'write':
    case 'pwrite64':
    case 'writev':
    case 'pwritev':
    case 'pwritev2':
      handleWrite(record, args, proc, state);
      return;
    case 'mmap': {
      if (!result.success) return;
      const prot = args[2] ?? '';
      const mapFlags = args[3] ?? '';
      const fdToken = args[4];
      if (!fdToken || fdToken === '-1') return;
      const { entry } = lookupFdEntry(proc, fdToken);
      if (!entry) throw new TraceParseError(`mmap of unknown fd ${fdToken}`);
      if (entry.kind !== 'file') return;
      if (prot.includes('PROT_WRITE') && mapFlags.includes('MAP_SHARED')) {
        addOutput(state, entry.path, {
          follow: true,
          knownFollowPath: entry.resolvedPath ?? undefined,
        });
      }
      return;
    }
    case 'statfs':
    case 'statfs64': {
      const rawPath = resolveSyscallPath(
        proc,
        state,
        args,
        result,
        { pathArg: 0 },
        ['EFAULT'],
      );
      if (rawPath === null) return;
      if (result.success) {
        throw new TraceParseError(`unmodeled filesystem metadata syscall ${name}`);
      }
      if (result.error === 'ENOENT' || result.error === 'ENOTDIR') {
        addObservation(state, rawPath, 'existence');
      } else {
        recordPathFailure(state, rawPath, result, true);
      }
      return;
    }
    case 'fstat': {
      const { entry } = lookupFdEntry(proc, args[0]);
      if (!entry) {
        if (!result.success) return;
        throw new TraceParseError(`fstat of unknown fd ${args[0]}`);
      }
      if (entry.kind !== 'file') return;
      if (result.success) {
        addObservation(state, entry.path, 'metadata', {
          follow: true,
          knownFollowPath: entry.resolvedPath ?? undefined,
        });
      }
      return;
    }
    case 'execve':
    case 'execveat': {
      const execSpec = EXEC_SYSCALL_SPECS.get(name);
      const rawPath = resolveSyscallPath(proc, state, args, result, execSpec);
      if (rawPath === null) return;
      if (result.success) {
        addObservation(state, rawPath, 'content');
        for (const [fd, entry] of [...proc.files.fds.entries()]) {
          if (entry.kind === 'file' && entry.cloexec) proc.files.fds.delete(fd);
        }
      } else if (result.error === 'ENOENT' || result.error === 'ENOTDIR') {
        addObservation(state, rawPath, 'existence');
      } else if (result.error === 'EACCES') {
        addObservation(state, rawPath, 'metadata', { follow: true });
      }
      return;
    }
    case 'chdir': {
      const rawPath = resolveSyscallPath(
        proc,
        state,
        args,
        result,
        { pathArg: 0 },
        ['EFAULT'],
      );
      if (rawPath === null) return;
      if (result.success) {
        proc.fs.cwd = rawPath;
      } else {
        recordPathFailure(state, rawPath, result, false);
      }
      return;
    }
    case 'fchdir': {
      if (!result.success) return;
      const { entry } = lookupFdEntry(proc, args[0]);
      if (!entry) throw new TraceParseError(`fchdir of unknown fd ${args[0]}`);
      if (entry.kind !== 'file') {
        throw new TraceParseError(`fchdir to unresolved ${entry.kind} fd ${args[0]}`);
      }
      proc.fs.cwd = entry.path;
      return;
    }
    case 'getcwd':
      return;
    case 'clone':
    case 'clone3':
    case 'fork':
    case 'vfork':
      handleClone(record, named, proc, state);
      return;
    case 'getdents':
    case 'getdents64': {
      const { entry } = lookupFdEntry(proc, args[0]);
      if (!entry) throw new TraceParseError(`getdents on unknown fd ${args[0]}`);
      if (entry.kind !== 'file') return;
      if (result.success) {
        addObservation(state, entry.path, 'directory', {
          knownFollowPath: entry.resolvedPath ?? undefined,
        });
      }
      return;
    }
    case 'rename': {
      const oldPath = resolveSyscallPath(
        proc,
        state,
        args,
        result,
        { pathArg: 0 },
      );
      if (oldPath === null) return;
      const newPath = resolveSyscallPath(
        proc,
        state,
        args,
        result,
        { pathArg: 1 },
      );
      if (newPath === null) return;
      handleRename(record, oldPath, newPath, state);
      recordRenameChange(state, name, args, oldPath, newPath, result);
      return;
    }
    case 'renameat':
    case 'renameat2': {
      const oldPath = resolveSyscallPath(
        proc,
        state,
        args,
        result,
        { dirfdArg: 0, pathArg: 1 },
      );
      if (oldPath === null) return;
      const newPath = resolveSyscallPath(
        proc,
        state,
        args,
        result,
        { dirfdArg: 2, pathArg: 3 },
      );
      if (newPath === null) return;
      handleRename(record, oldPath, newPath, state);
      recordRenameChange(state, name, args, oldPath, newPath, result);
      return;
    }
    case 'link':
    case 'linkat': {
      const isLinkat = name === 'linkat';
      const linkSpec = isLinkat
        ? { dirfdArg: 0, pathArg: 1, flagsArg: 4, emptyUsesFd: true }
        : { pathArg: 0 };
      const oldPath = resolveSyscallPath(proc, state, args, result, linkSpec);
      if (oldPath === null) return;
      const newPath = resolveSyscallPath(
        proc,
        state,
        args,
        result,
        isLinkat
          ? { dirfdArg: 2, pathArg: 3 }
          : { pathArg: 1 },
      );
      if (newPath === null) return;
      if (result.success) {
        const flagsToken = isLinkat ? args[4] ?? '' : '';
        const followSource =
          isLinkat &&
          (hasFlagToken(flagsToken, 'AT_SYMLINK_FOLLOW', 0x400) ||
            hasFlagToken(flagsToken, 'AT_SYMLINK_FOLLOW'));
        addOutput(state, newPath, { parent: true });
        addPathChange(state, newPath, {
          op: 'linkFrom',
          from: oldPath,
          followSource,
        });
      } else {
        recordPathFailure(state, newPath, result, true);
      }
      return;
    }
    case 'symlink':
    case 'symlinkat': {
      const newPath = resolveSyscallPath(
        proc,
        state,
        args,
        result,
        SYMLINK_SYSCALL_SPECS.get(name),
      );
      if (newPath === null) return;
      if (result.success) {
        const target = parseCString(args[0]);
        if (target === null) throw new TraceParseError('NULL symlink target');
        addPathChange(state, newPath, { op: 'symlink', target });
      }
      handlePathMutation(record, newPath, state, { parent: true });
      return;
    }
    case 'fchmod':
    case 'fchown':
    case 'futimens':
    case 'ftruncate':
    case 'ftruncate64':
    case 'fallocate':
      handleFdMutation(record, args, proc, state);
      return;
    case 'utimensat':
    case 'futimesat': {
      let rawPath;
      let follow = true;
      if (name === 'utimensat') {
        const flagsToken = args[3] ?? '';
        if (hasFlagToken(flagsToken, 'AT_SYMLINK_NOFOLLOW', 0x100)) follow = false;
      }
      try {
        if (args[1] === 'NULL') {
          const { entry } = lookupFdEntry(proc, args[0]);
          if (!entry || entry.kind !== 'file') {
            throw new TraceParseError('unresolved fd path');
          }
          rawPath = entry.path;
        } else {
          rawPath = resolvePath(proc, state, args[0], args[1], args[3] ?? '', {
            emptyUsesFd: true,
          });
        }
      } catch (error) {
        if (!result.success && (result.error === 'EFAULT' || result.error === 'EBADF')) return;
        throw error;
      }
      handlePathMutation(record, rawPath, state, { follow });
      return;
    }
    case 'copy_file_range': {
      if (!result.success) return;
      const inEntry = lookupFdEntry(proc, args[0]).entry;
      const outEntry = lookupFdEntry(proc, args[2]).entry;
      if (!inEntry) throw new TraceParseError(`copy_file_range unknown fd ${args[0]}`);
      if (!outEntry) throw new TraceParseError(`copy_file_range unknown fd ${args[2]}`);
      if (result.value !== null && result.value > 0) {
        if (inEntry.kind === 'file') {
          addObservation(state, inEntry.path, 'content', {
            knownFollowPath: inEntry.resolvedPath ?? undefined,
          });
        }
        if (outEntry.kind === 'file') {
          addOutput(state, outEntry.path, {
            follow: true,
            knownFollowPath: outEntry.resolvedPath ?? undefined,
          });
        }
      }
      return;
    }
    case 'sendfile': {
      if (!result.success) return;
      const outEntry = lookupFdEntry(proc, args[0]).entry;
      const inEntry = lookupFdEntry(proc, args[1]).entry;
      if (!outEntry) throw new TraceParseError(`sendfile unknown fd ${args[0]}`);
      if (!inEntry) throw new TraceParseError(`sendfile unknown fd ${args[1]}`);
      if (result.value !== null && result.value > 0) {
        if (inEntry.kind === 'file') {
          addObservation(state, inEntry.path, 'content', {
            knownFollowPath: inEntry.resolvedPath ?? undefined,
          });
        }
        if (outEntry.kind === 'file') {
          addOutput(state, outEntry.path, {
            follow: true,
            knownFollowPath: outEntry.resolvedPath ?? undefined,
          });
        }
      }
      return;
    }
    case 'splice': {
      if (!result.success) return;
      const inEntry = lookupFdEntry(proc, args[0]).entry;
      const outEntry = lookupFdEntry(proc, args[2]).entry;
      if (!inEntry) throw new TraceParseError(`splice unknown fd ${args[0]}`);
      if (!outEntry) throw new TraceParseError(`splice unknown fd ${args[2]}`);
      if (result.value !== null && result.value > 0) {
        if (inEntry.kind === 'file') {
          addObservation(state, inEntry.path, 'content', {
            knownFollowPath: inEntry.resolvedPath ?? undefined,
          });
        }
        if (outEntry.kind === 'file') {
          addOutput(state, outEntry.path, {
            follow: true,
            knownFollowPath: outEntry.resolvedPath ?? undefined,
          });
        }
      }
      return;
    }
    case 'tee': {
      const inEntry = lookupFdEntry(proc, args[0]).entry;
      const outEntry = lookupFdEntry(proc, args[1]).entry;
      if (!inEntry || !outEntry) throw new TraceParseError('tee on unknown fd');
      if (inEntry.kind === 'file' || outEntry.kind === 'file') {
        throw new TraceParseError('tee involving file fd');
      }
      return;
    }
    case 'ioctl': {
      const { fd, entry } = lookupFdEntry(proc, args[0]);
      if (!entry) {
        if (!result.success) return;
        throw new TraceParseError(`ioctl on unknown fd ${args[0]}`);
      }
      if (!result.success) return;
      const request = args[1] ?? '';
      const isCloexec = request.includes('FIOCLEX');
      const isUnCloexec = request.includes('FIONCLEX');
      const isBenignRequest =
        isCloexec ||
        isUnCloexec ||
        request.includes('FIONBIO') ||
        request.includes('FIONREAD');
      if (entry.kind === 'file') {
        if (isCloexec) {
          proc.files.fds.set(fd, { ...entry, cloexec: true });
          return;
        }
        if (isUnCloexec) {
          proc.files.fds.set(fd, { ...entry, cloexec: false });
          return;
        }
        if (isBenignRequest) return;
        if (isExcludedPath(entry.path, state.excludedRoots)) return;
        throw new TraceParseError(`unmodeled ioctl on file ${entry.path}`);
      }
      if (entry.kind !== 'file' && isBenignRequest) return;
      return;
    }
    case 'pipe':
    case 'pipe2': {
      if (!result.success) return;
      const match = /\[(\d+)(?:<[\s\S]*?>)?\s*,\s*(\d+)(?:<[\s\S]*?>)?\]/.exec(
        args[0] ?? '',
      );
      if (!match) throw new TraceParseError('cannot parse pipe fd pair');
      const cloexec = name === 'pipe2' && hasFlagToken(args[1] ?? '', 'O_CLOEXEC', 0o2000000);
      proc.files.fds.set(Number(match[1]), { kind: 'anonymous', cloexec });
      proc.files.fds.set(Number(match[2]), { kind: 'anonymous', cloexec });
      return;
    }
    case 'socket': {
      if (!result.success) return;
      if (result.value === null) throw new TraceParseError('socket result is not an fd');
      proc.files.fds.set(result.value, { kind: 'anonymous', cloexec: false });
      return;
    }
    case 'socketpair': {
      if (!result.success) return;
      const match = /\[(\d+)(?:<[\s\S]*?>)?\s*,\s*(\d+)(?:<[\s\S]*?>)?\]/.exec(
        args[3] ?? args[2] ?? '',
      );
      if (!match) throw new TraceParseError('cannot parse socketpair fd pair');
      proc.files.fds.set(Number(match[1]), { kind: 'anonymous', cloexec: false });
      proc.files.fds.set(Number(match[2]), { kind: 'anonymous', cloexec: false });
      return;
    }
    case 'accept':
    case 'accept4':
    case 'eventfd':
    case 'eventfd2':
    case 'timerfd_create':
    case 'signalfd':
    case 'signalfd4':
    case 'memfd_create':
    case 'epoll_create':
    case 'epoll_create1':
    case 'inotify_init':
    case 'inotify_init1': {
      if (!result.success) return;
      if (result.value === null) throw new TraceParseError(`${name} result is not an fd`);
      proc.files.fds.set(result.value, { kind: 'anonymous', cloexec: false });
      return;
    }
    default:
      throw new TraceParseError(`unmodeled syscall ${name}`);
  }
}

function normalizeTraceLine(line) {
  const pidMatch = /^(?:\[pid\s+(\d+)\]|(\d+))\s+(.*)$/.exec(line);
  if (pidMatch) {
    return {
      pid: Number(pidMatch[1] ?? pidMatch[2]),
      rest: pidMatch[3],
    };
  }
  return { pid: null, rest: line };
}

function probeLiveComponent(candidate) {
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { kind: 'nonsymlink' };
    }
    if (error?.code === 'ELOOP') {
      return { kind: 'ambiguous', reason: `symlink loop at ${candidate}` };
    }
    return { kind: 'nonsymlink' };
  }
  if (!stat.isSymbolicLink()) return { kind: 'nonsymlink' };
  try {
    return { kind: 'symlink', target: fs.readlinkSync(candidate) };
  } catch (error) {
    return {
      kind: 'ambiguous',
      reason: `cannot read symlink ${candidate}: ${error?.code ?? error?.message ?? error}`,
    };
  }
}

function describeChangeState(change, state, liveCandidate, liveReliable) {
  if (change.op === 'symlink') {
    return { kind: 'symlink', target: change.target };
  }
  if (change.op === 'nonsymlink' || change.op === 'removed') {
    return { kind: 'nonsymlink' };
  }
  if (change.op === 'unknown') {
    return {
      kind: 'ambiguous',
      reason: `symlink state for ${liveCandidate} was exchanged by rename`,
    };
  }
  if (change.op === 'renameFrom' || change.op === 'linkFrom') {
    if (change.op === 'linkFrom' && change.followSource) {
      return { kind: 'nonsymlink' };
    }
    const source = lookupPathStateAt(change.from, state, change.seq - 1, {
      ignoreSeq: change.seq,
      allowLive: false,
    });
    if (source.kind === 'symlink') return source;
    if (source.kind === 'ambiguous') return source;
    if (source.kind === 'nonsymlink') return source;
    if (change.op === 'renameFrom') {
      if (!liveReliable) {
        return {
          kind: 'ambiguous',
          reason: `cannot resolve moved symlink state for ${liveCandidate}`,
        };
      }
      return probeLiveComponent(liveCandidate);
    }
    const sourceChanges = state.pathChanges.get(change.from) ?? [];
    if (sourceChanges.some((entry) => entry.seq > change.seq)) {
      return {
        kind: 'ambiguous',
        reason: `source symlink state for ${change.from} changed after link`,
      };
    }
    return probeLiveComponent(change.from);
  }
  return {
    kind: 'ambiguous',
    reason: `unknown symlink change for ${liveCandidate}`,
  };
}

function lookupPathStateAt(candidate, state, seq, options = {}) {
  const changes = state.pathChanges.get(candidate) ?? [];
  let latestBefore = null;
  let anyAfter = false;
  for (const change of changes) {
    if (change.seq <= seq) {
      latestBefore = change;
    } else if (change.seq !== options.ignoreSeq) {
      anyAfter = true;
    }
  }
  if (latestBefore) {
    return describeChangeState(
      latestBefore,
      state,
      options.liveCandidate ?? candidate,
      !anyAfter && options.allowLive !== false,
    );
  }
  if (anyAfter) {
    return {
      kind: 'ambiguous',
      reason: `symlink state for ${candidate} changed after access`,
    };
  }
  if (options.allowLive === false) return { kind: 'live' };
  return probeLiveComponent(options.liveCandidate ?? candidate);
}

function resolveAbsoluteWithHistory(rawPath, state, seq, options = {}) {
  const followFinal = options.followFinal !== false;
  const seen = options.seen ?? new Set();
  const depth = options.depth ?? 0;
  if (depth > 40) {
    return { unresolved: 'symlink loop' };
  }
  const absolute = path.resolve(rawPath);
  const root = path.parse(absolute).root;
  const parts = absolute
    .slice(root.length)
    .split(path.sep)
    .filter((part) => part.length > 0);
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const candidate =
      current === path.sep ? `${path.sep}${part}` : path.join(current, part);
    const isLast = index === parts.length - 1;
    if (isLast && !followFinal) {
      return { resolved: candidate };
    }
    const componentState = lookupPathStateAt(candidate, state, seq);
    if (componentState.kind === 'ambiguous') {
      return { unresolved: componentState.reason };
    }
    if (componentState.kind === 'symlink') {
      if (seen.has(candidate)) {
        return { unresolved: `symlink loop at ${candidate}` };
      }
      if (componentState.target === '') {
        return { unresolved: `empty symlink target at ${candidate}` };
      }
      const nextSeen = new Set(seen);
      nextSeen.add(candidate);
      const targetPath = path.isAbsolute(componentState.target)
        ? path.resolve(componentState.target)
        : path.resolve(current, componentState.target);
      const rest = parts.slice(index + 1);
      const combined = rest.length > 0 ? path.join(targetPath, ...rest) : targetPath;
      return resolveAbsoluteWithHistory(combined, state, seq, {
        followFinal,
        seen: nextSeen,
        depth: depth + 1,
      });
    }
    current = candidate;
  }
  return { resolved: current };
}

function canonicalizeChangeTarget(rawPath, state, seq) {
  const resolved = resolveAbsoluteWithHistory(rawPath, state, seq, {
    followFinal: false,
  });
  if (resolved.unresolved) {
    throw new TraceParseError(
      `cannot resolve path change for ${rawPath}: ${resolved.unresolved}`,
    );
  }
  return resolved.resolved;
}

function canonicalizePathChanges(state) {
  const rawEntries = [];
  let order = 0;
  for (const [rawPath, changes] of state.pathChanges) {
    for (const change of changes) {
      const canonicalTarget = canonicalizeChangeTarget(rawPath, state, change.seq);
      let canonicalFrom = null;
      if (typeof change.from === 'string') {
        canonicalFrom = canonicalizeChangeTarget(change.from, state, change.seq);
      }
      rawEntries.push({
        key: canonicalTarget,
        change: {
          ...change,
          ...(canonicalFrom === null ? {} : { from: canonicalFrom }),
        },
        order: order++,
      });
    }
  }
  rawEntries.sort((left, right) => {
    if (left.change.seq !== right.change.seq) return left.change.seq - right.change.seq;
    return left.order - right.order;
  });
  const canonical = new Map();
  for (const { key, change } of rawEntries) {
    let changes = canonical.get(key);
    if (!changes) {
      changes = [];
      canonical.set(key, changes);
    }
    changes.push(change);
  }
  state.pathChanges = canonical;
}

function finalizeTraceState(state) {
  const observations = [];
  const seenObservations = new Set();
  for (const event of state.observationEvents) {
    const noFollow = resolveAbsoluteWithHistory(event.path, state, event.seq, {
      followFinal: false,
    });
    if (noFollow.unresolved) {
      return {
        error: `cannot resolve path for ${event.path}: ${noFollow.unresolved}`,
      };
    }
    const needsFollow =
      event.kind === 'content' ||
      event.kind === 'directory' ||
      (event.kind === 'metadata' && event.follow);
    let followPath = null;
    if (needsFollow) {
      if (typeof event.knownFollowPath === 'string') {
        followPath = event.knownFollowPath;
      } else {
        const followed = resolveAbsoluteWithHistory(event.path, state, event.seq, {
          followFinal: true,
        });
        if (followed.unresolved) {
          return {
            error: `cannot resolve followed path for ${event.path}: ${followed.unresolved}`,
          };
        }
        followPath = followed.resolved;
      }
    }
    const observation = { path: event.path, kind: event.kind };
    if (event.kind === 'metadata') observation.follow = event.follow;
    observation.noFollowPath = noFollow.resolved;
    if (followPath !== null) observation.followPath = followPath;
    const key = JSON.stringify([
      observation.path,
      observation.kind,
      observation.follow ?? null,
      observation.noFollowPath,
      observation.followPath ?? null,
    ]);
    if (seenObservations.has(key)) continue;
    seenObservations.add(key);
    observations.push(observation);
  }

  const outputEvents = [];
  const seenOutputs = new Set();
  for (const event of state.outputEvents) {
    const noFollow = resolveAbsoluteWithHistory(event.path, state, event.seq, {
      followFinal: false,
    });
    if (noFollow.unresolved) {
      return {
        error: `cannot resolve output path for ${event.path}: ${noFollow.unresolved}`,
      };
    }
    let followPath = null;
    if (event.follow) {
      if (typeof event.knownFollowPath === 'string') {
        followPath = event.knownFollowPath;
      } else {
        const followed = resolveAbsoluteWithHistory(event.path, state, event.seq, {
          followFinal: true,
        });
        if (followed.unresolved) {
          return {
            error: `cannot resolve followed output path for ${event.path}: ${followed.unresolved}`,
          };
        }
        followPath = followed.resolved;
      }
    }
    const entry = {
      path: event.path,
      noFollowPath: noFollow.resolved,
      follow: event.follow,
    };
    if (followPath !== null) entry.followPath = followPath;
    const key = JSON.stringify([
      entry.path,
      entry.noFollowPath,
      entry.follow,
      entry.followPath ?? null,
    ]);
    if (seenOutputs.has(key)) continue;
    seenOutputs.add(key);
    outputEvents.push(entry);
  }

  const outputs = [];
  const followOutputs = [];
  for (const [rawPath, entry] of state.outputs) {
    outputs.push(rawPath);
    if (entry.follow) followOutputs.push(rawPath);
  }
  return { observations, outputs, followOutputs, outputEvents };
}

export function parseTraceText(text, options = {}) {
  const state = {
    initialCwd: options.initialCwd ?? process.cwd(),
    excludedRoots: (options.excludedRoots ?? []).map((root) => path.resolve(root)),
    processes: new Map(),
    rootPid: null,
    seq: 0,
    observationEvents: [],
    outputEvents: [],
    pathChanges: new Map(),
    outputs: new Map(),
  };
  try {
    const lines = String(text ?? '').split(/\r?\n/);
    const pending = new Map();
    const records = [];
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const rawLine = lines[lineIndex];
      if (rawLine === '') continue;
      const { pid, rest } = normalizeTraceLine(rawLine);
      if (pid === null) {
        if (/^(?:---|\+\+\+|strace:)/.test(rest)) continue;
        throw new TraceParseError(`malformed trace line: ${rawLine}`);
      }
      if (/^(?:---|\+\+\+|strace:)/.test(rest)) continue;
      const unfinishedMatch = /^(.+?) <unfinished \.\.\.>$/.exec(rest);
      if (unfinishedMatch) {
        const prefix = unfinishedMatch[1];
        const openIndex = prefix.indexOf('(');
        if (openIndex <= 0) throw new TraceParseError(`malformed unfinished call: ${rawLine}`);
        const name = prefix.slice(0, openIndex).trim();
        if (pending.has(pid)) {
          throw new TraceParseError(`nested unfinished syscall for pid ${pid}`);
        }
        pending.set(pid, {
          name,
          prefixArgs: prefix.slice(openIndex + 1),
          startIndex: lineIndex,
        });
        continue;
      }
      const resumedMatch = /^<\.\.\. (\w+) resumed>(.*)$/.exec(rest);
      if (resumedMatch) {
        const [, name, suffix] = resumedMatch;
        const open = pending.get(pid);
        if (!open || open.name !== name) {
          throw new TraceParseError(`resumed syscall without unfinished call: ${rawLine}`);
        }
        pending.delete(pid);
        const textLine = `${name}(${open.prefixArgs}${suffix}`;
        records.push({ pid, text: textLine, startIndex: open.startIndex });
        continue;
      }
      records.push({ pid, text: rest, startIndex: lineIndex });
    }
    if (pending.size > 0) {
      throw new TraceParseError('incomplete unfinished syscall in trace');
    }
    if (records.length === 0) {
      throw new TraceParseError('empty trace');
    }
    records.sort((left, right) => left.startIndex - right.startIndex);
    for (const record of records) {
      processRecord(record, state);
    }
  } catch (error) {
    const reason =
      error instanceof TraceParseError
        ? error.message
        : `trace parse error: ${error?.message ?? String(error)}`;
    return {
      untraceable: true,
      reason,
      observations: [],
      outputs: [],
      followOutputs: [],
      outputEvents: [],
    };
  }

  let finalized;
  try {
    canonicalizePathChanges(state);
    finalized = finalizeTraceState(state);
  } catch (error) {
    const reason =
      error instanceof TraceParseError
        ? error.message
        : `trace parse error: ${error?.message ?? String(error)}`;
    return {
      untraceable: true,
      reason,
      observations: [],
      outputs: [],
      followOutputs: [],
      outputEvents: [],
    };
  }
  if (finalized.error) {
    return {
      untraceable: true,
      reason: finalized.error,
      observations: [],
      outputs: [],
      followOutputs: [],
      outputEvents: [],
    };
  }
  return {
    untraceable: false,
    reason: null,
    observations: finalized.observations,
    outputs: finalized.outputs,
    followOutputs: finalized.followOutputs,
    outputEvents: finalized.outputEvents,
  };
}

export function probeTraceCapability(options = {}) {
  if (process.platform !== 'linux') {
    return { available: false, reason: 'Linux is required for strace tracing' };
  }
  const tmpRoot = options.tmpDir ?? os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  const probeDir = fs.mkdtempSync(path.join(tmpRoot, 'anchor-probe-'));
  const traceFile = path.join(probeDir, 'trace.log');
  try {
    const result = spawnSync(
      'strace',
      [
        ...STRACE_COMMON_ARGS,
        '-o',
        traceFile,
        '-e',
        `trace=${TRACE_FILTER}`,
        '/bin/true',
      ],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (result.error) {
      return { available: false, reason: `strace unavailable: ${result.error.message}` };
    }
    if (result.signal) {
      return { available: false, reason: `strace probe terminated by signal ${result.signal}` };
    }
    if (result.status !== 0) {
      const detail = (result.stderr ?? '').trim().split(/\r?\n/)[0];
      return {
        available: false,
        reason: `strace probe failed with exit ${result.status}${detail ? `: ${detail}` : ''}`,
      };
    }
    let traceText;
    try {
      traceText = fs.readFileSync(traceFile, 'utf8');
    } catch (error) {
      return {
        available: false,
        reason: `strace produced no readable trace file: ${error.message}`,
      };
    }
    const parsed = parseTraceText(traceText, { initialCwd: probeDir });
    if (parsed.untraceable) {
      return {
        available: false,
        reason: `strace probe trace unusable: ${parsed.reason}`,
      };
    }
    if (!traceText.includes('execve')) {
      return { available: false, reason: 'strace probe did not observe the child execve' };
    }
    return { available: true, reason: null };
  } finally {
    try {
      fs.rmSync(probeDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the probe directory.
    }
  }
}

export function executeTraced(command, options = {}) {
  const tmpRoot = options.tmpDir ?? os.tmpdir();
  fs.mkdirSync(tmpRoot, { recursive: true });
  const traceDir = fs.mkdtempSync(path.join(tmpRoot, 'anchor-trace-'));
  const traceFile = path.join(traceDir, 'trace.log');
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  let spawnResult;
  let traceText = '';
  let traceReadError = null;
  const start = performance.now();
  try {
    spawnResult = spawnSync(
      'strace',
      [
        ...STRACE_COMMON_ARGS,
        '-o',
        traceFile,
        '-e',
        `trace=${TRACE_FILTER}`,
        '/bin/sh',
        '-c',
        command,
      ],
      {
        cwd,
        env,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    const durationMs = performance.now() - start;
    try {
      traceText = fs.readFileSync(traceFile, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') traceReadError = error;
      else traceReadError = error;
      traceText = '';
    }
    return {
      stdout: spawnResult.stdout ?? '',
      stderr: spawnResult.stderr ?? '',
      status: spawnResult.status,
      signal: spawnResult.signal,
      error: spawnResult.error ?? null,
      durationMs,
      traceText,
      traceReadError,
    };
  } catch (error) {
    return {
      stdout: '',
      stderr: '',
      status: null,
      signal: null,
      error,
      durationMs: performance.now() - start,
      traceText,
      traceReadError,
    };
  } finally {
    try {
      fs.rmSync(traceDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of the trace directory.
    }
  }
}
