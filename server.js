// Mafia app server — runs entirely on the host's own laptop, on the local
// network. It does two jobs, and NOTHING else:
//   1. Serves the single-page app (public/index.html) to any phone on the
//      same WiFi that opens the laptop's LAN address.
//   2. Relays a short WebRTC handshake between the host tab and each player
//      tab (offer / answer / ICE candidates) so they can find each other.
// Once that handshake completes, all game data (names, roles, votes, etc.)
// flows directly phone-to-phone over WebRTC — it never touches this server.
// No game state, names, or roles are stored here. The role list itself is
// hardcoded in public/index.html rather than persisted anywhere, so it can
// never be lost to a server restart.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8787;
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROOM_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function lanAddresses() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

function randomRoomCode(len) {
  len = len || 5;
  let code = '';
  for (let i = 0; i < len; i++) {
    code += ROOM_CODE_CHARS[crypto.randomInt(0, ROOM_CODE_CHARS.length)];
  }
  return code;
}

// STUN alone only helps two peers find each other when a direct connection
// is actually possible — it has no fallback when it isn't (iCloud Private
// Relay, cellular carrier NAT, a locked-down guest WiFi, etc.), and that's
// exactly the silent "waiting for host" hang some players hit. A TURN
// server is the fix: it relays traffic when a direct path can't be found.
// TURN credentials are read from environment variables rather than hardcoded
// here so they never end up sitting in public/index.html, visible to
// anyone — see the README-style comment where these are documented for
// exactly what to set on the hosting platform (Render, etc.). Until they're
// set, this silently falls back to the original STUN-only behavior — the
// app still works exactly as before, just without the extra reliability.
// Two ways to configure a TURN server, checked in this order:
//
//   1. Cloudflare Realtime TURN (CF_TURN_KEY_ID + CF_TURN_KEY_API_TOKEN) —
//      a different shape from every other provider: instead of one static
//      long-lived username/password, you get a "TURN key" (an ID + a
//      secret API token) from the Cloudflare dashboard (Realtime -> TURN
//      -> Create TURN key), and THIS SERVER calls Cloudflare's API to mint
//      a fresh, short-lived credential pair on demand (see
//      fetchCloudflareIceServers) — cached here and reused until it's
//      close to expiring, rather than one call per request. Never put
//      CF_TURN_KEY_API_TOKEN anywhere but this server's own env vars — it
//      can mint credentials on its own, unlike the short-lived ones it
//      hands out.
//   2. A static provider (TURN_URL / TURN_USERNAME / TURN_CREDENTIAL) —
//      Metered.ca's Open Relay, Xirsys, a self-hosted coturn, etc. — one
//      long-lived username/password pair issued directly by the provider,
//      used as-is.
//        TURN_URL         one URL, or several comma-separated (e.g. a UDP
//                          one on :80 and a TCP one on :443 — most
//                          providers give you both; listing both gives
//                          WebRTC more chances through a restrictive
//                          network)
//        TURN_USERNAME     from your TURN provider
//        TURN_CREDENTIAL   from your TURN provider
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID;
const CF_TURN_KEY_API_TOKEN = process.env.CF_TURN_KEY_API_TOKEN;
const CF_TURN_TTL_SECONDS = 6 * 60 * 60; // 6h — comfortably longer than one game night; refreshed proactively below anyway
let cfTurnCache = null; // { iceServers, expiresAt } — process-local; fine to lose on a redeploy/restart, just regenerated on the next request

async function fetchCloudflareIceServers() {
  const now = Date.now();
  // Reuse the cached set until it's close to expiring, rather than calling
  // Cloudflare on every single /api/ice-config request (one per page
  // load) — still comfortably fresh well within its own TTL.
  if (cfTurnCache && cfTurnCache.expiresAt - now > 10 * 60 * 1000) {
    return cfTurnCache.iceServers;
  }
  const res = await fetch(
    'https://rtc.live.cloudflare.com/v1/turn/keys/' + CF_TURN_KEY_ID + '/credentials/generate-ice-servers',
    {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + CF_TURN_KEY_API_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: CF_TURN_TTL_SECONDS })
    }
  );
  if (!res.ok) throw new Error('Cloudflare TURN credential request failed: ' + res.status + ' ' + (await res.text().catch(() => '')));
  const data = await res.json();
  if (!data || !Array.isArray(data.iceServers) || !data.iceServers.length) {
    throw new Error('Cloudflare TURN response had no iceServers');
  }
  cfTurnCache = { iceServers: data.iceServers, expiresAt: now + CF_TURN_TTL_SECONDS * 1000 };
  return data.iceServers;
}

async function buildIceServers() {
  if (CF_TURN_KEY_ID && CF_TURN_KEY_API_TOKEN && typeof fetch === 'function') {
    try {
      return await fetchCloudflareIceServers();
    } catch (e) {
      console.error('[turn] Cloudflare credential fetch failed, falling back:', e.message);
      // fall through to the static-provider / STUN-only path below
    }
  }
  const servers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  const turnUrl = process.env.TURN_URL;
  const turnUsername = process.env.TURN_USERNAME;
  const turnCredential = process.env.TURN_CREDENTIAL;
  if (turnUrl && turnUsername && turnCredential) {
    const urls = turnUrl.split(',').map(u => u.trim()).filter(Boolean);
    if (urls.length) servers.push({ urls, username: turnUsername, credential: turnCredential });
  }
  return servers;
}

// Derives turnConfigured from the ACTUAL result rather than just checking
// which env vars are present — correctly flips to false if e.g. the
// Cloudflare API call above failed and buildIceServers had to fall back to
// STUN-only despite CF_TURN_KEY_ID/TOKEN being set. See index.html's
// setup-screen warning, the thing this actually drives.
function iceServersIncludeTurn(iceServers) {
  return iceServers.some(s => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some(u => typeof u === 'string' && /^turns?:/i.test(u));
  });
}

