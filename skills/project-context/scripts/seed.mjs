#!/usr/bin/env node
// One user, one process at a time, no hostile process running as that user.
// Refuse detected changes; do not rely on these checks to defend against races.
// Back up bytes first, then append in place and undo failures caught in this process.
// A process killed mid-write or power loss is outside the supported model and can
// leave a fragment. Restore the backup bytes in place or truncate to the original
// size recorded in ROLLBACK.md. Do not guess from the file's text.
import { randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync,
  readFileSync, writeFileSync, writeSync, fstatSync, ftruncateSync, fsyncSync, renameSync,
  unlinkSync, rmdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'seed.mjs --root DIR [--agents-file FILE] [--dry-run] [--project NAME]';
const start = '<!-- project-context:begin -->';
const end = '<!-- project-context:end -->';
const nofollow = constants.O_NOFOLLOW;
const newFile = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
const template = (name) => readFileSync(new URL(`../templates/${name}`, import.meta.url));

function inspect(path, kind) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink()) throw new Error(`Refusing symbolic link: ${path}`);
  if (kind === 'directory' ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) {
    throw new Error(`Expected an unlinked ${kind}: ${path}`);
  }
  return st;
}

const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const packageDir = dirname(fileURLToPath(new URL('../../../package.json', import.meta.url)));

function checkParents(path, forbidden, message = 'The context root must be outside the installed package directory.') {
  const parent = dirname(path);
  if (parent !== path) checkParents(parent, forbidden, message);
  const st = inspect(path, 'directory');
  if (sameFile(st, forbidden)) throw new Error(message);
  if (!st) throw new Error(`Parent directory must exist: ${path}`);
}

