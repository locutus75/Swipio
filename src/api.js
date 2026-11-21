// Swipio API: a Cloudflare Worker backed by a D1 (SQLite) database.
//
// Auth uses bearer tokens (Authorization: Bearer ...) rather than cookies, because the frontend
// lives on GitHub Pages and the API on workers.dev, two different sites.
//
// Anyone can sign up. Every user can create collections and invite people; a collection is
// visible only to its owner, its co-managers (editors) and the people invited to it. Owners have
// full control over their own collections. Admins manage the platform and can see everything.
//
// Vars (see wrangler.toml): ALLOWED_ORIGINS, PASSWORD_ITERATIONS, SIGNUPS_PER_HOUR.
// Secret (optional): TURNSTILE_SECRET enables Cloudflare Turnstile bot protection on sign-up.
// Binding: DB (D1).

import { allocate, productKey } from './allocation.js';
import * as auth from './auth.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// 'creator' is a regular user; 'admin' manages the platform. (The database also allows the old
// 'participant' and 'manager' values, which migration 0008 converted to 'creator'.)
export const ROLES = ['creator', 'admin'];
const isAdmin = (user) => user.access_role === 'admin';

const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'];

/** @param {{now?: () => number}} [opts] clock is injectable for tests */
export function createApi({ now = Date.now } = {}) {
  const routes = [];
  const route = (method, path, opts, handler) => {
    if (typeof opts === 'function') [handler, opts] = [opts, {}];
    const re = new RegExp('^' + path.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$');
    routes.push({ method, re, opts, handler });
  };

  // ---------- helpers ----------

  const first = (db, sql, ...args) => db.prepare(sql).bind(...args).first();
  const all = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
  const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();

  // The draw is seeded so results are reproducible; an admin's redo bumps the round for a fresh draw.
  const seedFor = (c, round = c.allocation_round || 0) => (round ? `${c.id}:${c.expires_at}:${round}` : `${c.id}:${c.expires_at}`);

  /** Items and the likes of current members (minus items an admin took away): the input for an allocation. */
  async function allocationInput(db, collectionId) {
    // Same group (or, without one, the same name) = same product: everyone who wants it gets one
    // before anyone gets a second, e.g. three separate "Dopper" items, or two different mugs both in
    // the group "Dopper". Leftovers can go to someone who already has one (see allocation.js).
    const items = (
      await all(db, 'SELECT id, quantity, title, product_group FROM items WHERE collection_id = ?', collectionId)
    ).map((i) => ({
      id: i.id,
      quantity: i.quantity,
      group: productKey(i.product_group || i.title),
    }));
    const likes = await all(
      db,
      `SELECT s.item_id AS itemId, s.user_id AS userId
         FROM swipes s
         JOIN items i ON i.id = s.item_id
         JOIN collection_members m ON m.collection_id = i.collection_id AND m.user_id = s.user_id
        WHERE i.collection_id = ? AND s.liked = 1
          AND NOT EXISTS (SELECT 1 FROM allocation_exclusions x WHERE x.item_id = s.item_id AND x.user_id = s.user_id)
          AND NOT EXISTS (SELECT 1 FROM collection_editors ne WHERE ne.collection_id = i.collection_id AND ne.user_id = s.user_id AND ne.can_like = 0)
        ORDER BY s.created_at`,
      collectionId
    );
    return { items, likes };
  }

  async function finalizeCollection(db, collectionId) {
    const c = await first(db, 'SELECT * FROM collections WHERE id = ?', collectionId);
    if (!c || c.finalized_at !== null) return;
    const { items, likes } = await allocationInput(db, collectionId);
    // After a reopen, items that were already picked up are still allocated: they stay put.
    const fixed = await all(
      db,
      'SELECT a.item_id AS itemId, a.user_id AS userId FROM allocations a JOIN items i ON i.id = a.item_id WHERE i.collection_id = ?',
      collectionId
    );
    // D1 has no interactive transactions, but a batch is atomic. The result is deterministic
    // (seeded), so INSERT OR IGNORE makes a concurrent finalization of the same collection harmless.
    const insert = db.prepare('INSERT OR IGNORE INTO allocations (item_id, user_id) VALUES (?, ?)');
    await db.batch([
      ...allocate({ items, likes, seed: seedFor(c), fixed }).map((a) => insert.bind(a.itemId, a.userId)),
      db.prepare('UPDATE collections SET finalized_at = ? WHERE id = ? AND finalized_at IS NULL').bind(now(), collectionId),
    ]);
  }

  // ---------- allocation versions (export / import / restore) ----------

  const VERSION_FORMAT = 'swipio-allocation';
  const MAX_VERSIONS = 30;

  /** The current allocation of a collection as a self-describing object (also the export file). */
  async function allocationSnapshot(db, c) {
    const [allocations, takenAway] = await Promise.all([
      all(
        db,
        `SELECT a.item_id, a.user_id, a.collected_at, i.title AS item_title, u.name AS user_name, u.email AS user_email
           FROM allocations a JOIN items i ON i.id = a.item_id JOIN users u ON u.id = a.user_id
          WHERE i.collection_id = ? ORDER BY u.name COLLATE NOCASE, i.title COLLATE NOCASE`,
        c.id
      ),
      all(
        db,
        `SELECT x.item_id, x.user_id, i.title AS item_title, u.email AS user_email
           FROM allocation_exclusions x JOIN items i ON i.id = x.item_id JOIN users u ON u.id = x.user_id
          WHERE i.collection_id = ?`,
        c.id
      ),
    ]);
    return {
      format: VERSION_FORMAT,
      version: 1,
      collection: { id: c.id, name: c.name },
      savedAt: new Date(now()).toISOString(),
      round: c.allocation_round || 0,
      allocations: allocations.map((a) => ({
        itemId: a.item_id,
        itemTitle: a.item_title,
        userId: a.user_id,
        userName: a.user_name,
        userEmail: a.user_email,
        collectedAt: a.collected_at,
      })),
      takenAway: takenAway.map((x) => ({ itemId: x.item_id, itemTitle: x.item_title, userId: x.user_id, userEmail: x.user_email })),
    };
  }

  /** Stores the current allocation as a version (before an admin changes it); keeps the newest 30. */
  async function saveVersion(db, c, label, userId) {
    const snapshot = await allocationSnapshot(db, c);
    await db.batch([
      db
        .prepare('INSERT INTO allocation_versions (collection_id, label, data, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(c.id, label, JSON.stringify(snapshot), userId, now()),
      db
        .prepare(
          `DELETE FROM allocation_versions WHERE collection_id = ?1 AND id NOT IN
             (SELECT id FROM allocation_versions WHERE collection_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2)`
        )
        .bind(c.id, MAX_VERSIONS),
    ]);
  }

  /**
   * Replaces the collection's allocation with a saved one. Items and people are matched by id,
   * falling back to the item's name and the person's email (e.g. after an item was re-added).
   * Entries that can't be matched are skipped and reported.
   */
  async function applySnapshot(db, c, snapshot) {
    if (!snapshot || snapshot.format !== VERSION_FORMAT || !Array.isArray(snapshot.allocations)) {
      throw new HttpError(400, 'This is not a Swipio allocation file');
    }
    if (snapshot.collection && Number(snapshot.collection.id) !== c.id) {
      throw new HttpError(400, `This file belongs to another collection ("${snapshot.collection.name}")`);
    }
    const items = await all(db, 'SELECT id, title FROM items WHERE collection_id = ?', c.id);
    const users = await all(db, 'SELECT id, email FROM users');
    const itemIds = new Set(items.map((i) => i.id));
    const userIds = new Set(users.map((u) => u.id));
    const findItem = (e) => {
      if (itemIds.has(Number(e.itemId))) return Number(e.itemId);
      const byTitle = items.filter((i) => i.title === e.itemTitle);
      return byTitle.length === 1 ? byTitle[0].id : null;
    };
    const findUser = (e) => {
      if (userIds.has(Number(e.userId))) return Number(e.userId);
      const email = String(e.userEmail || '').toLowerCase();
      return users.find((u) => u.email.toLowerCase() === email)?.id ?? null;
    };

    const skipped = [];
    const rows = new Map();
    for (const e of snapshot.allocations) {
      const itemId = findItem(e);
      const userId = findUser(e);
      if (!itemId || !userId) {
        skipped.push({ itemTitle: e.itemTitle, userName: e.userName, reason: !itemId ? 'item no longer exists' : 'person no longer exists' });
        continue;
      }
      const collectedAt = Number.isFinite(Number(e.collectedAt)) && e.collectedAt !== null ? Number(e.collectedAt) : null;
      rows.set(`${itemId}:${userId}`, { itemId, userId, collectedAt });
    }
    const taken = new Map();
    for (const x of Array.isArray(snapshot.takenAway) ? snapshot.takenAway : []) {
      const itemId = findItem(x);
      const userId = findUser(x);
      if (itemId && userId) taken.set(`${itemId}:${userId}`, { itemId, userId });
    }

    const insert = db.prepare('INSERT OR IGNORE INTO allocations (item_id, user_id, collected_at) VALUES (?, ?, ?)');
    const exclude = db.prepare('INSERT OR IGNORE INTO allocation_exclusions (item_id, user_id, created_at) VALUES (?, ?, ?)');
    await db.batch([
      db.prepare('DELETE FROM allocations WHERE item_id IN (SELECT id FROM items WHERE collection_id = ?)').bind(c.id),
      db.prepare('DELETE FROM allocation_exclusions WHERE item_id IN (SELECT id FROM items WHERE collection_id = ?)').bind(c.id),
      ...[...rows.values()].map((r) => insert.bind(r.itemId, r.userId, r.collectedAt)),
      ...[...taken.values()].map((x) => exclude.bind(x.itemId, x.userId, now())),
    ]);
    return { restored: rows.size, skipped };
  }

  async function finalizeDue(db) {
    const due = await all(
      db,
      'SELECT id FROM collections WHERE published = 1 AND finalized_at IS NULL AND expires_at <= ?',
      now()
    );
    for (const { id } of due) await finalizeCollection(db, id);
  }

  const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.access_role, plan: u.plan || 'free' });

  // ---------- plans & limits ----------

  const DAY = 24 * 3600 * 1000;
  const PLAN_LIMITS = [
    ['maxPeople', 'max_people'],
    ['maxItems', 'max_items'],
    ['maxPhotoKb', 'max_photo_kb'],
    ['maxSwipeDays', 'max_swipe_days'],
    ['deleteAfterDays', 'delete_after_days'],
  ];
  const HARD_PHOTO_KB = MAX_IMAGE_BYTES / 1024;
  const NO_LIMITS = Object.fromEntries(PLAN_LIMITS.map(([k]) => [k, null]));

  const serializePlan = (p) => ({
    id: p.id,
    name: p.name,
    ...Object.fromEntries(PLAN_LIMITS.map(([k, col]) => [k, p[col] ?? null])),
  });

  async function planOf(db, planId) {
    return (
      (await first(db, 'SELECT * FROM plans WHERE id = ?', planId || 'free')) ||
      (await first(db, "SELECT * FROM plans WHERE id = 'free'"))
    );
  }

  /** The limits for a person's collections: their plan's, or none for admins. */
  async function limitsForUser(db, user) {
    if (!user) return { plan: 'free', planName: 'Free', ...serializePlanLimits(await planOf(db, 'free')) };
    if (user.access_role === 'admin') return { plan: 'admin', planName: 'Admin', ...NO_LIMITS };
    const p = await planOf(db, user.plan);
    return { plan: p.id, planName: p.name, ...serializePlanLimits(p) };
  }
  function serializePlanLimits(p) {
    const { id, name, ...limits } = serializePlan(p);
    return limits;
  }

  /** The limits that apply to a collection: those of the plan of whoever made it. */
  async function limitsFor(db, c) {
    const owner = c.created_by ? await first(db, 'SELECT * FROM users WHERE id = ?', c.created_by) : null;
    return limitsForUser(db, owner);
  }

  const photoLimitBytes = (limits) => Math.min(MAX_IMAGE_BYTES, limits.maxPhotoKb == null ? Infinity : limits.maxPhotoKb * 1024);

  /** Refuses a deadline further ahead than the plan allows (an hour of slack for rounding). */
  function checkDeadline(limits, expiresAt) {
    if (limits.maxSwipeDays == null) return;
    if (expiresAt > now() + limits.maxSwipeDays * DAY + 3600_000) {
      throw new HttpError(403, `On the ${limits.planName} plan the deadline can be at most ${limits.maxSwipeDays} days ahead`);
    }
  }

  // The frontend turns inviteToken into a link, since only it knows its own address.
  function adminUser(u) {
    const pending = !u.password_hash;
    return {
      ...publicUser(u),
      status: pending ? 'invited' : 'active',
      inviteToken: pending ? u.invite_token : null,
      inviteExpiresAt: pending ? u.invite_expires_at : null,
      blocked: !!u.blocked_at,
      createdAt: u.created_at,
    };
  }

  async function startSession(db, userId) {
    const token = auth.randomToken();
    await run(
      db,
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      await auth.sha256(token),
      userId,
      now() + auth.SESSION_TTL
    );
    return token;
  }

  function collectionState(c) {
    if (!c.published) return 'draft';
    if (c.finalized_at !== null || c.expires_at <= now()) return 'closed';
    return 'open';
  }

  const serializeCollection = (c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    expiresAt: c.expires_at,
    published: !!c.published,
    finalizedAt: c.finalized_at,
    state: collectionState(c),
    resultsHidden: !!c.results_hidden,
  });

  const serializeItem = (i) => ({
    id: i.id,
    collectionId: i.collection_id,
    title: i.title,
    description: i.description,
    image: i.image_id ? `/api/images/${i.image_id}` : i.image_url || null,
    quantity: i.quantity,
    group: i.product_group || null,
  });

  function str(value, field, { required = false, max = 2000 } = {}) {
    if (value === undefined || value === null) {
      if (required) throw new HttpError(400, `${field} is required`);
      return undefined;
    }
    const s = String(value).trim();
    if (required && !s) throw new HttpError(400, `${field} is required`);
    if (s.length > max) throw new HttpError(400, `${field} is too long`);
    return s;
  }

  function timestamp(value, field) {
    if (value === undefined) return undefined;
    const t = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(t)) throw new HttpError(400, `${field} must be a valid date`);
    return Math.round(t);
  }

  function quantity(value) {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 10000) {
      throw new HttpError(400, 'quantity must be a whole number of at least 1');
    }
    return n;
  }

  function imageUrl(value) {
    const s = str(value, 'imageUrl', { max: 2000 });
    if (!s) return null;
    if (!/^https?:\/\//i.test(s)) throw new HttpError(400, 'imageUrl must start with http(s)://');
    return s;
  }

  async function password(value, env) {
    const p = String(value || '');
    if (p.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
    const iterations = Math.min(100_000, Math.max(10_000, Number(env.PASSWORD_ITERATIONS) || 100_000));
    return auth.hashPassword(p, iterations);
  }

  async function getCollection(db, id) {
    const c = await first(db, 'SELECT * FROM collections WHERE id = ?', Number(id));
    if (!c) throw new HttpError(404, 'Collection not found');
    return c;
  }

  async function getItem(db, id) {
    const i = await first(db, 'SELECT * FROM items WHERE id = ?', Number(id));
    if (!i) throw new HttpError(404, 'Item not found');
    return i;
  }

  async function getUser(db, id) {
    const u = await first(db, 'SELECT * FROM users WHERE id = ?', Number(id));
    if (!u) throw new HttpError(404, 'User not found');
    return u;
  }

  /** SQL: true unless this member is a co-manager who may not like items (manage only). */
  const mayLike = (collectionCol, userCol) =>
    `NOT EXISTS (SELECT 1 FROM collection_editors ne WHERE ne.collection_id = ${collectionCol} AND ne.user_id = ${userCol} AND ne.can_like = 0)`;

  /** Returns the collection if the current user may participate in it. */
  async function memberCollection(ctx, collectionId) {
    const c = await getCollection(ctx.db, collectionId);
    const member = await first(
      ctx.db,
      `SELECT 1 AS ok FROM collection_members m WHERE m.collection_id = ? AND m.user_id = ? AND ${mayLike('m.collection_id', 'm.user_id')}`,
      c.id,
      ctx.user.id
    );
    if (!member || !c.published) throw new HttpError(404, 'Collection not found');
    return c;
  }

  /** How the current user relates to a collection: 'admin', 'owner', 'editor' or null. */
  async function accessTo(ctx, c) {
    if (isAdmin(ctx.user)) return 'admin';
    if (c.created_by === ctx.user.id) return 'owner';
    const editor = await first(
      ctx.db,
      'SELECT 1 AS ok FROM collection_editors WHERE collection_id = ? AND user_id = ?',
      c.id,
      ctx.user.id
    );
    return editor ? 'editor' : null;
  }

  /**
   * Returns the collection if the current user may manage it: its owner, its editors and admins.
   * `ownerOnly` actions (delete, reopen, choosing editors) are for the owner and admins.
   */
  async function managedCollection(ctx, id, { ownerOnly = false } = {}) {
    const c = await getCollection(ctx.db, id);
    const access = await accessTo(ctx, c);
    if (!access) throw new HttpError(404, 'Collection not found');
    if (ownerOnly && access === 'editor') throw new HttpError(403, 'Only the owner of this collection can do this');
    ctx.access = access;
    return c;
  }

  async function managedItem(ctx, id) {
    const item = await getItem(ctx.db, id);
    await managedCollection(ctx, item.collection_id);
    return item;
  }

  /** Reopening a closed collection is for admins and its owner. */
  const canReopen = (user, c) => isAdmin(user) || c.created_by === user.id;

  /**
   * Statements that reopen a closed collection: the allocation is set aside (a version is saved
   * first), except items already picked up, which stay with their person and count at the next close.
   */
  async function reopenStatements(ctx, c) {
    if (!canReopen(ctx.user, c)) {
      throw new HttpError(403, 'Only the owner of this collection can reopen it');
    }
    await saveVersion(ctx.db, c, 'Before reopening', ctx.user.id);
    return [
      ctx.db.prepare('DELETE FROM allocations WHERE collected_at IS NULL AND item_id IN (SELECT id FROM items WHERE collection_id = ?)').bind(c.id),
      ctx.db.prepare('DELETE FROM allocation_exclusions WHERE item_id IN (SELECT id FROM items WHERE collection_id = ?)').bind(c.id),
    ];
  }

  function parseRole(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    if (value === 'admin') return 'admin';
    if (['creator', 'user', 'participant', 'manager'].includes(value)) return 'creator'; // older clients
    throw new HttpError(400, 'role must be "creator" or "admin"');
  }

  /**
   * People the current user may see: admins see everyone; others see people they invited and
   * the participants of collections they manage.
   */
  async function knownUsers(ctx) {
    if (isAdmin(ctx.user)) return all(ctx.db, 'SELECT * FROM users ORDER BY name COLLATE NOCASE');
    return all(
      ctx.db,
      `SELECT u.* FROM users u
        WHERE u.id = ?1 OR u.invited_by = ?1 OR u.id IN (
          SELECT m.user_id FROM collection_members m JOIN collections c ON c.id = m.collection_id
           WHERE c.created_by = ?1
              OR EXISTS (SELECT 1 FROM collection_editors e WHERE e.collection_id = c.id AND e.user_id = ?1))
        ORDER BY u.name COLLATE NOCASE`,
      ctx.user.id
    );
  }

  /** An invite link is only shown to admins and to whoever sent the invite. */
  const mayShareInvite = (ctx, u) => isAdmin(ctx.user) || u.invited_by === ctx.user.id;

  /** Reads a JSON or multipart body into a plain object (files stay File objects). */
  async function readBody(req) {
    const type = req.headers.get('Content-Type') || '';
    if (type.includes('multipart/form-data')) {
      const form = await req.formData();
      return Object.fromEntries(form.entries());
    }
    if (!type.includes('application/json')) return {};
    const text = await req.text();
    if (!text.trim()) return {}; // a JSON header with an empty body just means "no options"
    try {
      return JSON.parse(text) || {};
    } catch {
      throw new HttpError(400, 'Invalid JSON');
    }
  }

  /** Stores an uploaded image and returns its id, or null when no file was sent. */
  async function storeImage(db, file, maxBytes = MAX_IMAGE_BYTES) {
    if (!file || typeof file === 'string' || !file.size) return null;
    if (!IMAGE_TYPES.includes(file.type)) throw new HttpError(400, 'Only JPEG, PNG, GIF, WebP or AVIF images are allowed');
    if (file.size > maxBytes) throw new HttpError(413, `Image is too large (max ${Math.floor(maxBytes / 1024)} KB)`);
    const row = await first(
      db,
      'INSERT INTO images (content_type, data, created_at) VALUES (?, ?, ?) RETURNING id',
      file.type,
      await file.arrayBuffer(),
      now()
    );
    return row.id;
  }

  const deleteImage = (db, id) => (id ? run(db, 'DELETE FROM images WHERE id = ?', id) : null);

  // ---------- setup & auth ----------

  route('GET', '/api/health', () => ({ ok: true }));

  route('GET', '/api/setup', async ({ db }) => {
    const admin = await first(db, "SELECT 1 AS ok FROM users WHERE access_role = 'admin' LIMIT 1");
    return { needsSetup: !admin };
  });

  route('POST', '/api/setup', async ({ db, body, env }) => {
    const name = str(body.name, 'name', { required: true, max: 100 });
    const email = str(body.email, 'email', { required: true, max: 200 }).toLowerCase();
    const hash = await password(body.password, env);
    // The WHERE NOT EXISTS makes "only one first admin" safe against concurrent requests.
    const user = await first(
      db,
      `INSERT INTO users (name, email, role, access_role, password_hash, created_at)
       SELECT ?, ?, 'admin', 'admin', ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE access_role = 'admin')
       RETURNING *`,
      name,
      email,
      hash,
      now()
    );
    if (!user) throw new HttpError(409, 'Setup has already been completed');
    return [201, { user: publicUser(user), token: await startSession(db, user.id) }];
  });

  route('POST', '/api/login', async ({ db, body }) => {
    const user = await first(db, 'SELECT * FROM users WHERE email = ?', String(body.email || '').trim());
    if (!user || !(await auth.verifyPassword(String(body.password || ''), user.password_hash))) {
      throw new HttpError(401, 'Invalid email or password');
    }
    if (user.blocked_at) throw new HttpError(403, 'This account has been blocked');
    return { user: publicUser(user), token: await startSession(db, user.id) };
  });

  /** Checks a Cloudflare Turnstile token when TURNSTILE_SECRET is configured (bot protection). */
  async function verifyTurnstile(env, token, request) {
    if (!env.TURNSTILE_SECRET) return;
    if (!token) throw new HttpError(400, 'Please complete the "are you human" check');
    const form = new FormData();
    form.set('secret', env.TURNSTILE_SECRET);
    form.set('response', String(token));
    const ip = request.headers.get('CF-Connecting-IP');
    if (ip) form.set('remoteip', ip);
    const res = await globalThis.fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const out = await res.json().catch(() => ({}));
    if (!out.success) throw new HttpError(400, 'The "are you human" check failed. Please try again.');
  }

  // Anyone can create an account and start making collections.
  route('POST', '/api/signup', async ({ db, body, env, req }) => {
    const name = str(body.name, 'name', { required: true, max: 100 });
    const email = str(body.email, 'email', { required: true, max: 200 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Please enter a valid email address');
    await verifyTurnstile(env, body.turnstileToken, req);
    // A simple brake on mass sign-ups.
    const limit = Number(env.SIGNUPS_PER_HOUR) || 30;
    const recent = await first(db, 'SELECT COUNT(*) AS n FROM users WHERE invited_by IS NULL AND created_at > ?', now() - 3600_000);
    if (recent.n >= limit) throw new HttpError(429, 'Too many new accounts right now. Please try again later.');
    if (await first(db, 'SELECT 1 AS ok FROM users WHERE email = ?', email)) {
      throw new HttpError(409, 'There is already an account with this email. Log in, or use the invite link you received.');
    }
    const hash = await password(body.password, env);
    const user = await first(
      db,
      `INSERT INTO users (name, email, role, access_role, password_hash, created_at)
       VALUES (?, ?, 'user', 'creator', ?, ?) RETURNING *`,
      name,
      email,
      hash,
      now()
    );
    return [201, { user: publicUser(user), token: await startSession(db, user.id) }];
  });

  route('POST', '/api/logout', async ({ db, tokenHash }) => {
    if (tokenHash) await run(db, 'DELETE FROM sessions WHERE token_hash = ?', tokenHash);
    return { ok: true };
  });

  route('GET', '/api/me', { auth: true }, ({ user }) => ({ user: publicUser(user) }));

  async function findInvite(db, token) {
    const user = await first(db, 'SELECT * FROM users WHERE invite_token = ?', String(token));
    if (!user || user.password_hash || user.invite_expires_at < now()) {
      throw new HttpError(404, 'This invite link is invalid or has expired');
    }
    return user;
  }

  route('GET', '/api/invites/:token', async ({ db, params }) => {
    const user = await findInvite(db, params.token);
    return { name: user.name, email: user.email };
  });

  route('POST', '/api/invites/:token', async ({ db, params, body, env }) => {
    const user = await findInvite(db, params.token);
    const name = str(body.name, 'name', { max: 100 }) || user.name;
    const hash = await password(body.password, env);
    const r = await run(
      db,
      `UPDATE users SET name = ?, password_hash = ?, invite_token = NULL, invite_expires_at = NULL
        WHERE id = ? AND invite_token = ?`,
      name,
      hash,
      user.id,
      params.token
    );
    if (!r.meta.changes) throw new HttpError(404, 'This invite link is invalid or has expired');
    return { user: publicUser({ ...user, name }), token: await startSession(db, user.id) };
  });

  // ---------- images ----------

  route('GET', '/api/images/:id', async ({ db, params }) => {
    const img = await first(db, 'SELECT content_type, data FROM images WHERE id = ?', Number(params.id));
    if (!img) throw new HttpError(404, 'Image not found');
    return new Response(new Uint8Array(img.data), {
      headers: { 'Content-Type': img.content_type, 'Cache-Control': 'public, max-age=31536000, immutable' },
    });
  });

  // ---------- participant API ----------

  route('GET', '/api/collections', { auth: true }, async ({ db, user }) => {
    const rows = await all(
      db,
      `SELECT c.*,
              (SELECT COUNT(*) FROM items i WHERE i.collection_id = c.id) AS item_count,
              (SELECT COUNT(*) FROM swipes s JOIN items i ON i.id = s.item_id
                WHERE i.collection_id = c.id AND s.user_id = ?1) AS swiped_count,
              (SELECT COUNT(*) FROM swipes s JOIN items i ON i.id = s.item_id
                WHERE i.collection_id = c.id AND s.user_id = ?1 AND s.liked = 1) AS liked_count,
              (SELECT COUNT(*) FROM allocations a JOIN items i ON i.id = a.item_id
                WHERE i.collection_id = c.id AND a.user_id = ?1) AS won_count
         FROM collections c
         JOIN collection_members m ON m.collection_id = c.id AND m.user_id = ?1
        WHERE c.published = 1 AND ${mayLike('c.id', '?1')}
        ORDER BY c.finalized_at IS NOT NULL, c.expires_at`,
      user.id
    );
    return {
      collections: rows.map((c) => ({
        ...serializeCollection(c),
        itemCount: c.item_count,
        swipedCount: c.swiped_count,
        likedCount: c.liked_count,
        wonCount: c.results_hidden ? null : c.won_count, // a surprise until revealed
      })),
    };
  });

  route('GET', '/api/collections/:id', { auth: true }, async (ctx) => {
    const c = await memberCollection(ctx, ctx.params.id);
    const items = await all(
      ctx.db,
      `SELECT i.*, s.liked AS liked, a.id AS allocation_id, a.collected_at AS collected_at,
              (SELECT COUNT(*) FROM allocations p WHERE p.item_id = i.id AND p.collected_at IS NOT NULL) AS picked_up
         FROM items i
         LEFT JOIN swipes s ON s.item_id = i.id AND s.user_id = ?1
         LEFT JOIN allocations a ON a.item_id = i.id AND a.user_id = ?1
        WHERE i.collection_id = ?2
        ORDER BY i.id`,
      ctx.user.id,
      c.id
    );
    const hidden = !!c.results_hidden; // the outcome is a surprise until a manager reveals it
    return {
      collection: serializeCollection(c),
      items: items.map((i) => ({
        ...serializeItem(i),
        swipe: i.liked === null ? null : i.liked ? 'like' : 'pass',
        won: hidden ? false : i.allocation_id !== null,
        collected: hidden ? false : i.collected_at !== null,
        // Units left to hand out; 0 means everything was already picked up (after a reopen).
        available: hidden ? i.quantity : Math.max(0, i.quantity - i.picked_up),
      })),
    };
  });

  async function swipeableItem(ctx) {
    const item = await getItem(ctx.db, ctx.params.id);
    const c = await memberCollection(ctx, item.collection_id);
    if (collectionState(c) !== 'open') throw new HttpError(409, 'This collection has closed');
    return item;
  }

  route('PUT', '/api/items/:id/swipe', { auth: true }, async (ctx) => {
    const item = await swipeableItem(ctx);
    if (typeof ctx.body.liked !== 'boolean') throw new HttpError(400, 'liked must be true or false');
    await run(
      ctx.db,
      `INSERT INTO swipes (user_id, item_id, liked, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, item_id) DO UPDATE SET liked = excluded.liked, created_at = excluded.created_at`,
      ctx.user.id,
      item.id,
      ctx.body.liked ? 1 : 0,
      now()
    );
    return { ok: true };
  });

  route('DELETE', '/api/items/:id/swipe', { auth: true }, async (ctx) => {
    const item = await swipeableItem(ctx);
    await run(ctx.db, 'DELETE FROM swipes WHERE user_id = ? AND item_id = ?', ctx.user.id, item.id);
    return { ok: true };
  });

  // ---------- plans ----------

  // Everyone signed in can see the plans (and so their own limits); only admins change them.
  route('GET', '/api/plans', { auth: true }, async ({ db, user }) => ({
    plans: (await all(db, 'SELECT * FROM plans ORDER BY position')).map(serializePlan),
    myLimits: await limitsForUser(db, user),
  }));

  route('PUT', '/api/admin/plans/:id', { role: 'admin' }, async ({ db, params, body }) => {
    const plan = await first(db, 'SELECT * FROM plans WHERE id = ?', params.id);
    if (!plan) throw new HttpError(404, 'Plan not found');
    const name = str(body.name, 'name', { max: 40 }) || plan.name;
    const values = PLAN_LIMITS.map(([key, col]) => {
      if (body[key] === undefined) return plan[col];
      if (body[key] === null || body[key] === '') return null; // no limit
      const n = Number(body[key]);
      if (!Number.isInteger(n) || n < 1 || n > 1_000_000) throw new HttpError(400, `${key} must be a whole number of at least 1, or empty for no limit`);
      if (key === 'maxPhotoKb' && n > HARD_PHOTO_KB) throw new HttpError(400, `Photos can be at most ${HARD_PHOTO_KB} KB`);
      return n;
    });
    const updated = await first(
      db,
      `UPDATE plans SET name = ?, ${PLAN_LIMITS.map(([, col]) => `${col} = ?`).join(', ')} WHERE id = ? RETURNING *`,
      name,
      ...values,
      plan.id
    );
    return { plan: serializePlan(updated) };
  });

  // ---------- admin: users ----------

  /** A user as seen by the current user: invite links only for admins and whoever sent the invite. */
  const userFor = (ctx, u) => {
    const out = adminUser(u);
    return mayShareInvite(ctx, u) ? out : { ...out, inviteToken: null, inviteExpiresAt: null };
  };

  // Admins see everyone; others see the people they invited or share a collection with
  // (to pick participants), and nobody else.
  route('GET', '/api/admin/users', { auth: true }, async (ctx) => {
    return { users: (await knownUsers(ctx)).map((u) => userFor(ctx, u)) };
  });

  // Invite someone by email into one or more collections you manage. If they already have an
  // account they are simply added; otherwise they get an invite link to set a password.
  route('POST', '/api/admin/users', { auth: true }, async (ctx) => {
    const { db, body } = ctx;
    const name = str(body.name, 'name', { required: true, max: 100 });
    const email = str(body.email, 'email', { required: true, max: 200 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new HttpError(400, 'email is not valid');
    const role = isAdmin(ctx.user) ? parseRole(body.role, 'creator') : 'creator';
    const collectionIds = Array.isArray(body.collectionIds) ? [...new Set(body.collectionIds.map(Number))] : [];
    if (!isAdmin(ctx.user) && !collectionIds.length) throw new HttpError(400, 'Invite people from one of your collections');
    const collections = [];
    for (const cid of collectionIds) collections.push(await managedCollection(ctx, cid));
    const existingUser = await first(db, 'SELECT id FROM users WHERE email = ?', email);
    if (role !== 'admin') {
      // Each collection's plan caps how many people can be on its People list.
      for (const c of collections) {
        const limits = await limitsFor(db, c);
        if (limits.maxPeople == null) continue;
        if (existingUser && (await first(db, 'SELECT 1 AS ok FROM collection_people WHERE collection_id = ? AND user_id = ?', c.id, existingUser.id))) continue;
        const { n } = await first(
          db,
          'SELECT COUNT(*) AS n FROM collection_people WHERE collection_id = ? AND user_id IS NOT ?',
          c.id,
          c.created_by
        );
        if (n >= limits.maxPeople) {
          throw new HttpError(403, `"${c.name}" is full: at most ${limits.maxPeople} people on the ${limits.planName} plan`);
        }
      }
    }
    const addMember = db.prepare('INSERT OR IGNORE INTO collection_members (collection_id, user_id) VALUES (?, ?)');
    const addPerson = db.prepare('INSERT OR IGNORE INTO collection_people (collection_id, user_id) VALUES (?, ?)');
    const add = (cid, uid) => [addMember.bind(cid, uid), addPerson.bind(cid, uid)];

    const existing = await first(db, 'SELECT * FROM users WHERE email = ?', email);
    if (existing) {
      if (!collectionIds.length) throw new HttpError(409, 'A user with this email already exists');
      if (existing.access_role === 'admin') throw new HttpError(400, `${existing.name} is an admin. Admins manage the platform and don't take part in collections.`);
      await db.batch(collectionIds.flatMap((cid) => add(cid, existing.id)));
      return [200, { user: userFor(ctx, existing), existing: true }];
    }
    const user = await first(
      db,
      `INSERT INTO users (name, email, role, access_role, invite_token, invite_expires_at, invited_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      name,
      email,
      role === 'admin' ? 'admin' : 'user',
      role,
      auth.randomToken(),
      now() + auth.INVITE_TTL,
      ctx.user.id,
      now()
    );
    if (collectionIds.length && role !== 'admin') await db.batch(collectionIds.flatMap((cid) => add(cid, user.id)));
    return [201, { user: userFor(ctx, user), existing: false }];
  });

  // Platform management: admins only.
  route('PATCH', '/api/admin/users/:id', { role: 'admin' }, async (ctx) => {
    const user = await getUser(ctx.db, ctx.params.id);
    const name = str(ctx.body.name, 'name', { max: 100 }) || user.name;
    const role = parseRole(ctx.body.role, user.access_role);
    const blocked = ctx.body.blocked === undefined ? !!user.blocked_at : !!ctx.body.blocked;
    if (user.id === ctx.user.id && (role !== user.access_role || blocked)) {
      throw new HttpError(400, 'You cannot change your own role or block yourself');
    }
    const blockedAt = blocked ? user.blocked_at || now() : null;
    let plan = user.plan || 'free';
    if (ctx.body.plan !== undefined) {
      if (!(await first(ctx.db, 'SELECT 1 AS ok FROM plans WHERE id = ?', String(ctx.body.plan)))) throw new HttpError(400, 'Unknown plan');
      plan = String(ctx.body.plan);
    }
    const stmts = [
      ctx.db.prepare('UPDATE users SET plan = ? WHERE id = ?').bind(plan, user.id),
      ctx.db
        .prepare('UPDATE users SET name = ?, role = ?, access_role = ?, blocked_at = ? WHERE id = ?')
        .bind(name, role === 'admin' ? 'admin' : 'user', role, blockedAt, user.id),
    ];
    if (blocked) stmts.push(ctx.db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id)); // sign out everywhere
    if (role === 'admin' && user.access_role !== 'admin') {
      // Admins don't take part in collections (they can manage all of them anyway).
      stmts.push(ctx.db.prepare('DELETE FROM collection_members WHERE user_id = ?').bind(user.id));
      stmts.push(ctx.db.prepare('DELETE FROM collection_editors WHERE user_id = ?').bind(user.id));
      stmts.push(ctx.db.prepare('DELETE FROM collection_people WHERE user_id = ?').bind(user.id));
    }
    await ctx.db.batch(stmts);
    return { user: adminUser({ ...user, name, access_role: role, blocked_at: blockedAt, plan }) };
  });

  route('POST', '/api/admin/users/:id/invite', { role: 'admin' }, async (ctx) => {
    const user = await getUser(ctx.db, ctx.params.id);
    if (user.id === ctx.user.id) throw new HttpError(400, 'You cannot reset your own password here');
    const token = auth.randomToken();
    const expires = now() + auth.INVITE_TTL;
    // Re-inviting an active user acts as a password reset and signs them out everywhere.
    await ctx.db.batch([
      ctx.db
        .prepare('UPDATE users SET invite_token = ?, invite_expires_at = ?, password_hash = NULL WHERE id = ?')
        .bind(token, expires, user.id),
      ctx.db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    ]);
    return {
      user: adminUser({ ...user, password_hash: null, invite_token: token, invite_expires_at: expires }),
    };
  });

  route('DELETE', '/api/admin/users/:id', { role: 'admin' }, async (ctx) => {
    const user = await getUser(ctx.db, ctx.params.id);
    if (user.id === ctx.user.id) throw new HttpError(400, 'You cannot delete yourself');
    await run(ctx.db, 'DELETE FROM users WHERE id = ?', user.id);
    return { ok: true };
  });

  // ---------- admin: collections ----------

  // Collections you manage: the ones you made and the ones shared with you. Admins see all.
  route('GET', '/api/admin/collections', { auth: true }, async ({ db, user }) => {
    const rows = await all(
      db,
      `SELECT c.*, u.name AS creator_name,
              (SELECT COUNT(*) FROM items i WHERE i.collection_id = c.id) AS item_count,
              (SELECT COUNT(*) FROM collection_members m WHERE m.collection_id = c.id) AS member_count
         FROM collections c LEFT JOIN users u ON u.id = c.created_by
        WHERE ?1 OR c.created_by = ?2
           OR EXISTS (SELECT 1 FROM collection_editors e WHERE e.collection_id = c.id AND e.user_id = ?2)
        ORDER BY c.created_at DESC`,
      isAdmin(user) ? 1 : 0,
      user.id
    );
    return {
      collections: rows.map((c) => ({
        ...serializeCollection(c),
        itemCount: c.item_count,
        memberCount: c.member_count,
        createdBy: c.created_by ? { id: c.created_by, name: c.creator_name } : null,
        mine: c.created_by === user.id,
        sharedWithMe: !isAdmin(user) && c.created_by !== user.id,
      })),
    };
  });

  route('POST', '/api/admin/collections', { auth: true }, async ({ db, body, user }) => {
    const name = str(body.name, 'name', { required: true, max: 120 });
    const description = str(body.description, 'description') || '';
    const expiresAt = timestamp(body.expiresAt, 'expiresAt');
    if (expiresAt === undefined) throw new HttpError(400, 'expiresAt is required');
    checkDeadline(await limitsForUser(db, user), expiresAt);
    const c = await first(
      db,
      'INSERT INTO collections (name, description, expires_at, published, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *',
      name,
      description,
      expiresAt,
      body.published ? 1 : 0,
      user.id,
      now()
    );
    return [201, { collection: serializeCollection(c) }];
  });

  // Everything about a collection for the people who manage it (owner, editors, admins).
  route('GET', '/api/admin/collections/:id', { auth: true }, async (ctx) => {
    const { db } = ctx;
    const c = await managedCollection(ctx, ctx.params.id);
    const seeChoices = true; // owners and co-managers see who chose what
    const ownerRights = ctx.access !== 'editor';
    const limits = await limitsFor(db, c);
    const people = await all(
      db,
      `SELECT u.* FROM collection_people p JOIN users u ON u.id = p.user_id
        WHERE p.collection_id = ? AND u.access_role != 'admin' ORDER BY u.name COLLATE NOCASE`,
      c.id
    );
    const [items, members, allocations, swipes, editors, creator, exclusions] = await Promise.all([
      all(
        db,
        `SELECT i.*,
                (SELECT COUNT(*) FROM swipes s WHERE s.item_id = i.id AND s.liked = 1) AS likes,
                (SELECT COUNT(*) FROM swipes s WHERE s.item_id = i.id AND s.liked = 0) AS passes,
                (SELECT COUNT(*) FROM allocations a WHERE a.item_id = i.id) AS allocated
           FROM items i WHERE i.collection_id = ? ORDER BY i.id`,
        c.id
      ),
      all(
        db,
        `SELECT u.*,
                (SELECT COUNT(*) FROM swipes s JOIN items i ON i.id = s.item_id
                  WHERE i.collection_id = m.collection_id AND s.user_id = u.id) AS swiped
           FROM collection_members m JOIN users u ON u.id = m.user_id
          WHERE m.collection_id = ? ORDER BY u.name COLLATE NOCASE`,
        c.id
      ),
      all(
        db,
        `SELECT a.id, a.item_id, a.user_id, a.collected_at, u.name AS user_name, i.title AS item_title
           FROM allocations a
           JOIN items i ON i.id = a.item_id
           JOIN users u ON u.id = a.user_id
          WHERE i.collection_id = ? ORDER BY u.name COLLATE NOCASE, i.title COLLATE NOCASE`,
        c.id
      ),
      seeChoices
        ? all(
            db,
            `SELECT s.user_id, s.item_id, s.liked FROM swipes s
               JOIN items i ON i.id = s.item_id
               JOIN collection_members m ON m.collection_id = i.collection_id AND m.user_id = s.user_id
              WHERE i.collection_id = ?`,
            c.id
          )
        : [],
      all(
        db,
        `SELECT u.id, u.name, u.email, e.can_like FROM collection_editors e JOIN users u ON u.id = e.user_id
          WHERE e.collection_id = ? ORDER BY u.name COLLATE NOCASE`,
        c.id
      ),
      c.created_by ? first(db, 'SELECT id, name FROM users WHERE id = ?', c.created_by) : null,
      seeChoices
        ? all(
            db,
            `SELECT x.user_id, x.item_id, u.name AS user_name, i.title AS item_title
               FROM allocation_exclusions x JOIN items i ON i.id = x.item_id JOIN users u ON u.id = x.user_id
              WHERE i.collection_id = ? ORDER BY u.name COLLATE NOCASE, i.title COLLATE NOCASE`,
            c.id
          )
        : [],
    ]);
    return {
      collection: serializeCollection(c),
      seeChoices,
      createdBy: creator ? { id: creator.id, name: creator.name } : null,
      editors: editors.map((e) => ({ id: e.id, name: e.name, email: e.email, canLike: e.can_like !== 0 })),
      allocationRound: c.allocation_round || 0,
      canReopen: canReopen(ctx.user, c),
      removed: exclusions.map((x) => ({ userId: x.user_id, userName: x.user_name, itemId: x.item_id, itemTitle: x.item_title })),
      access: ctx.access,
      canAllocate: true,
      canDelete: ownerRights,
      canManageEditors: ownerRights,
      items: items.map((i) => ({ ...serializeItem(i), likes: i.likes, passes: i.passes, allocated: i.allocated })),
      members: members.map((u) => ({
        ...userFor(ctx, u),
        swiped: u.swiped,
        canLike: !editors.some((e) => e.id === u.id && e.can_like === 0),
      })),
      people: people.map((u) => userFor(ctx, u)),
      limits,
      deletesAt: c.finalized_at !== null && limits.deleteAfterDays != null ? c.finalized_at + limits.deleteAfterDays * DAY : null,
      choices: swipes.map((s) => ({ userId: s.user_id, itemId: s.item_id, liked: !!s.liked })),
      allocations: (seeChoices ? allocations : []).map((a) => ({
        id: a.id,
        itemId: a.item_id,
        itemTitle: a.item_title,
        userId: a.user_id,
        userName: a.user_name,
        collected: a.collected_at !== null,
        collectedAt: a.collected_at,
      })),
    };
  });

  route('PATCH', '/api/admin/collections/:id', { auth: true }, async (ctx) => {
    const { db, body } = ctx;
    const c = await managedCollection(ctx, ctx.params.id);
    const name = str(body.name, 'name', { max: 120 }) || c.name;
    const description = str(body.description, 'description') ?? c.description;
    const expiresAt = timestamp(body.expiresAt, 'expiresAt') ?? c.expires_at;
    if (expiresAt !== c.expires_at) checkDeadline(await limitsFor(db, c), expiresAt);
    const published = body.published === undefined ? c.published : body.published ? 1 : 0;
    const resultsHidden = body.resultsHidden === undefined ? c.results_hidden : body.resultsHidden ? 1 : 0;
    const stmts = [];
    // Moving the deadline into the future re-opens a closed collection.
    let finalizedAt = c.finalized_at;
    if (finalizedAt !== null && expiresAt > now()) {
      stmts.push(...(await reopenStatements(ctx, c)));
      finalizedAt = null;
    }
    stmts.push(
      db
        .prepare('UPDATE collections SET name = ?, description = ?, expires_at = ?, published = ?, finalized_at = ?, results_hidden = ? WHERE id = ?')
        .bind(name, description, expiresAt, published, finalizedAt, resultsHidden, c.id)
    );
    await db.batch(stmts);
    await finalizeDue(db);
    return { collection: serializeCollection(await getCollection(db, c.id)) };
  });

  route('POST', '/api/admin/collections/:id/reopen', { auth: true }, async (ctx) => {
    const { db, body } = ctx;
    const c = await managedCollection(ctx, ctx.params.id);
    if (c.finalized_at === null) throw new HttpError(409, 'This collection is not closed');
    const expiresAt = timestamp(body.expiresAt, 'expiresAt');
    if (expiresAt === undefined || expiresAt <= now()) throw new HttpError(400, 'Choose a new deadline in the future');
    checkDeadline(await limitsFor(db, c), expiresAt);
    await db.batch([
      ...(await reopenStatements(ctx, c)),
      db.prepare('UPDATE collections SET expires_at = ?, finalized_at = NULL, published = 1 WHERE id = ?').bind(expiresAt, c.id),
    ]);
    return { collection: serializeCollection(await getCollection(db, c.id)) };
  });

  route('POST', '/api/admin/collections/:id/close', { auth: true }, async (ctx) => {
    const { db } = ctx;
    const c = await managedCollection(ctx, ctx.params.id);
    if (!c.published) throw new HttpError(409, 'Publish the collection before closing it');
    if (c.expires_at > now()) await run(db, 'UPDATE collections SET expires_at = ? WHERE id = ?', now(), c.id);
    await finalizeCollection(db, c.id);
    return { collection: serializeCollection(await getCollection(db, c.id)) };
  });

  // Admins can throw away a collection's allocation and draw a new one. Items already picked up
  // stay with their person unless keepCollected is false.
  route('POST', '/api/admin/collections/:id/reallocate', { auth: true }, async (ctx) => {
    const { db, params, body, user } = ctx;
    const c = await managedCollection(ctx, params.id);
    if (c.finalized_at === null) throw new HttpError(409, 'This collection has not been allocated yet');
    // onlyFree: everyone keeps what they have and only free units (e.g. taken away) are handed out.
    const onlyFree = body.onlyFree === true;
    await saveVersion(db, c, onlyFree ? 'Before handing out free items' : 'Before redoing the allocation', user.id);
    const keepCollected = onlyFree || body.keepCollected !== false;
    const kept = keepCollected
      ? await all(
          db,
          `SELECT a.item_id AS itemId, a.user_id AS userId FROM allocations a JOIN items i ON i.id = a.item_id
            WHERE i.collection_id = ?${onlyFree ? '' : ' AND a.collected_at IS NOT NULL'}`,
          c.id
        )
      : [];
    const { items, likes } = await allocationInput(db, c.id);
    const round = (c.allocation_round || 0) + 1;
    const fresh = allocate({ items, likes, seed: seedFor(c, round), fixed: kept });
    const insert = db.prepare('INSERT OR IGNORE INTO allocations (item_id, user_id) VALUES (?, ?)');
    const clear = onlyFree
      ? [] // everyone keeps what they have
      : [
          db
            .prepare(
              `DELETE FROM allocations WHERE item_id IN (SELECT id FROM items WHERE collection_id = ?)${keepCollected ? ' AND collected_at IS NULL' : ''}`
            )
            .bind(c.id),
        ];
    await db.batch([
      ...clear,
      ...fresh.map((a) => insert.bind(a.itemId, a.userId)),
      db.prepare('UPDATE collections SET allocation_round = ?, finalized_at = ? WHERE id = ?').bind(round, now(), c.id),
      // Take-aways only steer this hand-out; afterwards they're forgotten.
      db.prepare('DELETE FROM allocation_exclusions WHERE item_id IN (SELECT id FROM items WHERE collection_id = ?)').bind(c.id),
    ]);
    return { collection: serializeCollection(await getCollection(db, c.id)), round, kept: kept.length, allocated: fresh.length };
  });

  // Admins can change a participant's choices, also after closing. A new hand-out uses them.
  route('PUT', '/api/admin/collections/:id/choices', { auth: true }, async (ctx) => {
    const { db, params, body } = ctx;
    const c = await managedCollection(ctx, params.id);
    const userId = Number(body.userId);
    const itemId = Number(body.itemId);
    const item = await first(db, 'SELECT id FROM items WHERE id = ? AND collection_id = ?', itemId, c.id);
    if (!item) throw new HttpError(404, 'Item not found in this collection');
    const member = await first(db, 'SELECT 1 AS ok FROM collection_members WHERE collection_id = ? AND user_id = ?', c.id, userId);
    if (!member) throw new HttpError(400, 'That person is not a participant of this collection');
    if (await first(db, 'SELECT 1 AS ok FROM collection_editors WHERE collection_id = ? AND user_id = ? AND can_like = 0', c.id, userId)) {
      throw new HttpError(400, 'This co-manager may not like items in this collection');
    }
    if (body.liked === null) {
      await run(db, 'DELETE FROM swipes WHERE user_id = ? AND item_id = ?', userId, itemId);
    } else if (typeof body.liked === 'boolean') {
      await run(
        db,
        `INSERT INTO swipes (user_id, item_id, liked, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, item_id) DO UPDATE SET liked = excluded.liked`,
        userId,
        itemId,
        body.liked ? 1 : 0,
        now()
      );
    } else {
      throw new HttpError(400, 'liked must be true, false or null');
    }
    return { ok: true };
  });

  // Admins can take allocated items away from someone. The units become free, and that person
  // is skipped for those items in later (re)allocations.
  route('POST', '/api/admin/collections/:id/release', { auth: true }, async (ctx) => {
    const { db, params, body, user } = ctx;
    const c = await managedCollection(ctx, params.id);
    if (!Array.isArray(body.allocationIds) || !body.allocationIds.length) {
      throw new HttpError(400, 'allocationIds must be a non-empty array');
    }
    const rows = [];
    for (const id of new Set(body.allocationIds.map(Number))) {
      const a = await first(
        db,
        'SELECT a.id, a.item_id, a.user_id FROM allocations a JOIN items i ON i.id = a.item_id WHERE a.id = ? AND i.collection_id = ?',
        id,
        c.id
      );
      if (!a) throw new HttpError(404, `Allocation ${id} not found in this collection`);
      rows.push(a);
    }
    await saveVersion(db, c, rows.length === 1 ? 'Before taking an item away' : `Before taking ${rows.length} items away`, user.id);
    const exclude = db.prepare('INSERT OR IGNORE INTO allocation_exclusions (item_id, user_id, created_at) VALUES (?, ?, ?)');
    const remove = db.prepare('DELETE FROM allocations WHERE id = ?');
    await db.batch(rows.flatMap((a) => [exclude.bind(a.item_id, a.user_id, now()), remove.bind(a.id)]));
    return { ok: true, released: rows.length };
  });

  // Undo a take-away: the person may get the item again in a later (re)allocation.
  route('POST', '/api/admin/collections/:id/unrelease', { auth: true }, async (ctx) => {
    const { db, params, body } = ctx;
    const c = await managedCollection(ctx, params.id);
    const r = await run(
      db,
      'DELETE FROM allocation_exclusions WHERE user_id = ? AND item_id IN (SELECT id FROM items WHERE id = ? AND collection_id = ?)',
      Number(body.userId),
      Number(body.itemId),
      c.id
    );
    if (!r.meta.changes) throw new HttpError(404, 'Nothing to undo');
    return { ok: true };
  });

  // ---------- allocation versions ----------

  async function closedCollection(ctx, id) {
    const c = await managedCollection(ctx, id);
    if (c.finalized_at === null) throw new HttpError(409, 'This collection has not been allocated yet');
    return c;
  }

  route('GET', '/api/admin/collections/:id/allocation', { auth: true }, async (ctx) => {
    return allocationSnapshot(ctx.db, await closedCollection(ctx, ctx.params.id));
  });

  route('GET', '/api/admin/collections/:id/allocation/versions', { auth: true }, async (ctx) => {
    const { db, params } = ctx;
    const c = await managedCollection(ctx, params.id);
    const rows = await all(
      db,
      `SELECT v.id, v.label, v.created_at, v.data, u.name AS by_name
         FROM allocation_versions v LEFT JOIN users u ON u.id = v.created_by
        WHERE v.collection_id = ? ORDER BY v.created_at DESC, v.id DESC`,
      c.id
    );
    return {
      versions: rows.map((v) => {
        let count = 0;
        try {
          count = JSON.parse(v.data).allocations.length;
        } catch {
          // ignore unreadable data
        }
        return { id: v.id, label: v.label, createdAt: v.created_at, by: v.by_name, items: count };
      }),
    };
  });

  route('GET', '/api/admin/collections/:id/allocation/versions/:vid', { auth: true }, async (ctx) => {
    const { db, params } = ctx;
    const c = await managedCollection(ctx, params.id);
    const v = await first(db, 'SELECT data FROM allocation_versions WHERE id = ? AND collection_id = ?', Number(params.vid), c.id);
    if (!v) throw new HttpError(404, 'Version not found');
    return JSON.parse(v.data);
  });

  route('POST', '/api/admin/collections/:id/allocation/versions/:vid/restore', { auth: true }, async (ctx) => {
    const { db, params, user } = ctx;
    const c = await closedCollection(ctx, params.id);
    const v = await first(db, 'SELECT data FROM allocation_versions WHERE id = ? AND collection_id = ?', Number(params.vid), c.id);
    if (!v) throw new HttpError(404, 'Version not found');
    await saveVersion(db, c, 'Before restoring a version', user.id);
    return applySnapshot(db, c, JSON.parse(v.data));
  });

  // Removes the whole allocation (who gets what, pickups and take-aways). A version is saved first.
  route('POST', '/api/admin/collections/:id/allocation/reset', { auth: true }, async (ctx) => {
    const { db, params, user } = ctx;
    const c = await closedCollection(ctx, params.id);
    await saveVersion(db, c, 'Before reset', user.id);
    const r = await run(db, 'DELETE FROM allocations WHERE item_id IN (SELECT id FROM items WHERE collection_id = ?)', c.id);
    await run(db, 'DELETE FROM allocation_exclusions WHERE item_id IN (SELECT id FROM items WHERE collection_id = ?)', c.id);
    return { ok: true, removed: r.meta.changes };
  });

  route('POST', '/api/admin/collections/:id/allocation/import', { auth: true }, async (ctx) => {
    const { db, params, body, user } = ctx;
    const c = await closedCollection(ctx, params.id);
    // Validate before saving a version, so a wrong file changes nothing.
    if (!body || body.format !== VERSION_FORMAT) throw new HttpError(400, 'This is not a Swipio allocation file');
    if (body.collection && Number(body.collection.id) !== c.id) {
      throw new HttpError(400, `This file belongs to another collection ("${body.collection.name}")`);
    }
    await saveVersion(db, c, 'Before importing a file', user.id);
    return applySnapshot(db, c, body);
  });

  route('DELETE', '/api/admin/collections/:id', { auth: true }, async (ctx) => {
    const { db } = ctx;
    const c = await managedCollection(ctx, ctx.params.id, { ownerOnly: true });
    await db.batch([
      db
        .prepare('DELETE FROM images WHERE id IN (SELECT image_id FROM items WHERE collection_id = ? AND image_id IS NOT NULL)')
        .bind(c.id),
      db.prepare('DELETE FROM collections WHERE id = ?').bind(c.id),
    ]);
    return { ok: true };
  });

  route('PUT', '/api/admin/collections/:id/members', { auth: true }, async (ctx) => {
    const { db, body } = ctx;
    const c = await managedCollection(ctx, ctx.params.id);
    if (!Array.isArray(body.userIds)) throw new HttpError(400, 'userIds must be an array');
    const ids = [...new Set(body.userIds.map(Number))];
    for (const id of ids) {
      const u = await first(db, 'SELECT access_role FROM users WHERE id = ?', id);
      if (!u) throw new HttpError(400, `Unknown user ${id}`);
      if (u.access_role === 'admin') throw new HttpError(400, "Admins can't take part in collections");
      const invited = await first(
        db,
        `SELECT 1 AS ok FROM collection_people WHERE collection_id = ?1 AND user_id = ?2
         UNION SELECT 1 FROM collection_members WHERE collection_id = ?1 AND user_id = ?2`,
        c.id,
        id
      );
      if (!invited) throw new HttpError(400, 'Invite this person to the collection first');
    }
    const add = db.prepare('INSERT INTO collection_members (collection_id, user_id) VALUES (?, ?)');
    await db.batch([
      db.prepare('DELETE FROM collection_members WHERE collection_id = ?').bind(c.id),
      ...ids.map((id) => add.bind(c.id, id)),
    ]);
    return { ok: true, userIds: ids };
  });

  // Take someone off the collection's People list altogether (and out of the participants).
  route('DELETE', '/api/admin/collections/:id/people/:userId', { auth: true }, async (ctx) => {
    const { db, params } = ctx;
    const c = await managedCollection(ctx, params.id);
    const userId = Number(params.userId);
    if (userId === c.created_by) throw new HttpError(400, 'The maker of the collection cannot be removed');
    await db.batch([
      db.prepare('DELETE FROM collection_people WHERE collection_id = ? AND user_id = ?').bind(c.id, userId),
      db.prepare('DELETE FROM collection_members WHERE collection_id = ? AND user_id = ?').bind(c.id, userId),
      db.prepare('DELETE FROM collection_editors WHERE collection_id = ? AND user_id = ?').bind(c.id, userId),
    ]);
    return { ok: true };
  });

  // The owner (or an admin) chooses which participants may co-manage this collection.
  route('PUT', '/api/admin/collections/:id/editors', { auth: true }, async (ctx) => {
    const { db, body } = ctx;
    const c = await managedCollection(ctx, ctx.params.id, { ownerOnly: true });
    // Either { userIds: [...] } or { editors: [{ id, canLike }] }; canLike defaults to true.
    const list = Array.isArray(body.editors)
      ? body.editors.map((e) => ({ id: Number(e?.id), canLike: e?.canLike !== false }))
      : Array.isArray(body.userIds)
        ? body.userIds.map((id) => ({ id: Number(id), canLike: true }))
        : null;
    if (!list) throw new HttpError(400, 'userIds must be an array');
    const canLike = new Map(list.filter((e) => e.id !== c.created_by).map((e) => [e.id, e.canLike]));
    const ids = [...canLike.keys()];
    for (const id of ids) {
      const member = await first(db, 'SELECT 1 AS ok FROM collection_members WHERE collection_id = ? AND user_id = ?', c.id, id);
      if (!member) throw new HttpError(400, 'Only participants of this collection can be made co-managers');
    }
    const add = db.prepare('INSERT INTO collection_editors (collection_id, user_id, can_like) VALUES (?, ?, ?)');
    await db.batch([
      db.prepare('DELETE FROM collection_editors WHERE collection_id = ?').bind(c.id),
      ...ids.map((id) => add.bind(c.id, id, canLike.get(id) ? 1 : 0)),
    ]);
    return { ok: true, userIds: ids };
  });

  // ---------- admin: items ----------

  route('POST', '/api/admin/collections/:id/items', { auth: true }, async (ctx) => {
    const { db, body } = ctx;
    const c = await managedCollection(ctx, ctx.params.id);
    const title = str(body.title, 'title', { required: true, max: 120 });
    const description = str(body.description, 'description') || '';
    const qty = quantity(body.quantity) ?? 1;
    const group = str(body.group, 'group', { max: 60 }) || null;
    const url = imageUrl(body.imageUrl);
    const limits = await limitsFor(db, c);
    if (limits.maxItems != null) {
      const { n } = await first(db, 'SELECT COUNT(*) AS n FROM items WHERE collection_id = ?', c.id);
      if (n >= limits.maxItems) {
        throw new HttpError(403, `This collection is full: at most ${limits.maxItems} items on the ${limits.planName} plan`);
      }
    }
    const imageId = await storeImage(db, body.image, photoLimitBytes(limits));
    const item = await first(
      db,
      `INSERT INTO items (collection_id, title, description, image_id, image_url, quantity, product_group, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      c.id,
      title,
      description,
      imageId,
      imageId ? null : url,
      qty,
      group,
      now()
    );
    return [201, { item: serializeItem(item) }];
  });

  route('PATCH', '/api/admin/items/:id', { auth: true }, async (ctx) => {
    const { db, body } = ctx;
    const item = await managedItem(ctx, ctx.params.id);
    const title = str(body.title, 'title', { max: 120 }) || item.title;
    const description = str(body.description, 'description') ?? item.description;
    const qty = quantity(body.quantity) ?? item.quantity;
    // An empty group removes it; leaving the field out keeps the current one.
    const group = body.group === undefined ? item.product_group : str(body.group, 'group', { max: 60 }) || null;
    const url = body.imageUrl ? imageUrl(body.imageUrl) : undefined;
    let imageId = item.image_id;
    let imgUrl = item.image_url;
    const uploaded = await storeImage(db, body.image, photoLimitBytes(await limitsFor(db, await getCollection(db, item.collection_id))));
    if (uploaded) [imageId, imgUrl] = [uploaded, null];
    else if (body.removeImage === 'true' || body.removeImage === true) [imageId, imgUrl] = [null, null];
    else if (url) [imageId, imgUrl] = [null, url];
    const updated = await first(
      db,
      'UPDATE items SET title = ?, description = ?, quantity = ?, image_id = ?, image_url = ?, product_group = ? WHERE id = ? RETURNING *',
      title,
      description,
      qty,
      imageId,
      imgUrl,
      group,
      item.id
    );
    if (item.image_id && item.image_id !== imageId) await deleteImage(db, item.image_id);
    return { item: serializeItem(updated) };
  });

  route('DELETE', '/api/admin/items/:id', { auth: true }, async (ctx) => {
    const { db } = ctx;
    const item = await managedItem(ctx, ctx.params.id);
    await run(db, 'DELETE FROM items WHERE id = ?', item.id);
    await deleteImage(db, item.image_id);
    return { ok: true };
  });

  // Ticking items off as picked up: whoever manages the collection.
  route('PATCH', '/api/admin/allocations/:id', { auth: true }, async (ctx) => {
    const { db, params, body } = ctx;
    const a = await first(db, 'SELECT i.collection_id FROM allocations a JOIN items i ON i.id = a.item_id WHERE a.id = ?', Number(params.id));
    if (!a) throw new HttpError(404, 'Allocation not found');
    await managedCollection(ctx, a.collection_id);
    const r = await run(
      db,
      'UPDATE allocations SET collected_at = ? WHERE id = ?',
      body.collected ? now() : null,
      Number(params.id)
    );
    if (!r.meta.changes) throw new HttpError(404, 'Allocation not found');
    return { ok: true };
  });

  // ---------- request handling ----------

  function cors(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '*')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!allowed.includes('*') && !allowed.includes(origin)) return {};
    return {
      'Access-Control-Allow-Origin': allowed.includes('*') ? '*' : origin,
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
  }

  const json = (body, status, headers) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

  async function fetch(request, env) {
    const headers = cors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    const url = new URL(request.url);
    try {
      const db = env.DB;
      let params;
      const match = routes.find((r) => {
        if (r.method !== request.method) return false;
        const m = url.pathname.match(r.re);
        if (m) params = m.groups || {};
        return !!m;
      });
      if (!match) throw new HttpError(404, 'Not found');

      const ctx = { req: request, env, url, db, params, user: null, tokenHash: null, body: {} };
      const bearer = (request.headers.get('Authorization') || '').match(/^Bearer\s+(\S+)$/i);
      if (bearer) {
        ctx.tokenHash = await auth.sha256(bearer[1]);
        ctx.user = await first(
          db,
          `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.expires_at > ? AND u.blocked_at IS NULL`,
          ctx.tokenHash,
          now()
        );
      }
      if ((match.opts.auth || match.opts.role) && !ctx.user) throw new HttpError(401, 'Please log in');
      if (match.opts.role === 'admin' && !isAdmin(ctx.user)) {
        throw new HttpError(403, "You don't have permission to do this");
      }
      if (request.method !== 'GET') ctx.body = await readBody(request);

      if (url.pathname.startsWith('/api/collections') || url.pathname.startsWith('/api/admin')) {
        await finalizeDue(db);
      }

      const result = await match.handler(ctx);
      if (result instanceof Response) {
        for (const [k, v] of Object.entries(headers)) result.headers.set(k, v);
        return result;
      }
      const [status, body] = Array.isArray(result) ? result : [200, result];
      return json(body, status, headers);
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(err);
      return json({ error: status >= 500 ? 'Something went wrong' : err.message }, status, headers);
    }
  }

  /** Deletes closed collections whose plan says they should be removed by now. */
  async function deleteExpired(db) {
    const due = await all(
      db,
      `SELECT c.id FROM collections c
         LEFT JOIN users u ON u.id = c.created_by
         JOIN plans p ON p.id = COALESCE(u.plan, 'free')
        WHERE c.finalized_at IS NOT NULL
          AND COALESCE(u.access_role, 'creator') != 'admin'
          AND p.delete_after_days IS NOT NULL
          AND c.finalized_at + p.delete_after_days * ? <= ?`,
      DAY,
      now()
    );
    for (const { id } of due) {
      await db.batch([
        db.prepare('DELETE FROM images WHERE id IN (SELECT image_id FROM items WHERE collection_id = ? AND image_id IS NOT NULL)').bind(id),
        db.prepare('DELETE FROM collections WHERE id = ?').bind(id),
      ]);
    }
    return due.length;
  }

  async function scheduled(event, env) {
    await finalizeDue(env.DB);
    await deleteExpired(env.DB);
  }

  return { fetch, scheduled, finalizeDue, deleteExpired };
}