/* ---------------- Account signup / email verification ----------------
   Originally a gate on the HOST's own 'create-room' request only — see
   verifySession's own call site below, still the only place any of this is
   actually ENFORCED. Entirely optional: if SESSION_SECRET isn't set, the
   whole feature is inert and 'create-room' behaves exactly as it always has
   (this matters for local dev and for the committed test suite, which
   creates lobbies constantly and must never start requiring a verified
   email out of nowhere).
     PLAYERS now use these same four routes too, but purely as a
     convenience, never a gate: index.html's player-join screen offers
     "join as Guest" (type a name, same as always, no account involved) or
     sign in/up to have a saved display name pulled back out of the account
     instead of typing it — see that file's refreshPlayerNameAccountUI.
     That's why signSession/verifySession below carry a `name` alongside
     the email (added for this): the client reads its own token's name
     back out locally (no server round trip) to pre-fill that field.
     Four routes: /api/signup creates a brand-new account (email +
     password) and rejects an email that's already verified (409
     'already_registered' — use /api/signin for that one instead);
     /api/signin checks a password against an existing verified account
     and, if it matches, hands back a session immediately — no email
     round-trip at all, since the password itself is the proof; POST
     /api/forgot-password emails a reset link to an already-verified email
     (always responding ok whether or not that email actually has an
     account, so this can't be used to probe who's registered); GET+POST
     /api/reset-password (GET validates the link and redirects into the
     app, POST actually changes the password — see their own comments
     below) consumes that link and sets a new password hash. Only
     signup/forgot-password ever need an email link/auto-verify step.
     DATABASE_URL      a Postgres connection string (e.g. from Neon) — only
                        used to persist signups across restarts/deploys;
                        the 'signups' table itself is created automatically
                        on startup if it doesn't exist yet.
     SENDGRID_API_KEY    from sendgrid.com — sends the actual verification
                        email via SendGrid's v3 Mail Send API. UNSET (the
                        current state, until a verified sender exists) means
                        there's no way to actually deliver a link at all, so
                        /api/signup auto-verifies on the spot instead of
                        requiring a click — the email+password are still
                        collected and stored, just not proven deliverable
                        yet. The moment this env var is set, every NEW
                        signup switches to the full click-required flow
                        with zero other code changes.
     SENDGRID_FROM_EMAIL the sender address — must be verified in
                        SendGrid's dashboard under Settings > Sender
                        Authentication > Single Sender Verification. Does
                        NOT require owning/DNS-verifying a whole domain —
                        just click the confirmation link SendGrid emails to
                        this one address — EXCEPT this cannot be a free
                        consumer domain (gmail.com, yahoo.com, outlook.com,
                        etc.): Google/Yahoo/Microsoft's own DMARC policies
                        block any other service from sending "as" those
                        domains at all, so SendGrid refuses even single-
                        sender verification for them. A domain you
                        personally control is the only way around this.
     SESSION_SECRET     signs the short-lived proof-of-verification token
                        handed back to the browser after a signup (either
                        immediately, if auto-verified, or after clicking
                        the emailed link — see signSession/verifySession)
                        — set this to any long random string. Turns the
                        gate on. */
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_SECRET = process.env.SESSION_SECRET;
const SESSION_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000; // a verified host stays verified on this browser for a year before needing a fresh link
const SIGNUP_TOKEN_TTL_MS = 30 * 60 * 1000; // the emailed verification link itself is only good for 30 minutes

let dbPool = null;
if (DATABASE_URL) {
  const { Pool } = require('pg');
  dbPool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
  dbPool.query(
    `CREATE TABLE IF NOT EXISTS signups (
       id SERIAL PRIMARY KEY,
       email TEXT NOT NULL,
       token TEXT UNIQUE NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
       expires_at TIMESTAMPTZ NOT NULL,
       verified_at TIMESTAMPTZ
     )`
  // password_hash/reset_token/reset_expires_at were all added after this
  // table already existed on deployed databases — ADD COLUMN IF NOT
  // EXISTS instead of folding them into the CREATE above, since that only
  // runs for a table that doesn't exist yet. reset_token is UNIQUE for the
  // same reason the original verification 'token' column is: Postgres
  // allows any number of NULL rows under a UNIQUE constraint, so this
  // costs nothing for the (vast majority of) rows that were never asked
  // to reset a password.
  ).then(() => dbPool.query('ALTER TABLE signups ADD COLUMN IF NOT EXISTS password_hash TEXT'))
   .then(() => dbPool.query('ALTER TABLE signups ADD COLUMN IF NOT EXISTS reset_token TEXT UNIQUE'))
   .then(() => dbPool.query('ALTER TABLE signups ADD COLUMN IF NOT EXISTS reset_expires_at TIMESTAMPTZ'))
   // Added once accounts became usable by PLAYERS too (not just hosts) —
   // the whole point there is pulling a saved display name back out of the
   // account instead of typing it every game (see index.html's
   // refreshPlayerNameAccountUI). Existing rows from before this column
   // existed just get NULL, which the client already treats the same as
   // "no account" / falls back to asking for a name.
   .then(() => dbPool.query('ALTER TABLE signups ADD COLUMN IF NOT EXISTS name TEXT'))
   // Added for the account-settings screen (index.html's screen-account-
   // settings) — changing the NAME updates the `name` column directly
   // (instant, no verification needed), but changing the EMAIL goes
   // through these three pending_* columns first, mirroring signup's own
   // verify-before-it-counts flow: /api/change-email stashes the new
   // address + a one-time token here without touching `email` yet, and
   // only GET /api/confirm-email-change (the emailed link) actually
   // applies it. pending_email_token is UNIQUE for the same reason the
   // original `token`/`reset_token` columns are.
   .then(() => dbPool.query('ALTER TABLE signups ADD COLUMN IF NOT EXISTS pending_email TEXT'))
   .then(() => dbPool.query('ALTER TABLE signups ADD COLUMN IF NOT EXISTS pending_email_token TEXT UNIQUE'))
   .then(() => dbPool.query('ALTER TABLE signups ADD COLUMN IF NOT EXISTS pending_email_expires_at TIMESTAMPTZ'))
   .catch(e => console.error('[signup] failed to set up the signups table:', e.message));

  // One row per (account, finished game) — see "Player scores" comment
  // below for the full design. Deliberately stores every RAW component
  // (team/won/survived/role_points/targeting_*) rather than a single
  // running aggregate, so the scoring formula (computeScoreFromRows) can
  // change later and be re-run over existing history instead of losing it.
  dbPool.query(
    `CREATE TABLE IF NOT EXISTS game_scores (
       id SERIAL PRIMARY KEY,
       email TEXT NOT NULL,
       team TEXT NOT NULL,
       won BOOLEAN NOT NULL,
       survived BOOLEAN NOT NULL,
       role_points INTEGER NOT NULL,
       targeting_correct INTEGER,
       targeting_total INTEGER,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`
  ).then(() => dbPool.query('CREATE INDEX IF NOT EXISTS game_scores_email_idx ON game_scores (email)'))
   .catch(e => console.error('[game-scores] failed to set up the game_scores table:', e.message));
}

// scrypt-based password hashing (Node's own crypto, no extra dependency) —
// stores 'saltHex:derivedKeyHex'; see hashPassword/verifyPasswordHash below.
const SCRYPT_KEYLEN = 64;
function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(salt.toString('hex') + ':' + derivedKey.toString('hex'));
    });
  });
}
// Constant-time compare once both sides are the same length — never throws,
// just resolves false for anything malformed (no stored hash, wrong shape).
function verifyPasswordHash(password, stored) {
  return new Promise((resolve) => {
    const parts = typeof stored === 'string' ? stored.split(':') : null;
    if (!parts || parts.length !== 2) { resolve(false); return; }
    let keyBuf;
    try { keyBuf = Buffer.from(parts[1], 'hex'); } catch (e) { resolve(false); return; }
    crypto.scrypt(password, Buffer.from(parts[0], 'hex'), keyBuf.length, (err, derivedKey) => {
      resolve(!err && crypto.timingSafeEqual(keyBuf, derivedKey));
    });
  });
}

