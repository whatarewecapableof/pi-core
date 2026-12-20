import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./seed.mjs', import.meta.url));
const text = (path) => readFileSync(path, 'utf8');
const mode = (path) => statSync(path).mode & 0o777;
const marker = '<!-- project-context:begin -->';

function fixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'project-context-'));
  const root = join(dir, 'context');
  const agents = join(dir, 'AGENTS.md');
  const project = join(root, 'projects', 'Acme site');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...flags) => spawnSync(process.execPath, [script, '--root', root, ...flags], { encoding: 'utf8' });
  const seed = (...flags) => {
    const result = run(...flags);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { dir, root, agents, project, run, seed };
}

test('fresh seed creates blank records, links and owner-only modes', (t) => {
  const { root, project, seed } = fixture(t);
  seed('--project', 'Acme site');
  for (const path of [root, join(root, 'private'), join(root, 'projects'), project]) {
    assert.equal(mode(path), 0o700, path);
  }
  for (const path of [join(root, 'HOME.md'), join(project, 'STATE.md'), join(project, 'DECISIONS.md')]) {
    assert.equal(mode(path), 0o600, path);
  }
  assert.match(text(join(root, 'HOME.md')), /Acme site: \[State\]\(projects\/Acme%20site\/STATE\.md\)/);
  assert.match(text(join(project, 'STATE.md')), /status-verified-at:/);
});

test('rerun leaves edited records, index and routing untouched; another project only appends', (t) => {
  const { dir, root, agents, project, seed } = fixture(t);
  const flags = ['--project', 'Acme site', '--agents-file', agents];
  seed(...flags);
  const home = join(root, 'HOME.md');
  const state = join(project, 'STATE.md');
  const decisions = join(project, 'DECISIONS.md');
  const editedHome = text(home).replace('- Acme site:', '- Acme site (alias: Acme):');
  writeFileSync(home, editedHome);
  writeFileSync(state, '# Existing state\n');
  writeFileSync(decisions, '# Existing decisions\n');
  const before = readdirSync(dir);
  const routing = text(agents);
  assert.match(seed(...flags), /^No changes\./);
  assert.deepEqual(readdirSync(dir), before);
  assert.equal(text(agents), routing);
  assert.equal(text(home), editedHome);
  seed('--project', 'Acme shop');
  assert.ok(text(home).startsWith(editedHome));
  assert.match(text(home), /Acme shop:/);
  assert.equal(text(state), '# Existing state\n');
  assert.equal(text(decisions), '# Existing decisions\n');
});

test('existing AGENTS bytes and mode are preserved with one routing stanza and a private rollback', (t) => {
  const { dir, root, agents, seed } = fixture(t);
  const original = '# Local rules\r\n\r\nKeep this instruction.';
  writeFileSync(agents, original, { mode: 0o640 });
  const originalMode = mode(agents);
  seed('--agents-file', agents);
  seed('--agents-file', agents);
  assert.ok(text(agents).startsWith(original));
  assert.equal(text(agents).split(marker).length, 2);
  assert.equal(mode(agents), originalMode);
  assert.ok(text(agents).includes(JSON.stringify(root)));
  const backups = readdirSync(dir).filter((name) => /^context\.backup-\d{4}-/.test(name));
  assert.equal(backups.length, 1);
  const backup = join(dir, backups[0]);
  assert.equal(mode(backup), 0o700);
  assert.equal(mode(join(backup, 'AGENTS.md.bak')), 0o600);
  assert.equal(mode(join(backup, 'ROLLBACK.md')), 0o600);
  assert.equal(text(join(backup, 'AGENTS.md.bak')), original);
  assert.match(text(join(backup, 'ROLLBACK.md')), /Keep personal records/);
});

test('dry run plans routing and records without writing', (t) => {
  const { dir, agents, seed } = fixture(t);
  writeFileSync(agents, 'Existing instructions\n');
  assert.match(seed('--project', 'Acme site', '--agents-file', agents, '--dry-run'), /^Would:/);
  assert.deepEqual(readdirSync(dir), ['AGENTS.md']);
  assert.equal(text(agents), 'Existing instructions\n');
});