function checkedPath(value) {
  if (!value || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Use a nonempty path without control characters.');
  return resolve(value);
}

function verifyFile(st, current, path, size = st.size) {
  if (!sameFile(st, current) || !current.isFile() || current.nlink !== 1 || current.mode !== st.mode
    || current.uid !== st.uid || current.gid !== st.gid || current.size !== size) throw new Error(`File changed during seed: ${path}`);
}

function read(path, st, size = st.size) {
  const fd = openSync(path, constants.O_RDONLY | nofollow);
  try {
    verifyFile(st, fstatSync(fd), path, size);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

const appendBlock = (original, block) => {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  return Buffer.concat([original, Buffer.from((original.length ? eol + eol : '') + block.replaceAll('\n', eol))]);
};

function routing(root, agents, plan) {
  const outside = 'The routing file must be outside the context root.';
  const rel = relative(root, agents);
  if (!rel || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep))) {
    throw new Error(outside);
  }
  checkParents(dirname(agents), inspect(root, 'directory'), outside);
  const st = inspect(agents, 'file');
  const original = st ? read(agents, st) : Buffer.alloc(0);
  const lines = original.toString('utf8').split(/\r?\n/);
  const first = lines.indexOf(start);
  const last = lines.indexOf(end);
  const location = `Project context root: ${JSON.stringify(root)}`;
  const block = [start, location,
    'For a bare project name, status query, or continuation, use the project-context skill.',
    'Apply the skill’s path and privacy checks before reading HOME.md, STATE.md, and DECISIONS.md.',
    'During project work, use the skill to capture useful changes in the local records.', end, ''].join('\n');
  if (first !== -1 && last === -1) {
    throw new Error(`Refusing a lone project context begin marker in ${agents}. Before retrying, check the matching ROLLBACK.md under ${join(dirname(root), `${basename(root)}.backup-*`)}. Restore the backup bytes in place or truncate to the recorded original size only after confirming the backup applies. Do not guess from the file's text.`);
  }
  if (first !== -1 || last !== -1) {
    if (first === -1 || last <= first || lines.lastIndexOf(start) !== first || lines.lastIndexOf(end) !== last
      || !lines.slice(first + 1, last).includes(location)) {
      throw new Error('Conflicting project context routing stanza. Check the routing file.');
    }
    return;
  }
  const content = appendBlock(original, block);
  plan.push([`Back up ${agents}, write ROLLBACK.md beside the root, and add routing`, () => {
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const backup = mkdtempSync(join(dirname(root), `${basename(root)}.backup-${stamp}-`));
    const backupFile = join(backup, 'AGENTS.md.bak');
    const backupFd = openSync(backupFile, 'wx', 0o600);
    try { writeFileSync(backupFd, original); fsyncSync(backupFd); }
    finally { closeSync(backupFd); }
    const restore = st
      ? `Write the bytes from ${JSON.stringify(backupFile)} into the existing ${JSON.stringify(agents)} without replacing the file itself. The backup contains bytes only, not metadata.`
      : `The file did not exist. The empty ${JSON.stringify(backupFile)} represents absence, not an empty original file. To restore absence, remove ${JSON.stringify(agents)} only after preserving any unrelated edits.`;
    newFile(join(backup, 'ROLLBACK.md'), `# Roll back project context routing

File: ${JSON.stringify(agents)}
Original size in bytes: ${original.length}

The backup is taken before the change. An existing file is changed in place. A process killed mid-write or power loss is outside the supported model and can leave a fragment.

Before recovery, save a copy of the current file and confirm this backup is from the affected attempt. If the file is unchanged, including original absence, there is nothing to undo. If only the append changed an existing file, truncate in place to ${original.length} bytes or restore the backup bytes in place. Preserve any later edits separately. Do not delete text based on what it looks like.

Restore: ${restore}

Keep personal records in ${JSON.stringify(root)}. Rolling back routing does not delete them.
`);
    console.log(`Saved rollback in ${backup}`);
    checkParents(dirname(agents), inspect(root, 'directory'), outside);
    if (st) {
      if (!read(agents, st).equals(original)) throw new Error(`Routing file changed during seed: ${agents}`);
      const fd = openSync(agents, constants.O_WRONLY | constants.O_APPEND | nofollow);
      const suffix = content.subarray(original.length);
      try {
        const originalSize = st.size;
        verifyFile(st, fstatSync(fd), agents, originalSize);
        verifyFile(st, inspect(agents, 'file'), agents, originalSize);
        try {
          let offset = 0;
          while (offset < suffix.length) {
            const written = writeSync(fd, suffix.subarray(offset));
            if (written <= 0) throw new Error('Routing write made no progress');
            offset += written;
          }
          fsyncSync(fd);
          if (!read(agents, st, content.length).equals(content)) {
            throw new Error('The file does not match the intended append');
          }
        } catch (error) {
          const failed = `Routing append failed for ${agents}: ${error.message}. Backup: ${backupFile}.`;
          try {
            // Even the first write may have changed the file before reporting failure.
            ftruncateSync(fd, originalSize);
            fsyncSync(fd);
            if (!read(agents, st, originalSize).equals(original)) {
              throw new Error('The file does not match the original bytes');
            }
          } catch (rollbackError) {
            throw new Error(`${failed} AUTOMATIC ROLLBACK FAILED: ${rollbackError.message}. Before retrying, save the current contents of ${agents} somewhere safe, then restore the backup bytes in place and re-apply any edits made since. Do not rely on truncating: the original size was ${originalSize} bytes, but this failure did not establish that the first ${originalSize} bytes are intact. See ROLLBACK.md beside the backup.`);
          }
          throw new Error(`${failed} Original bytes restored and verified.`);
        }
      } finally { closeSync(fd); }
      return;
    }
    const temp = join(dirname(agents), `.project-context-${randomUUID()}.tmp`);
    const fd = openSync(temp, 'wx', 0o600);
    let renamed = false;
    try {
      try { writeFileSync(fd, content); fsyncSync(fd); }
      finally { closeSync(fd); }
      checkParents(dirname(agents), inspect(root, 'directory'), outside);
      if (inspect(agents, 'file')) throw new Error(`Routing file appeared during seed: ${agents}`);
      renameSync(temp, agents);
      renamed = true;
    } finally { if (!renamed) unlinkSync(temp); }
  }]);
}

function seed(args) {
  const { values } = parseArgs({ args, options: {
    root: { type: 'string' }, 'agents-file': { type: 'string' },
    'dry-run': { type: 'boolean' }, project: { type: 'string' },
  } });
  const root = checkedPath(values.root);
  if (dirname(root) === root) throw new Error('Choose a dedicated context directory, not the filesystem root.');
  const project = values.project;
  if (project !== undefined && (project !== project.trim() || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]*$/u.test(project)
    || Buffer.byteLength(project) > 200)) {
    throw new Error('Use a project name starting with a letter or number, with only letters, numbers, spaces, underscores or hyphens.');
  }
  if (nofollow === undefined || !process.getuid) throw new Error('Seeding requires POSIX file modes and no-follow opens.');
  process.umask(0o077);
  const packageStat = inspect(packageDir, 'directory');
  checkParents(dirname(root), packageStat);
  if (sameFile(inspect(root, 'directory'), packageStat)) {
    throw new Error('The context root must be outside the installed package directory.');
  }
  const lock = `${root}.seed-lock`;
  const locked = () => new Error(`Seeder lock exists at ${lock}. If no seeder is running, remove that empty directory and retry.`);
  if (values['dry-run']) {
    if (lstatSync(lock, { throwIfNoEntry: false })) throw locked();
    applySeed(root, project, values);
    return;
  }
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw locked(); throw error; }
  try { applySeed(root, project, values); }
  finally { try { rmdirSync(lock); } catch (error) { console.error(`WARNING: Could not remove lock ${lock}: ${error.message}`); } }
}