// `name` rides along in the payload itself (not just looked up from the DB
// each time) so the CLIENT can read its own account's display name back out
// of a token it already holds — by base64url-decoding the payload half only,
// no secret needed — without a round trip. That's a read, not a verify: the
// signature below is what actually proves the token wasn't tampered with,
// and is only ever checked server-side.
function signSession(email, name) {
  const payload = Buffer.from(JSON.stringify({ email, name: name || '', iat: Date.now() })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
// Returns { email, name } if the token is a genuine, still-fresh one this
// server minted (see signSession) — null for anything else (missing,
// malformed, tampered, or simply too old). No DB round-trip needed: the
// signature alone proves it was only ever issued right after a real
// /verify click, same spirit as hostToken/accessCode elsewhere in this file.
function verifySession(token) {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot === -1) return null;
  const payload = token.slice(0, dot), sig = token.slice(dot + 1);
  let expected;
  try { expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url'); }
  catch (e) { return null; }
  const sigBuf = Buffer.from(sig), expectedBuf = Buffer.from(expected);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!data || typeof data.email !== 'string' || typeof data.iat !== 'number') return null;
  if (Date.now() - data.iat > SESSION_MAX_AGE_MS) return null;
  return { email: data.email, name: typeof data.name === 'string' ? data.name : '' };
}

// Shared SendGrid v3 Mail Send call (https://api.sendgrid.com/v3/mail/send,
// 202 on success, no body) used by both the signup-verification email and
// the password-reset email below — same not-configured dev fallback
// (print the link to the server console instead of sending) either way.
// 'from' must be the one address verified via Single Sender Verification
// (see SENDGRID_FROM_EMAIL's own comment above) — SendGrid rejects
// anything else with a 403.
async function sendLinkEmail(logTag, email, subject, html) {
  if (!process.env.SENDGRID_API_KEY) {
    console.log('[' + logTag + '] SENDGRID_API_KEY not set — link for ' + email + ':\n  ' + html);
    return;
  }
  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + process.env.SENDGRID_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      personalizations: [{ to: [{ email }] }],
      from: { email: process.env.SENDGRID_FROM_EMAIL },
      subject,
      content: [{ type: 'text/html', value: html }]
    })
  });
  if (!res.ok) throw new Error('SendGrid API error ' + res.status + ': ' + (await res.text().catch(() => '')));
}
async function sendVerificationEmail(email, link) {
  await sendLinkEmail('signup', email, 'Verify your email to host a Mafia game',
    '<p>Click the link below to verify your email and start hosting:</p>'
    + '<p><a href="' + link + '">' + link + '</a></p>'
    + '<p>This link expires in 30 minutes.</p>');
}
async function sendPasswordResetEmail(email, link) {
  await sendLinkEmail('forgot-password', email, 'Reset your Mafia game password',
    '<p>Click the link below to set a new password:</p>'
    + '<p><a href="' + link + '">' + link + '</a></p>'
    + "<p>This link expires in 30 minutes. If you didn't request this, you can safely ignore this email.</p>");
}
async function sendEmailChangeConfirmation(email, link) {
  await sendLinkEmail('change-email', email, 'Confirm your new email for your Mafia account',
    '<p>Click the link below to confirm this is your new email address:</p>'
    + '<p><a href="' + link + '">' + link + '</a></p>'
    + "<p>This link expires in 30 minutes. If you didn't request this, you can safely ignore this email.</p>");
}

const MIN_PASSWORD_LENGTH = 8; // mirrored client-side in index.html's own check

/* ---------------- Player scores ----------------
   A persistent, cross-game reputation score for signed-in accounts (host
   and player alike), shown to other players as a small badge so they can
   "gauge" someone they haven't played with before — see POST
   /api/report-game-result / GET /api/player-scores below.

   Trust model: index.html's own host device is the ONLY thing that ever
   reports a finished game's results here (same "host is authoritative"
   trust level the rest of this app already runs on for roles/votes/etc.,
   now extended one step further to the server) — there is no per-player
   session proof on report-game-result, since the host is reporting on
   behalf of OTHER accounts it has no session token for. A dishonest host
   could inflate/deflate someone's score; that's an accepted trade-off for
   a casual friends-group app, not a competitive ranked ladder.

   Every RAW per-game component is stored (game_scores table, one row per
   account per finished game) rather than a single running number, so the
   formula below can change later and be re-run over real history instead
   of starting over. The one exception is targeting accuracy: Target Notes
   themselves NEVER leave a player's own device (same "no game data touches
   the server" rule everything else here follows) — only the already-
   reduced correct/total tally for THAT game is ever sent up, computed
   client-side by each player's own device from its own private notes (see
   index.html's buildTargetingAccuracyReport). */
const SCORE_BASELINE = 50; // 0-100 scale; a brand-new account starts exactly here
const SCORE_SHRINKAGE_M = 10; // Bayesian-shrinkage constant — see computeScoreFromRows
// Rough a-priori win rate per team in a typical game here, used only to
// decide how much a single game's result should move the rating (beating
// the odds moves it more than an easy, expected win) — a flat starting
// point, deliberately not dynamically computed from real data yet; revisit
// once there's enough game_scores history to make that worthwhile.
const SCORE_EXPECTED_WIN_RATE = { villager: 0.45, mafia: 0.55, independent: 0.5 };
// Badge tiers a displayed 0-100 score maps onto. Computed only here, never
// duplicated client-side — the host just relays whatever {name, icon} this
// produces straight through to the room (see index.html's
// App.fetchAndBroadcastScores), so there's only ever one copy of this
// table to keep in sync with the design that was approved for it.
const BADGE_TIERS = [
  { max: 20, name: 'Rookie', icon: '🧢' },
  { max: 40, name: 'Associate', icon: '🃏' },
  { max: 60, name: 'Soldier', icon: '🔫' },
  { max: 80, name: 'Capo', icon: '🎩' },
  { max: 100, name: 'Don', icon: '👑' }
];
function badgeForScore(score) {
  for (const tier of BADGE_TIERS) { if (score <= tier.max) return tier; }
  return BADGE_TIERS[BADGE_TIERS.length - 1];
}
// rows: ordered oldest-first, each { team, won, survived, role_points,
// targeting_correct, targeting_total }. Elo-style sequential rating update
// (bigger K for the first 10 games, so a new account calibrates fast, then
// settles into slower movement) followed by Bayesian shrinkage toward
// SCORE_BASELINE by games-played — see the design discussion this was
// approved from: a thin record can never produce an extreme displayed
// score, no matter how good or bad those few games were.
function computeScoreFromRows(rows) {
  let rating = SCORE_BASELINE;
  rows.forEach((row, i) => {
    const k = i < 10 ? 8 : 3;
    let perf = 0, weight = 0;
    perf += (row.won ? 100 : 0) * 0.5; weight += 0.5;
    perf += Math.max(0, Math.min(100, row.role_points)) * 0.3; weight += 0.3;
    if (row.targeting_total != null && row.targeting_total > 0) {
      perf += (row.targeting_correct / row.targeting_total * 100) * 0.1; weight += 0.1;
    }
    perf += (row.survived ? 100 : 0) * 0.1; weight += 0.1;
    perf = perf / weight; // redistributes targeting's weight when it's missing that game
    const expected = (SCORE_EXPECTED_WIN_RATE[row.team] || 0.5) * 100;
    rating = Math.max(0, Math.min(100, rating + k * (perf - expected) / 100));
  });
  const n = rows.length;
  const displayed = n === 0 ? SCORE_BASELINE : (n / (n + SCORE_SHRINKAGE_M)) * rating + (SCORE_SHRINKAGE_M / (n + SCORE_SHRINKAGE_M)) * SCORE_BASELINE;
  const rounded = Math.round(displayed);
  return { score: rounded, gamesPlayed: n, badge: badgeForScore(rounded) };
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendVerifyResultPage(res, message) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<body style="font-family:system-ui,sans-serif; text-align:center; padding:60px 24px; background:#0A0D13; color:#EDEFF4;">'
    + '<p>' + message + '</p><p><a href="/" style="color:#D4A857;">Return to the app</a></p></body>'
  );
}