test('refuses links at the root, in its tree, and at the explicit routing file', (t) => {
  const { dir, root, agents, run, seed } = fixture(t);
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, root);
  const refused = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Refusing symbolic link/);
  };
  refused();
  rmSync(root);
  symlinkSync(join(outside, 'missing'), agents);
  refused('--agents-file', agents);
  assert.equal(existsSync(root), false);
  seed('--project', 'Acme site');
  const decisions = join(root, 'projects', 'Acme site', 'DECISIONS.md');
  rmSync(decisions);
  symlinkSync(join(outside, 'missing'), decisions);
  refused('--project', 'Acme site');
  rmSync(join(root, 'private'), { recursive: true });
  symlinkSync(outside, join(root, 'private'));
  refused();
  assert.deepEqual(readdirSync(outside), []);
});

test('an occupied lock refuses another seed and names the exact recovery path', (t) => {
  const { root, run, seed } = fixture(t);
  const lock = `${root}.seed-lock`;
  mkdirSync(lock);
  const denied = run();
  assert.equal(denied.status, 1);
  assert.ok(denied.stderr.includes(`Seeder lock exists at ${lock}`));
  assert.equal(existsSync(root), false);
  assert.ok(existsSync(lock));
  rmSync(lock, { recursive: true });
  seed();
  assert.equal(existsSync(lock), false);
});

// Inject a filesystem error in the child, not a fault switch in the CLI.
function preload(t, dir, source) {
  const path = join(dir, 'fault.mjs');
  writeFileSync(path, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
${source}
syncBuiltinESMExports();`);
  t.after(() => rmSync(path, { force: true }));
  return ['--import', path];
}

test('existing routing preserves its inode and extended attribute', (t) => {
  if (process.platform !== 'darwin') return t.skip('macOS xattr is unavailable on this platform');
  const { agents, seed } = fixture(t);
  writeFileSync(agents, '# Existing file');
  const attribute = 'org.example.test';
  const set = spawnSync('xattr', ['-w', attribute, 'kept', agents], { encoding: 'utf8' });
  if (set.error?.code === 'ENOENT') return t.skip('macOS xattr command is unavailable');
  assert.equal(set.status, 0, set.stderr || String(set.error));
  const before = statSync(agents);
  seed('--agents-file', agents);
  const after = statSync(agents);
  for (const key of ['dev', 'ino', 'uid', 'gid', 'mode']) assert.equal(after[key], before[key], key);
  const get = spawnSync('xattr', ['-p', attribute, agents], { encoding: 'utf8' });
  assert.equal(get.status, 0, get.stderr);
  assert.equal(get.stdout.trimEnd(), 'kept');
});

test('a failed verification read restores the original bytes; retry succeeds', (t) => {
  const { dir, root, agents, seed } = fixture(t);
  const original = Buffer.from('# Existing file\r\nLast line');
  writeFileSync(agents, original);
  const hook = preload(t, dir, `
    import { spawnSync } from 'node:child_process';
    const fsync = fs.fsyncSync;
    let syncs = 0;
    fs.fsyncSync = fd => { fsync(fd); syncs++; };
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      if (syncs === 2 && typeof path === 'number') {
        const other = spawnSync(process.execPath, [${JSON.stringify(script)}, '--root', ${JSON.stringify(root)}], { encoding: 'utf8' });
        if (other.status !== 1 || !other.stderr.includes('Seeder lock exists at')) {
          throw new Error('Competing seed was not locked out');
        }
        throw new Error('Simulated verification read failure');
      }
      return read(path, ...args);
    };
  `);
  const args = ['--root', root, '--agents-file', agents];
  const result = spawnSync(process.execPath, [...hook, script, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Routing append failed.*Simulated verification read failure.*Original bytes restored and verified/);
  assert.deepEqual(readFileSync(agents), original);
  const backup = readdirSync(dir).find(name => name.startsWith('context.backup-'));
  const backupFile = join(dir, backup, 'AGENTS.md.bak');
  assert.ok(result.stderr.includes(backupFile));
  assert.deepEqual(readFileSync(backupFile), original);
  assert.ok(text(join(dir, backup, 'ROLLBACK.md')).includes(`Original size in bytes: ${original.length}`));
  assert.equal(existsSync(`${root}.seed-lock`), false);
  seed('--agents-file', agents);
  assert.equal(text(agents).split(marker).length, 2);
});

test('a change after backup is detected and the changed routing file is left alone', (t) => {
  const { dir, root, agents } = fixture(t);
  writeFileSync(agents, '# Existing file');
  const hook = preload(t, dir, `
    const fsync = fs.fsyncSync;
    let syncs = 0;
    fs.fsyncSync = fd => {
      fsync(fd);
      if (++syncs === 1) fs.appendFileSync(${JSON.stringify(agents)}, '\\nNew edit');
    };
  `);
  const result = spawnSync(process.execPath, [...hook, script, '--root', root, '--agents-file', agents], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /File changed during seed/i);
  assert.equal(text(agents), '# Existing file\nNew edit');
});

test('a complete begin marker without an end is refused', (t) => {
  const { root, agents, run } = fixture(t);
  const original = `# Guidance\n${marker}\n`;
  writeFileSync(agents, original);
  const result = run('--agents-file', agents);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing a lone project context begin marker/);
  for (const part of [agents, 'context.backup-*', 'ROLLBACK.md', 'recorded original size']) {
    assert.ok(result.stderr.includes(part));
  }
  assert.equal(text(agents), original);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(`${root}.seed-lock`), false);
});

