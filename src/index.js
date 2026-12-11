// Blockaburra API — original starter code for Cloudflare Workers + D1.
// No dependencies. Secrets come from Worker secrets / vars, never from code.
//
// Required binding: DB (D1)
// Vars: ALLOWED_ORIGIN (e.g. https://blockaburra.is-a.dev)
// Optional B2 vars: B2_BUCKET, B2_ENDPOINT, B2_REGION
// Optional B2 secrets (wrangler secret put): B2_KEY_ID, B2_APPLICATION_KEY

const SESSION_COOKIE = "blockaburra_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const PBKDF2_ITERATIONS = 100000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      const route = matchRoute(request.method, url.pathname);
      if (!route) return json({ error: "Not found" }, 404, cors);
      if (route.name !== "health" && !env.DB) {
        return json({ error: "Database binding DB is not configured" }, 500, cors);
      }
      return await route.handler(request, env, url, cors, route.params);
    } catch (err) {
      console.error(err);
      return json({ error: "Internal server error" }, 500, cors);
    }
  },
};

function matchRoute(method, path) {
  const routes = [
    ["GET", /^\/api\/health$/, "health", health],
    ["POST", /^\/api\/auth\/register$/, "register", register],
    ["POST", /^\/api\/auth\/login$/, "login", login],
    ["POST", /^\/api\/auth\/logout$/, "logout", logout],
    ["GET", /^\/api\/auth\/me$/, "me", me],
    ["GET", /^\/api\/projects$/, "listProjects", listProjects],
    ["POST", /^\/api\/projects$/, "createProject", createProject],
    ["GET", /^\/api\/projects\/(\d+)$/, "getProject", getProject],
    ["PATCH", /^\/api\/projects\/(\d+)$/, "updateProject", updateProject],
    ["DELETE", /^\/api\/projects\/(\d+)$/, "deleteProject", deleteProject],
    ["GET", /^\/api\/projects\/(\d+)\/comments$/, "listComments", listComments],
    ["POST", /^\/api\/projects\/(\d+)\/comments$/, "createComment", createComment],
    ["POST", /^\/api\/projects\/(\d+)\/like$/, "toggleLike", (r, e, u, c, p) => toggleReaction(r, e, u, c, p, "likes")],
    ["POST", /^\/api\/projects\/(\d+)\/favourite$/, "toggleFavourite", (r, e, u, c, p) => toggleReaction(r, e, u, c, p, "favourites")],
    ["POST", /^\/api\/uploads\/presign$/, "presignUpload", presignUpload],
    // Home-app compatible v1 surface (original implementation)
    ["GET", /^\/api\/v1\/?$/, "v1root", (r,e,u,c)=>json({ok:true,service:"blockaburra-api",version:1},200,c)],
    ["GET", /^\/api\/v1\/projects\/frontpage$/, "frontpage", v1Frontpage],
    ["GET", /^\/api\/v1\/projects\/getprojects$/, "v1projects", (r,e,u,c)=>v1ProjectList(r,e,u,c)],
    ["GET", /^\/api\/v1\/projects\/searchprojects$/, "v1search", (r,e,u,c)=>v1ProjectList(r,e,u,c)],
    ["GET", /^\/api\/v1\/projects\/getprojectsbyauthor$/, "v1byauthor", (r,e,u,c)=>v1ProjectList(r,e,u,c)],
    ["GET", /^\/api\/v1\/projects\/searchusers$/, "v1searchusers", v1SearchUsers],
    ["GET", /^\/api\/v1\/projects\/getremixes$/, "v1remixes", (r,e,u,c)=>json([],200,c)],
    ["GET", /^\/api\/v1\/projects\/canuploadprojects$/, "canupload", (r,e,u,c)=>json({canUpload:true},200,c)],
    ["GET", /^\/api\/v1\/projects\/canviewprojects$/, "canview", (r,e,u,c)=>json({viewing:true},200,c)],
    ["GET", /^\/api\/v1\/projects\/getproject$/, "v1getproject", v1GetProject],
    ["GET", /^\/api\/v1\/misc\/getStats$/, "stats", v1Stats],
    ["POST", /^\/api\/v1\/users\/createAccount$/, "v1create", v1CreateAccount],
    ["POST", /^\/api\/v1\/users\/passwordlogin$/, "v1login", v1PasswordLogin],
    ["POST", /^\/api\/v1\/users\/logout$/, "v1logout", logout],
    ["GET", /^\/api\/v1\/users\/userfromcode$/, "v1fromcode", v1UserFromCode],
    ["GET", /^\/api\/v1\/users\/extrainfostatus$/, "v1extra", (r,e,u,c)=>json({birthdayEntered:true,countryEntered:true,isEmailVerified:true},200,c)],
    ["GET", /^\/api\/v1\/users\/userexists$/, "v1exists", v1UserExists],
    ["GET", /^\/api\/v1\/users\/profile$/, "v1profile", v1Profile],
    ["GET", /^\/api\/v1\/users\/getusername$/, "v1username", v1GetUsername],
    ["GET", /^\/api\/v1\/users\/getpfp$/, "v1pfp", v1Pfp],
    ["GET", /^\/api\/v1\/users\/getMyFeed$/, "v1feed", (r,e,u,c)=>json({feed:[]},200,c)],
    ["GET", /^\/api\/v1\/users\/getmessages$/, "v1msgs", (r,e,u,c)=>json({messages:[]},200,c)],
  ];
  for (const [m, pattern, name, handler] of routes) {
    if (m !== method) continue;
    const match = path.match(pattern);
    if (match) return { name, handler, params: match.slice(1) };
  }
  return null;
}

