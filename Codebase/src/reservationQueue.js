/**
 * A rudimentary reservation system layered on top of the single
 * whole-app lock in src/appLock.js — see that file's own doc comment
 * first for why only one person can run a rubric at a time at all.
 * This module doesn't change that rule; it just lets someone who finds
 * the app already locked put themselves on a list, get emailed when
 * it's their turn, and get a short window to actually start before the
 * turn passes to the next person in line.
 *
 * Deliberately NOT a general-purpose job queue or a guarantee of
 * fairness beyond "first come, first served, one email, one 5-minute
 * window" — see the design discussion this came out of. Two pieces of
 * state, both persisted to disk (see QUEUE_FILE_PATH below), because
 * losing track of real people who were told "you're on the list" on a
 * server restart is a worse failure than the main lock itself being
 * reset on restart (which is correct — see appLock.js — because
 * nothing recorded there was still running either):
 *
 *   - `queue`: an ordered array of { username, email, joinedAt }, one
 *     entry per person waiting, front of the array = next in line.
 *   - `invited`: null, or the ONE entry currently "it's your turn" —
 *     { username, email, token, invitedAt, expiresAt } — with a
 *     matching in-memory setTimeout that advances the queue if nobody
 *     claims it by expiresAt. `token` is a single-use, random,
 *     per-invitation value included in the notification email's link;
 *     see README.md's "Reservations" section for why that link is
 *     convenience/audit only, never a security boundary here — the
 *     actual gate is index.js's lockGate() checking that the person
 *     actually submitting a request is authenticated AS `username`,
 *     which (on a per-person-login deployment) is already sufficient
 *     on its own.
 *
 * Identity here is always the authenticated username (req.authUser) —
 * this whole feature requires Basic Auth to be configured (see
 * index.js's reservation routes, which 401 without it) specifically
 * because "who is this" has no meaning otherwise. `email` is only ever
 * used to send the one notification email; it's never shown in the
 * shared status every open tab sees (see getPublicStatus() below) —
 * only usernames are, same openness level the lock banner itself
 * already uses for "Locked by alice".
 *
 * Reacts to the REAL lock freeing up via appLock.subscribe() below,
 * rather than index.js needing to remember to call something at every
 * place the real lock gets released (normal finish, abort, or an
 * admin's force-unlock) — one central reactive hook instead of several
 * call sites that could drift out of sync.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const appLock = require('./appLock');
const emailNotify = require('./emailNotify');

const QUEUE_FILE_PATH = path.join(__dirname, '..', 'reservations.json');

// How long someone gets, once notified, before their turn passes to
// the next person in line. A plain constant rather than an env var —
// see the design discussion this feature came out of: "rudimentary,
// don't get carried away" — this can become configurable later if 5
// minutes turns out to be the wrong number in practice.
const INVITATION_WINDOW_MS = 5 * 60 * 1000;

function defaultState() {
  return { queue: [], invited: null };
}

/**
 * Loads persisted state at module load, same bare
 * JSON.parse(fs.readFileSync(...)) idiom src/store.js already uses —
 * no new persistence machinery, just applied to one more small file.
 * A missing file (first run) or corrupt JSON both fall back to empty
 * state silently, same "don't fail the whole app over one bad/missing
 * data file" posture src/emailNotify.js's getAppName() already takes.
 */
function load() {
  try {
    const raw = fs.readFileSync(QUEUE_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      queue: Array.isArray(parsed.queue) ? parsed.queue : [],
      invited: parsed.invited || null,
    };
  } catch (err) {
    return defaultState();
  }
}

function save() {
  try {
    fs.writeFileSync(QUEUE_FILE_PATH, JSON.stringify(state));
  } catch (err) {
    console.error('[reservationQueue] Failed to persist reservations.json:', err);
  }
}

let state = load();

// The live timer for the current `invited` entry's expiry, if any —
// kept separate from `state` itself since a setTimeout handle isn't
// JSON-serializable. Always cleared before being replaced; see
// clearExpiryTimer() below.
let expiryTimerHandle = null;

function clearExpiryTimer() {
  if (expiryTimerHandle) {
    clearTimeout(expiryTimerHandle);
    expiryTimerHandle = null;
  }
}

// Every open SSE connection's "push an update" callback — identical
// pattern to appLock.js's own `subscribers` array, kept as a separate
// list here rather than reusing appLock's (this module's status is a
// distinct, independently-changing thing layered next to the lock,
// not a replacement for it). index.js's /lock-status/stream route
// subscribes to both this and appLock, and pushes a merged snapshot
// whenever either one fires.
const subscribers = [];

function broadcast() {
  const status = getPublicStatus();
  for (const send of subscribers.slice()) {
    try {
      send(status);
    } catch (err) {
      console.error('[reservationQueue] Failed to push reservation status to a subscriber:', err);
    }
  }
}

