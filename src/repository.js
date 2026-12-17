import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

export function isInside(absPath, root) {
  const relative = path.relative(root, absPath);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isMissingLike(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function canonicalPathInternal(inputPath, seenLinks) {
  const absolute = path.resolve(inputPath);
  const suffix = [];
  let current = absolute;

  while (true) {
    try {
      const real = fs.realpathSync(current);
      return path.resolve(real, ...suffix.slice().reverse());
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        if (error.code === 'ENOENT') {
          try {
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink()) {
              const linkKey = `${current}`;
              if (seenLinks.has(linkKey)) {
                throw new Error(`canonical path symlink loop: ${absolute}`);
              }
              const nextSeen = new Set(seenLinks);
              nextSeen.add(linkKey);
              const target = fs.readlinkSync(current);
              const resolvedTarget = path.resolve(path.dirname(current), target);
              const canonicalTarget = canonicalPathInternal(resolvedTarget, nextSeen);
              return path.resolve(canonicalTarget, ...suffix.slice().reverse());
            }
          } catch (lstatError) {
            if (lstatError?.message?.startsWith('canonical path symlink loop')) throw lstatError;
          }
        }
        const parent = path.dirname(current);
        if (parent === current) {
          return path.resolve(current, ...suffix.slice().reverse());
        }
        suffix.push(path.basename(current));
        current = parent;
        continue;
      }
      if (error?.code === 'ELOOP') {
        throw new Error(`canonical path symlink loop: ${absolute}`);
      }
      throw error;
    }
  }
}

export function canonicalPath(inputPath, baseDir = process.cwd()) {
  const resolved = path.isAbsolute(inputPath)
    ? inputPath
    : path.resolve(baseDir, inputPath);
  return canonicalPathInternal(resolved, new Set());
}

export function canonicalPathNoFollow(inputPath, baseDir = process.cwd()) {
  const resolved = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(baseDir, inputPath);
  const parent = path.dirname(resolved);
  if (parent === resolved) return canonicalPathInternal(resolved, new Set());
  const name = path.basename(resolved);
  return path.resolve(canonicalPathInternal(parent, new Set()), name);
}

function isBoundaryBefore(command, index) {
  if (index === 0) return true;
  const previous = command[index - 1];
  if (previous === '/') return false;
  return !/[A-Za-z0-9._-]/.test(previous);
}

function isBoundaryAfter(command, index) {
  if (index >= command.length) return true;
  const next = command[index];
  if (next === '/') return true;
  return !/[A-Za-z0-9._-]/.test(next);
}

function replaceRootPrefixes(command, roots) {
  if (roots.length === 0) return command;
  let output = '';
  let position = 0;
  while (position < command.length) {
    let bestIndex = -1;
    let bestRoot = '';
    for (const root of roots) {
      let searchFrom = position;
      while (searchFrom <= command.length) {
        const index = command.indexOf(root, searchFrom);
        if (index === -1) break;
        if (
          isBoundaryBefore(command, index) &&
          isBoundaryAfter(command, index + root.length)
        ) {
          if (bestIndex === -1 || index < bestIndex) {
            bestIndex = index;
            bestRoot = root;
          }
          break;
        }
        searchFrom = index + 1;
      }
    }
    if (bestIndex === -1) {
      output += command.slice(position);
      break;
    }
    output += command.slice(position, bestIndex);
    output += '<repo>';
    position = bestIndex + bestRoot.length;
  }
  return output;
}

function isPathBoundaryAfter(command, index) {
  if (index >= command.length) return true;
  const next = command[index];
  if (next === '/') return true;
  return !/[A-Za-z0-9._-]/.test(next);
}

function isPathBoundaryBeforeAllowFlag(text, index) {
  if (index === 0) return true;
  const previous = text[index - 1];
  if (previous === '/') return false;
  if (!/[A-Za-z0-9._-]/.test(previous)) return true;
  // Allow option prefixes such as -I/path, -L/path, or -isystem/path while
  // still refusing arbitrary text paths such as /prefix<root>/suffix.
  let segmentStart = index - 1;
  while (segmentStart > 0 && !/[\s,;=:]/.test(text[segmentStart - 1])) {
    segmentStart -= 1;
  }
  const prefix = text.slice(segmentStart, index);
  return /^-[A-Za-z][A-Za-z0-9_-]*$/.test(prefix);
}

function replaceRootPrefixesInText(text, roots) {
  if (roots.length === 0) return text;
  let output = '';
  let position = 0;
  while (position < text.length) {
    let bestIndex = -1;
    let bestRoot = '';
    for (const root of roots) {
      let searchFrom = position;
      while (searchFrom <= text.length) {
        const index = text.indexOf(root, searchFrom);
        if (index === -1) break;
        if (
          isPathBoundaryBeforeAllowFlag(text, index) &&
          isPathBoundaryAfter(text, index + root.length)
        ) {
          if (
            bestIndex === -1 ||
            index < bestIndex ||
            (index === bestIndex && root.length > bestRoot.length)
          ) {
            bestIndex = index;
            bestRoot = root;
          }
          break;
        }
        searchFrom = index + 1;
      }
    }
    if (bestIndex === -1) {
      output += text.slice(position);
      break;
    }
    output += text.slice(position, bestIndex);
    output += '<repo>';
    position = bestIndex + bestRoot.length;
  }
  return output;
}