// ---------- helpers ----------

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  const headers = { Vary: "Origin" };
  if (origin && allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
  }
  return headers;
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

function cleanString(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function isValidUsername(v) {
  return /^[A-Za-z0-9_-]{3,24}$/.test(v);
}

function isValidEmail(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 254;
}

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function sha256Hex(text) {
  return bytesToHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function hashPassword(password, saltHex) {
  const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    key,
    256
  );
  return { salt: bytesToHex(salt), hash: bytesToHex(bits) };
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function sessionCookie(token, maxAge = SESSION_TTL_SECONDS) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function getSessionToken(request) {
  const cookie = request.headers.get("Cookie") || "";
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return rest.join("=");
  }
  return null;
}

async function createSession(env, userId) {
  const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, userId, expiresAt)
    .run();
  return token;
}

async function currentUser(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") && auth.length > 7 ? auth.slice(7) : getSessionToken(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.username, u.email, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > datetime('now')`
  ).bind(tokenHash).first();
  return row || null;
}

async function requireUser(request, env, cors) {
  const user = await currentUser(request, env);
  if (!user) return { error: json({ error: "Login required" }, 401, cors) };
  return { user };
}

function publicUser(user) {
  return { id: user.id, username: user.username, email: user.email, createdAt: user.created_at };
}

// ---------- routes ----------

function health(request, env, url, cors) {
  return json({ ok: true, service: "blockaburra-api", databaseConfigured: Boolean(env.DB) }, 200, cors);
}

async function register(request, env, url, cors) {
  const body = await readJson(request);
  if (!body) return json({ error: "Invalid JSON" }, 400, cors);
  const username = cleanString(body.username, 24);
  const email = cleanString(body.email, 254).toLowerCase();
  const password = typeof body.password === "string" ? body.password : "";
  if (!isValidUsername(username)) return json({ error: "Username must be 3-24 letters, numbers, _ or -" }, 400, cors);
  if (!isValidEmail(email)) return json({ error: "Enter a valid email address" }, 400, cors);
  if (password.length < 10 || password.length > 200) {
    return json({ error: "Password must be at least 10 characters" }, 400, cors);
  }

  const existing = await env.DB.prepare(
    "SELECT id FROM users WHERE username = ? COLLATE NOCASE OR email = ?"
  ).bind(username, email).first();
  if (existing) return json({ error: "Username or email is already taken" }, 409, cors);

  const { salt, hash } = await hashPassword(password);
  const result = await env.DB.prepare(
    "INSERT INTO users (username, email, password_salt, password_hash) VALUES (?, ?, ?, ?)"
  ).bind(username, email, salt, hash).run();

  const userId = result.meta.last_row_id;
  const token = await createSession(env, userId);
  return json(
    { user: { id: userId, username, email } },
    201,
    { ...cors, "Set-Cookie": sessionCookie(token) }
  );
}

async function login(request, env, url, cors) {
  const body = await readJson(request);
  if (!body) return json({ error: "Invalid JSON" }, 400, cors);
  const identifier = cleanString(body.usernameOrEmail || body.username || body.email, 254);
  const password = typeof body.password === "string" ? body.password : "";
  if (!identifier || !password) return json({ error: "Enter your username/email and password" }, 400, cors);

  const user = await env.DB.prepare(
    "SELECT * FROM users WHERE username = ? COLLATE NOCASE OR email = ?"
  ).bind(identifier, identifier.toLowerCase()).first();
  if (!user) return json({ error: "Invalid login details" }, 401, cors);

  const { hash } = await hashPassword(password, user.password_salt);
  if (!timingSafeEqual(hash, user.password_hash)) {
    return json({ error: "Invalid login details" }, 401, cors);
  }

  const token = await createSession(env, user.id);
  return json({ user: publicUser(user) }, 200, { ...cors, "Set-Cookie": sessionCookie(token) });
}

