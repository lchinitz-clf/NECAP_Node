/**
 * Minimal HTTP Basic Auth gate for the whole app.
 *
 * Deliberately the lightest-weight option that still gives real
 * username/password access control: no login page, no session store,
 * no cookies, no new dependency. The browser itself supplies the
 * credential prompt (that native gray dialog) the moment it gets a 401
 * with a `WWW-Authenticate: Basic` header back, and then silently
 * resends the same `Authorization: Basic <base64(user:pass)>` header
 * on every later request for the rest of that browser session — so in
 * practice this feels like "log in once per browser launch," with no
 * code here needed to make that happen.
 *
 * Credentials are read from the environment, never hardcoded here, so
 * a real password is never sitting in a file that might get copied,
 * emailed, or reviewed by someone else. Two ways to set them, checked
 * in this order:
 *   - AUTH_USERS="alice:secret1,bob:secret2" - one or more
 *     username:password pairs, comma-separated. Use this for more than
 *     one named login.
 *   - AUTH_USER / AUTH_PASSWORD - a single username/password pair;
 *     simpler to set when only one shared login is needed. Ignored if
 *     AUTH_USERS is also set.
 * If NEITHER is set, the server intentionally runs with NO access
 * control at all (every request passes straight through) rather than
 * refusing to start or falling back to some hardcoded default — a
 * built-in default credential would itself be a real vulnerability if
 * anyone forgot to override it before exposing the app, so "unprotected
 * unless you deliberately configure it" is the safer failure mode. This
 * also means local, everyday testing keeps working with zero config,
 * exactly as it did before this file existed. A clear, one-time warning
 * is printed to the server console in that case specifically so
 * "forgot to set the env vars before launching this on AWS" doesn't
 * fail silently.
 *
 * Honest limitations, worth remembering before relying on this beyond
 * a trusted network:
 *   - Basic Auth only base64-*encodes* the credential, it does not
 *     encrypt it — base64 is trivially reversible. Over plain HTTP (as
 *     this app runs today), anyone who can observe the network traffic
 *     between a browser and this server can recover the password. This
 *     is fine on localhost or a genuinely trusted LAN; it stops being
 *     fine the moment this server is reachable from a network you don't
 *     trust. Pairing this with HTTPS closes that gap (the credential is
 *     then protected by TLS the same way the rest of the traffic is);
 *     see the "Access control" section in README.md for that
 *     discussion.
 *   - There's no real "log out" — the browser holds onto the entered
 *     credential until it's fully closed (or its saved site password is
 *     cleared), not just until a tab closes.
 *   - This gates the WHOLE app uniformly (every route, including
 *     static files and /health) — there's no per-route or per-user
 *     permission model here, just "known credential or not."
 */

const crypto = require('crypto');

/**
 * Parses AUTH_USERS (preferred, supports multiple logins) or
 * AUTH_USER/AUTH_PASSWORD (a single login) from the environment into a
 * `username -> password` Map. Read once at module load — like the rest
 * of this app's config (OLLAMA_BASE_URL, PORT), these aren't expected
 * to change while the server is running.
 * @returns {Map<string, string>}
 */
function parseConfiguredUsers() {
  const users = new Map();

  if (process.env.AUTH_USERS) {
    for (const rawPair of process.env.AUTH_USERS.split(',')) {
      const pair = rawPair.trim();
      if (!pair) continue;
      const sep = pair.indexOf(':');
      if (sep === -1) {
        console.warn(`[auth] Ignoring malformed AUTH_USERS entry (expected "username:password"): "${pair}"`);
        continue;
      }
      const username = pair.slice(0, sep).trim();
      const password = pair.slice(sep + 1);
      if (!username) continue;
      users.set(username, password);
    }
  } else if (process.env.AUTH_USER && process.env.AUTH_PASSWORD) {
    users.set(process.env.AUTH_USER, process.env.AUTH_PASSWORD);
  }

  return users;
}

const configuredUsers = parseConfiguredUsers();

if (configuredUsers.size === 0) {
  console.warn(
    '[auth] No AUTH_USER/AUTH_PASSWORD or AUTH_USERS set in the environment - ' +
    'this server is running with NO access control. Set one of those before ' +
    'launching this anywhere reachable beyond your own trusted network.'
  );
} else {
  console.log(`[auth] Basic Auth enabled for ${configuredUsers.size} account(s).`);
}