test('warns about accessible existing seeded and private files without changing them', (t) => {
  const { root, project, run, seed } = fixture(t);
  seed('--project', 'Acme site');
  const record = join(project, 'STATE.md');
  const privateRecord = join(root, 'private', 'note.md');
  writeFileSync(privateRecord, 'Private fixture');
  chmodSync(record, 0o640);
  chmodSync(privateRecord, 0o644);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  for (const path of [record, privateRecord]) assert.ok(result.stderr.includes(`WARNING: ${path}`));
  assert.equal(mode(record), 0o640);
  assert.equal(mode(privateRecord), 0o644);
});

test('refuses a root equal to or inside the package directory', () => {
  const pkg = dirname(fileURLToPath(new URL('../../../package.json', import.meta.url)));
  for (const root of [pkg, join(pkg, 'unused-project-context-fixture')]) {
    const result = spawnSync(process.execPath, [script, '--root', root, '--dry-run'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /outside the installed package directory/);
  }
});


test('seeding does not follow a HOME link outside the context root', (t) => {
  const { dir, root, project, seed } = fixture(t);
  seed();
  const home = join(root, 'HOME.md');
  const outside = join(dir, 'STATE.md');
  writeFileSync(outside, 'Outside fixture');
  writeFileSync(home, '- Acme site: [State](../STATE.md)\n');
  seed('--project', 'Acme site');
  assert.equal(text(outside), 'Outside fixture');
  assert.ok(text(join(project, 'STATE.md')).startsWith('# Project state'));
});

test('legitimate text ending in a partial marker seeds normally', (t) => {
  const { dir, seed } = fixture(t);
  for (const [i, tail] of ['<!-- ', '<!-- pro'].entries()) {
    const agents = join(dir, `AGENTS-${i}.md`);
    const original = `# Guidance\nLiteral sample: ${tail}`;
    writeFileSync(agents, original);
    seed('--agents-file', agents);
    assert.ok(text(agents).startsWith(original));
    assert.equal(text(agents).split(marker).length, 2);
  }
});

for (const count of [0, 1, 4, 5, 'len-1']) {
  test(`append failure after ${count} bytes restores the original and allows retry`, (t) => {
    const { dir, root, agents, seed } = fixture(t);
    const original = Buffer.from('# Guidance');
    writeFileSync(agents, original);
    const hook = preload(t, dir, `
      const write = fs.writeSync;
      let routingFd;
      fs.writeSync = (fd, data, ...args) => {
        if (fd === routingFd) throw new Error('Simulated write failure');
        if (Buffer.isBuffer(data) && data.includes(${JSON.stringify(marker)})) {
          routingFd = fd;
          const count = ${count === 'len-1' ? 'data.length - 1' : count};
          if (count === 0) throw new Error('Simulated write failure');
          return write(fd, data.subarray(0, count));
        }
        return write(fd, data, ...args);
      };
    `);
    const failed = spawnSync(process.execPath, [...hook, script, '--root', root, '--agents-file', agents], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /Simulated write failure.*Original bytes restored and verified/);
    assert.deepEqual(readFileSync(agents), original);
    const backup = join(dir, readdirSync(dir).find(name => name.startsWith('context.backup-')), 'AGENTS.md.bak');
    assert.ok(failed.stderr.includes(backup));
    assert.deepEqual(readFileSync(backup), original);
    seed('--agents-file', agents);
    assert.equal(text(agents).split(marker).length, 2);
  });
}

test('a short write that can continue is completed', (t) => {
  const { dir, root, agents } = fixture(t);
  writeFileSync(agents, '# Guidance');
  const hook = preload(t, dir, `
    const write = fs.writeSync;
    let shortened = false;
    fs.writeSync = (fd, data, ...args) => {
      if (!shortened && Buffer.isBuffer(data) && data.includes(${JSON.stringify(marker)})) {
        shortened = true;
        return write(fd, data.subarray(0, 5));
      }
      return write(fd, data, ...args);
    };
  `);
  const result = spawnSync(process.execPath, [...hook, script, '--root', root, '--agents-file', agents], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(text(agents), /^# Guidance\n\n<!-- project-context:begin -->[\s\S]*<!-- project-context:end -->\n$/);
});

test('failed automatic truncation names the backup and the exact original size', (t) => {
  const { dir, root, agents } = fixture(t);
  const original = Buffer.from('# Café');
  writeFileSync(agents, original);
  const hook = preload(t, dir, `
    const write = fs.writeSync;
    fs.writeSync = (fd, data, ...args) => {
      if (Buffer.isBuffer(data) && data.includes(${JSON.stringify(marker)})) {
        write(fd, data.subarray(0, 5));
        throw new Error('Simulated write failure');
      }
      return write(fd, data, ...args);
    };
    fs.ftruncateSync = () => { throw new Error('Simulated truncate failure'); };
  `);
  const result = spawnSync(process.execPath, [...hook, script, '--root', root, '--agents-file', agents], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /AUTOMATIC ROLLBACK FAILED: Simulated truncate failure/);
  assert.ok(result.stderr.includes(`was ${original.length} bytes`));
  assert.match(result.stderr, /Do not rely on truncating/);
  const backup = join(dir, readdirSync(dir).find(name => name.startsWith('context.backup-')));
  assert.ok(result.stderr.includes(join(backup, 'AGENTS.md.bak')));
  assert.deepEqual(readFileSync(join(backup, 'AGENTS.md.bak')), original);
  assert.ok(text(join(backup, 'ROLLBACK.md')).includes(`Original size in bytes: ${original.length}`));
  assert.equal(readFileSync(agents).length, original.length + 5);
});

test('a rollback whose bytes still differ tells the user to restore the backup, not to truncate again', (t) => {
  const { dir, root, agents } = fixture(t);
  const original = Buffer.from('# Café');
  writeFileSync(agents, original);
  const hook = preload(t, dir, `
    const write = fs.writeSync;
    const truncate = fs.ftruncateSync;
    fs.writeSync = (fd, data, ...args) => {
      if (Buffer.isBuffer(data) && data.includes(${JSON.stringify(marker)})) {
        write(fd, data.subarray(0, 5));
        throw new Error('Simulated write failure');
      }
      return write(fd, data, ...args);
    };
    fs.ftruncateSync = (fd, size) => {
      truncate(fd, size);
      const other = fs.openSync(${JSON.stringify(agents)}, 'r+');
      write(other, Buffer.from('X'), 0, 1, 0);
      fs.closeSync(other);
    };
  `);
  const result = spawnSync(process.execPath, [...hook, script, '--root', root, '--agents-file', agents], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /AUTOMATIC ROLLBACK FAILED: The file does not match the original bytes/);
  assert.match(result.stderr, /restore the backup bytes in place/);
  assert.match(result.stderr, /Do not rely on truncating/);
  assert.ok(!/truncate .* to exactly/.test(result.stderr));
});

function refused(result, diagnostic) {
  assert.equal(result.status, 1, result.stdout || result.stderr);
  assert.match(result.stderr, diagnostic);
}

test('refuses invalid project names before writing', (t) => {
  const { dir, run } = fixture(t);
  for (const name of ['../x', 'a/b', '.', '..', 'a\nb', 'a\u202eb', 'a'.repeat(201)]) {
    refused(run('--project', name), /Use a project name starting/);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test('refuses a routing file inside the root', (t) => {
  const { root, run, seed } = fixture(t);
  seed();
  const home = join(root, 'HOME.md');
  const before = readFileSync(home);
  refused(run('--agents-file', home), /routing file must be outside the context root/);
  assert.deepEqual(readFileSync(home), before);
});

test('refuses a routing file through a differently cased root ancestor', (t) => {
  const { dir, root, run, seed } = fixture(t);
  seed();
  const alias = join(dir, 'CONTEXT');
  if (!existsSync(alias)) return t.skip('Scratch filesystem is case-sensitive');
  const nested = join(root, 'nested');
  mkdirSync(nested);
  const agents = join(nested, 'AGENTS.md');
  writeFileSync(agents, 'Existing guidance\n');
  refused(run('--agents-file', join(alias, 'nested', 'AGENTS.md')), /routing file must be outside the context root/);
  assert.equal(text(agents), 'Existing guidance\n');
});

test('refuses routing already managed for another root', (t) => {
  const { dir, agents, run, seed } = fixture(t);
  seed('--agents-file', agents);
  const before = readFileSync(agents);
  refused(run('--root', join(dir, 'other'), '--agents-file', agents), /Conflicting project context routing/);
  assert.deepEqual(readFileSync(agents), before);
});

test('refuses duplicate complete routing marker pairs', (t) => {
  const { agents, run, seed } = fixture(t);
  seed('--agents-file', agents);
  const block = text(agents);
  writeFileSync(agents, block + block);
  refused(run('--agents-file', agents), /Conflicting project context routing/);
  assert.equal(text(agents), block + block);
});

test('refuses an existing root without mode 0700', (t) => {
  const { root, run } = fixture(t);
  mkdirSync(root);
  chmodSync(root, 0o755);
  refused(run(), /Expected a directory owned by the current user with mode 0700/);
  assert.equal(mode(root), 0o755);
  assert.deepEqual(readdirSync(root), []);
});

test('refuses a hard-linked routing file', (t) => {
  const { dir, agents, run } = fixture(t);
  const other = join(dir, 'other.md');
  writeFileSync(other, 'Original guidance\n');
  linkSync(other, agents);
  refused(run('--agents-file', agents), /Expected an unlinked file/);
  assert.equal(text(agents), 'Original guidance\n');
  assert.equal(text(other), 'Original guidance\n');
});

test('refuses control characters in root and routing paths', (t) => {
  const { dir, run } = fixture(t);
  refused(run('--root', join(dir, 'bad\nroot')), /path without control characters/);
  refused(run('--agents-file', join(dir, 'bad\tagents')), /path without control characters/);
  assert.deepEqual(readdirSync(dir), []);
});

test('refuses the filesystem root as a context root', (t) => {
  const { run } = fixture(t);
  refused(run('--root', '/', '--dry-run'), /not the filesystem root/);
});

test('refuses a symbolic link within the private store', (t) => {
  const { dir, root, run, seed } = fixture(t);
  seed();
  const link = join(root, 'private', 'note.md');
  symlinkSync(join(dir, 'missing'), link);
  const result = run();
  refused(result, /Refusing symbolic link/);
  assert.ok(result.stderr.includes(link));
});