async function logout(request, env, url, cors) {
  const token = getSessionToken(request);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(await sha256Hex(token))
      .run();
  }
  return json({ ok: true }, 200, { ...cors, "Set-Cookie": sessionCookie("", 0) });
}

async function me(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  return json({ user: publicUser(user) }, 200, cors);
}

async function listProjects(request, env, url, cors) {
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "24", 10) || 24, 1), 100);
  const offset = Math.max(parseInt(url.searchParams.get("offset") || "0", 10) || 0, 0);
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.title, p.description, p.project_url, p.thumbnail_url, p.created_at, p.updated_at,
            u.username AS author,
            (SELECT COUNT(*) FROM likes l WHERE l.project_id = p.id) AS like_count,
            (SELECT COUNT(*) FROM comments c WHERE c.project_id = p.id) AS comment_count
       FROM projects p JOIN users u ON u.id = p.user_id
      WHERE p.is_public = 1
      ORDER BY p.created_at DESC
      LIMIT ? OFFSET ?`
  ).bind(limit, offset).all();
  return json({ projects: results }, 200, cors);
}

function validateProjectFields(body, partial = false) {
  const fields = {};
  if (!partial || body.title !== undefined) {
    fields.title = cleanString(body.title, 120);
    if (!fields.title) return { error: "Title is required" };
  }
  if (body.description !== undefined) fields.description = cleanString(body.description, 2000);
  for (const key of ["projectUrl", "thumbnailUrl"]) {
    if (body[key] !== undefined) {
      const value = cleanString(body[key], 1000);
      if (value && !/^https:\/\//.test(value)) return { error: `${key} must start with https://` };
      fields[key === "projectUrl" ? "project_url" : "thumbnail_url"] = value || null;
    }
  }
  if (body.isPublic !== undefined) fields.is_public = body.isPublic ? 1 : 0;
  return { fields };
}

async function createProject(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  const body = await readJson(request);
  if (!body) return json({ error: "Invalid JSON" }, 400, cors);
  const { fields, error: validationError } = validateProjectFields(body);
  if (validationError) return json({ error: validationError }, 400, cors);

  const result = await env.DB.prepare(
    `INSERT INTO projects (user_id, title, description, project_url, thumbnail_url, is_public)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    user.id,
    fields.title,
    fields.description || "",
    fields.project_url || null,
    fields.thumbnail_url || null,
    fields.is_public === undefined ? 1 : fields.is_public
  ).run();
  return json({ project: { id: result.meta.last_row_id, title: fields.title, author: user.username } }, 201, cors);
}

async function getProject(request, env, url, cors, [id]) {
  const project = await env.DB.prepare(
    `SELECT p.*, u.username AS author,
            (SELECT COUNT(*) FROM likes l WHERE l.project_id = p.id) AS like_count,
            (SELECT COUNT(*) FROM favourites f WHERE f.project_id = p.id) AS favourite_count
       FROM projects p JOIN users u ON u.id = p.user_id
      WHERE p.id = ? AND p.is_public = 1`
  ).bind(Number(id)).first();
  if (!project) return json({ error: "Project not found" }, 404, cors);
  return json({ project }, 200, cors);
}

async function ownedProject(env, id, userId) {
  return env.DB.prepare("SELECT * FROM projects WHERE id = ? AND user_id = ?")
    .bind(Number(id), userId)
    .first();
}

async function updateProject(request, env, url, cors, [id]) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  if (!(await ownedProject(env, id, user.id))) return json({ error: "Project not found" }, 404, cors);
  const body = await readJson(request);
  if (!body) return json({ error: "Invalid JSON" }, 400, cors);
  const { fields, error: validationError } = validateProjectFields(body, true);
  if (validationError) return json({ error: validationError }, 400, cors);
  const entries = Object.entries(fields);
  if (!entries.length) return json({ error: "Nothing to update" }, 400, cors);

  const assignments = entries.map(([key]) => `${key} = ?`).join(", ");
  await env.DB.prepare(`UPDATE projects SET ${assignments}, updated_at = datetime('now') WHERE id = ?`)
    .bind(...entries.map(([, value]) => value), Number(id))
    .run();
  return json({ ok: true }, 200, cors);
}

async function deleteProject(request, env, url, cors, [id]) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  const result = await env.DB.prepare("DELETE FROM projects WHERE id = ? AND user_id = ?")
    .bind(Number(id), user.id)
    .run();
  if (!result.meta.changes) return json({ error: "Project not found" }, 404, cors);
  return json({ ok: true }, 200, cors);
}

async function listComments(request, env, url, cors, [id]) {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.body, c.created_at, u.username AS author
       FROM comments c JOIN users u ON u.id = c.user_id
      WHERE c.project_id = ?
      ORDER BY c.created_at ASC
      LIMIT 200`
  ).bind(Number(id)).all();
  return json({ comments: results }, 200, cors);
}