/**
 * Registers `send` to be called now and on every later change. Same
 * shape and the same reasoning as appLock.subscribe() — see that
 * function's own doc comment. Returns an unsubscribe function.
 */
function subscribe(send) {
  subscribers.push(send);
  try {
    send(getPublicStatus());
  } catch (err) {
    console.error('[reservationQueue] Failed to push initial reservation status to a new subscriber:', err);
  }
  return function unsubscribe() {
    const i = subscribers.indexOf(send);
    if (i !== -1) subscribers.splice(i, 1);
  };
}

/**
 * The shape every open tab actually sees — usernames and timing only,
 * never an email address or a claim token (see this file's own doc
 * comment for why). `queueUsernames` is the ordered list of everyone
 * still waiting (not counting whoever's currently invited), so a tab
 * can work out its own position with a plain indexOf() rather than
 * this module needing to compute "position" per-caller.
 */
function getPublicStatus() {
  return {
    queueUsernames: state.queue.map((e) => e.username),
    invitedUsername: state.invited ? state.invited.username : null,
    invitedExpiresAt: state.invited ? state.invited.expiresAt : null,
  };
}

/**
 * True while this module is in the middle of popping an entry and
 * awaiting its notification email — guards against two overlapping
 * calls to maybeNotifyNext() (e.g. the appLock-unlock reactive path
 * and an explicit post-join call racing) both trying to pop the queue
 * during that same await window, when `invited` is still null because
 * neither call has set it yet.
 */
let notifying = false;

/**
 * If the real lock is free, nobody is currently invited, and the queue
 * isn't empty, pops the front entry and notifies them. If sending that
 * notification fails (see src/emailNotify.js's own "never throws,
 * returns {ok}" convention for this function specifically — unlike the
 * rubric-completion email, this one's success genuinely matters to the
 * caller), that entry is dropped — there's no way to reach them, so
 * leaving them at the front forever would just wedge everyone behind
 * them — and the next entry is tried instead, looping (not recursing,
 * so an unreachable run of bad addresses can't grow the call stack)
 * until someone is actually notified or the queue runs out.
 */
async function maybeNotifyNext() {
  if (notifying) return;
  if (state.invited) return;
  if (appLock.getStatus().locked) return;

  notifying = true;
  try {
    while (!state.invited && state.queue.length > 0 && !appLock.getStatus().locked) {
      const next = state.queue.shift();
      const token = crypto.randomBytes(24).toString('hex');
      const expiresAt = Date.now() + INVITATION_WINDOW_MS;

      const result = await emailNotify.sendReservationReadyEmail({
        username: next.username,
        to: next.email,
        token,
        expiresInMinutes: INVITATION_WINDOW_MS / 60000,
      });

      if (!result.ok) {
        console.warn(
          `[reservationQueue] Could not notify "${next.username}" <${next.email}> that their turn ` +
          `arrived — skipping them and trying the next person in line.`
        );
        save();
        continue;
      }

      state.invited = { username: next.username, email: next.email, token, invitedAt: Date.now(), expiresAt };
      save();
      scheduleExpiry(expiresAt - Date.now());
      broadcast();
      return;
    }
    // Queue ran out (or emptied via failed sends) with nobody invited —
    // still worth a save()/broadcast() since the queue itself shrank.
    save();
    broadcast();
  } finally {
    notifying = false;
  }
}

function scheduleExpiry(delayMs) {
  clearExpiryTimer();
  expiryTimerHandle = setTimeout(() => {
    expiryTimerHandle = null;
    console.log(`[reservationQueue] "${state.invited && state.invited.username}"'s reservation window expired without being claimed.`);
    state.invited = null;
    save();
    broadcast();
    maybeNotifyNext();
  }, Math.max(0, delayMs));
  // Doesn't hold the process open on its own past everything else
  // finishing — this app has no graceful-shutdown story today that
  // this would interfere with, but there's no reason for a pending
  // reservation timer to be the thing keeping a `node index.js` alive.
  if (expiryTimerHandle.unref) expiryTimerHandle.unref();
}

/**
 * Called once at module load. Resumes whatever this file's own
 * persisted state says should already be happening, rather than
 * silently losing it — see this file's top-of-file comment for why
 * that matters more here than for the main lock. An `invited` entry
 * whose window already passed while the server was down is treated
 * exactly like a live expiry (advance the queue); one still within its
 * window gets a fresh setTimeout for whatever time is actually left,
 * so a restart mid-countdown doesn't quietly grant anyone extra time
 * OR cut their window short.
 */
function resumeOnStartup() {
  if (state.invited) {
    const remaining = state.invited.expiresAt - Date.now();
    if (remaining <= 0) {
      console.log(`[reservationQueue] "${state.invited.username}"'s reservation window already expired while the server was down — advancing the queue.`);
      state.invited = null;
      save();
    } else {
      scheduleExpiry(remaining);
    }
  }
  // Whether or not anything above just advanced things, it's always
  // worth one check here: the real lock could easily have been free
  // (or become free, e.g. via a restart that itself cleared whatever
  // held it) with a non-empty queue and nobody invited, and nothing
  // else is going to trigger that check until the NEXT lock-status
  // change, which might be a while.
  maybeNotifyNext();
}