/* ---------------- Static file server ---------------- */
const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api/lan-ips') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ips: lanAddresses(), port: PORT }));
    return;
  }

  if (url.pathname === '/api/ice-config') {
    // turnConfigured lets the client warn the host in-app (see
    // index.html's setup screen) instead of this being a silent fallback
    // only visible by reading this file's own comments — real players on
    // restrictive networks/cellular otherwise fail to connect with no
    // obvious cause.
    const iceServers = await buildIceServers();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // signupRequired tells index.html whether the host-signup gate (see
    // the "Host signup / email verification" section above) is actually
    // turned on server-side, the same "ask the server, don't assume"
    // pattern turnConfigured already uses for TURN.
    res.end(JSON.stringify({ iceServers, turnConfigured: iceServersIncludeTurn(iceServers), signupRequired: !!SESSION_SECRET }));
    return;
  }

  if (url.pathname === '/api/signup' && req.method === 'POST') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Signup is not configured on this server yet.' })); return; }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Bad request' })); return; }
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    // Required for every NEW account now that players use the same signup
    // (see index.html's screen-host-signup, shared by both roles) — the
    // whole point there is pulling this back out at /api/signin time
    // instead of typing a name every game. A pre-existing host-only
    // account from before this column existed just has name = NULL;
    // that's fine, verifySession's own name field simply comes back empty
    // for it and the client falls back to asking for a name as it always did.
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Enter a valid email address.' })); return;
    }
    if (!name || name.length > 40) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Enter your name.' })); return;
    }
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Password must be at least 8 characters.' })); return;
    }
    try {
      // New account only — an email that already has a verified account
      // must use /api/signin instead (with its password), not quietly
      // mint a second record that'd make "which password is current?"
      // ambiguous.
      const existing = await dbPool.query('SELECT 1 FROM signups WHERE email = $1 AND verified_at IS NOT NULL LIMIT 1', [email]);
      if (existing.rows.length) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'already_registered' }));
        return;
      }
      const passwordHash = await hashPassword(password);
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + SIGNUP_TOKEN_TTL_MS);
      // Real click-through verification only happens once an actual email
      // sender is configured (SENDGRID_API_KEY) — without one, there's no
      // way to deliver the link at all, so this auto-verifies immediately
      // instead: the email+password are still collected and stored, just
      // not proven deliverable yet.
      const autoVerify = !process.env.SENDGRID_API_KEY;
      await dbPool.query(
        'INSERT INTO signups (email, password_hash, name, token, expires_at, verified_at) VALUES ($1, $2, $3, $4, $5, ' + (autoVerify ? 'now()' : 'NULL') + ')',
        [email, passwordHash, name, token, expiresAt]
      );
      if (autoVerify) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionToken: signSession(email, name) }));
        return;
      }
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const link = proto + '://' + req.headers.host + '/api/verify?token=' + token;
      await sendVerificationEmail(email, link);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      console.error('[signup] /api/signup failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  if (url.pathname === '/api/signin' && req.method === 'POST') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Signup is not configured on this server yet.' })); return; }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Bad request' })); return; }
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !password) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Enter your email and password.' })); return;
    }
    try {
      // Password check against an already-verified account — instant, no
      // email round-trip, since the password itself is the proof. Same
      // generic error either way (no row, or wrong password) so this can't
      // be used to probe which emails have an account.
      const result = await dbPool.query(
        'SELECT password_hash, name FROM signups WHERE email = $1 AND verified_at IS NOT NULL ORDER BY id DESC LIMIT 1',
        [email]
      );
      const row = result.rows[0];
      const valid = row ? await verifyPasswordHash(password, row.password_hash) : false;
      if (!valid) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_credentials' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionToken: signSession(email, row.name) }));
    } catch (e) {
      console.error('[signin] /api/signin failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  if (url.pathname === '/api/verify' && req.method === 'GET') {
    if (!dbPool) { sendVerifyResultPage(res, 'Signup is not configured on this server yet.'); return; }
    const token = url.searchParams.get('token') || '';
    try {
      const result = await dbPool.query('SELECT email, name, expires_at FROM signups WHERE token = $1', [token]);
      if (!result.rows.length) { sendVerifyResultPage(res, 'This verification link is invalid.'); return; }
      const row = result.rows[0];
      if (new Date(row.expires_at).getTime() < Date.now()) { sendVerifyResultPage(res, 'This verification link has expired — please request a new one.'); return; }
      await dbPool.query('UPDATE signups SET verified_at = now() WHERE token = $1', [token]);
      const sessionToken = signSession(row.email, row.name);
      res.writeHead(302, { Location: '/?session=' + encodeURIComponent(sessionToken) });
      res.end();
    } catch (e) {
      console.error('[signup] /api/verify failed:', e.message);
      sendVerifyResultPage(res, 'Something went wrong — please try again.');
    }
    return;
  }

  if (url.pathname === '/api/forgot-password' && req.method === 'POST') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Signup is not configured on this server yet.' })); return; }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Bad request' })); return; }
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Enter a valid email address.' })); return;
    }
    try {
      // Always responds 200 {ok:true} below, whether or not this email
      // actually has a verified account — only the EXISTENCE check decides
      // whether an email actually goes out, never the HTTP response, so
      // this route can't be used to probe which emails are registered.
      const existing = await dbPool.query('SELECT id FROM signups WHERE email = $1 AND verified_at IS NOT NULL ORDER BY id DESC LIMIT 1', [email]);
      if (existing.rows.length) {
        const resetToken = crypto.randomBytes(32).toString('hex');
        const resetExpiresAt = new Date(Date.now() + SIGNUP_TOKEN_TTL_MS);
        await dbPool.query('UPDATE signups SET reset_token = $1, reset_expires_at = $2 WHERE id = $3', [resetToken, resetExpiresAt, existing.rows[0].id]);
        const proto = req.headers['x-forwarded-proto'] || 'http';
        const link = proto + '://' + req.headers.host + '/api/reset-password?token=' + resetToken;
        await sendPasswordResetEmail(email, link);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      console.error('[forgot-password] /api/forgot-password failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  // GET: the emailed reset link itself — only VALIDATES the token (never
  // mutates anything), then redirects into the app with the same raw
  // token so the actual password change happens over POST below. Keeping
  // this GET side-effect-free matters because email clients/security
  // scanners sometimes prefetch links automatically — unlike /api/verify
  // above (which intentionally consumes its token on GET, a pre-existing
  // and accepted trade-off there), a prefetch of THIS link must not be
  // able to burn a one-time reset token before the real user ever sees it.
  if (url.pathname === '/api/reset-password' && req.method === 'GET') {
    if (!dbPool) { sendVerifyResultPage(res, 'Signup is not configured on this server yet.'); return; }
    const token = url.searchParams.get('token') || '';
    try {
      const result = await dbPool.query('SELECT reset_expires_at FROM signups WHERE reset_token = $1', [token]);
      if (!result.rows.length) { sendVerifyResultPage(res, 'This reset link is invalid.'); return; }
      if (new Date(result.rows[0].reset_expires_at).getTime() < Date.now()) { sendVerifyResultPage(res, 'This reset link has expired — please request a new one.'); return; }
      res.writeHead(302, { Location: '/?resetToken=' + encodeURIComponent(token) });
      res.end();
    } catch (e) {
      console.error('[forgot-password] /api/reset-password (GET) failed:', e.message);
      sendVerifyResultPage(res, 'Something went wrong — please try again.');
    }
    return;
  }

  // POST: the actual password change — re-validates the token (it could
  // have expired, or already been used, between the GET above and this
  // submit) and, on success, consumes it (clears reset_token/
  // reset_expires_at) so it can't be replayed.
  if (url.pathname === '/api/reset-password' && req.method === 'POST') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Signup is not configured on this server yet.' })); return; }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Bad request' })); return; }
    const token = typeof body.token === 'string' ? body.token : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!token || password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Password must be at least 8 characters.' })); return;
    }
    try {
      const result = await dbPool.query('SELECT id, email, name, reset_expires_at FROM signups WHERE reset_token = $1', [token]);
      const row = result.rows[0];
      if (!row || new Date(row.reset_expires_at).getTime() < Date.now()) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_or_expired' }));
        return;
      }
      const passwordHash = await hashPassword(password);
      await dbPool.query('UPDATE signups SET password_hash = $1, reset_token = NULL, reset_expires_at = NULL WHERE id = $2', [passwordHash, row.id]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionToken: signSession(row.email, row.name) }));
    } catch (e) {
      console.error('[forgot-password] /api/reset-password (POST) failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  /* ---------------- Account settings (change name / email / password) ----
     index.html's screen-account-settings, reachable by a signed-in host OR
     player once logged in (see App.viewAccountSettings) — these four
     routes are the only ones that take an EXISTING sessionToken as proof of
     identity rather than minting a fresh one from a password. Changing the
     NAME is instant (no verification needed — it's just a display label,
     same trust level as typing one at signup). Changing the PASSWORD is
     also instant, same trust level again (the live sessionToken IS the
     re-auth — no old-password re-entry required) — see /api/change-password
     below, right after update-name. Changing the EMAIL mirrors signup's own
     verify-before-it-counts flow instead: /api/change-email never touches
     the `email` column directly, only the pending_* ones (see their own
     comment above); GET /api/confirm-email-change (the emailed link) is
     what actually applies it, the same auto-verify-if-no-SendGrid fallback
     as signup either way. The name/email success paths return a FRESH
     sessionToken (their old one's payload is now stale) via the same
     '?session=' boot-time handling signup/signin already use — the client
     just overwrites whatever it was already holding; changing the password
     doesn't need a fresh token at all, since the payload never encoded it. */
  if (url.pathname === '/api/update-name' && req.method === 'POST') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Signup is not configured on this server yet.' })); return; }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Bad request' })); return; }
    const session = verifySession(typeof body.sessionToken === 'string' ? body.sessionToken : '');
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid_session' })); return; }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 40) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Enter your name.' })); return;
    }
    try {
      await dbPool.query('UPDATE signups SET name = $1 WHERE email = $2 AND verified_at IS NOT NULL', [name, session.email]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionToken: signSession(session.email, name) }));
    } catch (e) {
      console.error('[account] /api/update-name failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  // Same "existing sessionToken as proof of identity" trust level as
  // /api/update-name above — no re-entry of the OLD password required,
  // since a live sessionToken already proves this device is already signed
  // in. Doesn't touch the session payload at all (it only ever encoded
  // email/name, never the password), so no fresh sessionToken is needed.
  if (url.pathname === '/api/change-password' && req.method === 'POST') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Signup is not configured on this server yet.' })); return; }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Bad request' })); return; }
    const session = verifySession(typeof body.sessionToken === 'string' ? body.sessionToken : '');
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid_session' })); return; }
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Password must be at least 8 characters.' })); return;
    }
    try {
      const passwordHash = await hashPassword(password);
      await dbPool.query('UPDATE signups SET password_hash = $1 WHERE email = $2 AND verified_at IS NOT NULL', [passwordHash, session.email]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      console.error('[account] /api/change-password failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  if (url.pathname === '/api/change-email' && req.method === 'POST') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Signup is not configured on this server yet.' })); return; }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Bad request' })); return; }
    const session = verifySession(typeof body.sessionToken === 'string' ? body.sessionToken : '');
    if (!session) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid_session' })); return; }
    const newEmail = typeof body.newEmail === 'string' ? body.newEmail.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail) || newEmail.length > 254) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Enter a valid email address.' })); return;
    }
    // Already this account's own email — nothing to do, and nothing to mail.
    if (newEmail === session.email) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionToken: signSession(session.email, session.name) }));
      return;
    }
    try {
      const existing = await dbPool.query('SELECT 1 FROM signups WHERE email = $1 AND verified_at IS NOT NULL LIMIT 1', [newEmail]);
      if (existing.rows.length) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'already_registered' }));
        return;
      }
      // Same no-sender-configured fallback signup itself uses — see
      // SENDGRID_API_KEY's own comment up top.
      const autoVerify = !process.env.SENDGRID_API_KEY;
      if (autoVerify) {
        await dbPool.query('UPDATE signups SET email = $1 WHERE email = $2 AND verified_at IS NOT NULL', [newEmail, session.email]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionToken: signSession(newEmail, session.name) }));
        return;
      }
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + SIGNUP_TOKEN_TTL_MS);
      await dbPool.query(
        'UPDATE signups SET pending_email = $1, pending_email_token = $2, pending_email_expires_at = $3 WHERE email = $4 AND verified_at IS NOT NULL',
        [newEmail, token, expiresAt, session.email]
      );
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const link = proto + '://' + req.headers.host + '/api/confirm-email-change?token=' + token;
      await sendEmailChangeConfirmation(newEmail, link);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pending: true }));
    } catch (e) {
      console.error('[account] /api/change-email failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  // GET: the emailed "confirm your new email" link — unlike GET
  // /api/reset-password (deliberately side-effect-free, since a prefetch
  // must not burn a one-time token), consuming this one on GET is fine,
  // same accepted trade-off /api/verify already makes: a security scanner
  // prefetching it would apply someone's OWN requested email change a
  // little early, not someone else's.
  if (url.pathname === '/api/confirm-email-change' && req.method === 'GET') {
    if (!dbPool) { sendVerifyResultPage(res, 'Signup is not configured on this server yet.'); return; }
    const token = url.searchParams.get('token') || '';
    try {
      const result = await dbPool.query('SELECT id, name, pending_email, pending_email_expires_at FROM signups WHERE pending_email_token = $1', [token]);
      if (!result.rows.length) { sendVerifyResultPage(res, 'This confirmation link is invalid.'); return; }
      const row = result.rows[0];
      if (!row.pending_email || new Date(row.pending_email_expires_at).getTime() < Date.now()) { sendVerifyResultPage(res, 'This confirmation link has expired — please request the change again.'); return; }
      await dbPool.query('UPDATE signups SET email = pending_email, pending_email = NULL, pending_email_token = NULL, pending_email_expires_at = NULL WHERE id = $1', [row.id]);
      const sessionToken = signSession(row.pending_email, row.name);
      res.writeHead(302, { Location: '/?session=' + encodeURIComponent(sessionToken) });
      res.end();
    } catch (e) {
      console.error('[account] /api/confirm-email-change failed:', e.message);
      sendVerifyResultPage(res, 'Something went wrong — please try again.');
    }
    return;
  }

  // The host submits one row per signed-in player once a game genuinely
  // ends with a real winner (see index.html's App.showGameOver) — no
  // per-row session proof (see the "Player scores" header comment above
  // for why that's an accepted trade-off here). A tiny bit of server-side
  // sanity-checking (shape, bounds, a cap on batch size) rather than
  // trusting the body outright, same spirit as every other route here.
  if (url.pathname === '/api/report-game-result' && req.method === 'POST') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Scoring is not configured on this server yet.' })); return; }
    let body;
    try { body = JSON.parse(await readRequestBody(req)); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Bad request' })); return; }
    const results = Array.isArray(body.results) ? body.results.slice(0, 30) : [];
    const rows = [];
    for (const r of results) {
      const email = typeof r.email === 'string' ? r.email.trim().toLowerCase() : '';
      const team = r.team === 'mafia' || r.team === 'independent' ? r.team : 'villager';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) continue;
      const rolePoints = Math.max(0, Math.min(100, Number(r.rolePoints) || 0));
      const targetingTotal = Number.isFinite(r.targetingTotal) && r.targetingTotal > 0 ? Math.min(200, Math.round(r.targetingTotal)) : null;
      const targetingCorrect = targetingTotal ? Math.max(0, Math.min(targetingTotal, Math.round(Number(r.targetingCorrect) || 0))) : null;
      rows.push([email, team, !!r.won, !!r.survived, rolePoints, targetingCorrect, targetingTotal]);
    }
    try {
      for (const row of rows) {
        await dbPool.query(
          'INSERT INTO game_scores (email, team, won, survived, role_points, targeting_correct, targeting_total) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          row
        );
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, stored: rows.length }));
    } catch (e) {
      console.error('[game-scores] /api/report-game-result failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  // The host calls this once per newly-joined signed-in player (it already
  // knows their account email from the join handshake — see index.html's
  // accountEmail plumbing) and broadcasts the result to the room over the
  // existing P2P data channel, same distribution pattern as the alive
  // roster/vote history broadcasts. Capped batch size, same reasoning as
  // report-game-result above.
  if (url.pathname === '/api/player-scores' && req.method === 'GET') {
    if (!dbPool) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Scoring is not configured on this server yet.' })); return; }
    const emails = (url.searchParams.get('emails') || '').split(',')
      .map(e => e.trim().toLowerCase()).filter(e => e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)).slice(0, 30);
    if (!emails.length) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ scores: {} })); return; }
    try {
      const result = await dbPool.query(
        'SELECT email, team, won, survived, role_points, targeting_correct, targeting_total FROM game_scores WHERE email = ANY($1) ORDER BY created_at ASC',
        [emails]
      );
      const byEmail = {};
      emails.forEach(e => { byEmail[e] = []; });
      result.rows.forEach(row => { if (byEmail[row.email]) byEmail[row.email].push(row); });
      const scores = {};
      Object.keys(byEmail).forEach(email => { scores[email] = computeScoreFromRows(byEmail[email]); });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ scores }));
    } catch (e) {
      console.error('[game-scores] /api/player-scores failed:', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Something went wrong — please try again.' }));
    }
    return;
  }

  // Single-page app: every non-file route serves index.html so that
  // links like /?join=ABCDE work.
  let filePath = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }

  // No caching: this app changes often during development, and stale HTML/JS
  // in a player's browser silently breaks the game (they'd be running old
  // code with no way to tell). Freshness matters far more than the marginal
  // performance cost of always revalidating for an app this small.
  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, data2) => {
        if (err2) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(data2);
      });
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

