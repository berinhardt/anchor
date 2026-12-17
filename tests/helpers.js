import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const cliPath = path.join(repoRoot, 'src', 'cli.js');

export function makeTempDir(prefix = 'anchor-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
  return filePath;
}

export function writeManifest(dir, manifest, fileName = 'tests.anchor') {
  return writeJson(path.join(dir, fileName), manifest);
}

export function runAnchor(args, options = {}) {
  const cwd = options.cwd ?? repoRoot;
  const home = options.home ?? makeTempDir('anchor-home-');
  const env = { ...process.env, HOME: home, ...(options.env ?? {}) };
  delete env.ANCHOR_TEST_IGNORED;
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return {
    ...result,
    home,
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
  };
}

export function runGit(args, cwd, options = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Anchor Tests',
      GIT_AUTHOR_EMAIL: 'anchor-tests@example.test',
      GIT_COMMITTER_NAME: 'Anchor Tests',
      GIT_COMMITTER_EMAIL: 'anchor-tests@example.test',
      ...(options.env ?? {}),
    },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

export function initGitRepo(dir) {
  runGit(['init', '-q'], dir);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.cache/\n');
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'tracked\n');
  runGit(['add', '.gitignore', 'tracked.txt'], dir);
  runGit(['commit', '-q', '-m', 'initial'], dir);
  return dir;
}

export function findCacheRecords(home) {
  const cacheDir = path.join(home, '.cache', 'anchor');
  const records = [];
  if (!fs.existsSync(cacheDir)) return records;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) records.push(full);
    }
  };
  walk(cacheDir);
  return records;
}

export function readOnlyRecords(home) {
  return findCacheRecords(home).map((file) => ({
    file,
    record: JSON.parse(fs.readFileSync(file, 'utf8')),
  }));
}

export function parseRunLine(output) {
  const lines = output.split(/\r?\n/);
  const result = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(RUN |SKIP)\s+(.*)$/.exec(lines[i]);
    if (!match) continue;
    const detailLines = [];
    let cursor = i + 1;
    while (cursor < lines.length && !/^(RUN |SKIP)\s+/.test(lines[cursor]) && !/^anchor: summary/.test(lines[cursor])) {
      detailLines.push(lines[cursor].trim());
      cursor += 1;
    }
    const detail = detailLines.join(' ');
    const status = /PASS|FAIL|SKIP/.exec(detail)?.[0] ?? '';
    const fields = {};
    for (const fieldMatch of detail.matchAll(/([a-z-]+)=([^\s]+)/g)) {
      fields[fieldMatch[1]] = fieldMatch[2];
    }
    result.push({
      action: match[1].trim(),
      command: match[2],
      detail,
      status,
      fields,
    });
  }
  return result;
}

export function parseSummary(output) {
  const line = output.split(/\r?\n/).find((entry) => entry.includes('anchor: summary')) ?? '';
  const summary = {};
  for (const match of line.matchAll(/([a-z-]+)=([^\s]+)/g)) {
    const value = match[2];
    summary[match[1]] = value.endsWith('ms') ? Number(value.slice(0, -2)) : Number(value);
  }
  return summary;
}