/**
 * Valid role values for AUTH_ROLES, and what each one means — see this
 * module's own doc comment above for the "WHOLE app uniformly, no
 * per-route model" caveat: that caveat still applies here. Nothing
 * below ever blocks a request. Roles are resolved once, server-side
 * (resolveRole() below, surfaced to the browser only via GET /auth/me
 * in index.js), specifically so the one username->role table lives in
 * exactly one place rather than being duplicated into client-side
 * JavaScript; what each role actually hides in the UI is entirely the
 * client's own decision (see script.js's applyRolePermissions()) and
 * is trivially bypassable by anyone willing to open devtools. That's a
 * deliberate, accepted tradeoff for now, not an oversight — see the
 * README's "Access control" section.
 *
 *   - 'admin'     - full access, same as the app behaves today with no
 *                   roles configured at all.
 *   - 'readonly'  - can see everything (documents, chunk viewer, rubric
 *                   topics/attributes, logs, CSV/HTML export), but every
 *                   control that changes stored data is hidden: import,
 *                   rebuild/delete-area, remove-document, and the whole
 *                   rubric add/edit/import-xlsx UI.
 *   - 'queryonly' - only the Query and Response tab is visible; every
 *                   other tab (Documents, Rubric, Logs) is hidden.
 */
const VALID_ROLES = new Set(['admin', 'readonly', 'queryonly']);

/**
 * Parses AUTH_ROLES="alice:admin,bob:readonly,carol:queryonly" into a
 * `username -> role` Map, same comma-separated-pairs convention as
 * AUTH_USERS above (split each pair on the FIRST colon, so this would
 * still work even if a role name ever needed one — it doesn't today,
 * but there's no reason to paint this into a corner the same way a
 * password:with:colons edge case would). An entry with an unrecognized
 * role, or no colon at all, is logged and skipped — same "warn and
 * ignore the one bad entry rather than failing the whole table" posture
 * parseConfiguredUsers() takes above — so a typo in one entry doesn't
 * quietly lock out (or quietly over-grant) every OTHER configured user.
 * @returns {Map<string, string>}
 */
function parseConfiguredRoles() {
  const roles = new Map();
  if (!process.env.AUTH_ROLES) return roles;

  for (const rawPair of process.env.AUTH_ROLES.split(',')) {
    const pair = rawPair.trim();
    if (!pair) continue;
    const sep = pair.indexOf(':');
    if (sep === -1) {
      console.warn(`[auth] Ignoring malformed AUTH_ROLES entry (expected "username:role"): "${pair}"`);
      continue;
    }
    const username = pair.slice(0, sep).trim();
    const role = pair.slice(sep + 1).trim();
    if (!username) continue;
    if (!VALID_ROLES.has(role)) {
      console.warn(`[auth] Ignoring AUTH_ROLES entry for "${username}": unrecognized role "${role}" (expected admin, readonly, or queryonly).`);
      continue;
    }
    roles.set(username, role);
  }

  return roles;
}

const configuredRoles = parseConfiguredRoles();

/**
 * Resolves the role for the currently authenticated request (or lack
 * thereof) into exactly one of VALID_ROLES. Three cases, in order:
 *
 *   1. No Basic Auth configured at all (configuredUsers.size === 0, so
 *      basicAuth() above is a no-op and req.authUser is never set) ->
 *      'admin'. Running unconfigured already means unrestricted access
 *      to every route today; a brand-new AUTH_ROLES feature shouldn't
 *      retroactively lock that down for anyone who hasn't opted in.
 *   2. Authenticated as a username with no entry in AUTH_ROLES (or
 *      AUTH_ROLES unset/empty while AUTH_USERS/AUTH_USER+AUTH_PASSWORD
 *      IS set) -> 'queryonly', the most restrictive role. A missing
 *      entry must never silently mean full access — that would make
 *      forgetting to list someone in AUTH_ROLES a privilege-escalation
 *      bug instead of a safe default.
 *   3. Authenticated as a username with a valid entry in AUTH_ROLES ->
 *      that role.
 * @param {string | undefined} authUser - req.authUser, as set by
 *   basicAuth() above.
 * @returns {'admin' | 'readonly' | 'queryonly'}
 */
function resolveRole(authUser) {
  if (configuredUsers.size === 0) return 'admin';
  if (!authUser) return 'queryonly'; // shouldn't happen past basicAuth(), but never default to admin
  return configuredRoles.get(authUser) || 'queryonly';
}