/**
 * React to the real lock changing — specifically, becoming free.
 * Covers every way that happens (a normal finish, an abort, or an
 * admin's force-unlock all end up calling appLock.release()/
 * forceUnlock(), which both broadcast here) without index.js needing
 * its own explicit "also check the reservation queue" call at each of
 * those sites.
 */
appLock.subscribe((status) => {
  if (!status.locked) maybeNotifyNext();
});

resumeOnStartup();

/**
 * Adds `username` to the end of the queue with the email address they
 * want notified at. Call sites (index.js) are expected to have already
 * confirmed `username` is a real authenticated user and `email` looks
 * like a valid address — this is the data layer, not where that
 * validation belongs.
 *
 * Refuses a duplicate: someone already in the queue, or already the
 * one currently invited, re-submitting the join form doesn't create a
 * second entry — there'd be nothing meaningful for a second slot in
 * line to mean for the same person.
 *
 * Immediately tries maybeNotifyNext() afterward — covers the edge case
 * where the app happens to already be unlocked with nobody invited at
 * the moment of joining (a race, or simply nobody having checked the
 * queue since it last emptied out), so a new joiner isn't stuck
 * waiting on some future unlock event that might not come for a while.
 */
function join(username, email) {
  if (state.invited && state.invited.username === username) {
    return { ok: false, reason: 'already-invited' };
  }
  if (state.queue.some((e) => e.username === username)) {
    return { ok: false, reason: 'already-queued' };
  }
  state.queue.push({ username, email, joinedAt: Date.now() });
  save();
  broadcast();
  maybeNotifyNext();
  return { ok: true };
}

/**
 * Removes `username` from the reservation system entirely — whether
 * they were just waiting in line, or were the one currently invited.
 * In the latter case this is handled identically to their window
 * simply expiring (clear the invitation, advance the queue): there's
 * no meaningful difference between "I don't want this turn" and
 * "I never came back", so there's no separate code path for it.
 */
function leave(username) {
  if (state.invited && state.invited.username === username) {
    clearExpiryTimer();
    state.invited = null;
    save();
    broadcast();
    maybeNotifyNext();
    return { ok: true };
  }
  const before = state.queue.length;
  state.queue = state.queue.filter((e) => e.username !== username);
  if (state.queue.length === before) return { ok: false, reason: 'not-in-queue' };
  save();
  broadcast();
  return { ok: true };
}

/**
 * Records that `username` followed their notification email's link —
 * pure acknowledgment/audit, never a gate: see this file's top-of-file
 * comment for why the actual permission to proceed is enforced
 * elsewhere (index.js's lockGate(), by authenticated identity alone)
 * regardless of whether this was ever called. Does NOT clear
 * `invited` — clicking the link doesn't consume the reservation, only
 * actually starting a run (fulfil() below) or the window expiring
 * does.
 */
function claim(username, token) {
  if (!state.invited) return { ok: false, reason: 'no-active-invitation' };
  if (state.invited.username !== username) return { ok: false, reason: 'not-your-invitation' };
  if (state.invited.token !== token) return { ok: false, reason: 'bad-token' };
  if (state.invited.expiresAt <= Date.now()) return { ok: false, reason: 'expired' };
  return { ok: true };
}

/**
 * Called by index.js's lockGate() the moment the currently-invited
 * user actually acquires the real lock — their reservation has now
 * been fulfilled by an actual run starting, so it's cleared. Does NOT
 * call maybeNotifyNext(): the next person in line (if any) should only
 * be invited once THIS run finishes and the real lock frees again,
 * which the appLock.subscribe() reaction above already handles.
 * No-ops if `username` isn't (or is no longer) the invited one — a
 * late call here should never clobber a DIFFERENT invitation that's
 * since taken its place.
 */
function fulfil(username) {
  if (!state.invited || state.invited.username !== username) return;
  clearExpiryTimer();
  state.invited = null;
  save();
  broadcast();
}

/**
 * The reservation side of POST /lock-status/force-unlock — an admin
 * clearing a stuck lock should also clear (and, if the queue isn't
 * empty, immediately advance past) any reservation invitation that
 * might be the reason nothing is currently running. Safe to call even
 * when nothing was invited (a plain no-op clear) — see
 * maybeNotifyNext()'s own guards.
 */
function forceAdvance() {
  clearExpiryTimer();
  state.invited = null;
  save();
  broadcast();
  maybeNotifyNext();
}

module.exports = { getPublicStatus, subscribe, join, leave, claim, fulfil, forceAdvance };