/* ---------------- Signaling relay ---------------- */
// rooms: Map(code -> { host: ws, hostToken, players: Map(playerId -> ws), emptyDeleteTimer })
const rooms = new Map();

// A room used to die 90s after just the HOST's own socket closed —
// regardless of how many players were still sitting there connected — which
// is exactly the reported "host's browser refreshes/disconnects and the
// whole room is gone" bug: the game's entire state lives only in the host's
// own browser tab, so losing the room on nothing more than a host hiccup
// threw away everyone else's progress too, even when they were all still
// right there waiting. A room now survives as long as ANYONE — host or any
// player — is still connected, and only starts counting down once it is
// GENUINELY EMPTY (see isRoomEmpty/armEmptyDeleteTimer below), giving a
// refreshed/reconnecting host (see index.html's host-side snapshot +
// auto-resume) real time to come back without losing anything, and letting
// players who are still around keep their own seats reserved the whole
// time. Mobile browsers (iOS Safari especially) also aggressively suspend a
// backgrounded tab's network activity — screen lock, switching apps for a
// moment, even just showing someone the room code — which drops a socket
// even though the tab itself is still alive; this same generous window
// covers that too, for host and players alike, without needing a separate
// short-lived grace period just for that case anymore.
// 10 minutes by default — long enough that "everyone happens to be
// mid-reconnect at the exact same moment" (a real network outage, not just
// one person's blip) doesn't cost the room, short enough that a genuinely
// abandoned room doesn't linger forever.
const ROOM_EMPTY_GRACE_MS = process.env.ROOM_EMPTY_GRACE_MS_OVERRIDE ? parseInt(process.env.ROOM_EMPTY_GRACE_MS_OVERRIDE, 10) : 10 * 60 * 1000;