async function createComment(request, env, url, cors, [id]) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  const project = await env.DB.prepare("SELECT id FROM projects WHERE id = ? AND is_public = 1")
    .bind(Number(id)).first();
  if (!project) return json({ error: "Project not found" }, 404, cors);
  const body = await readJson(request);
  const text = body ? cleanString(body.body, 1000) : "";
  if (!text) return json({ error: "Comment cannot be empty" }, 400, cors);
  const result = await env.DB.prepare(
    "INSERT INTO comments (project_id, user_id, body) VALUES (?, ?, ?)"
  ).bind(Number(id), user.id, text).run();
  return json({ comment: { id: result.meta.last_row_id, body: text, author: user.username } }, 201, cors);
}

async function toggleReaction(request, env, url, cors, [id], table) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  const project = await env.DB.prepare("SELECT id FROM projects WHERE id = ? AND is_public = 1")
    .bind(Number(id)).first();
  if (!project) return json({ error: "Project not found" }, 404, cors);

  // Table name comes only from the fixed route definitions above.
  const existing = await env.DB.prepare(
    `SELECT 1 AS found FROM ${table} WHERE project_id = ? AND user_id = ?`
  ).bind(Number(id), user.id).first();
  if (existing) {
    await env.DB.prepare(`DELETE FROM ${table} WHERE project_id = ? AND user_id = ?`)
      .bind(Number(id), user.id).run();
    return json({ active: false }, 200, cors);
  }
  await env.DB.prepare(`INSERT INTO ${table} (project_id, user_id) VALUES (?, ?)`)
    .bind(Number(id), user.id).run();
  return json({ active: true }, 200, cors);
}

async function presignUpload(request, env, url, cors) {
  const { error } = await requireUser(request, env, cors);
  if (error) return error;
  const configured = env.B2_BUCKET && env.B2_ENDPOINT && env.B2_KEY_ID && env.B2_APPLICATION_KEY;
  if (!configured) {
    return json(
      {
        error: "Backblaze B2 uploads are not configured yet",
        todo: "Set B2_BUCKET and B2_ENDPOINT vars, then add B2_KEY_ID and B2_APPLICATION_KEY with wrangler secret put.",
      },
      501,
      cors
    );
  }
  // TODO: implement AWS Signature Version 4 presigning for B2's S3-compatible API.
  // Validate file name/type/size, generate a per-user object key, and return a
  // short-lived PUT URL. Never return the B2 application key to the browser.
  return json({ error: "B2 presigned uploads are stubbed in this starter" }, 501, cors);
}

