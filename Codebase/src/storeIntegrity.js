/**
 * Keyed-HMAC tamper protection for a workspace's store.json chunk
 * records.
 *
 * The threat this guards against: someone hand-editing store.json (or
 * a chunk's text/vector within it) directly on disk, after import,
 * outside this application. Without this check, nothing would ever
 * notice — the app's own quote-verification logic (see
 * normalizeForQuoteMatch()/resolveCitation() in responseParser.js)
 * checks a model's quotes against store.json itself, so it would
 * happily "verify" a quote against a tampered chunk, since it has no
 * independent copy of the truth to compare against.
 *
 * The fix is a keyed hash (HMAC-SHA256), not a plain hash: a plain
 * hash (sha256(text)) can be recomputed by anyone, including whoever
 * tampered with the file — they'd just overwrite the hash too, and
 * nothing would look wrong. An HMAC needs a secret key to produce or
 * verify, so an attacker without that key cannot forge a valid
 * fingerprint for their edited content. The key lives ONLY in the
 * environment (see getKey() below) — never in this data folder, never
 * in the repo, never inside store.json or its manifest — so reading
 * store.json's contents (or this whole workspace directory) gives an
 * attacker no way to also produce a matching fingerprint.
 *
 * This module deliberately does NOT touch, replace, or duplicate
 * store.json's own schema or store.js's own persistence logic — it's
 * a separate gate that runs before store.json's contents are trusted.
 * If verification passes, everything downstream (retrieval, quote
 * matching, the chat prompt itself) runs completely unchanged against
 * the exact same store.json records as before this feature existed.
 *
 * One per-workspace manifest file, workspaces/<id>/store.integrity.json,
 * holds one HMAC per chunk, keyed by that chunk's own `id` (the same
 * "<sourceFile>::<chunkIndex>" string store.js already uses
 * everywhere). It is always a FULL, freshly-regenerated snapshot — see
 * writeManifestForRecords() — never an incremental patch, so it can
 * never silently drift out of sync with a legitimate write the way an
 * append-only or partially-updated manifest could.
 *
 * Each chunk's HMAC covers sourceFile, chunkIndex, text, and vector
 * together — deliberately NOT numPages or uploadPath, which are
 * redundant bookkeeping fields that don't affect retrieval or quote
 * verification; the thing worth protecting is what a query can
 * actually retrieve and a model can actually quote, not metadata
 * about it.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { workspaceDir } = require('./workspace');

const ENV_KEY_NAME = 'NECAP_INTEGRITY_KEY';

class IntegrityError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'IntegrityError';
    this.details = details || {};
  }
}

/**
 * A distinct error type from IntegrityError on purpose: this means
 * "the app isn't configured to verify anything at all" (an admin/
 * deployment problem, same severity as a missing required file), not
 * "verification ran and found tampering" (the actual security event).
 * Callers that want to tell these apart in a UI or a log entry can
 * check `instanceof IntegrityConfigError` specifically.
 */
class IntegrityConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IntegrityConfigError';
  }
}

function getKey() {
  const key = process.env[ENV_KEY_NAME];
  if (!key || !key.trim()) {
    throw new IntegrityConfigError(
      `${ENV_KEY_NAME} is not set. Generate one with: ` +
        `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" ` +
        `and set it in your environment before running this app — workspace data cannot be ` +
        `safely saved or verified without it. If documents move between machines (e.g. your ` +
        `own computer and a VM), every machine that verifies them needs the SAME key; separate ` +
        `keys per machine are fine as long as each imports its own documents independently.`
    );
  }
  return key;
}

function manifestPath(workspaceId) {
  return path.join(workspaceDir(workspaceId), 'store.integrity.json');
}

/**
 * Deterministic HMAC over exactly the fields that define a chunk's
 * retrievable/quotable content. Built from a fixed-order ARRAY, not
 * the record object itself — an array's serialization order is always
 * deterministic, whereas relying on a plain object's own key order
 * (even though modern JS engines do preserve insertion order in
 * practice) is a needless, easy-to-accidentally-break assumption for
 * something a security check depends on.
 */
function computeRecordHmac(record, key) {
  const canonical = JSON.stringify([record.sourceFile, record.chunkIndex, record.text, record.vector]);
  return crypto.createHmac('sha256', key).update(canonical).digest('hex');
}

function buildManifest(records) {
  const key = getKey();
  const entries = {};
  for (const r of records) {
    entries[r.id] = computeRecordHmac(r, key);
  }
  return { version: 1, updatedAt: new Date().toISOString(), entries };
}