function gitRawOutput(manifestDir, args) {
  try {
    return execFileSync('git', ['-C', manifestDir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function gitOutput(manifestDir, args) {
  const text = gitRawOutput(manifestDir, args);
  return text ? text : null;
}

function computeLogicalRoot(manifestDir, topLevel, prefixText) {
  if (typeof prefixText !== 'string') return path.resolve(topLevel);
  const relativePrefix = prefixText
    .split('/')
    .filter((part) => part.length > 0)
    .join(path.sep);
  if (relativePrefix === '') return path.resolve(manifestDir);
  const absoluteManifestDir = path.resolve(manifestDir);
  const expectedSuffix = `${path.sep}${relativePrefix}`;
  if (absoluteManifestDir.endsWith(expectedSuffix)) {
    return absoluteManifestDir.slice(0, -expectedSuffix.length) || path.sep;
  }
  return path.resolve(topLevel);
}

export function createRepositoryContext(manifestPath, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.home ?? process.env.HOME ?? os.homedir();
  const absoluteManifestPath = path.resolve(cwd, manifestPath);
  const manifestDir = path.dirname(absoluteManifestPath);
  const canonicalManifestDir = canonicalPath(manifestDir);
  const canonicalManifestPath = canonicalPath(absoluteManifestPath, cwd);

  let inGit = false;
  let logicalRoot = null;
  let physicalRoot = null;
  let commonDir = null;

  const topLevel = gitOutput(manifestDir, ['rev-parse', '--show-toplevel']);
  if (topLevel) {
    const prefixText = gitRawOutput(manifestDir, ['rev-parse', '--show-prefix']);
    logicalRoot = computeLogicalRoot(manifestDir, topLevel, prefixText);
    physicalRoot = canonicalPath(logicalRoot);
    const common = gitOutput(manifestDir, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
    if (common) {
      commonDir = canonicalPath(common);
      inGit = true;
    }
  }

  if (!inGit) {
    logicalRoot = null;
    physicalRoot = null;
    commonDir = null;
  }

  const repoIdentity = sha256Hex(inGit ? commonDir : canonicalManifestDir);

  const context = {
    manifestPath: absoluteManifestPath,
    manifestDir,
    canonicalManifestPath,
    canonicalManifestDir,
    logicalRoot,
    physicalRoot,
    commonDir,
    inGit,
    homeDir,
    repoIdentity,
    cacheRoot: path.join(homeDir, '.cache', 'anchor', repoIdentity),

    canonicalize(inputPath) {
      return canonicalPath(inputPath, manifestDir);
    },

    canonicalizeNoFollow(inputPath) {
      return canonicalPathNoFollow(inputPath, manifestDir);
    },

    toStorage(absPath) {
      const base = physicalRoot ?? canonicalManifestDir;
      const canonical = canonicalPath(
        path.isAbsolute(absPath) ? absPath : path.resolve(base, absPath),
        base,
      );
      if (inGit && isInside(canonical, physicalRoot)) {
        const relative = path.relative(physicalRoot, canonical);
        return relative === '' ? '.' : toPosix(relative);
      }
      return canonical;
    },

    toStorageNoFollow(absPath) {
      const base = physicalRoot ?? canonicalManifestDir;
      const canonical = canonicalPathNoFollow(
        path.isAbsolute(absPath) ? absPath : path.resolve(base, absPath),
        base,
      );
      if (inGit && isInside(canonical, physicalRoot)) {
        const relative = path.relative(physicalRoot, canonical);
        return relative === '' ? '.' : toPosix(relative);
      }
      return canonical;
    },

    toStorageResolved(absPath) {
      const base = physicalRoot ?? canonicalManifestDir;
      const resolved = path.resolve(
        path.isAbsolute(absPath) ? absPath : path.resolve(base, absPath),
      );
      if (inGit && isInside(resolved, physicalRoot)) {
        const relative = path.relative(physicalRoot, resolved);
        return relative === '' ? '.' : toPosix(relative);
      }
      return resolved;
    },

    fromStorage(storage) {
      if (path.isAbsolute(storage)) {
        return canonicalPathNoFollow(storage);
      }
      const base = physicalRoot ?? canonicalManifestDir;
      return canonicalPathNoFollow(path.resolve(base, storage), base);
    },

    get manifestStorageForm() {
      if (inGit && isInside(canonicalManifestPath, physicalRoot)) {
        const relative = path.relative(physicalRoot, canonicalManifestPath);
        return relative === '' ? '.' : toPosix(relative);
      }
      return canonicalManifestPath;
    },

    portableCommandIdentity(command) {
      if (!inGit) return command;
      const roots = [...new Set([logicalRoot, physicalRoot].filter(Boolean))]
        .sort((a, b) => b.length - a.length);
      return replaceRootPrefixes(command, roots);
    },

    portableText(text) {
      if (!inGit) return text;
      const roots = [...new Set([logicalRoot, physicalRoot].filter(Boolean))]
        .sort((a, b) => b.length - a.length);
      return replaceRootPrefixesInText(text, roots);
    },
  };

  return context;
}