// ---------- v1 home-compatible handlers ----------
function v1ProjectShape(p) {
  return {
    id: p.id, title: p.title, name: p.title, description: p.description || "",
    author: { id: p.user_id, username: p.author },
    date: Date.parse(p.created_at.replace(" ", "T") + "Z") || 0,
    lastUpdate: Date.parse(p.updated_at.replace(" ", "T") + "Z") || 0,
    featured: false, loves: p.like_count || 0, votes: p.like_count || 0, views: 0,
  };
}
async function v1FetchProjects(env, { author = null, query = null, limit = 20, offset = 0 } = {}) {
  let sql = `SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count
    FROM projects p JOIN users u ON u.id=p.user_id WHERE p.is_public=1`;
  const binds = [];
  if (author) { sql += " AND u.username=? COLLATE NOCASE"; binds.push(author); }
  if (query) { sql += " AND p.title LIKE ?"; binds.push(`%${query}%`); }
  sql += " ORDER BY p.created_at DESC LIMIT ? OFFSET ?";
  binds.push(limit, offset);
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return results.map(v1ProjectShape);
}
async function v1Frontpage(request, env, url, cors) {
  const latest = await v1FetchProjects(env, { limit: 20 });
  return json({ latest, featured: [], voted: latest, viewed: latest, tagged: [], suggested: [], selectedTag: "", blocked: [] }, 200, cors);
}
async function v1ProjectList(request, env, url, cors) {
  const page = Math.max(parseInt(url.searchParams.get("page") || "0", 10) || 0, 0);
  const author = url.searchParams.get("authorUsername");
  const query = url.searchParams.get("query");
  const list = await v1FetchProjects(env, { author, query: author ? null : query, limit: 20, offset: page * 20 });
  return json(list, 200, cors);
}
async function v1SearchUsers(request, env, url, cors) {
  const q = url.searchParams.get("query") || "";
  const { results } = await env.DB.prepare("SELECT id, username FROM users WHERE username LIKE ? LIMIT 20").bind(`%${q}%`).all();
  return json(results.map(u => ({ id: u.id, username: u.username, badges: [] })), 200, cors);
}
async function v1GetProject(request, env, url, cors) {
  const id = Number(url.searchParams.get("projectID"));
  if (url.searchParams.get("requestType") === "thumbnail") return v1Pfp(request, env, url, cors);
  const p = await env.DB.prepare(`SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count
    FROM projects p JOIN users u ON u.id=p.user_id WHERE p.id=? AND p.is_public=1`).bind(id).first();
  if (!p) return json({ error: "Project not found" }, 404, cors);
  return json(v1ProjectShape(p), 200, cors);
}
async function v1Stats(request, env, url, cors) {
  const u = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
  const p = await env.DB.prepare("SELECT COUNT(*) AS n FROM projects").first();
  return json({ users: u.n, projects: p.n }, 200, cors);
}
async function v1CreateAccount(request, env, url, cors) {
  const body = await readJson(request);
  if (!body) return json({ error: "InvalidJSON" }, 400, cors);
  const username = cleanString(body.username, 24);
  const email = cleanString(body.email, 254).toLowerCase() || `${username.toLowerCase()}@users.blockaburra.invalid`;
  const password = typeof body.password === "string" ? body.password : "";
  if (!isValidUsername(username)) return json({ error: "InvalidUsername" }, 400, cors);
  if (password.length < 8) return json({ error: "PasswordTooShort" }, 400, cors);
  const existing = await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE OR email=?").bind(username, email).first();
  if (existing) return json({ error: "UsernameTaken" }, 409, cors);
  const { salt, hash } = await hashPassword(password);
  const result = await env.DB.prepare("INSERT INTO users (username,email,password_salt,password_hash) VALUES (?,?,?,?)").bind(username, email, salt, hash).run();
  const token = await createSession(env, result.meta.last_row_id);
  return json({ token, username }, 201, cors);
}
async function v1PasswordLogin(request, env, url, cors) {
  const body = await readJson(request);
  if (!body) return json({ error: "InvalidJSON" }, 400, cors);
  const username = cleanString(body.username, 254);
  const password = typeof body.password === "string" ? body.password : "";
  const user = await env.DB.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE OR email=?").bind(username, username.toLowerCase()).first();
  if (!user) return json({ error: "InvalidLogin" }, 401, cors);
  const { hash } = await hashPassword(password, user.password_salt);
  if (!timingSafeEqual(hash, user.password_hash)) return json({ error: "InvalidLogin" }, 401, cors);
  const token = await createSession(env, user.id);
  return json({ token, username: user.username }, 200, cors);
}
async function v1UserFromCode(request, env, url, cors) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "InvalidToken" }, 401, cors);
  return json({ username: user.username, id: user.id, admin: false, approver: false, birthdayEntered: true, countryEntered: true, isEmailVerified: true }, 200, cors);
}
async function v1UserExists(request, env, url, cors) {
  const username = url.searchParams.get("username") || "";
  const row = await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").bind(username).first();
  return json({ exists: Boolean(row) }, 200, cors);
}
async function v1Profile(request, env, url, cors) {
  const target = url.searchParams.get("target") || "";
  const user = await env.DB.prepare("SELECT id, username, created_at FROM users WHERE username=? COLLATE NOCASE").bind(target).first();
  if (!user) return json({ error: "UserNotFound" }, 404, cors);
  return json({ id: user.id, username: user.username, badges: [], bio: "", followers: 0, following: 0, private: false, joined: user.created_at }, 200, cors);
}
async function v1GetUsername(request, env, url, cors) {
  const id = Number(url.searchParams.get("ID"));
  const user = await env.DB.prepare("SELECT username FROM users WHERE id=?").bind(id).first();
  if (!user) return json({ error: "UserNotFound" }, 404, cors);
  return json({ username: user.username }, 200, cors);
}
function v1Pfp(request, env, url, cors) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" rx="32" fill="#0f766e"/><text x="128" y="150" font-size="110" text-anchor="middle" fill="#fef3c7" font-family="sans-serif" font-weight="bold">B</text></svg>`;
  return new Response(svg, { status: 200, headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400", ...cors } });
}
