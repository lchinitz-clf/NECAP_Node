#!/usr/bin/env node
/**
 * Regenerates the AUTH_USERS and AUTH_ROLES lines in .env from a
 * roster spreadsheet (default: .env_auth-roster.xlsx, in the project
 * root next to .env) -- every other line in .env is left completely
 * untouched (same order, same content, including comments/blank
 * lines).
 *
 * Why this exists: AUTH_USERS/AUTH_ROLES (see src/basicAuth.js) are
 * each one long comma-separated line -- "user:pass,user2:pass2,..."
 * and "user:role,user2:role2,...". Hand-editing that by appending one
 * more "username:password" by hand gets error-prone once there are
 * more than a handful of people, especially since a literal comma
 * inside a username or password would silently corrupt the line (see
 * parseConfiguredUsers()'s own doc comment in basicAuth.js -- it skips
 * a malformed entry with a console warning rather than crashing, which
 * in practice means "this one person just can't log in and it's not
 * obvious why"). This script reads a roster from a normal spreadsheet
 * instead, validates every row BEFORE writing anything, and only then
 * rewrites the two relevant .env lines.
 *
 * Usage:
 *   node scripts/sync-auth-roster.js [path/to/roster.xlsx] [--dry-run]
 *
 * Defaults to .env_auth-roster.xlsx in the project root (one level up
 * from this scripts/ folder) if no path is given. --dry-run runs every
 * validation and prints what WOULD change, without writing .env or
 * creating a backup -- use this to check a new roster before
 * committing to it.
 *
 * The spreadsheet needs a header row (on its FIRST sheet) with
 * (case-insensitive) columns named Username, Password, and Role. Extra
 * columns (e.g. Notes) are ignored. Row order in the spreadsheet
 * becomes the order written into .env, which has no functional effect
 * (src/basicAuth.js reads these into a Map, where order never matters)
 * -- it's just whatever's easiest to read later. A second sheet (e.g.
 * "Instructions") is fine and simply ignored -- only the first sheet
 * (by position) is ever read.
 *
 * Uses exceljs, the same library this project's own rubric xlsx-import
 * feature (src/xlsxImport.js) already depends on -- no new package to
 * install.
 *
 * Safety:
 *   - Every row is validated before anything is written: a bad row
 *     anywhere aborts the WHOLE run with no changes made, rather than
 *     writing a partially-correct .env.
 *   - .env is copied to .env-backups/.env.<timestamp> immediately
 *     before being overwritten, so a mistake is always one copy away
 *     from undone.
 *   - Printed output never shows a real password -- only usernames and
 *     roles are echoed back, so this script's own console output can't
 *     leak a credential into a terminal scrollback or a copy/pasted
 *     chat log.
 */

const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

const VALID_ROLES = new Set(['admin', 'readonly', 'queryonly']);

const PROJECT_ROOT = path.join(__dirname, '..');
const ENV_PATH = path.join(PROJECT_ROOT, '.env');
const BACKUP_DIR = path.join(PROJECT_ROOT, '.env-backups');
const DEFAULT_ROSTER_FILENAME = '.env_auth-roster.xlsx';

function parseArgs(argv) {
  const args = argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const positional = args.filter((a) => a !== '--dry-run');
  const rosterPath = positional[0]
    ? path.resolve(positional[0])
    : path.join(PROJECT_ROOT, DEFAULT_ROSTER_FILENAME);
  return { rosterPath, dryRun };
}

/**
 * Converts one ExcelJS cell's value into a plain string. Handles the
 * one case most likely to bite a Username/Password column: a value
 * that LOOKS like a pure number (e.g. someone types "123456" as a
 * password) gets auto-detected by Excel as a Number cell, not text,
 * unless that cell was already formatted as Text -- cell.text would
 * then apply whatever number format is active (which could insert a
 * thousands separator, drop a leading zero, or use scientific
 * notation for a long digit string), silently corrupting the value.
 * Converting a number with plain String() instead sidesteps all of
 * that. Everything else (rich text, formulas, hyperlinks, dates) falls
 * back to ExcelJS's own .text rendering of that cell.
 * @param {import('exceljs').Cell} cell
 */
function cellToString(cell) {
  const value = cell.value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  return String(cell.text ?? '');
}

/**
 * Reads the roster workbook's first sheet (by position) into
 * [{username, password, role, rowNumber}, ...] -- rowNumber is the
 * spreadsheet's own 1-based row number (header row is row 1), kept
 * around purely so a validation error can point back at exactly which
 * row in Excel needs fixing, rather than just "row 7 of the data,
 * whatever that means to you right now."
 * @returns {Promise<Array<{username: string, password: string, role: string, rowNumber: number}>>}
 */
