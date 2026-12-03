/**
 * A bare-bones, server-hosted chat channel so whoever has this app
 * open can coordinate with whoever else does -- "Hi, anyone using
 * this right now?" -- independent of the whole-app lock
 * (src/appLock.js) and the reservation queue (src/reservationQueue.js)
 * layered on top of it. Unlike both of those, this isn't gating
 * anything: anyone connected can read or post here regardless of who
 * currently holds the lock or where the reservation queue stands.
 *
 * Deliberately NOT persisted to disk, unlike reservations.json -- see
 * the design discussion this came out of: losing a handful of "anyone
 * around?" coordination messages on a server restart is an accepted
 * tradeoff, not a gap, the same posture src/appLock.js's own
 * top-of-file comment takes for the real lock (and for the same
 * reason -- nothing about a restart makes an old message still
 * relevant). A plain in-memory array, capped at MAX_MESSAGES, is the
 * entire data model.
 *
 * Deliberately NOT gated behind a login the way the reservation queue
 * is -- "who said this" matters far less here than "did everyone see
 * it," so even a deployment with no Basic Auth configured at all
 * (where req.authUser is never set) can still use this, just under
 * the display name "unknown" for anyone not logged in. See
 * postMessage()'s own doc comment below, and index.js's POST
 * /chat/send, which passes `req.authUser || 'unknown'` rather than
 * 401ing the way POST /reservations/join does.
 *
 * Deliberately NOT logged via src/activityLog.js -- that log is meant
 * to persist indefinitely, which would quietly undercut this
 * feature's own "fine to lose this" design; see index.js's own doc
 * comment on the /chat routes.
 */

// Every message ever posted, oldest first, capped at MAX_MESSAGES --
// older entries are dropped from the FRONT as new ones are pushed, so
// this never grows without bound. A plain array is fine at this app's
// scale (a handful of people coordinating, not a real chat product),
// same reasoning src/appLock.js's own `subscribers` array comment
// gives for not needing anything fancier.
let messages = [];

// How many recent messages a newly (re)connecting client gets caught
// up on -- see index.js's GET /chat/stream, which sends this whole
// list once on every new connection (including a reconnect after a
// dropped SSE connection), then only brand-new messages after that.
// Picked as "a small number," per the feature's own "whichever is
// easier" instruction -- a plain message-count cap is simpler to
// reason about and implement than a time-based expiry, and still
// keeps this from growing forever.
const MAX_MESSAGES = 100;

// A generous sanity cap, not a real anti-abuse measure -- this app's
// users are assumed well-behaved (see the design discussion this
// feature came out of), so this only exists to stop one pasted-in
// novel from blowing up the in-memory list or the UI, not to enforce
// any kind of real character limit on normal use.
const MAX_MESSAGE_LENGTH = 2000;

let nextId = 1;

// Every open SSE connection's "push this new message" callback -- same
// shape as src/appLock.js's own `subscribers` array and subscribe()/
// broadcast() pair; see that file's doc comments for the reasoning
// behind the slice()-before-iterating and try/catch-per-subscriber
// patterns reused here unchanged.
const subscribers = [];

function broadcast(message) {
  for (const send of subscribers.slice()) {
    try {
      send(message);
    } catch (err) {
      console.error('[chatStore] Failed to push a chat message to a subscriber:', err);
    }
  }
}

/**
 * Returns up to the last MAX_MESSAGES messages, oldest first -- what
 * index.js's GET /chat/stream sends as the one-time "backlog" payload
 * the instant a client (re)connects, before switching over to pushing
 * only brand-new messages via subscribe() below. A plain array copy,
 * not a live reference -- callers are free to do whatever they like
 * with it without risking this module's own internal state.
 */
function getRecent() {
  return messages.slice();
}

/**
 * Registers `send` to be called with each NEW message as it's posted
 * -- unlike src/appLock.js's subscribe(), this deliberately does NOT
 * also call `send` once immediately with existing state: a grow-
 * ing message log has no single "current snapshot" the way a lock's
 * locked/unlocked status does, so the caller (index.js's GET
 * /chat/stream) is expected to send its own catch-up via getRecent()
 * first, then subscribe() for whatever comes after. Returns an
 * unsubscribe function, same contract as appLock.js's subscribe().
 */
function subscribe(send) {
  subscribers.push(send);
  return function unsubscribe() {
    const i = subscribers.indexOf(send);
    if (i !== -1) subscribers.splice(i, 1);
  };
}

/**
 * Posts one message from `username` (pass `req.authUser || 'unknown'`
 * -- see this file's own top-of-file comment for why an unauthenti-
 * cated caller still gets to participate here, unlike the reservation
 * queue). Trims surrounding whitespace and refuses an empty result
 * (`{ok: false, reason: 'empty'}`) rather than posting a blank
 * message; silently clips anything past MAX_MESSAGE_LENGTH rather
 * than rejecting it outright, since this is a sanity cap, not a rule
 * anyone needs an error message about (see that constant's own doc
 * comment above).
 *
 * Plain text only, always -- nothing here (or anywhere this module's
 * data passes through) ever treats `text` as HTML; see script.js's
 * appendChatMessage(), which renders it via textContent, never
 * innerHTML, for the other half of that same guarantee.
 *
 * On success, appends to `messages` (trimming the oldest entry off
 * the front if this pushes past MAX_MESSAGES), broadcasts the new
 * message to every open SSE connection, and returns
 * `{ok: true, message}`.
 */
function postMessage(username, text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  const clipped = trimmed.length > MAX_MESSAGE_LENGTH ? trimmed.slice(0, MAX_MESSAGE_LENGTH) : trimmed;

  const message = {
    id: nextId++,
    username: username || 'unknown',
    text: clipped,
    at: Date.now(),
  };
  messages.push(message);
  if (messages.length > MAX_MESSAGES) messages.shift();

  broadcast(message);
  return { ok: true, message };
}

module.exports = { getRecent, subscribe, postMessage };