/**
 * Constant-time comparison of two strings, so a wrong password takes
 * the same time to reject regardless of how many leading characters
 * happened to match — closes a very small, but real, timing
 * side-channel that a plain `===` comparison leaves open.
 * crypto.timingSafeEqual() itself requires equal-length buffers, so a
 * length mismatch is handled by comparing against a same-length dummy
 * first (still constant-time relative to the actual secret) rather
 * than short-circuiting immediately on `.length` — a naive early
 * return there would itself leak the correct password's length.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendAuthRequired(res) {
  // The realm string is just a label the browser may show alongside
  // its credential prompt - not a secret, not read by this app itself.
  res.set('WWW-Authenticate', 'Basic realm="local-rag", charset="UTF-8"');
  res.status(401).send('Authentication required.');
}

const appLock = require('./appLock');

// Optional absolute session timeout. Unset (the default) disables
// this entirely -- same "unconfigured = permissive" convention as
// AUTH_USER/AUTH_USERS above. Deliberately ABSOLUTE (time since the
// session last renewed), not idle/sliding -- this app's own two
// always-open SSE connections (lock-status, chat) make a true idle
// timeout unworkable: the server can't tell that traffic apart from
// genuine activity, so it would almost never actually fire.
const AUTH_TIMEOUT_MINUTES = (() => {
  const raw = process.env.AUTH_TIMEOUT_MINUTES;
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.warn(`[basicAuth] Ignoring invalid AUTH_TIMEOUT_MINUTES="${raw}" (must be a positive number) — session timeout is disabled.`);
    return null;
  }
  return n;
})();
const AUTH_TIMEOUT_MS = AUTH_TIMEOUT_MINUTES !== null ? AUTH_TIMEOUT_MINUTES * 60 * 1000 : null;

// Per-username "this session cycle started at" timestamp. In-memory
// only (same convention as src/appLock.js) -- a restart resetting
// everyone's clock is correct, not a gap. Reset ONLY by a successful
// POST /auth/renew hit (see the exemption inside basicAuth() below,
// and renewSession() at the bottom of this file) -- never by an
// ordinary accepted request to any other route. That's deliberate:
// Basic Auth resends byte-identical credentials whether a human just
// retyped them or the browser/an SSE reconnect silently resent what
// it already had cached, so an ordinary request can never be trusted
// as proof a fresh login actually happened. Only a hit on the one
// dedicated route can be.
const sessionStartedAt = new Map();

function isSessionExpired(username) {
  if (AUTH_TIMEOUT_MS === null) return false;
  const startedAt = sessionStartedAt.get(username);
  if (startedAt === undefined) {
    // First time this username has ever been seen (or first time
    // since a restart) -- start its clock now rather than treating
    // "never recorded" as "expired".
    sessionStartedAt.set(username, Date.now());
    return false;
  }
  return Date.now() - startedAt > AUTH_TIMEOUT_MS;
}

// Lets whoever currently holds the whole-app lock (src/appLock.js)
// keep working through an absolute-timeout expiry without being
// interrupted mid-run -- approved design: the timeout is meant to
// catch someone who's stepped away, not someone actively running a
// 20-minute rubric analysis. Once their run ends and the lock
// releases, their very next request is evaluated normally again --
// no special-casing needed for that, it falls out of this check
// simply no longer applying.
function isCurrentLockHolder(username) {
  const status = appLock.getStatus();
  return status.locked && status.user === username;
}

// Called by POST /auth/renew in index.js once basicAuth() has already
// let that request through (see the path exemption below for why
// that route specifically is never itself blocked by an expired
// session -- otherwise there'd be no way back in once expired at
// all).
function renewSession(username) {
  if (username) sessionStartedAt.set(username, Date.now());
}

function getAuthTimeoutMinutes() {
  return AUTH_TIMEOUT_MINUTES;
}

/**
 * Express middleware. Mounted as the very first `app.use()` in
 * index.js - ahead of express.json(), express.static(), and every
 * route - so nothing (static files, /health included) is reachable
 * without a valid credential once one is configured. When no
 * credentials are configured at all (see parseConfiguredUsers() above)
 * this is a no-op that always calls next() immediately.
 *
 * On success, sets `req.authUser` to the authenticated username, so a
 * later feature (e.g. the activity log in src/activityLog.js, which
 * today only has req.ip to say "who") has a real identity available to
 * use without this middleware needing to change again.
 */
function basicAuth(req, res, next) {
  if (configuredUsers.size === 0) return next();

  const header = req.headers.authorization || '';
  const spaceIdx = header.indexOf(' ');
  const scheme = spaceIdx === -1 ? header : header.slice(0, spaceIdx);
  const encoded = spaceIdx === -1 ? '' : header.slice(spaceIdx + 1);

  if (scheme === 'Basic' && encoded) {
    let decoded;
    try {
      decoded = Buffer.from(encoded, 'base64').toString('utf8');
    } catch {
      return sendAuthRequired(res);
    }
    const sep = decoded.indexOf(':');
    if (sep !== -1) {
      const username = decoded.slice(0, sep);
      const password = decoded.slice(sep + 1);
      const expectedPassword = configuredUsers.get(username);
      if (expectedPassword !== undefined && timingSafeStringEqual(password, expectedPassword)) {
        // /auth/renew is deliberately exempt from its own check -- it's
        // the only route whose whole job is clearing an expired
        // session, so it can never itself be blocked by one; a
        // correctly-retyped password has to be able to reach it even
        // when every other route is currently rejecting this username.
        const isRenewRequest = req.method === 'POST' && req.path === '/auth/renew';
        if (!isRenewRequest && isSessionExpired(username) && !isCurrentLockHolder(username)) {
          return sendAuthRequired(res);
        }
        req.authUser = username;
        return next();
      }
    }
  }

  sendAuthRequired(res);
}

module.exports = { basicAuth, resolveRole, VALID_ROLES, renewSession, getAuthTimeoutMinutes };