// How long a just-superseded host's socket is kept open (instead of closed
// outright) specifically to give it one last chance to hand its own
// Target Notes off to whoever just took over — see 'claim-host-by-code'/
// 'target-notes-handoff' below. Short: this is only ever a few KB over an
// already-open connection, not a real negotiation. Closed immediately,
// before this even elapses, the moment that handoff actually arrives (or
// the old host reports it has nothing to send) — this is just the
// worst-case ceiling for "that message never arrives at all" (network
// hiccup, or the old host genuinely has no Target Notes feature code to
// respond with, e.g. a very old cached tab).
const TARGET_NOTES_HANDOFF_GRACE_MS = process.env.TARGET_NOTES_HANDOFF_GRACE_MS_OVERRIDE ? parseInt(process.env.TARGET_NOTES_HANDOFF_GRACE_MS_OVERRIDE, 10) : 2000;

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function isRoomEmpty(room) {
  const hostConnected = room.host && room.host.readyState === 1;
  if (hostConnected) return false;
  for (const ws of room.players.values()) {
    if (ws && ws.readyState === 1) return false;
  }
  return true;
}

// Called after any disconnect — arms the teardown timer if (and only if)
// NOBODY is left connected right now; a room that still has even one
// live socket (host or player) never starts this countdown at all.
function armEmptyDeleteTimerIfEmpty(code) {
  const room = rooms.get(code);
  if (!room || !isRoomEmpty(room)) return;
  if (room.emptyDeleteTimer) return; // already counting down
  room.emptyDeleteTimer = setTimeout(() => {
    const stillRoom = rooms.get(code);
    // Re-check emptiness rather than trusting the state from when this was
    // armed — someone may well have reconnected in the meantime (that path
    // already clears this timer below, but a defensive re-check costs
    // nothing and protects against any future call site that forgets to).
    if (stillRoom && isRoomEmpty(stillRoom)) rooms.delete(code);
  }, ROOM_EMPTY_GRACE_MS);
}
// Called after any (re)connect — a room that was counting down to deletion
// is no longer empty, so cancel that.
function clearEmptyDeleteTimer(room) {
  if (room.emptyDeleteTimer) { clearTimeout(room.emptyDeleteTimer); room.emptyDeleteTimer = null; }
}