function loadManifest(workspaceId) {
  const p = manifestPath(workspaceId);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function manifestExists(workspaceId) {
  return fs.existsSync(manifestPath(workspaceId));
}

function saveManifest(workspaceId, manifest) {
  fs.writeFileSync(manifestPath(workspaceId), JSON.stringify(manifest));
}

/**
 * Regenerates and persists the FULL manifest for exactly the records
 * given. Called from saveStore() in store.js on every single write —
 * normal import, delete, and a full index rebuild alike — so a
 * legitimate change to store.json always, automatically, re-earns a
 * valid manifest with no separate step required anywhere else in the
 * app. This is what makes the HMAC check safe to also place on every
 * READ (loadStore()) without constantly tripping over the app's own
 * legitimate writes: every write re-vouches for itself.
 */
function writeManifestForRecords(workspaceId, records) {
  const manifest = buildManifest(records);
  saveManifest(workspaceId, manifest);
  return manifest;
}

/**
 * Verifies that `records` (as just read from store.json) match this
 * workspace's stored manifest: the same set of chunk ids, and every
 * chunk's HMAC — recomputed from its CURRENT sourceFile/chunkIndex/
 * text/vector — matches what the manifest recorded at the last
 * legitimate write. Throws IntegrityError, naming the offending
 * document/chunk where possible, on the first problem found. Returns
 * nothing (no return value) when everything checks out.
 *
 * A workspace with store.json but NO manifest at all is its own loud
 * failure ("no-baseline"), not treated as "nothing to check" — that
 * matters specifically for data that existed before this feature was
 * added; see baselineWorkspace() below for the one-time fix.
 */
function verifyAgainstManifest(workspaceId, records) {
  const key = getKey(); // throws IntegrityConfigError first if the key itself isn't set
  const manifest = loadManifest(workspaceId);

  if (!manifest) {
    if (records.length === 0) return; // workspace has never had anything embedded — nothing to baseline, nothing to verify
    throw new IntegrityError(
      `No integrity baseline exists for workspace "${workspaceId}", but its store.json has ${records.length} chunk(s). ` +
        `Run the one-time baseline step for this workspace before it can be used again ` +
        `(POST /workspaces/${workspaceId}/baseline-integrity, or scripts/baseline-all-workspaces.js) — see README.md.`,
      { workspaceId, reason: 'no-baseline', recordCount: records.length }
    );
  }

  const manifestCount = Object.keys(manifest.entries).length;
  if (manifestCount !== records.length) {
    throw new IntegrityError(
      `Integrity check failed for workspace "${workspaceId}": store.json has ${records.length} chunk(s) but its ` +
        `integrity manifest expects ${manifestCount}. This usually means a chunk was added or removed, or ` +
        `store.json was replaced, outside the application.`,
      { workspaceId, reason: 'count-mismatch', expected: manifestCount, actual: records.length }
    );
  }

  for (const r of records) {
    const expected = manifest.entries[r.id];
    if (expected === undefined) {
      throw new IntegrityError(
        `Integrity check failed for workspace "${workspaceId}": chunk "${r.id}" (document "${r.sourceFile}", ` +
          `block ${r.chunkIndex}) is not present in the integrity manifest. This document may have been added ` +
          `outside the application.`,
        { workspaceId, sourceFile: r.sourceFile, chunkIndex: r.chunkIndex, chunkId: r.id, reason: 'unknown-chunk' }
      );
    }
    const actual = computeRecordHmac(r, key);
    if (actual !== expected) {
      throw new IntegrityError(
        `Integrity check failed for workspace "${workspaceId}": chunk "${r.id}" (document "${r.sourceFile}", ` +
          `block ${r.chunkIndex}) does not match its stored fingerprint. This document may have been modified ` +
          `outside the application.`,
        { workspaceId, sourceFile: r.sourceFile, chunkIndex: r.chunkIndex, chunkId: r.id, reason: 'hash-mismatch' }
      );
    }
  }
}

/**
 * The one-time, per-workspace "trust what's here right now" step for
 * data that existed before this feature was added — computes and
 * stores a manifest for store.json's CURRENT contents with no
 * verification first, since there's nothing to verify against yet.
 *
 * Sanity-check the workspace yourself before running this: do its
 * store.json and uploads/ file modification times roughly match when
 * you actually imported these documents? Does anything look different
 * from a backup, if you have one? Baselining an already-tampered
 * store.json simply vouches for the tampered version from that point
 * on — this step can only ever be as trustworthy as the state it's
 * run against.
 *
 * Refuses to run if a manifest already exists (see IntegrityError
 * below), so this can never be used to silently re-vouch for a
 * workspace's current state later — POST /workspaces/:id/rebuild-index
 * (which calls saveStore(), which always regenerates the manifest
 * itself) is the right tool for "I deliberately want to re-trust this
 * workspace from scratch."
 *
 * @param {string} workspaceId
 * @param {Array<object>} records - store.json's CURRENT records,
 *   read by the caller via loadStoreRaw() in store.js (the one
 *   unverified read in the app) — passed in here rather than read by
 *   this module directly, so this module never needs to know
 *   store.json's own file format.
 */
function baselineWorkspace(workspaceId, records) {
  if (manifestExists(workspaceId)) {
    throw new IntegrityError(
      `Workspace "${workspaceId}" already has an integrity baseline. Refusing to overwrite it — use a full ` +
        `index rebuild (POST /workspaces/${workspaceId}/rebuild-index) if you deliberately want to re-baseline ` +
        `from scratch.`,
      { workspaceId, reason: 'already-baselined' }
    );
  }
  const manifest = writeManifestForRecords(workspaceId, records);
  return { workspaceId, recordCount: records.length, chunkCount: Object.keys(manifest.entries).length };
}

module.exports = {
  ENV_KEY_NAME,
  IntegrityError,
  IntegrityConfigError,
  computeRecordHmac,
  buildManifest,
  loadManifest,
  manifestExists,
  writeManifestForRecords,
  verifyAgainstManifest,
  baselineWorkspace,
};