async function readRoster(rosterPath) {
  if (!fs.existsSync(rosterPath)) {
    throw new Error(`Roster file not found: ${rosterPath}`);
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(rosterPath);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new Error(`"${rosterPath}" has no sheets.`);

  const col = { username: -1, password: -1, role: -1 };
  worksheet.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const text = cellToString(cell).trim().toLowerCase();
    if (text === 'username') col.username = colNumber;
    else if (text === 'password') col.password = colNumber;
    else if (text === 'role') col.role = colNumber;
  });
  for (const [name, idx] of Object.entries(col)) {
    if (idx === -1) {
      throw new Error(
        `Couldn't find a "${name}" column in the header row of "${worksheet.name}". ` +
        `Expected a header row with Username, Password, and Role.`
      );
    }
  }

  const entries = [];
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return; // header row

    const username = cellToString(row.getCell(col.username)).trim();
    const password = cellToString(row.getCell(col.password));
    const role = cellToString(row.getCell(col.role)).trim().toLowerCase();

    // A fully blank row (e.g. a leftover empty row at the bottom of
    // the sheet) is silently skipped rather than reported as an
    // error -- it's not a mistake, just empty space.
    if (!username && !password && !role) return;

    entries.push({ username, password, role, rowNumber });
  });

  return entries;
}

/**
 * Validates every roster entry against the same constraints
 * src/basicAuth.js's own parsing depends on, returning a list of
 * human-readable problem strings (empty list = all good). Checked
 * ALL AT ONCE, across every row, rather than stopping at the first
 * problem -- so one run tells you everything that needs fixing,
 * instead of a frustrating fix-one-rerun-find-the-next loop.
 */
function validateRoster(entries) {
  const problems = [];
  const seenUsernames = new Set();

  for (const { username, password, role, rowNumber } of entries) {
    if (!username) {
      problems.push(`Row ${rowNumber}: missing Username.`);
      continue; // nothing else to usefully check against a blank username
    }
    if (username.includes(',') || username.includes(':')) {
      problems.push(
        `Row ${rowNumber} ("${username}"): Username can't contain a comma or colon -- ` +
        `those are the delimiters AUTH_USERS/AUTH_ROLES use.`
      );
    }
    if (seenUsernames.has(username)) {
      problems.push(`Row ${rowNumber} ("${username}"): duplicate Username -- already used by an earlier row.`);
    }
    seenUsernames.add(username);

    if (!password) {
      problems.push(`Row ${rowNumber} ("${username}"): missing Password.`);
    } else if (password.includes(',')) {
      problems.push(
        `Row ${rowNumber} ("${username}"): Password can't contain a comma -- ` +
        `that's the delimiter AUTH_USERS uses between people. A colon is fine.`
      );
    }

    if (!role) {
      problems.push(`Row ${rowNumber} ("${username}"): missing Role.`);
    } else if (!VALID_ROLES.has(role)) {
      problems.push(`Row ${rowNumber} ("${username}"): Role "${role}" isn't one of admin, readonly, or queryonly.`);
    }
  }

  return problems;
}

/** user:pass,user2:pass2,... -- same shape parseConfiguredUsers() in basicAuth.js expects. */
function buildAuthUsersLine(entries) {
  return 'AUTH_USERS=' + entries.map((e) => `${e.username}:${e.password}`).join(',');
}

/** user:role,user2:role2,... -- same shape parseConfiguredRoles() in basicAuth.js expects. */
function buildAuthRolesLine(entries) {
  return 'AUTH_ROLES=' + entries.map((e) => `${e.username}:${e.role}`).join(',');
}

/**
 * Replaces the first AUTH_USERS=/AUTH_ROLES= line in an array of .env
 * lines with the freshly-built one, appending it at the end instead if
 * no existing line starts with that key. Every other line -- order,
 * comments, blank lines, everything else -- passes through completely
 * untouched.
 */
function replaceOrAppend(lines, key, newLine) {
  const idx = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (idx === -1) return [...lines, newLine];
  const copy = [...lines];
  copy[idx] = newLine;
  return copy;
}

function readEnvLines(envPath) {
  if (!fs.existsSync(envPath)) return [];
  return fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
}

function backupEnv(envPath) {
  if (!fs.existsSync(envPath)) return null;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(BACKUP_DIR, `.env.${stamp}`);
  fs.copyFileSync(envPath, backupPath);
  return backupPath;
}

async function main() {
  const { rosterPath, dryRun } = parseArgs(process.argv);

  console.log(`Reading roster: ${rosterPath}`);
  const entries = await readRoster(rosterPath);

  const problems = validateRoster(entries);
  if (problems.length) {
    console.error(`\nFound ${problems.length} problem(s) -- .env was NOT touched:\n`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exitCode = 1;
    return;
  }

  const newAuthUsersLine = buildAuthUsersLine(entries);
  const newAuthRolesLine = buildAuthRolesLine(entries);

  // Never print a real password -- only usernames and roles, so this
  // script's own console output can't leak a credential.
  console.log(`\n${entries.length} user(s) validated:`);
  for (const e of entries) console.log(`  - ${e.username}  (${e.role})`);

  if (dryRun) {
    console.log('\n--dry-run: no files were changed. Re-run without --dry-run to apply.');
    return;
  }

  const existingLines = readEnvLines(ENV_PATH);
  let updatedLines = replaceOrAppend(existingLines, 'AUTH_USERS', newAuthUsersLine);
  updatedLines = replaceOrAppend(updatedLines, 'AUTH_ROLES', newAuthRolesLine);

  const backupPath = backupEnv(ENV_PATH);
  fs.writeFileSync(ENV_PATH, updatedLines.join('\n'));

  console.log(`\nUpdated: ${ENV_PATH}`);
  if (backupPath) console.log(`Previous .env backed up to: ${backupPath}`);
  console.log('\nRestart the server for these changes to take effect (env vars are read once, at startup).');
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exitCode = 1;
});