const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

wss.on('connection', (ws) => {
  ws._room = null;
  ws._role = null;   // 'host' | 'player'
  ws._playerId = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }

    // App-level heartbeat (see index.html's connectWS/startWsHeartbeat) —
    // lets a client proactively detect a connection that's gone silently
    // dead (a network handover especially) instead of waiting on the OS/
    // browser to notice and fire a real close event, which can take far
    // longer than ROOM_EMPTY_GRACE_MS below.
    if (msg.type === 'ping') {
      send(ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'create-room') {
      // Gate only kicks in once SESSION_SECRET is actually set (see the
      // "Host signup / email verification" section above) — leaves every
      // existing/local/test-suite flow untouched until that's configured.
      if (SESSION_SECRET && !verifySession(msg.sessionToken)) {
        send(ws, { type: 'signup-required' });
        return;
      }
      let code;
      do { code = randomRoomCode(); } while (rooms.has(code));
      // hostToken is a client-generated secret (see App.createLobby) proving
      // a later 'reclaim-room' request for this code really is the same
      // host reconnecting, not some other tab guessing/hijacking the code.
      const hostToken = typeof msg.hostToken === 'string' && msg.hostToken.length > 0 && msg.hostToken.length <= 64 ? msg.hostToken : null;
      // accessCode is a SHORT, human-typeable recovery credential (see
      // App.createLobby) — unlike hostToken, it's meant to be read off a
      // screen and typed into a different device, so a new/different
      // connection can take over hosting (see 'claim-host-by-code' below)
      // without needing the original device's cooperation at all. Kept
      // separate from hostToken on purpose: hostToken stays a long opaque
      // secret private to whichever device currently holds it, while
      // accessCode is the one credential meant to be shared/written down.
      const accessCode = typeof msg.accessCode === 'string' && msg.accessCode.length > 0 && msg.accessCode.length <= 32 ? msg.accessCode : null;
      rooms.set(code, { host: ws, hostToken, accessCode, players: new Map(), emptyDeleteTimer: null });
      ws._room = code; ws._role = 'host';
      send(ws, { type: 'room-created', room: code });
      return;
    }

    if (msg.type === 'reclaim-room') {
      const room = rooms.get(msg.room);
      if (!room || !room.hostToken || room.hostToken !== msg.hostToken) {
        send(ws, { type: 'room-not-found' });
        return;
      }
      const hostWasGone = !room.host || room.host.readyState !== 1; // computed before reassigning room.host below
      clearEmptyDeleteTimer(room);
      room.host = ws;
      ws._room = msg.room; ws._role = 'host';
      // Anyone who tried to join (or reconnect) while the host was briefly
      // offline is already sitting in room.players — but the one-shot
      // 'player-hello' that would normally alert the host about them went
      // nowhere, since there was no live host socket to receive it. Replay
      // the full roster now so the host can catch up on all of them.
      send(ws, { type: 'room-reclaimed', room: msg.room, playerIds: Array.from(room.players.keys()) });
      // Let anyone who was still around while the host was away know it's
      // back — see 'host-disconnected' below for the other half of this.
      if (hostWasGone) {
        for (const p of room.players.values()) send(p, { type: 'host-reconnected' });
      }
      return;
    }

    if (msg.type === 'claim-host-by-code') {
      // Lets ANY device — an existing player's, or one that was never in
      // this room at all — become the new host just by knowing the room
      // code and this room's accessCode, with no live approval from
      // anyone needed. Unlike 'reclaim-room' (same device/browser resuming
      // with its own already-held hostToken), this is the recovery path
      // for when the original host device is lost/dead/unreachable, or a
      // deliberate switch to a different device — see index.html's own
      // App.submitHostTakeover. The actual GAME STATE still never touches
      // this server either way: the claiming device fetches it
      // peer-to-peer from an already-connected player once this succeeds
      // (see 'request-state-replica'/'state-replica' in index.html) —
      // this only ever decides WHO gets to be host.
      const room = rooms.get(msg.room);
      if (!room || !room.accessCode || room.accessCode !== msg.accessCode) {
        send(ws, { type: 'access-code-rejected' });
        return;
      }
      const newHostToken = typeof msg.newHostToken === 'string' && msg.newHostToken.length > 0 && msg.newHostToken.length <= 64 ? msg.newHostToken : null;
      if (!newHostToken) return;
      const oldHost = room.host;
      // The old host, if it's still actually alive right now, is told it's
      // been replaced — and marked _superseded (checked by the 'signal'
      // handler below) so it can't go on relaying 'signal' messages as
      // "host" in the meantime (that check is otherwise keyed off
      // ws._role, set once at connect time, not re-checked against
      // room.host), leaving two devices both acting as authoritative host
      // at once. Not closed outright immediately, though — kept open for
      // a brief grace window specifically so it has one real chance to
      // hand its own Target Notes off to the device taking over (see
      // 'target-notes-handoff' below, and index.html's own
      // 'host-superseded' handler, which sends that handoff before doing
      // its own cleanup) — this is the one piece of real per-player data
      // that's never part of the ordinary state-replica mechanism at all
      // (see index.html's HOST_SNAPSHOT_STRIP_KEYS — deliberately, so it
      // never reaches a device it doesn't belong to), so this direct,
      // short-lived relay is the only way it can ever survive a handoff.
      if (oldHost && oldHost !== ws && oldHost.readyState === 1) {
        send(oldHost, { type: 'host-superseded' });
        oldHost._superseded = true;
        oldHost._supersededCloseTimer = setTimeout(() => { try { oldHost.close(); } catch (e) {} }, TARGET_NOTES_HANDOFF_GRACE_MS);
      }
      clearEmptyDeleteTimer(room);
      // Rotated on every takeover — the OLD device's own hostToken must
      // stop working the instant it's superseded (so it can't silently
      // reclaim back later from, say, a stale background tab), and the new
      // device needs its own token to resume normally on ITSELF from here
      // on (see 'reclaim-room').
      room.hostToken = newHostToken;
      room.host = ws;
      ws._room = msg.room; ws._role = 'host';
      send(ws, { type: 'claim-approved', room: msg.room, playerIds: Array.from(room.players.keys()) });
      for (const p of room.players.values()) send(p, { type: 'host-takeover' });
      return;
    }

    if (msg.type === 'target-notes-handoff') {
      // Only ever sent by a connection this exact server just marked
      // _superseded, in the brief grace window before it's closed anyway
      // (see 'claim-host-by-code' above) — relayed verbatim to whoever is
      // CURRENTLY room.host (the device that just took over). The payload
      // itself (one device's own private per-player notes) is completely
      // opaque to this server, same as every other piece of real game
      // data that ever crosses it — this is a one-shot relay, nothing is
      // stored here. Closing the old socket immediately once this fires
      // (rather than waiting out the rest of the grace window) is just a
      // courtesy — it's already done its one job.
      if (!ws._superseded) return;
      const room = rooms.get(ws._room);
      if (room && room.host && room.host !== ws) {
        send(room.host, { type: 'target-notes-handoff', notes: msg.notes });
      }
      if (ws._supersededCloseTimer) { clearTimeout(ws._supersededCloseTimer); ws._supersededCloseTimer = null; }
      try { ws.close(); } catch (e) {}
      return;
    }

    if (msg.type === 'join-room') {
      const room = rooms.get(msg.room);
      if (!room) { send(ws, { type: 'room-not-found' }); return; }
      clearEmptyDeleteTimer(room);
      // A rejoining player sends back the token it was given the first time
      // (persisted client-side), so it can reclaim its same seat instead of
      // looking like a brand-new joiner — this is what makes reconnecting
      // after a phone screen lock / dropped connection actually work.
      const token = typeof msg.token === 'string' && msg.token.length > 0 && msg.token.length <= 64 ? msg.token : null;
      const playerId = token || crypto.randomBytes(4).toString('hex');
      const prior = room.players.get(playerId);
      if (prior && prior !== ws) { try { prior.close(); } catch (e) {} }
      room.players.set(playerId, ws);
      ws._room = msg.room; ws._role = 'player'; ws._playerId = playerId;
      send(ws, { type: 'joined', room: msg.room, playerId });
      send(room.host, { type: 'player-hello', playerId });
      return;
    }

    if (msg.type === 'reassign-player') {
      // Lets the host move an ALREADY-CONNECTED device — one that just
      // joined under its own fresh token because its real persisted
      // session (cookies/localStorage) is gone — onto an EXISTING player's
      // seat instead, so it picks up that player's own name/role/history
      // exactly as if it had reconnected normally with the matching token.
      // index.html's App.reassignIncomingToPlayer is the only caller;
      // hostToken proves this really is the room's own live host (same
      // proof every other host-authenticated action here already uses),
      // and only the LIVE host socket may do it — a host whose own
      // connection has since gone stale (but whose browser tab is still
      // technically open) can't use this to hijack a room it no longer
      // actually controls.
      const room = rooms.get(msg.room);
      if (!room || !room.hostToken || room.hostToken !== msg.hostToken || room.host !== ws) return;
      const fromId = typeof msg.fromPlayerId === 'string' && msg.fromPlayerId.length > 0 && msg.fromPlayerId.length <= 64 ? msg.fromPlayerId : null;
      const toId = typeof msg.toPlayerId === 'string' && msg.toPlayerId.length > 0 && msg.toPlayerId.length <= 64 ? msg.toPlayerId : null;
      if (!fromId || !toId) return;
      const incomingSocket = room.players.get(fromId);
      if (!incomingSocket) return; // the incoming device isn't actually connected under that id anymore (gave up / closed the tab)
      // Whatever (almost certainly already-dead) socket the target seat's
      // OLD token still maps to gets dropped outright — the incoming
      // device is taking its place, not sharing it.
      const staleSocket = room.players.get(toId);
      if (staleSocket && staleSocket !== incomingSocket) { try { staleSocket.close(); } catch (e) {} }
      room.players.delete(fromId);
      room.players.set(toId, incomingSocket);
      incomingSocket._playerId = toId;
      // The player's own NAME is otherwise never relayed through this
      // server at all (see this file's own header note — game data, names,
      // and roles only ever flow peer-to-peer over the WebRTC data
      // channel). This one message is the deliberate, narrow exception:
      // the incoming device needs its real name BEFORE its own WebRTC data
      // channel even opens (see index.html's setupPlayerDataChannel), or
      // it'll briefly land on the plain name-entry screen and risk
      // overwriting the real name if it types a different one — exactly
      // what this whole feature exists to prevent. Nothing here is ever
      // written to disk or kept beyond this one relay.
      const name = typeof msg.name === 'string' ? msg.name.slice(0, 64) : null;
      send(incomingSocket, { type: 'player-reassigned', playerId: toId, name });
      return;
    }

    if (msg.type === 'signal') {
      const room = rooms.get(ws._room);
      if (!room) return;
      // _superseded (see 'claim-host-by-code') is deliberately kept open a
      // little longer than it used to be (for the Target Notes handoff
      // below), so this guard matters more now than it did when that
      // socket was closed near-instantly — without it, a host that's
      // JUST been replaced could still relay 'signal' messages as "host"
      // for the length of that whole grace window.
      if (ws._role === 'host' && !ws._superseded) {
        const target = room.players.get(msg.to);
        send(target, { type: 'signal', from: 'host', payload: msg.payload });
      } else if (ws._role === 'player') {
        send(room.host, { type: 'signal', from: ws._playerId, payload: msg.payload });
      }
      return;
    }
  });

  ws.on('close', () => {
    const room = rooms.get(ws._room);
    if (!room) return;
    if (ws._role === 'host') {
      // Only the room's LIVE host socket closing means anything here — if a
      // reclaim already reassigned room.host to a newer socket before this
      // stale close event arrived, this is that old socket catching up, and
      // must not disturb the reclaim that already happened.
      if (room.host === ws) {
        room.host = null;
        // Tell whoever's still here — see 'reclaim-room' for the matching
        // 'host-reconnected' once (if) the host comes back. The room itself
        // is NOT deleted just because the host is gone now, only once
        // EVERYONE is (armEmptyDeleteTimerIfEmpty below) — that's the whole
        // point of this change (see ROOM_EMPTY_GRACE_MS's own comment).
        for (const p of room.players.values()) send(p, { type: 'host-disconnected' });
        armEmptyDeleteTimerIfEmpty(ws._room);
      }
    } else if (ws._role === 'player') {
      // Only evict if this socket is still the live one for that player id —
      // if they already reconnected (a newer socket claimed the same id
      // before this stale one's close event arrived), leave the new mapping
      // alone and don't tell the host they left.
      if (room.players.get(ws._playerId) === ws) {
        room.players.delete(ws._playerId);
        send(room.host, { type: 'player-left', playerId: ws._playerId });
        armEmptyDeleteTimerIfEmpty(ws._room);
      }
    }
  });
});

httpServer.listen(PORT, () => {
  const ips = lanAddresses();
  console.log('\nMafia server running.');
  console.log('  On this laptop:  http://localhost:' + PORT);
  if (ips.length) {
    console.log('  On phones (same WiFi):');
    ips.forEach(ip => console.log('    http://' + ip + ':' + PORT));
  } else {
    console.log('  Could not detect a LAN IP — make sure you are connected to WiFi.');
  }
  console.log('');
});