function warnMode(path, st) {
  if ((st.mode & 0o077) || st.uid !== process.getuid()) {
    console.error(`WARNING: ${path} is group or other accessible or not owned by the current user. Mode and owner were not changed.`);
  }
}

function checkPrivate(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new Error(`Refusing symbolic link: ${path}`);
    if (st.isDirectory()) checkPrivate(path);
    else if (st.isFile()) warnMode(path, st);
  }
}

function applySeed(root, project, values) {
  const plan = [];
  const directory = (path) => {
    const st = inspect(path, 'directory');
    if (!st) plan.push([`Create ${path} (0700)`, () => mkdirSync(path, { mode: 0o700 })]);
    else if (st.uid !== process.getuid() || (st.mode & 0o777) !== 0o700) {
      throw new Error(`Expected a directory owned by the current user with mode 0700: ${path}`);
    }
    return st;
  };
  const blank = (path, name) => {
    if (!inspect(path, 'file')) plan.push([`Seed ${path} (0600)`, () => newFile(path, template(name))]);
  };
  directory(root);
  const privateDir = join(root, 'private');
  if (directory(privateDir)) checkPrivate(privateDir);
  const home = join(root, 'HOME.md');
  const homeExists = inspect(home, 'file');
  if (homeExists) warnMode(home, homeExists);
  const index = homeExists ? read(home, homeExists) : template('HOME.md');
  const projects = join(root, 'projects');
  if (inspect(projects, 'directory')) {
    for (const name of readdirSync(projects)) {
      const dir = join(projects, name);
      if (!inspect(dir, 'directory')) continue;
      for (const record of ['STATE.md', 'DECISIONS.md']) {
        const path = join(dir, record);
        const st = inspect(path, 'file');
        if (st) warnMode(path, st);
      }
    }
  }
  let entry = '';
  if (project !== undefined) {
    const dir = join(projects, project);
    directory(projects);
    directory(dir);
    for (const name of ['STATE.md', 'DECISIONS.md']) blank(join(dir, name), name);
    const target = `projects/${encodeURIComponent(project)}`;
    if (!index.toString('utf8').split(/\r?\n/).some(line => line.startsWith('- ')
      && line.includes(`](${target}/STATE.md)`))) {
      entry = `- ${project}: [State](${target}/STATE.md), [Decisions](${target}/DECISIONS.md)\n`;
    }
  }
  if (!homeExists) {
    plan.push([`Seed ${home} (0600)`, () => newFile(home, entry ? appendBlock(index, entry) : index)]);
  } else if (entry) {
    plan.push([`Add ${project} to ${home}`, () => {
      checkParents(root);
      const fd = openSync(home, constants.O_RDWR | constants.O_APPEND | nofollow);
      try {
        verifyFile(homeExists, fstatSync(fd), home);
        if (!readFileSync(fd).equals(index)) throw new Error(`Index changed during seed: ${home}`);
        writeFileSync(fd, appendBlock(index, entry).subarray(index.length));
      } finally { closeSync(fd); }
    }]);
  }
  if (values['agents-file'] !== undefined) routing(root, checkedPath(values['agents-file']), plan);
  for (const [message, apply] of plan) {
    if (!values['dry-run']) apply();
    console.log(values['dry-run'] ? `Would: ${message}` : message);
  }
  if (!plan.length) console.log('No changes.');
}

try { seed(process.argv.slice(2)); }
catch (error) {
  console.error(`${error.message}\nUsage: ${usage}`);
  process.exitCode = 1;
}
