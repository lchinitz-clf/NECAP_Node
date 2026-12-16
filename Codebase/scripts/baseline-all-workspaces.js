#!/usr/bin/env node
/**
 * scripts/baseline-all-workspaces.js
 *
 * One-time migration helper: baselines the integrity manifest (see
 * src/storeIntegrity.js) for every existing workspace that doesn't
 * already have one. Run this once, after setting NECAP_INTEGRITY_KEY
 * in your environment and before starting the app with the integrity
 * check live — otherwise the FIRST real request against each
 * pre-existing workspace will fail with a "no integrity baseline"
 * error instead of just working.
 *
 * A workspace created AFTER this feature is deployed never needs this
 * at all: its very first embedded document writes a manifest
 * automatically (every saveStore() call does). This script is only
 * for workspaces whose store.json already existed before today.
 *
 * Prints each workspace's store.json modification time and chunk
 * count before baselining it, as a lightweight sanity check — worth a
 * glance to confirm it roughly matches when you actually imported
 * these documents. Baselining vouches for whatever is in store.json
 * AS IT CURRENTLY STANDS; if something here already looks tampered
 * with, Ctrl+C and investigate that workspace by hand (e.g. against a
 * backup) before baselining it.
 *
 * This script does not ask for confirmation per workspace — review
 * the printed list as it runs.
 *
 * Usage:
 *   node scripts/baseline-all-workspaces.js
 */

const path = require('path');
// Loads .env (if present) the same way index.js does, from the project
// root next to this script's parent directory — not dotenv's own
// default of "the current working directory," which would silently
// miss the file if this script is ever run from somewhere other than
// the project root. Needed specifically because this script runs
// standalone, outside index.js's own request cycle — if
// NECAP_INTEGRITY_KEY lives only in .env (not the real shell
// environment), nothing else would load it before baselineWorkspace()
// below needs it.
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const fs = require('fs');
const { listWorkspaces, storePath } = require('../src/workspace');
const { loadStoreRaw } = require('../src/store');
const { baselineWorkspace, manifestExists, IntegrityConfigError } = require('../src/storeIntegrity');

function main() {
  const workspaces = listWorkspaces();
  if (workspaces.length === 0) {
    console.log('No workspaces found.');
    return;
  }

  console.log(`Found ${workspaces.length} workspace(s).\n`);

  for (const workspaceId of workspaces) {
    if (manifestExists(workspaceId)) {
      console.log(`[skip] ${workspaceId}: already has an integrity baseline.`);
      continue;
    }

    const p = storePath(workspaceId);
    if (!fs.existsSync(p)) {
      console.log(`[skip] ${workspaceId}: no store.json yet (nothing to baseline).`);
      continue;
    }

    const stat = fs.statSync(p);
    const records = loadStoreRaw(workspaceId);
    console.log(
      `[baseline] ${workspaceId}: ${records.length} chunk(s), store.json last modified ${stat.mtime.toISOString()}`
    );

    const result = baselineWorkspace(workspaceId, records);
    console.log(`           -> baselined ${result.chunkCount} chunk fingerprint(s).\n`);
  }

  console.log('Done.');
}

try {
  main();
} catch (err) {
  if (err instanceof IntegrityConfigError) {
    console.error(`\n${err.message}\n`);
    process.exit(1);
  }
  throw err;
}
