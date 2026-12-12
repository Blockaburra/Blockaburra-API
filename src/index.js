// Blockaburra API — original starter code for Cloudflare Workers + D1.
// No dependencies. Secrets come from Worker secrets / vars, never from code.
//
// Required bindings: DB (D1), CLOUD (Durable Object, class CloudVariables)
// Vars: ALLOWED_ORIGIN (e.g. https://blockaburra.is-a.dev)
// Project storage: Backblaze B2 via its S3-compatible API (SigV4, below).
// Worker secrets (dashboard or wrangler secret put, never git):
//   B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET, B2_ENDPOINT, B2_REGION
// B2_ENDPOINT looks like https://s3.us-west-004.backblazeb2.com and
// B2_REGION is the matching region, e.g. us-west-004. Bucket stays private;
// this Worker proxies every read/write after checking D1 metadata.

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
      if (url.pathname === "/cloud") return await handleCloud(request, env, url, cors);
      const route = matchRoute(request.method, url.pathname);
      if (!route) return json({ error: "Not found" }, 404, cors);
      if (route.name !== "health" && !env.DB) {
        return json({ error: "Database binding DB is not configured" }, 500, cors);
      }
      return await route.handler(request, env, url, cors, route.params);
    } catch (err) {
      console.error(JSON.stringify({ level: "error", route: url.pathname, method: request.method, message: String(err && err.message || err) }));
      await logError(env, request, err).catch(() => {});
      return json({ error: "Internal server error" }, 500, cors);
    }
  },
};

function matchRoute(method, path) {
  const routes = [
    ["GET", /^\/(?:api\/)?health$/, "health", health],
    ["GET", /^\/$/, "root", health],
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
    ["DELETE", /^\/api\/projects\/(\d+)\/comments\/(\d+)$/, "deleteComment", deleteComment],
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
    ["GET", /^\/api\/v1\/projects\/getremixes$/, "v1remixes", v1Remixes],
    ["GET", /^\/api\/v1\/projects\/canuploadprojects$/, "canupload", (r,e,u,c)=>json({canUpload:b2Configured(e),storageConfigured:b2Configured(e)},200,c)],
    ["GET", /^\/api\/v1\/projects\/canviewprojects$/, "canview", (r,e,u,c)=>json({viewing:true},200,c)],
    ["GET", /^\/api\/v1\/projects\/getproject$/, "v1getproject", v1GetProject],
    ["GET", /^\/api\/v1\/projects\/getProject$/, "v1getproject2", v1GetProject],
    ["POST", /^\/api\/v1\/projects\/uploadProject$/, "v1upload", v1UploadProject],
    ["POST", /^\/api\/v1\/projects\/updateProject$/, "v1update", v1UpdateProject],
    ["GET", /^\/api\/v1\/projects\/getprojectwrapper$/, "v1wrapper", v1ProjectWrapper],
    ["GET", /^\/api\/v1\/projects\/getmyprojects$/, "v1mine", v1MyProjects],
    ["POST", /^\/api\/v1\/projects\/hardDeleteProject$/, "v1delete", v1DeleteProject],
    ["GET", /^\/api\/v1\/projects\/asset\/(\d+)_(.+)$/, "v1asset", v1Asset],
    ["GET", /^\/api\/v1\/projects\/backupassetget$/, "v1backupasset", v1BackupAsset],
    ["GET", /^\/api\/v1\/misc\/getStats$/, "stats", v1Stats],
    ["POST", /^\/api\/v1\/users\/createAccount$/, "v1create", v1CreateAccount],
    ["POST", /^\/api\/v1\/users\/passwordlogin$/, "v1login", v1PasswordLogin],
    ["GET", /^\/api\/v1\/users\/(?:loginoauthaccount|createoauthaccount)$/, "oauthstart", oauthStart],
    ["GET", /^\/api\/v1\/users\/oauthcallback$/, "oauthcallback", oauthCallback],
    ["GET", /^\/api\/v1\/users\/scratchcallback$/, "scratchgone", scratchGone],
    ["GET", /^\/api\/v1\/users\/gettokenfromonetimecode$/, "ott", getTokenFromOneTimeCode],
    ["POST", /^\/api\/v1\/users\/logout$/, "v1logout", logout],
    ["GET", /^\/api\/v1\/users\/userfromcode$/, "v1fromcode", v1UserFromCode],
    ["GET", /^\/api\/v1\/users\/extrainfostatus$/, "v1extra", (r,e,u,c)=>json({birthdayEntered:true,countryEntered:true,isEmailVerified:true},200,c)],
    ["GET", /^\/api\/v1\/users\/userexists$/, "v1exists", v1UserExists],
    ["GET", /^\/api\/v1\/users\/profile$/, "v1profile", v1Profile],
    ["GET", /^\/api\/v1\/users\/getusername$/, "v1username", v1GetUsername],
    ["GET", /^\/api\/v1\/users\/getpfp$/, "v1pfp", v1Pfp],
    ["GET", /^\/api\/v1\/users\/getMyFeed$/, "v1feed", v1MyFeed],
    ["GET", /^\/api\/v1\/users\/getmessages$/, "v1msgs", v1GetMessages],
    ["POST", /^\/api\/v1\/users\/setpfp$/, "setpfp", v1SetPfp],
    ["POST", /^\/api\/v1\/users\/setpfpadmin$/, "setpfpadmin", v1SetPfpAdmin],
    ["POST", /^\/api\/v1\/users\/setBio$/, "setbio", v1SetBio],
    ["POST", /^\/api\/v1\/users\/setBioAdmin$/, "setbioadmin", v1SetBioAdmin],
    ["POST", /^\/api\/v1\/users\/privateProfile$/, "privprof", v1PrivateProfile],
    ["POST", /^\/api\/v1\/users\/setEmail$/, "setemail", v1SetEmail],
    ["POST", /^\/api\/v1\/users\/changePassword$/, "changepw", v1ChangePassword],
    ["POST", /^\/api\/v1\/users\/changeUsername$/, "changeuser", v1ChangeUsername],
    ["POST", /^\/api\/v1\/users\/changeusernameadmin$/, "changeuseradmin", v1ChangeUsernameAdmin],
    ["GET", /^\/api\/v1\/users\/getottcode$/, "getott", v1GetOttCode],
    ["GET", /^\/api\/v1\/users\/addoauthmethod$/, "addoauth", v1AddOAuth],
    ["POST", /^\/api\/v1\/users\/removeoauthmethod$/, "removeoauth", v1RemoveOAuth],
    ["GET", /^\/api\/v1\/users\/getmessagecount$/, "msgcount", v1MessageCount],
    ["GET", /^\/api\/v1\/users\/getunreadmessagecount$/, "unread", v1UnreadMessageCount],
    ["GET", /^\/api\/v1\/users\/getmessagethread$/, "thread", v1GetMessageThread],
    ["POST", /^\/api\/v1\/users\/markMessageAsRead$/, "markread", v1MarkMessageRead],
    ["POST", /^\/api\/v1\/users\/markAllMessagesAsRead$/, "markall", v1MarkAllMessagesRead],
    // Support messaging (user <-> staff only; no regular-user DMs) + badges
    ["GET", /^\/api\/v1\/support\/threads$/, "supportlist", v1SupportList],
    ["POST", /^\/api\/v1\/support\/threads$/, "supportcreate", v1SupportCreate],
    ["GET", /^\/api\/v1\/support\/thread$/, "supportget", v1SupportGet],
    ["POST", /^\/api\/v1\/support\/reply$/, "supportreply", v1SupportReply],
    ["POST", /^\/api\/v1\/support\/status$/, "supportstatus", v1SupportStatus],
    ["POST", /^\/api\/v1\/support\/start-for-user$/, "supportforuser", v1SupportStartForUser],
    ["POST", /^\/api\/v1\/admin\/badges\/evaluate-all$/, "badgeevalall", v1EvaluateAllBadges],
    ["POST", /^\/api\/v1\/users\/evaluatebadges$/, "badgeevalme", v1EvaluateMyBadges],
    ["GET", /^\/api\/v1\/users\/isfollowing$/, "isfollow", v1IsFollowing],
    ["POST", /^\/api\/v1\/users\/follow$/, "follow", v1Follow],
    ["GET", /^\/api\/v1\/users\/hasblocked$/, "hasblocked", v1HasBlocked],
    ["POST", /^\/api\/v1\/users\/blockuser$/, "block", v1Block],
    ["POST", /^\/api\/v1\/users\/setmyfeaturedproject$/, "featured", v1SetFeatured],
    ["POST", /^\/api\/v1\/users\/requestrankup$/, "rankup", v1RequestRankUp],
    ["POST", /^\/api\/v1\/users\/filloutSafetyDetails$/, "safety", v1OkAuthed],
    ["GET", /^\/api\/v1\/users\/getadmins$/, "getadmins", v1GetAdmins],
    ["GET", /^\/api\/v1\/users\/getmods$/, "getmods", v1GetMods],
    ["POST", /^\/api\/v1\/users\/assignPossition$/, "assign", v1AssignPosition],
    ["POST", /^\/api\/v1\/users\/setBadges$/, "setbadges", v1SetBadges],
    ["POST", /^\/api\/v1\/users\/setbadgesmultiple$/, "setbadgesmulti", v1SetBadgesMultiple],
    ["POST", /^\/api\/v1\/users\/ban$/, "ban", v1Ban],
    ["POST", /^\/api\/v1\/users\/deleteaccount$/, "deleteacct", v1DeleteAccount],
    ["GET", /^\/api\/v1\/users\/getdisputes$/, "disputes", v1GetDisputes],
    ["GET", /^\/api\/v1\/users\/getAllIPs$/, "allips", v1AdminEmptyList],
    ["GET", /^\/api\/v1\/users\/getAllAccountsWithIP$/, "allaccts", v1AdminEmptyList],
    ["GET", /^\/api\/v1\/users\/getAlts$/, "alts", v1AdminEmptyList],
    ["POST", /^\/api\/v1\/users\/(?:banip|banuserip|putonwatchlist)$/, "adminnoop", v1AdminOk("ban_users")],
    ["GET", /^\/api\/v1\/reports\/getReports$/, "reports", v1GetReports],
    ["GET", /^\/api\/v1\/reports\/getReportsByTarget$/, "reportsby", v1GetReports],
    ["POST", /^\/api\/v1\/reports\/resolveReport$/, "resolve", v1ResolveReport],
    ["POST", /^\/api\/v1\/reports\/sendReport$/, "sendreport", v1SendReport],
    ["GET", /^\/api\/v1\/misc\/getProfanityList$/, "profanity", v1GetSettingList],
    ["POST", /^\/api\/v1\/misc\/setProfanityList$/, "setprofanity", v1SetProfanity],
    ["GET", /^\/api\/v1\/misc\/getLastPolicyUpdate$/, "policy", v1GetPolicy],
    ["POST", /^\/api\/v1\/misc\/setLastPolicyUpdate$/, "setpolicy", v1AdminOk("site_settings")],
    ["POST", /^\/api\/v1\/misc\/mark(?:Guidelines|PrivacyPolicy|TOS)AsRead$/, "markpolicy", v1OkAuthed],
    ["POST", /^\/api\/v1\/projects\/toggleuploading$/, "toggleup", v1ToggleSetting("uploading")],
    ["POST", /^\/api\/v1\/projects\/toggleviewing$/, "toggleview", v1ToggleSetting("viewing")],
    ["POST", /^\/api\/v1\/projects\/toggleaccountcreation$/, "toggleacct", v1ToggleSetting("accountCreation")],
    ["POST", /^\/api\/v1\/projects\/(?:manualfeature|setCanBeFeatured|softreject|hardreject|restore|modmessage|modresponse|deletemodmessage|deletethumb|dispute)$/, "projadmin", v1ProjectAdminAction],
    ["GET", /^\/api\/v1\/projects\/getuserstatewrapper$/, "userstate", v1UserState],
    ["GET", /^\/api\/v1\/projects\/communities$/, "projcomms", v1ProjectCommunities],
    ["POST", /^\/api\/v1\/projects\/interactions\/(\w+)Toggle$/, "interact", v1Interaction],
    ["GET", /^\/api\/v1\/projects\/comments$/, "v1comments", v1ListComments],
    ["POST", /^\/api\/v1\/projects\/comments$/, "v1addcomment", v1AddComment],
    ["POST", /^\/api\/v1\/projects\/deletecomment$/, "v1delcomment", v1DeleteComment],
    ["GET", /^\/api\/v1\/projects\/download$/, "v1download", v1DownloadProject],
    ["GET", /^\/api\/v1\/projects\/downloadHardReject$/, "v1downloadhard", v1DownloadHardReject],
    ["POST", /^\/api\/v1\/projects\/accesstoken$/, "accesstoken", v1ProjectAccessToken],
    ["POST", /^\/api\/v1\/users\/deleteownaccount$/, "deleteown", v1DeleteOwnAccount],
    ["GET", /^\/api\/v1\/admin\/errors$/, "adminerrors", v1AdminErrors],
    // Batch 2: granular permissions + expanded control panel
    ["GET", /^\/api\/v1\/admin\/me\/permissions$/, "myperms", v1MyPermissions],
    ["GET", /^\/api\/v1\/admin\/users$/, "adminusers", v1AdminUsers],
    ["GET", /^\/api\/v1\/admin\/users\/get$/, "adminuserget", v1AdminUserGet],
    ["POST", /^\/api\/v1\/admin\/users\/update$/, "adminuserupdate", v1AdminUserUpdate],
    ["POST", /^\/api\/v1\/admin\/users\/rank$/, "adminuserrank", v1AdminUserRank],
    ["POST", /^\/api\/v1\/admin\/users\/reset-password$/, "adminresetpw", v1AdminResetPassword],
    ["GET", /^\/api\/v1\/admin\/users\/permissions$/, "adminpermsget", v1AdminPermissionsGet],
    ["POST", /^\/api\/v1\/admin\/users\/permissions$/, "adminpermsset", v1AdminPermissionsSet],
    ["GET", /^\/api\/v1\/admin\/projects$/, "adminprojects", v1AdminProjects],
    ["GET", /^\/api\/v1\/admin\/projects\/get$/, "adminprojectget", v1AdminProjectGet],
    ["POST", /^\/api\/v1\/admin\/projects\/delete$/, "adminprojdel", v1AdminProjectDelete],
    ["GET", /^\/api\/v1\/admin\/comments$/, "admincomments", v1AdminComments],
    ["POST", /^\/api\/v1\/admin\/comments\/delete$/, "admincommentdel", v1AdminCommentDelete],
    ["GET", /^\/api\/v1\/admin\/communities$/, "admincomms", v1AdminCommunities],
    ["GET", /^\/api\/v1\/admin\/communities\/get$/, "admincommget", v1AdminCommunityGet],
    ["POST", /^\/api\/v1\/admin\/communities\/delete$/, "admincommdel", v1AdminCommunityDelete],
    ["GET", /^\/api\/v1\/admin\/communities\/messages$/, "admincommmsgs", v1AdminCommunityMessages],
    ["POST", /^\/api\/v1\/admin\/communities\/messages\/delete$/, "admincommmsgdel", v1AdminCommunityMessageDelete],
    ["GET", /^\/api\/v1\/admin\/reports$/, "adminreports", v1AdminReports],
    ["GET", /^\/api\/v1\/admin\/settings$/, "adminsettings", v1AdminSettingsGet],
    ["POST", /^\/api\/v1\/admin\/settings$/, "adminsettingsset", v1AdminSettingsSet],
    ["GET", /^\/api\/v1\/admin\/audit$/, "adminaudit", v1AdminAudit],
    // Batch 3: Blockaburra site content (broadcasts/news/changes/what's new)
    ["GET", /^\/commits$/, "commits", v1Commits],
    ["GET", /^\/updates$/, "updates", v1Updates],
    ["GET", /^\/api\/v1\/content$/, "contentlist", v1ContentList],
    ["GET", /^\/api\/v1\/content\/(broadcasts|news|changes|whatsnew)$/, "contenttype", v1ContentList],
    ["GET", /^\/api\/v1\/admin\/content$/, "admincontentlist", v1AdminContentList],
    ["POST", /^\/api\/v1\/admin\/content$/, "admincontentcreate", v1AdminContentCreate],
    ["POST", /^\/api\/v1\/admin\/content\/update$/, "admincontentupdate", v1AdminContentUpdate],
    ["POST", /^\/api\/v1\/admin\/content\/delete$/, "admincontentdelete", v1AdminContentDelete],
    ["PATCH", /^\/api\/v1\/admin\/content\/(\d+)$/, "admincontentpatch", v1AdminContentUpdate],
    ["PUT", /^\/api\/v1\/admin\/content\/(\d+)$/, "admincontentput", v1AdminContentUpdate],
    ["DELETE", /^\/api\/v1\/admin\/content\/(\d+)$/, "admincontentdel", v1AdminContentDelete],
    ["GET", /^\/api\/v1\/admin\/export$/, "adminexport", v1AdminExport],
    ["GET", /^\/api\/v1\/studios\/list$/, "studiolist", v1StudioList],
    ["GET", /^\/api\/v1\/studios\/search$/, "studiosearch", v1StudioList],
    ["GET", /^\/api\/v1\/studios\/get$/, "studioget", v1StudioGet],
    ["POST", /^\/api\/v1\/studios\/create$/, "studiocreate", v1StudioCreate],
    ["POST", /^\/api\/v1\/studios\/join$/, "studiojoin", v1StudioJoinLeave],
    ["POST", /^\/api\/v1\/studios\/leave$/, "studioleave", v1StudioJoinLeave],
    ["POST", /^\/api\/v1\/studios\/addproject$/, "studioadd", v1StudioAddProject],
    ["POST", /^\/api\/v1\/studios\/removeproject$/, "studioremove", v1StudioRemoveProject],
    ["POST", /^\/api\/v1\/studios\/delete$/, "studiodelete", v1StudioDelete],
    ["GET", /^\/api\/v1\/studios\/mine$/, "studiomine", v1StudioMine],
    ["POST", /^\/api\/v1\/studios\/update$/, "studioupdate", v1StudioUpdate],
    ["POST", /^\/api\/v1\/studios\/(?:follow|unfollow)$/, "studiofollow", v1StudioFollow],
    ["GET", /^\/api\/v1\/studios\/comments$/, "studiocomments", v1StudioComments],
    ["POST", /^\/api\/v1\/studios\/comments\/add$/, "studiocommentadd", v1StudioCommentAdd],
    ["POST", /^\/api\/v1\/studios\/comments\/delete$/, "studiocommentdel", v1StudioCommentDelete],
    ["POST", /^\/api\/v1\/studios\/members\/(?:invite|role|remove)$/, "studiomember", v1StudioMemberAction],
    ["POST", /^\/api\/v1\/communities\/linkstudio$/, "commlinkstudio", v1CommunityLinkStudio],
    // Batch 5: Communities
    ["GET", /^\/api\/v1\/communities\/list$/, "commlist", v1CommunityList],
    ["GET", /^\/api\/v1\/communities\/mine$/, "commmine", v1CommunityMine],
    ["GET", /^\/api\/v1\/communities\/get$/, "commget", v1CommunityGet],
    ["POST", /^\/api\/v1\/communities\/create$/, "commcreate", v1CommunityCreate],
    ["POST", /^\/api\/v1\/communities\/(?:join|joininvite)$/, "commjoin", v1CommunityJoin],
    ["POST", /^\/api\/v1\/communities\/leave$/, "commleave", v1CommunityLeave],
    ["POST", /^\/api\/v1\/communities\/update$/, "commupdate", v1CommunityUpdate],
    ["POST", /^\/api\/v1\/communities\/delete$/, "commdelete", v1CommunityDelete],
    ["POST", /^\/api\/v1\/communities\/invite\/regenerate$/, "comminvite", v1CommunityInviteRegen],
    ["POST", /^\/api\/v1\/communities\/channels\/create$/, "commchancreate", v1CommunityChannelCreate],
    ["POST", /^\/api\/v1\/communities\/channels\/delete$/, "commchandel", v1CommunityChannelDelete],
    ["GET", /^\/api\/v1\/communities\/messages$/, "commmsgs", v1CommunityMessages],
    ["POST", /^\/api\/v1\/communities\/messages\/send$/, "commsend", v1CommunitySend],
    ["POST", /^\/api\/v1\/communities\/messages\/delete$/, "commmsgdel", v1CommunityMessageDelete],
    ["POST", /^\/api\/v1\/communities\/report$/, "commreport", v1CommunityReport],
    ["POST", /^\/api\/v1\/communities\/members\/(?:kick|ban|unban|role)$/, "commmember", v1CommunityMemberAction],
    ["GET", /^\/api\/v1\/communities\/projects$/, "commprojects", v1CommunityProjects],
    ["POST", /^\/api\/v1\/communities\/projects\/add$/, "commprojadd", v1CommunityProjectAdd],
    ["POST", /^\/api\/v1\/communities\/projects\/remove$/, "commprojremove", v1CommunityProjectRemove],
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
  if (token) {
    const tokenHash = await sha256Hex(token);
    const row = await env.DB.prepare(
      `SELECT u.id, u.username, u.email, u.created_at, u.is_admin
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > datetime('now')`
    ).bind(tokenHash).first();
    if (row) { if (row.id === 1) row.is_admin = 1; return row; } // site owner (id 1) is always admin
  }
  // Short-lived, project-scoped access token (editor loading a private
  // project from a different origin). Only honoured via ?bauth= and the
  // project id is checked in visibleProject()/v1GetProject().
  try {
    const bauth = new URL(request.url).searchParams.get("bauth");
    if (bauth) {
      await ensurePart3Tables(env);
      const row = await env.DB.prepare(
        `SELECT u.id, u.username, u.email, u.created_at, u.is_admin, a.project_id AS access_project_id
           FROM access_tokens a JOIN users u ON u.id = a.user_id
          WHERE a.token_hash = ? AND a.expires_at > ?`
      ).bind(await sha256Hex(bauth), new Date().toISOString()).first();
      if (row) { if (row.id === 1) row.is_admin = 1; return row; }
    }
  } catch {}
  return null;
}
async function isBanned(env, userId) {
  if (Number(userId) === 1) return false; // site owner can never be banned/suspended
  try {
    await ensureAccountColumns(env);
    const u = await env.DB.prepare("SELECT banned, unban_time FROM users WHERE id=?").bind(userId).first();
    if (!u || !u.banned) return false;
    if (u.unban_time && u.unban_time < Date.now()) {
      await env.DB.prepare("UPDATE users SET banned=0, ban_reason='', unban_time=0 WHERE id=?").bind(userId).run();
      return false;
    }
    return true;
  } catch { return false; }
}

async function requireUser(request, env, cors) {
  const user = await currentUser(request, env);
  if (!user) return { error: json({ error: "Login required" }, 401, cors) };
  if (user.access_project_id) return { error: json({ error: "Login required" }, 401, cors) };
  if (await isBanned(env, user.id)) return { error: json({ error: "AccountSuspended" }, 403, cors) };
  // Admin-set temporary passwords must be changed before anything else.
  try {
    await ensureAccountColumns(env);
    const row = await env.DB.prepare("SELECT must_change_password FROM users WHERE id=?").bind(user.id).first();
    const path = new URL(request.url).pathname;
    const allowedWhileForced = /\/(changePassword|logout|userfromcode)$/.test(path) || path === "/api/auth/me";
    if (user.id !== 1 && row && row.must_change_password && !allowedWhileForced)
      return { error: json({ error: "PasswordChangeRequired", message: "An admin set a temporary password for you. Please change your password to continue." }, 403, cors) };
  } catch {}
  return { user };
}

// ---------- rate limiting + error log (part 3) ----------
let part3TablesReady = false;
async function ensurePart3Tables(env) {
  if (part3TablesReady) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS error_log (id INTEGER PRIMARY KEY AUTOINCREMENT, route TEXT NOT NULL, method TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS access_tokens (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, project_id INTEGER NOT NULL, expires_at TEXT NOT NULL)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS studios (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', owner_id INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS studio_members (studio_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(studio_id,user_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS studio_projects (studio_id INTEGER NOT NULL, project_id INTEGER NOT NULL, added_by INTEGER NOT NULL, PRIMARY KEY(studio_id,project_id))").run();
  // Scratch-style studios: curator/manager roles, followers, comments,
  // open-to-all adding, and an optional linked community (separate
  // pages/memberships/permissions — just a cross-link).
  for (const sql of [
    "ALTER TABLE studios ADD COLUMN linked_community_id INTEGER",
    "ALTER TABLE studios ADD COLUMN open_to_all INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE studio_members ADD COLUMN role TEXT NOT NULL DEFAULT 'curator'",
    "ALTER TABLE studio_members ADD COLUMN joined_at TEXT",
  ]) { try { await env.DB.prepare(sql).run(); } catch {} }
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS studio_followers (studio_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(studio_id,user_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS studio_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, studio_id INTEGER NOT NULL, user_id INTEGER NOT NULL, body TEXT NOT NULL DEFAULT '', deleted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  await env.DB.prepare("UPDATE studio_members SET role='manager' WHERE (studio_id,user_id) IN (SELECT id,owner_id FROM studios)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS votes (project_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(project_id,user_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS community_projects (community_id INTEGER NOT NULL, project_id INTEGER NOT NULL, added_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(community_id,project_id))").run();
  part3TablesReady = true;
}
async function logError(env, request, err) {
  if (!env.DB) return;
  await ensurePart3Tables(env);
  const url = new URL(request.url);
  await env.DB.prepare("INSERT INTO error_log (route, method, message) VALUES (?,?,?)")
    .bind(url.pathname.slice(0, 200), request.method, String(err && err.message || err).slice(0, 500)).run();
  await env.DB.prepare("DELETE FROM error_log WHERE id NOT IN (SELECT id FROM error_log ORDER BY id DESC LIMIT 200)").run();
}
// Returns a 429 Response when over the limit, else null. Key is hashed so
// raw IPs are not stored. Limits are generous so normal use (and the admin)
// is not locked out; Turnstile already guards the auth forms.
async function rateLimit(request, env, cors, bucket, limit, windowSeconds, extra = "") {
  try {
    await ensurePart3Tables(env);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const key = await sha256Hex(`${bucket}:${ip}:${extra}`);
    const now = Math.floor(Date.now() / 1000);
    const row = await env.DB.prepare("SELECT window_start, count FROM rate_limits WHERE key=?").bind(key).first();
    if (!row || now - row.window_start >= windowSeconds) {
      await env.DB.prepare("INSERT INTO rate_limits (key, window_start, count) VALUES (?,?,1) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start, count=1").bind(key, now).run();
      return null;
    }
    if (row.count >= limit) {
      return json({ error: "TooManyRequests", message: "Slow down a bit and try again soon." }, 429,
        { ...cors, "Retry-After": String(Math.max(1, windowSeconds - (now - row.window_start))) });
    }
    await env.DB.prepare("UPDATE rate_limits SET count=count+1 WHERE key=?").bind(key).run();
    return null;
  } catch { return null; }
}
function escapeLike(q) { return String(q || "").replace(/[\\%_]/g, c => "\\" + c); }
function publicUser(user) {
  return { id: user.id, username: user.username, email: user.email, createdAt: user.created_at };
}

// ---------- routes ----------

function health(request, env, url, cors) {
  return json({ ok: true, service: "blockaburra-api", databaseConfigured: Boolean(env.DB), cloudConfigured: Boolean(env.CLOUD) }, 200, cors);
}

async function register(request, env, url, cors) {
  await ensureAccountColumns(env);
  if (!(await settingOn(env, "accountCreation")))
    return json({ error: "AccountCreationDisabled", message: "New accounts are paused right now. Please try again later." }, 403, cors);
  const limited = await rateLimit(request, env, cors, "signup", 10, 3600); if (limited) return limited;
  const body = await readJson(request);
  if (!body) return json({ error: "Invalid JSON" }, 400, cors);
  const username = cleanString(body.username, 24);
  const email = cleanString(body.email, 254).toLowerCase();
  const password = typeof body.password === "string" ? body.password : "";
  if (!(await verifyTurnstile(env, body.captcha_token, request))) return json({ error: "InvalidCaptcha" }, 400, cors);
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
    "INSERT INTO users (username, email, password_salt, password_hash, rank_level) VALUES (?, ?, ?, ?, 0)"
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
  const limited = await rateLimit(request, env, cors, "login", 30, 900); if (limited) return limited;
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
  if (await isBanned(env, user.id)) return json({ error: "AccountSuspended" }, 403, cors);

  const token = await createSession(env, user.id);
  return json({ user: publicUser(user), mustChangePassword: Boolean(user.must_change_password) }, 200, { ...cors, "Set-Cookie": sessionCookie(token) });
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
  if (!(await settingOn(env, "uploading")) && !(await hasPermission(env, user, "site_settings")))
    return json({ error: "UploadingDisabled", message: "Project uploading is paused right now. Please try again later." }, 403, cors);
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
      WHERE p.id = ?`
  ).bind(Number(id)).first();
  if (!project) return json({ error: "Project not found" }, 404, cors);
  if (project.is_public !== 1) {
    const user = await currentUser(request, env);
    // A bauth token proves who the user is; owners/admins may load
    // their own projects even if the token was issued for another one.
    const ok = user && (user.id === project.user_id || user.is_admin);
    if (!ok) return json({ error: "Project not found" }, 404, cors);
  }
  delete project.storage_key; delete project.thumbnail_key; delete project.assets_json;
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
  await ensureProjectColumns(env);
  const existing = await env.DB.prepare("SELECT * FROM projects WHERE id=? AND user_id=?").bind(Number(id), user.id).first();
  if (!existing) return json({ error: "Project not found" }, 404, cors);
  await deleteProjectFiles(env, existing);
  const result = await env.DB.prepare("DELETE FROM projects WHERE id = ? AND user_id = ?")
    .bind(Number(id), user.id)
    .run();
  if (!result.meta.changes) return json({ error: "Project not found" }, 404, cors);
  return json({ ok: true }, 200, cors);
}

async function listComments(request, env, url, cors, [id]) {
  const project = await visibleProject(request, env, id);
  if (!project) return json({ error: "Project not found" }, 404, cors);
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
  const limited = await rateLimit(request, env, cors, "comment", 30, 600, String(user.id)); if (limited) return limited;
  const project = await visibleProject(request, env, id);
  if (!project) return json({ error: "Project not found" }, 404, cors);
  const body = await readJson(request);
  const text = body ? cleanString(body.body, 1000) : "";
  if (!text) return json({ error: "Comment cannot be empty" }, 400, cors);
  const result = await env.DB.prepare(
    "INSERT INTO comments (project_id, user_id, body) VALUES (?, ?, ?)"
  ).bind(Number(id), user.id, text).run();
  return json({ comment: { id: result.meta.last_row_id, body: text, author: user.username } }, 201, cors);
}

async function deleteComment(request, env, url, cors, [id, commentId]) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  const comment = await env.DB.prepare("SELECT * FROM comments WHERE id=? AND project_id=?").bind(Number(commentId), Number(id)).first();
  if (!comment) return json({ error: "Comment not found" }, 404, cors);
  const proj = await env.DB.prepare("SELECT user_id, title FROM projects WHERE id=?").bind(comment.project_id).first();
  const isProjectOwner = proj && proj.user_id === user.id;
  if (comment.user_id !== user.id && !isProjectOwner && !(await hasPermission(env, user, "delete_comments")))
    return json({ error: "Comment not found" }, 404, cors);
  await env.DB.prepare("DELETE FROM comments WHERE id=?").bind(comment.id).run();
  if (comment.user_id !== user.id && !isProjectOwner) await audit(env, user, "delete_comment", "comment", comment.id);
  return json({ ok: true }, 200, cors);
}
async function toggleReaction(request, env, url, cors, [id], table) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  const project = await visibleProject(request, env, id);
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
  if (!b2Configured(env)) return storageNotConfigured(cors);
  return json({ error: "Use POST /api/v1/projects/uploadProject (multipart) - presigned uploads are not used" }, 501, cors);
}

// ---------- v1 home-compatible handlers ----------
function v1ProjectShape(p) {
  return {
    id: p.id, title: p.title, name: p.title, description: p.description || "",
    instructions: p.instructions || "", notes: p.notes || "",
    author: { id: p.user_id, username: p.author },
    date: Date.parse(String(p.created_at).replace(" ", "T") + "Z") || 0,
    lastUpdate: Date.parse(String(p.updated_at).replace(" ", "T") + "Z") || 0,
    featured: Boolean(p.featured), loves: p.like_count || 0, votes: p.vote_count || 0, favourites: p.favourite_count || 0, views: p.views || 0,
    public: p.is_public === 1, private: p.is_public !== 1,
    remix: p.remix_of || 0, softRejected: p.rejected === 1, hardRejected: p.rejected === 2,
  };
}
async function v1FetchProjects(env, { author = null, query = null, limit = 20, offset = 0, type = null, reverse = false, includePrivateFor = null } = {}) {
  await ensureProjectColumns(env); await ensurePart3Tables(env);
  let sql = `SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count,
    (SELECT COUNT(*) FROM votes v WHERE v.project_id=p.id) AS vote_count,
    (SELECT COUNT(*) FROM favourites f WHERE f.project_id=p.id) AS favourite_count
    FROM projects p JOIN users u ON u.id=p.user_id WHERE p.rejected=0`;
  const binds = [];
  if (includePrivateFor && author) {
    sql += " AND (p.is_public=1 OR p.user_id=?)"; binds.push(includePrivateFor);
  } else sql += " AND p.is_public=1";
  if (author) { sql += " AND u.username=? COLLATE NOCASE"; binds.push(author); }
  if (query) {
    sql += " AND (p.title LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\' OR u.username LIKE ? ESCAPE '\\')";
    const like = `%${escapeLike(query)}%`; binds.push(like, like, like);
  }
  if (type === "featured") sql += " AND p.featured=1";
  const dir = reverse ? "ASC" : "DESC";
  const order = type === "views" ? `p.views ${dir}` : type === "votes" ? `vote_count ${dir}` : type === "loves" ? `like_count ${dir}` : `p.created_at ${dir}`;
  sql += ` ORDER BY ${order} LIMIT ? OFFSET ?`;
  binds.push(limit, offset);
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return results.map(v1ProjectShape);
}
async function v1Frontpage(request, env, url, cors) {
  const latest = await v1FetchProjects(env, { limit: 20 });
  const featured = await v1FetchProjects(env, { limit: 20, type: "featured" });
  const voted = await v1FetchProjects(env, { limit: 20, type: "votes" });
  const viewed = await v1FetchProjects(env, { limit: 20, type: "views" });
  return json({ latest, featured, voted, viewed, tagged: [], suggested: [], selectedTag: "", blocked: [] }, 200, cors);
}
async function v1ProjectList(request, env, url, cors) {
  const page = Math.max(parseInt(url.searchParams.get("page") || "0", 10) || 0, 0);
  const author = url.searchParams.get("authorUsername");
  const query = url.searchParams.get("query");
  const me = await currentUser(request, env);
  const includePrivateFor = me && author && me.username.toLowerCase() === String(author).toLowerCase() ? me.id : null;
  const list = await v1FetchProjects(env, { author, query: author ? null : query, limit: 20, offset: page * 20,
    type: url.searchParams.get("type"), reverse: url.searchParams.get("reverse") === "true", includePrivateFor });
  return json(list, 200, cors);
}
async function v1SearchUsers(request, env, url, cors) {
  const q = cleanString(url.searchParams.get("query"), 64);
  const page = Math.max(parseInt(url.searchParams.get("page") || "0", 10) || 0, 0);
  await ensureAccountColumns(env);
  const { results } = await env.DB.prepare("SELECT id, username FROM users WHERE username LIKE ? ESCAPE '\\' AND private_profile=0 ORDER BY username LIMIT 20 OFFSET ?").bind(`%${escapeLike(q)}%`, page * 20).all();
  return json(results.map(u => ({ id: u.id, username: u.username, badges: [] })), 200, cors);
}
async function v1GetProject(request, env, url, cors) {
  await ensureProjectColumns(env); await ensurePart3Tables(env);
  const id = Number(url.searchParams.get("projectID") || url.searchParams.get("projectId"));
  const type = url.searchParams.get("requestType") || "metadata";
  const p = await env.DB.prepare(`SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count,
    (SELECT COUNT(*) FROM votes v WHERE v.project_id=p.id) AS vote_count,
    (SELECT COUNT(*) FROM favourites f WHERE f.project_id=p.id) AS favourite_count
    FROM projects p JOIN users u ON u.id=p.user_id WHERE p.id=?`).bind(id).first();
  if (!p) return json({ error: "Project not found" }, 404, cors);
  const user = await currentUser(request, env);
  const staffView = user && user.id !== p.user_id && !user.access_project_id && await staffCanViewProject(env, user);
  const canSee = (p.is_public === 1 && !p.rejected) ||
    (user && (user.id === p.user_id || user.is_admin || staffView ||
      (user.access_project_id && user.access_project_id === p.id)));
  if (!canSee) return json({ error: "Project not found" }, 404, cors);
  // Staff viewing a private/rejected project (e.g. opened from the panel)
  // is audit-logged: who viewed what, when (audit row timestamp).
  if (staffView && (p.is_public !== 1 || p.rejected) && type === "metadata")
    await audit(env, user, "view_private_project", "project", p.id, p.title || "");
  if (type === "thumbnail") {
    if (p.thumbnail_key && b2Configured(env)) {
      try {
        const res = await b2Get(env, p.thumbnail_key);
        if (res.ok) return new Response(res.body, { status: 200, headers: { "Content-Type": res.headers.get("Content-Type") || "image/png", "Cache-Control": p.is_public === 1 ? "public, max-age=3600" : "private, no-store", ...cors } });
      } catch (e) { console.error(e); }
    }
    return v1Pfp(request, env, url, cors);
  }
  if (type === "protobuf" || type === "project") {
    if (!p.storage_key) return json({ error: "Project file not found" }, 404, cors);
    if (!b2Configured(env)) return storageNotConfigured(cors);
    const res = await b2Get(env, p.storage_key);
    if (!res.ok) return json({ error: "Project file not found" }, 404, cors);
    return new Response(res.body, { status: 200, headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", ...cors } });
  }
  return json(v1ProjectShape(p), 200, cors);
}
async function v1Stats(request, env, url, cors) {
  const u = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
  const p = await env.DB.prepare("SELECT COUNT(*) AS n FROM projects").first();
  return json({ users: u.n, projects: p.n, totalUsers: u.n, totalProjects: p.n, uploading: true, viewing: true }, 200, cors);
}
async function v1CreateAccount(request, env, url, cors) {
  await ensureAccountColumns(env);
  if (!(await settingOn(env, "accountCreation")))
    return json({ error: "AccountCreationDisabled", message: "New accounts are paused right now. Please try again later." }, 403, cors);
  const limited = await rateLimit(request, env, cors, "signup", 10, 3600); if (limited) return limited;
  const body = await readJson(request);
  if (!body) return json({ error: "InvalidJSON" }, 400, cors);
  const username = cleanString(body.username, 24);
  const email = cleanString(body.email, 254).toLowerCase() || `${username.toLowerCase()}@users.blockaburra.invalid`;
  const password = typeof body.password === "string" ? body.password : "";
  if (!(await verifyTurnstile(env, body.captcha_token, request))) return json({ error: "InvalidCaptcha" }, 400, cors);
  if (!isValidUsername(username)) return json({ error: "InvalidUsername" }, 400, cors);
  if (username.toLowerCase() === "admin") return json({ error: "UsernameTaken" }, 409, cors); // reserved for site owner
  if (password.length < 8) return json({ error: "PasswordTooShort" }, 400, cors);
  const existing = await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE OR email=?").bind(username, email).first();
  if (existing) return json({ error: "UsernameTaken" }, 409, cors);
  const { salt, hash } = await hashPassword(password);
  const result = await env.DB.prepare("INSERT INTO users (username,email,password_salt,password_hash,rank_level) VALUES (?,?,?,?,0)").bind(username, email, salt, hash).run();
  const token = await createSession(env, result.meta.last_row_id);
  return json({ token, username }, 201, cors);
}
async function v1PasswordLogin(request, env, url, cors) {
  const limited = await rateLimit(request, env, cors, "login", 30, 900); if (limited) return limited;
  const body = await readJson(request);
  if (!body) return json({ error: "InvalidJSON" }, 400, cors);
  const username = cleanString(body.username, 254);
  const password = typeof body.password === "string" ? body.password : "";
  if (!(await verifyTurnstile(env, body.captcha_token, request))) return json({ error: "InvalidCaptcha" }, 400, cors);
  const user = await env.DB.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE OR email=?").bind(username, username.toLowerCase()).first();
  if (!user) return json({ error: "InvalidLogin" }, 401, cors);
  const { hash } = await hashPassword(password, user.password_salt);
  if (!timingSafeEqual(hash, user.password_hash)) return json({ error: "InvalidLogin" }, 401, cors);
  if (await isBanned(env, user.id)) return json({ error: "AccountSuspended" }, 403, cors);
  const token = await createSession(env, user.id);
  return json({ token, username: user.username, mustChangePassword: Boolean(user.must_change_password) }, 200, cors);
}
async function v1UserFromCode(request, env, url, cors) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "InvalidToken" }, 401, cors);
  await ensureAccountColumns(env);
  const full = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first();
  await maybeAutoPromote(env, full); // New Chick -> Kookaburra once eligible
  await evaluateBadges(env, full.id).catch(() => {});
  await ensureAuthTables(env);
  const { results } = await env.DB.prepare("SELECT provider FROM oauth_identities WHERE user_id=?").bind(user.id).all();
  const loginMethods = ["password", ...results.map(r => r.provider).filter(p => p !== "scratch")];
  const permissions = await effectivePermissions(env, full);
  return json({ username: full.username, id: full.id, admin: isOwner(full) || Boolean(full.is_admin), approver: isOwner(full) || Boolean(full.is_admin || full.is_mod),
    isAdmin: isOwner(full) || Boolean(full.is_admin), isMod: Boolean(full.is_mod), role: roleOf(full), ...ownerFields(full),
    permissions, panelAccess: permissions.length > 0,
    mustChangePassword: isOwner(full) ? false : Boolean(full.must_change_password),
    ...rankFields(full), ...standingFields(full), email: full.email,
    loginMethods, privateProfile: Boolean(full.private_profile), canFollowingSeeProfile: Boolean(full.can_following_see),
    bio: full.bio || "", badges: parseBadges(full), ...avatarFields(full), birthdayEntered: true, countryEntered: true, isEmailVerified: true }, 200, cors);
}
async function v1UserExists(request, env, url, cors) {
  const username = url.searchParams.get("username") || "";
  const row = await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").bind(username).first();
  return json({ exists: Boolean(row) }, 200, cors);
}
async function v1Profile(request, env, url, cors) {
  await ensureAccountColumns(env);
  const target = url.searchParams.get("target") || "";
  const user = await env.DB.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE").bind(target).first();
  if (!user) return json({ error: "UserNotFound" }, 404, cors);
  await maybeAutoPromote(env, user);
  await evaluateBadges(env, user.id).catch(() => {});
  const freshBadges = await env.DB.prepare("SELECT badges_json FROM users WHERE id=?").bind(user.id).first();
  if (freshBadges) user.badges_json = freshBadges.badges_json;
  const meUser = await currentUser(request, env);
  const isSelf = meUser && meUser.id === user.id;
  const following = meUser ? Boolean(await env.DB.prepare("SELECT 1 AS x FROM follows WHERE follower_id=? AND following_id=?").bind(meUser.id, user.id).first()) : false;
  if (user.private_profile && !isSelf && !(meUser && meUser.is_admin) && !(user.can_following_see && following))
    return json({ error: "PrivateProfile" }, 403, cors);
  const followers = (await env.DB.prepare("SELECT COUNT(*) AS n FROM follows WHERE following_id=?").bind(user.id).first()).n;
  const followingCount = (await env.DB.prepare("SELECT COUNT(*) AS n FROM follows WHERE follower_id=?").bind(user.id).first()).n;
  return json({ id: user.id, username: user.username, badges: parseBadges(user), bio: user.bio || "",
    followers, following: followingCount, isFollowing: following,
    private: Boolean(user.private_profile), privateProfile: Boolean(user.private_profile),
    canFollowingSeeProfile: Boolean(user.can_following_see),
    admin: isOwner(user) || Boolean(user.is_admin), approver: isOwner(user) || Boolean(user.is_admin || user.is_mod),
    isAdmin: isOwner(user) || Boolean(user.is_admin), isMod: Boolean(user.is_mod), role: roleOf(user), ...ownerFields(user), ...rankFields(user), canrankup: await canRankUp(env, user),
    ...avatarFields(user),
    donator: parseBadges(user).includes("donator"),
    myFeaturedProject: user.featured_project || "", featuredProjectTitle: user.featured_title || "",
    isIPBanned: false, permBanned: !isOwner(user) && Boolean(user.banned), unbanTime: isOwner(user) ? 0 : user.unban_time || 0, banReason: isOwner(user) ? "" : user.ban_reason || "",
    joined: user.created_at }, 200, cors);
}
async function v1GetUsername(request, env, url, cors) {
  const id = Number(url.searchParams.get("ID"));
  const user = await env.DB.prepare("SELECT username FROM users WHERE id=?").bind(id).first();
  if (!user) return json({ error: "UserNotFound" }, 404, cors);
  return json({ username: user.username }, 200, cors);
}
const KOOKABURRA_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" role="img" aria-label="Blockaburra"><title>Blockaburra</title><rect width="128" height="128" rx="20" fill="#fff6e8"/><rect x="18" y="78" width="92" height="34" rx="10" fill="#e08a2e"/><rect x="38" y="66" width="34" height="16" rx="7" fill="#e08a2e"/><path d="M40 78c-4-20 6-40 24-46 15-5 30 3 35 17 4 12-2 24-13 29H40z" fill="#0e7c86"/><path d="M52 78c2-14 12-24 26-27 3 12-3 23-14 27H52z" fill="#fff6e8"/><path d="M88 40l30 8-27 10c-4-5-5-12-3-18z" fill="#3a2e2a"/><path d="M62 34c3-9 10-15 19-17-2 8-7 14-14 18z" fill="#5d8a66"/><circle cx="82" cy="47" r="6" fill="#fff"/><circle cx="84" cy="47" r="3.2" fill="#223"/></svg>`;
// Versioned, persistent avatar URL for API responses. The version is the
// B2 object key, which changes on every upload (see storeAvatar), so a
// client using this URL can never be served a previous picture from cache.
function avatarFields(user) {
  const has = Boolean(user && user.avatar_key);
  return { hasAvatar: has,
    avatarUrl: has ? `/api/v1/users/getpfp?username=${encodeURIComponent(user.username)}&v=${encodeURIComponent(user.avatar_key)}` : null };
}
async function v1Pfp(request, env, url, cors) {
  try {
    await ensureAccountColumns(env);
    const username = url.searchParams.get("username") || "";
    if (username && b2Configured(env)) {
      const user = await env.DB.prepare("SELECT avatar_key, avatar_type FROM users WHERE username=? COLLATE NOCASE").bind(username).first();
      if (user && user.avatar_key) {
        // The avatar URL is stable per username while the picture behind it
        // changes, so it must never be cached without revalidation: with
        // max-age=300 and no ETag, browsers kept showing the previous
        // picture (or the pre-upload fallback) after a refresh. ETag is the
        // object key, unique per upload, so revalidation is a cheap 304
        // (D1 lookup only, no B2 fetch) until the picture actually changes.
        const etag = `"${user.avatar_key}"`;
        const cacheHeaders = { "Cache-Control": "public, max-age=0, must-revalidate", ETag: etag, ...cors };
        const inm = request.headers.get("If-None-Match") || "";
        if (inm.split(",").map(x => x.trim().replace(/^W\//, "")).includes(etag))
          return new Response(null, { status: 304, headers: cacheHeaders });
        const res = await b2Get(env, user.avatar_key);
        if (res.ok) return new Response(res.body, { status: 200, headers: { "Content-Type": user.avatar_type || res.headers.get("Content-Type") || "image/png", ...cacheHeaders } });
      }
    }
  } catch (e) { console.error(e); }
  // Default picture / transient storage failure: never cache this, or a
  // momentary failure (or "no picture yet") sticks in browsers and masks
  // the real avatar after it is uploaded.
  return new Response(KOOKABURRA_SVG, { status: 200, headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store", ...cors } });
}


// ---------- project storage (Backblaze B2, S3-compatible, SigV4) ----------
// Home upload format (projectapi.js): multipart title/instructions/notes/
// remix/private + jsonFile (pmp-protobuf bytes) + assets[] (costume/sound
// files named <md5>.<ext>) + thumbnail image. Editor loads protobuf from
// getproject?requestType=protobuf and assets from .../projects/asset/<id>_<name>.
const MAX_PROJECT_BYTES = 5000000; // matches PUBLIC_MAX_UPLOAD_SIZE intent (5 MB)
const MAX_ASSET_COUNT = 500;

// Secrets are pasted by hand in the Cloudflare dashboard, so tolerate the
// common paste mistakes that otherwise make every upload/avatar fail with
// "Invalid URL string.": missing https:// on B2_ENDPOINT, stray quotes or
// whitespace/newlines, a trailing slash, or the bucket name appended to the
// endpoint. Region is taken from the endpoint host when it is a standard
// Backblaze host (s3.<region>.backblazeb2.com) so endpoint/region can never
// disagree. Secret values themselves are never logged or returned.
function cleanSecret(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, "").replace(/^["']+|["']+$/g, "");
}
function b2Settings(env) {
  const keyId = cleanSecret(env.B2_KEY_ID);
  const appKey = cleanSecret(env.B2_APPLICATION_KEY);
  let bucket = cleanSecret(env.B2_BUCKET).replace(/^\/+|\/+$/g, "");
  if (bucket.includes("/")) bucket = bucket.split("/").filter(Boolean).pop() || "";
  let region = cleanSecret(env.B2_REGION);
  let endpoint = cleanSecret(env.B2_ENDPOINT).replace(/\/+$/, "");
  if (endpoint && !/^https?:\/\//i.test(endpoint)) endpoint = "https://" + endpoint.replace(/^\/+/, "");
  if (!keyId || !appKey || !bucket || !region || !endpoint) return null;
  let parsed;
  try { parsed = new URL(endpoint); } catch { return null; }
  const pathParts = parsed.pathname.split("/").filter(Boolean);
  if (pathParts.length === 1 && decodeURIComponent(pathParts[0]) === bucket) {
    parsed.pathname = "/";
    endpoint = parsed.toString().replace(/\/+$/, "");
  } else if (pathParts.length > 0) {
    return null; // endpoint must be just the host, e.g. https://s3.us-west-004.backblazeb2.com
  }
  const hostRegion = parsed.hostname.match(/^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i);
  if (hostRegion) region = hostRegion[1];
  const settings = { keyId, appKey, bucket, endpoint, region };
  if (Object.values(settings).some(v => v.includes("REPLACE"))) return null;
  return settings;
}
function b2Configured(env) {
  return b2Settings(env) !== null;
}
function storageNotConfigured(cors) {
  return json({ error: "StorageNotConfigured",
    message: "Project storage is not set up yet. The site owner needs to add the Backblaze B2 secrets to the API Worker." }, 503, cors);
}
let projectColumnsReady = false;
async function ensureProjectColumns(env) {
  if (projectColumnsReady) return;
  const { results } = await env.DB.prepare("PRAGMA table_info(projects)").all();
  const have = new Set(results.map(r => r.name));
  const wanted = {
    instructions: "TEXT NOT NULL DEFAULT ''", notes: "TEXT NOT NULL DEFAULT ''",
    remix_of: "INTEGER", storage_key: "TEXT", thumbnail_key: "TEXT",
    assets_json: "TEXT NOT NULL DEFAULT '[]'", size_bytes: "INTEGER NOT NULL DEFAULT 0",
    views: "INTEGER NOT NULL DEFAULT 0", featured: "INTEGER NOT NULL DEFAULT 0",
    can_be_featured: "INTEGER NOT NULL DEFAULT 1", rejected: "INTEGER NOT NULL DEFAULT 0",
  };
  for (const [col, def] of Object.entries(wanted)) {
    if (!have.has(col)) await env.DB.prepare(`ALTER TABLE projects ADD COLUMN ${col} ${def}`).run();
  }
  projectColumnsReady = true;
}
async function hmacBytes(keyBytes, msg) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, typeof msg === "string" ? new TextEncoder().encode(msg) : msg));
}
async function sha256HexBytes(bytes) {
  return bytesToHex(await crypto.subtle.digest("SHA-256", bytes));
}
function encodeKey(key) { return key.split("/").map(encodeURIComponent).join("/"); }
// One signed S3 request to B2. body: Uint8Array|null. Returns fetch Response.
async function b2Request(env, method, key, body, contentType) {
  const settings = b2Settings(env);
  if (!settings) throw new Error("B2 storage is not configured correctly (check B2_* Worker secrets)");
  const url = new URL(`${settings.endpoint}/${encodeURIComponent(settings.bucket)}/${encodeKey(key)}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = await sha256HexBytes(body || new Uint8Array(0));
  const headers = { "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const canonicalHeaders = [];
  if (contentType) { headers["Content-Type"] = contentType; canonicalHeaders.push(`content-type:${contentType}`); }
  canonicalHeaders.push(`host:${url.host}`, `x-amz-content-sha256:${payloadHash}`, `x-amz-date:${amzDate}`);
  const signedHeaders = canonicalHeaders.map(h => h.split(":")[0]).join(";");
  const canonical = [method, url.pathname, "", canonicalHeaders.join("\n") + "\n", signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/${settings.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonical)].join("\n");
  let k = await hmacBytes(new TextEncoder().encode("AWS4" + settings.appKey), dateStamp);
  k = await hmacBytes(k, settings.region); k = await hmacBytes(k, "s3"); k = await hmacBytes(k, "aws4_request");
  const signature = bytesToHex(await hmacBytes(k, toSign));
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${settings.keyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return fetch(url.toString(), { method, headers, body: body && body.length ? body : undefined });
}
async function b2Put(env, key, bytes, contentType) {
  const res = await b2Request(env, "PUT", key, bytes, contentType || "application/octet-stream");
  if (!res.ok) {
    // B2 error XML (code/message only, no secrets) so error_log is diagnosable.
    const detail = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`B2 PUT ${key} failed: ${res.status} ${detail}`);
  }
}
function b2Get(env, key) { return b2Request(env, "GET", key, null); }
async function b2Delete(env, key) { try { await b2Request(env, "DELETE", key, null); } catch {} }
function safeAssetName(name) {
  const base = String(name || "").split(/[\\/]/).pop();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(base) && !base.includes("..") ? base : null;
}
function thumbExt(file) {
  const t = (file && file.type) || "";
  if (t.includes("png")) return "png"; if (t.includes("jpeg") || t.includes("jpg")) return "jpg";
  if (t.includes("webp")) return "webp"; if (t.includes("gif")) return "gif"; if (t.includes("svg")) return "svg";
  const m = String((file && file.name) || "").match(/\.(png|jpe?g|webp|gif|svg)$/i);
  return m ? m[1].toLowerCase().replace("jpeg", "jpg") : "png";
}
// Parse + validate the multipart project payload shared by upload/update.
async function readProjectForm(request) {
  let form;
  try { form = await request.formData(); } catch { return { error: "InvalidFormData", status: 400 }; }
  const jsonFile = form.get("jsonFile");
  const thumbnail = form.get("thumbnail");
  const assetFiles = form.getAll("assets").filter(f => f && typeof f === "object" && "arrayBuffer" in f);
  if (assetFiles.length > MAX_ASSET_COUNT) return { error: "TooManyAssets", status: 400 };
  let total = 0;
  const assets = [];
  for (const f of assetFiles) {
    const name = safeAssetName(f.name);
    if (!name) return { error: "InvalidAssetName", status: 400 };
    total += f.size;
    assets.push({ name, file: f });
  }
  if (jsonFile && typeof jsonFile === "object") total += jsonFile.size || 0;
  if (thumbnail && typeof thumbnail === "object") total += thumbnail.size || 0;
  if (total > MAX_PROJECT_BYTES) return { error: "ProjectTooLarge", status: 413 };
  return { form, jsonFile: (jsonFile && typeof jsonFile === "object" && jsonFile.size) ? jsonFile : null,
           thumbnail: (thumbnail && typeof thumbnail === "object" && thumbnail.size) ? thumbnail : null,
           assets, total };
}
async function storeProjectFiles(env, projectId, parsed, oldAssetNames = []) {
  const storageKey = `projects/${projectId}/project.protobuf`;
  const names = parsed.assets.map(a => a.name);
  await b2Put(env, storageKey, new Uint8Array(await parsed.jsonFile.arrayBuffer()), "application/octet-stream");
  for (const a of parsed.assets) {
    await b2Put(env, `projects/${projectId}/assets/${a.name}`,
      new Uint8Array(await a.file.arrayBuffer()), a.file.type || "application/octet-stream");
  }
  // Remove assets that existed before an update but are gone now.
  for (const old of oldAssetNames) {
    if (!names.includes(old)) await b2Delete(env, `projects/${projectId}/assets/${old}`);
  }
  let thumbnailKey = null;
  if (parsed.thumbnail) {
    thumbnailKey = `projects/${projectId}/thumbnail.${thumbExt(parsed.thumbnail)}`;
    await b2Put(env, thumbnailKey, new Uint8Array(await parsed.thumbnail.arrayBuffer()),
      parsed.thumbnail.type || "image/png");
  }
  return { storageKey, thumbnailKey, names };
}
async function deleteProjectFiles(env, p) {
  if (!b2Configured(env)) return;
  let names = []; try { names = JSON.parse(p.assets_json || "[]"); } catch {}
  for (const n of names) await b2Delete(env, `projects/${p.id}/assets/${n}`);
  if (p.storage_key) await b2Delete(env, p.storage_key);
  if (p.thumbnail_key) await b2Delete(env, p.thumbnail_key);
}
async function v1UploadProject(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  if (!(await settingOn(env, "uploading")) && !(await hasPermission(env, user, "site_settings")))
    return json({ error: "UploadingDisabled", message: "Project uploading is paused right now. Please try again later." }, 403, cors);
  const limited = await rateLimit(request, env, cors, "upload", 30, 3600, String(user.id)); if (limited) return limited;
  if (!b2Configured(env)) return storageNotConfigured(cors);
  await ensureProjectColumns(env);
  const parsed = await readProjectForm(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, cors);
  if (!parsed.jsonFile) return json({ error: "Missing json file, thumbnail, or assets" }, 400, cors);
  const title = cleanString(parsed.form.get("title"), 120) || "Untitled project";
  const instructions = cleanString(parsed.form.get("instructions"), 5000);
  const notes = cleanString(parsed.form.get("notes"), 5000);
  const remixRaw = Number(parsed.form.get("remix"));
  const remix = Number.isInteger(remixRaw) && remixRaw > 0 ? remixRaw : null;
  const isPublic = ["true","1"].includes(String(parsed.form.get("private")).toLowerCase()) ? 0 : 1;
  if (remix) {
    const target = await env.DB.prepare("SELECT id, user_id, is_public FROM projects WHERE id=?").bind(remix).first();
    if (!target || (target.is_public !== 1 && target.user_id !== user.id && !user.is_admin))
      return json({ error: "RemixTargetNotFound" }, 404, cors);
  }
  const result = await env.DB.prepare(
    `INSERT INTO projects (user_id,title,description,instructions,notes,remix_of,is_public,size_bytes)
     VALUES (?,?,?,?,?,?,?,?)`)
    .bind(user.id, title, instructions, instructions, notes, remix, isPublic, parsed.total).run();
  const id = result.meta.last_row_id;
  try {
    const stored = await storeProjectFiles(env, id, parsed);
    await env.DB.prepare("UPDATE projects SET storage_key=?, thumbnail_key=?, assets_json=? WHERE id=?")
      .bind(stored.storageKey, stored.thumbnailKey, JSON.stringify(stored.names), id).run();
  } catch (err) {
    console.error(err);
    await logError(env, request, err).catch(() => {});
    await deleteProjectFiles(env, { id, storage_key: `projects/${id}/project.protobuf`,
      thumbnail_key: parsed.thumbnail ? `projects/${id}/thumbnail.${thumbExt(parsed.thumbnail)}` : null,
      assets_json: JSON.stringify(parsed.assets.map(a => a.name)) });
    await env.DB.prepare("DELETE FROM projects WHERE id=?").bind(id).run();
    return json({ error: "StorageError", message: "Uploading to project storage failed. Please try again." }, 502, cors);
  }
  return json({ id, ok: true }, 201, cors);
}
async function v1UpdateProject(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  await ensureProjectColumns(env);
  const parsed = await readProjectForm(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, cors);
  const id = Number(parsed.form.get("projectID"));
  const p = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(id).first();
  if (!p || (p.user_id !== user.id && !user.is_admin)) return json({ error: "Project not found" }, 404, cors);
  const title = cleanString(parsed.form.get("title"), 120) || p.title;
  const instructions = parsed.form.get("instructions") === null ? (p.instructions || "") : cleanString(parsed.form.get("instructions"), 5000);
  const notes = parsed.form.get("notes") === null ? (p.notes || "") : cleanString(parsed.form.get("notes"), 5000);
  let { storage_key, thumbnail_key, assets_json, size_bytes } = p;
  if (parsed.jsonFile || parsed.thumbnail) {
    if (!b2Configured(env)) return storageNotConfigured(cors);
    try {
      if (parsed.jsonFile) {
        let oldNames = []; try { oldNames = JSON.parse(p.assets_json || "[]"); } catch {}
        const stored = await storeProjectFiles(env, id, parsed, oldNames);
        storage_key = stored.storageKey; assets_json = JSON.stringify(stored.names);
        if (stored.thumbnailKey) thumbnail_key = stored.thumbnailKey;
        size_bytes = parsed.total;
      } else if (parsed.thumbnail) {
        thumbnail_key = `projects/${id}/thumbnail.${thumbExt(parsed.thumbnail)}`;
        await b2Put(env, thumbnail_key, new Uint8Array(await parsed.thumbnail.arrayBuffer()),
          parsed.thumbnail.type || "image/png");
      }
    } catch (err) {
      console.error(err);
      await logError(env, request, err).catch(() => {});
      return json({ error: "StorageError", message: "Saving to project storage failed. Please try again." }, 502, cors);
    }
  }
  const privateRaw = parsed.form.get("private");
  const isPublic = privateRaw === null ? p.is_public : (["true","1"].includes(String(privateRaw).toLowerCase()) ? 0 : 1);
  await env.DB.prepare(`UPDATE projects SET title=?, description=?, instructions=?, notes=?, is_public=?,
      storage_key=?, thumbnail_key=?, assets_json=?, size_bytes=?, updated_at=datetime('now') WHERE id=?`)
    .bind(title, instructions, instructions, notes, isPublic, storage_key, thumbnail_key, assets_json, size_bytes, id).run();
  return json({ id, ok: true }, 200, cors);
}
async function visibleProject(request, env, id) {
  await ensureProjectColumns(env);
  const p = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(Number(id)).first();
  if (!p) return null;
  const viewer = await currentUser(request, env);
  if (!(await settingOn(env, "viewing")) && !(viewer && (viewer.id === p.user_id || await hasPermission(env, viewer, "view_reports"))))
    return null;
  if (p.is_public === 1 && !p.rejected) return p;
  const user = viewer;
  if (user && (user.id === p.user_id || user.is_admin ||
      (user.access_project_id && user.access_project_id === p.id))) return p;
  // Admins/mods with a project-moderation permission can open any project
  // (panel "Open"); private views are audit-logged in v1GetProject metadata
  // and the admin get endpoint. Normal users still get null (404).
  if (user && !user.access_project_id && await staffCanViewProject(env, user)) return p;
  return null;
}
async function serveAsset(request, env, cors, projectId, rawName) {
  const name = safeAssetName(decodeURIComponent(rawName || ""));
  if (!name) return json({ error: "Asset not found" }, 404, cors);
  const p = await visibleProject(request, env, projectId);
  if (!p) return json({ error: "Asset not found" }, 404, cors);
  if (!b2Configured(env)) return storageNotConfigured(cors);
  const res = await b2Get(env, `projects/${p.id}/assets/${name}`);
  if (!res.ok) return json({ error: "Asset not found" }, 404, cors);
  return new Response(res.body, { status: 200, headers: {
    "Content-Type": res.headers.get("Content-Type") || "application/octet-stream",
    "Cache-Control": p.is_public === 1 ? "public, max-age=86400, immutable" : "private, no-store", ...cors } });
}
function v1Asset(request, env, url, cors, [id, name]) { return serveAsset(request, env, cors, id, name); }
function v1BackupAsset(request, env, url, cors) {
  const m = String(url.searchParams.get("asset_name") || "").match(/^(\d+)_(.+)$/);
  if (!m) return json({ error: "Asset not found" }, 404, cors);
  return serveAsset(request, env, cors, m[1], m[2]);
}
async function v1ProjectWrapper(request, env, url, cors) {
  const id = url.searchParams.get("projectId") || url.searchParams.get("projectID");
  const p = await visibleProject(request, env, id);
  if (!p || !p.storage_key) return json({ error: "Project not found" }, 404, cors);
  if (!b2Configured(env)) return storageNotConfigured(cors);
  const projRes = await b2Get(env, p.storage_key);
  if (!projRes.ok) return json({ error: "Project file not found" }, 404, cors);
  const projectBytes = [...new Uint8Array(await projRes.arrayBuffer())];
  let names = []; try { names = JSON.parse(p.assets_json || "[]"); } catch {}
  const assets = [];
  for (const name of names) {
    const r = await b2Get(env, `projects/${p.id}/assets/${name}`);
    if (r.ok) assets.push({ id: name, buffer: { type: "Buffer", data: [...new Uint8Array(await r.arrayBuffer())] } });
  }
  return json({ project: { type: "Buffer", data: projectBytes }, assets }, 200, cors);
}
async function v1MyProjects(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  await ensureProjectColumns(env);
  const page = Math.max(parseInt(url.searchParams.get("page") || "0", 10) || 0, 0);
  const { results } = await env.DB.prepare(`SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count
    FROM projects p JOIN users u ON u.id=p.user_id WHERE p.user_id=?
    ORDER BY p.updated_at DESC LIMIT 20 OFFSET ?`).bind(user.id, page * 20).all();
  return json(results.map(v1ProjectShape), 200, cors);
}
async function v1Remixes(request, env, url, cors) {
  await ensureProjectColumns(env);
  const id = Number(url.searchParams.get("projectID") || url.searchParams.get("projectId"));
  const page = Math.max(parseInt(url.searchParams.get("page") || "0", 10) || 0, 0);
  const { results } = await env.DB.prepare(`SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count
    FROM projects p JOIN users u ON u.id=p.user_id WHERE p.is_public=1 AND p.remix_of=?
    ORDER BY p.created_at DESC LIMIT 20 OFFSET ?`).bind(id, page * 20).all();
  return json(results.map(v1ProjectShape), 200, cors);
}
async function v1DeleteProject(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return error;
  await ensureProjectColumns(env);
  const body = await readJson(request);
  const id = Number(body && (body.projectID ?? body.projectId ?? body.id));
  const p = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(id).first();
  if (!p) return json({ error: "ProjectNotFound", message: "Project not found." }, 404, cors);
  const isOwner = p.user_id === user.id;
  if (!isOwner && !(await hasPermission(env, user, "delete_projects")))
    return json({ error: "NotAllowed", message: "Only the project owner, an admin, or someone with the delete_projects permission can delete this project." }, p.is_public === 1 ? 403 : 404, cors);
  await deleteProjectFiles(env, p);
  await env.DB.prepare("DELETE FROM comments WHERE project_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM likes WHERE project_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM favourites WHERE project_id=?").bind(id).run();
  try { await env.DB.prepare("DELETE FROM studio_projects WHERE project_id=?").bind(id).run(); } catch {}
  try { await env.DB.prepare("DELETE FROM community_projects WHERE project_id=?").bind(id).run(); } catch {}
  try { await env.DB.prepare("DELETE FROM votes WHERE project_id=?").bind(id).run(); } catch {}
  try { await env.DB.prepare("UPDATE users SET featured_project=NULL, featured_title='' WHERE featured_project=?").bind(id).run(); } catch {}
  await env.DB.prepare("DELETE FROM projects WHERE id=?").bind(id).run();
  if (!isOwner) await audit(env, user, "delete_project", "project", id, p.title || "");
  return json({ ok: true }, 200, cors);
}

// ---------- Turnstile + social sign-in (GitHub / Google) ----------
// Secrets (Worker secrets only, never git): TURNSTILE_SECRET,
// GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET, GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET.
// Scratch sign-in was removed 2026-12-11 (Ethan's decision). Existing
// accounts keep working with password/GitHub/Google; old scratch
// oauth_identities rows are left untouched but can no longer be used.

async function verifyTurnstile(env, token, request) {
  if (!env.TURNSTILE_SECRET) return true; // not configured (local dev)
  if (!token || typeof token !== "string") return false;
  try {
    const form = new FormData();
    form.append("secret", env.TURNSTILE_SECRET);
    form.append("response", token);
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip) form.append("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const data = await res.json();
    return data.success === true;
  } catch { return false; }
}

function homeOrigin(env) {
  return (env.HOME_ORIGIN || (env.ALLOWED_ORIGIN || "https://blockaburra.pages.dev").split(",")[0]).trim();
}
function htmlPage(title, body, status = 200) {
  return new Response(`<!doctype html><meta charset=utf-8><title>${title}</title><body style="font-family:sans-serif;max-width:560px;margin:40px auto;padding:0 16px"><h1>${title}</h1>${body}<p><a href="https://blockaburra.pages.dev/signin">Back to Blockaburra sign in</a></p>`, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}
async function makeState(env, provider) {
  const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const exp = Date.now() + 10 * 60 * 1000;
  const sig = await hmacHex(env.OAUTH_STATE_SECRET || env.GITHUB_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET || "blockaburra", `${provider}.${nonce}.${exp}`);
  return `${nonce}.${exp}.${sig}`;
}
async function checkState(env, provider, state) {
  const [nonce, exp, sig] = String(state || "").split(".");
  if (!nonce || !exp || !sig || Number(exp) < Date.now()) return false;
  const expect = await hmacHex(env.OAUTH_STATE_SECRET || env.GITHUB_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET || "blockaburra", `${provider}.${nonce}.${exp}`);
  return timingSafeEqual(sig, expect);
}
const OAUTH_PROVIDERS = {
  github: { id: "GITHUB_CLIENT_ID", secret: "GITHUB_CLIENT_SECRET", label: "GitHub",
    authUrl: (id, cb, state) => `https://github.com/login/oauth/authorize?client_id=${id}&redirect_uri=${encodeURIComponent(cb)}&scope=${encodeURIComponent("read:user user:email")}&state=${state}` },
  google: { id: "GOOGLE_CLIENT_ID", secret: "GOOGLE_CLIENT_SECRET", label: "Google",
    authUrl: (id, cb, state) => `https://accounts.google.com/o/oauth2/v2/auth?client_id=${id}&redirect_uri=${encodeURIComponent(cb)}&response_type=code&scope=${encodeURIComponent("openid email profile")}&state=${state}` },
};
async function oauthStart(request, env, url) {
  const method = url.searchParams.get("method");
  if (method === "scratch") return scratchGone();
  const p = OAUTH_PROVIDERS[method];
  if (!p) return htmlPage("Unknown sign-in method", "<p>That sign-in method is not supported.</p>", 400);
  if (!env[p.id] || !env[p.secret]) {
    return htmlPage(`${p.label} sign-in is not set up yet`,
      `<p>Blockaburra's owner still needs to create a ${p.label} OAuth app and add its client ID/secret to the API. Username + password sign-in works now.</p><p>Callback URL to register: <code>${url.origin}/api/v1/users/oauthcallback?provider=${method}</code></p>`, 503);
  }
  const cb = `${url.origin}/api/v1/users/oauthcallback?provider=${method}`;
  return Response.redirect(p.authUrl(env[p.id], cb, await makeState(env, method)), 302);
}
async function ensureAuthTables(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS oauth_identities (provider TEXT NOT NULL, provider_user_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (provider, provider_user_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS oauth_codes (code_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL)").run();
}
async function findOrCreateOAuthUser(env, provider, providerUserId, suggestedUsername, email) {
  await ensureAccountColumns(env);
  await ensureAuthTables(env);
  const linked = await env.DB.prepare("SELECT u.* FROM oauth_identities o JOIN users u ON u.id=o.user_id WHERE o.provider=? AND o.provider_user_id=?").bind(provider, String(providerUserId)).first();
  if (linked) return linked;
  let base = String(suggestedUsername || "blockaburra"); if (base.toLowerCase() === "admin") base = "admin_user"; base = base.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20) || "blockaburra";
  if (base.length < 3) base = (base + "user").slice(0, 20);
  let username = base;
  for (let i = 0; await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE").bind(username).first(); i++) {
    username = `${base.slice(0, 16)}_${bytesToHex(crypto.getRandomValues(new Uint8Array(2)))}`;
    if (i > 20) throw new Error("username");
  }
  const mail = (email || `${provider}-${providerUserId}@users.blockaburra.invalid`).toLowerCase();
  const existingMail = await env.DB.prepare("SELECT * FROM users WHERE email=?").bind(mail).first();
  let user = existingMail;
  if (!user) {
    const { salt, hash } = await hashPassword(bytesToHex(crypto.getRandomValues(new Uint8Array(24))));
    const r = await env.DB.prepare("INSERT INTO users (username,email,password_salt,password_hash,rank_level) VALUES (?,?,?,?,0)").bind(username, mail, salt, hash).run();
    user = { id: r.meta.last_row_id, username };
  }
  await env.DB.prepare("INSERT OR IGNORE INTO oauth_identities (provider,provider_user_id,user_id) VALUES (?,?,?)").bind(provider, String(providerUserId), user.id).run();
  return user;
}
async function finishOAuth(env, user) {
  await ensureAuthTables(env);
  const code = bytesToHex(crypto.getRandomValues(new Uint8Array(24)));
  await env.DB.prepare("INSERT INTO oauth_codes (code_hash,user_id,expires_at) VALUES (?,?,?)")
    .bind(await sha256Hex(code), user.id, new Date(Date.now() + 5 * 60 * 1000).toISOString()).run();
  return Response.redirect(`${homeOrigin(env)}/exchangeottcode?code=${code}`, 302);
}
async function oauthCallback(request, env, url) {
  const provider = url.searchParams.get("provider");
  const code = url.searchParams.get("code");
  const p = OAUTH_PROVIDERS[provider];
  if (!p || !code || !(await checkState(env, provider, url.searchParams.get("state"))))
    return htmlPage("Sign-in failed", "<p>The sign-in link was invalid or expired. Please try again.</p>", 400);
  const cb = `${url.origin}/api/v1/users/oauthcallback?provider=${provider}`;
  let profile;
  if (provider === "github") {
    const tok = await (await fetch("https://github.com/login/oauth/access_token", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ client_id: env[p.id], client_secret: env[p.secret], code, redirect_uri: cb }) })).json();
    if (!tok.access_token) return htmlPage("Sign-in failed", "<p>GitHub did not return a token.</p>", 400);
    const gh = { Authorization: `Bearer ${tok.access_token}`, "User-Agent": "Blockaburra", Accept: "application/vnd.github+json" };
    profile = await (await fetch("https://api.github.com/user", { headers: gh })).json();
    if (!profile.email) {
      const emails = await (await fetch("https://api.github.com/user/emails", { headers: gh })).json();
      profile.email = Array.isArray(emails) ? (emails.find(e => e.primary && e.verified) || emails[0] || {}).email : null;
    }
    profile = { id: profile.id, username: profile.login, email: profile.email };
  } else {
    const tok = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env[p.id], client_secret: env[p.secret], code, redirect_uri: cb, grant_type: "authorization_code" }) })).json();
    if (!tok.access_token) return htmlPage("Sign-in failed", "<p>Google did not return a token.</p>", 400);
    const g = await (await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${tok.access_token}` } })).json();
    profile = { id: g.sub, username: (g.email || "blockaburra").split("@")[0], email: g.email_verified ? g.email : null };
  }
  if (!profile.id) return htmlPage("Sign-in failed", "<p>Could not read your profile.</p>", 400);
  const user = await findOrCreateOAuthUser(env, provider, profile.id, profile.username, profile.email);
  if (await isBanned(env, user.id)) return htmlPage("Account suspended", "<p>This Blockaburra account is suspended.</p>", 403);
  return finishOAuth(env, user);
}
function scratchGone() {
  return htmlPage("Scratch sign-in removed", "<p>Scratch sign-in is no longer available on Blockaburra. Please sign in with your Blockaburra username and password, GitHub, or Google.</p>", 410);
}
async function getTokenFromOneTimeCode(request, env, url, cors) {
  await ensureAuthTables(env);
  const code = url.searchParams.get("code") || "";
  const row = await env.DB.prepare("SELECT c.user_id, u.username FROM oauth_codes c JOIN users u ON u.id=c.user_id WHERE c.code_hash=? AND c.expires_at>?")
    .bind(await sha256Hex(code), new Date().toISOString()).first();
  if (!row) return json({ error: "InvalidCode" }, 400, cors);
  await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash=?").bind(await sha256Hex(code)).run();
  const token = await createSession(env, row.user_id);
  return json({ token, username: row.username }, 200, cors);
}

// ---------- account / profile / admin (2026-12-11 sweep part 2) ----------
let accountColumnsReady = false;
async function ensureAccountColumns(env) {
  if (accountColumnsReady) return;
  const { results } = await env.DB.prepare("PRAGMA table_info(users)").all();
  const have = new Set(results.map(r => r.name));
  const wanted = {
    bio: "TEXT NOT NULL DEFAULT ''", avatar_key: "TEXT", avatar_type: "TEXT",
    private_profile: "INTEGER NOT NULL DEFAULT 0", can_following_see: "INTEGER NOT NULL DEFAULT 0",
    featured_project: "INTEGER", featured_title: "TEXT NOT NULL DEFAULT ''",
    badges_json: "TEXT NOT NULL DEFAULT '[]'", is_mod: "INTEGER NOT NULL DEFAULT 0",
    rank_level: "INTEGER NOT NULL DEFAULT 1",
    banned: "INTEGER NOT NULL DEFAULT 0", ban_reason: "TEXT NOT NULL DEFAULT ''", unban_time: "INTEGER NOT NULL DEFAULT 0",
    must_change_password: "INTEGER NOT NULL DEFAULT 0",
  };
  for (const [col, def] of Object.entries(wanted))
    if (!have.has(col)) await env.DB.prepare(`ALTER TABLE users ADD COLUMN ${col} ${def}`).run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS follows (follower_id INTEGER NOT NULL, following_id INTEGER NOT NULL, PRIMARY KEY(follower_id,following_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS blocks (blocker_id INTEGER NOT NULL, blocked_id INTEGER NOT NULL, PRIMARY KEY(blocker_id,blocked_id))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, target_id TEXT NOT NULL, reporter_id INTEGER, reason TEXT NOT NULL DEFAULT '', resolved INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS user_permissions (user_id INTEGER NOT NULL, permission TEXT NOT NULL, granted INTEGER NOT NULL, updated_by INTEGER, updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(user_id, permission))").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER, actor_name TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, target_type TEXT NOT NULL DEFAULT '', target_id TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  accountColumnsReady = true;
}
// Valid badge ids: keep in sync with Blockaburra-Home src/resources/badges.js.
// The 14 legacy-labelled badges were removed 2026-12-12 (Ethan's correction:
// only legacy-labelled ones go, every other badge stays). Removed/unknown ids
// are stripped on read and rejected on write, so old assignments render nothing.
const VALID_BADGES = new Set(["owner","dev","contributor","admin","verifiedofficial","verified","partner",
  "event","participant","donator","translator","extensions","bugreport","modfrontpaged","multifeature",
  "studiofeatured","featured","studio","votes","likes","followers"]);
function parseBadges(user) { try { const b = JSON.parse(user.badges_json || "[]"); return Array.isArray(b) ? b.filter(x => VALID_BADGES.has(x)) : []; } catch { return []; } }
// ---------- ranks (kookaburra ranks, renamed 2026-12-12) ----------
// new=New Chick (rank_level 0), member=Kookaburra (rank_level 1),
// mod=Guard Kookaburra (is_mod), admin=King Kookaburra (is_admin, incl. owner).
// Permission logic unchanged; keep names/meanings in sync with Home ranks.js.
const RANKS = {
  new: { id: "new", name: "New Chick", sublabel: "Limited user", meaning: "A brand-new Blockaburra member. They can make and share projects, comment and join in, but some things (like uploading projects with custom extensions) unlock after they rank up to Kookaburra." },
  member: { id: "member", name: "Kookaburra", sublabel: "Regular user", meaning: "A full Blockaburra member. They can make and share projects (including ones with custom extensions), comment, follow people and join communities. No moderation powers." },
  mod: { id: "mod", name: "Guard Kookaburra", sublabel: "Moderator", meaning: "A moderator. As well as everything a Kookaburra can do, they help keep Blockaburra safe: they get the moderation permission set (view/edit/ban users, manage badges, feature and delete projects, delete comments, manage content and communities, reports, error and audit logs) unless an admin changes their individual permissions." },
  admin: { id: "admin", name: "King Kookaburra", sublabel: "Administrator", meaning: "An administrator (the site owner is a King Kookaburra too). They can do everything a Guard Kookaburra can, plus every other permission: change ranks/roles, manage individual permissions, delete users, reset passwords, change site settings and export site data." },
};
function rankOfUser(user) {
  if (!user) return RANKS.member;
  if (user.id === 1 || user.is_admin) return RANKS.admin; // owner always King Kookaburra
  if (user.is_mod) return RANKS.mod;
  return Number(user.rank_level == null ? 1 : user.rank_level) === 0 ? RANKS.new : RANKS.member;
}
function rankFields(user) {
  const r = rankOfUser(user);
  return { rank: r.id === "admin" ? 2 : r.id === "new" ? 0 : 1, rankId: r.id, rankName: r.name,
    rankSublabel: r.sublabel, rankMeaning: r.meaning, rankLevel: Number(!user || user.rank_level == null ? 1 : user.rank_level) };
}
async function canRankUp(env, user) {
  if (rankOfUser(user).id !== "new") return false;
  const projects = (await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE user_id=?").bind(user.id).first()).n;
  const ageMs = Date.now() - Date.parse(String(user.created_at || "").replace(" ", "T") + "Z");
  return projects >= 1 || ageMs >= 24 * 60 * 60 * 1000;
}
async function v1RequestRankUp(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  await ensureAccountColumns(env);
  const full = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first();
  if (rankOfUser(full).id !== "new") return json({ ok: true, ...rankFields(full), message: "You are already ranked up." }, 200, cors);
  if (!(await canRankUp(env, full)))
    return json({ error: "CannotRankUpYet", message: "Share a project or wait a day after joining, then rank up to Kookaburra." }, 400, cors);
  await env.DB.prepare("UPDATE users SET rank_level=1 WHERE id=?").bind(full.id).run();
  full.rank_level = 1;
  return json({ ok: true, ...rankFields(full) }, 200, cors);
}
// ---------- granular permissions (batch 2) ----------
// Roles give defaults (admin = everything, mod = a moderation subset,
// user = nothing); per-user grant/revoke overrides live in user_permissions
// and are applied on top server-side on every check. The site owner account
// (the first account, id 1) always has every permission and cannot be
// demoted, banned, deleted or have permissions revoked, so the site can
// never be locked out of its own panel.
const OWNER_USER_ID = 1;
const OWNER_USERNAME = "Blockaburra"; // user #1; locked forever (see guardTarget)
// The owner is identified by id (username renames of the owner are blocked
// below, so id and username can never drift apart). Every permission, role,
// rank and ban check treats the owner as full admin regardless of DB flags,
// and every panel/API mutation targeting the owner is rejected 403 —
// including attempts by other admins and by the owner account itself.
// The owner can still change their own password, avatar, bio and email
// through the normal account-settings endpoints.
function isOwner(user) { return Boolean(user) && Number(user.id) === OWNER_USER_ID; }
function ownerProtected(cors) {
  return json({ error: "OwnerProtected", ownerLocked: true,
    message: "The site owner account (Blockaburra) is locked with full access forever. It cannot be demoted, banned, suspended, deleted, renamed, have its rank or permissions changed, or have its password reset by anyone. Only the owner themselves can change the owner's badges." }, 403, cors);
}
function ownerFields(user) {
  const owner = isOwner(user);
  return { isOwner: owner, ownerLocked: owner, fullAccess: owner };
}
const PERMISSION_CATALOGUE = [
  { id: "view_users", label: "View users", description: "Search and view user accounts in the panel." },
  { id: "edit_users", label: "Edit users", description: "Edit username, bio, email and reset avatars. Cannot edit admins unless you are an admin." },
  { id: "ban_users", label: "Ban / suspend users", description: "Ban, suspend (with duration) and unban users. Cannot ban admins unless you are an admin." },
  { id: "delete_users", label: "Delete users", description: "Permanently delete user accounts and their content." },
  { id: "reset_passwords", label: "Reset passwords", description: "Set a temporary password for a user and force a change on next login." },
  { id: "change_roles", label: "Change roles", description: "Make users mods or admins (only admins can grant admin)." },
  { id: "manage_permissions", label: "Manage permissions", description: "Grant or revoke individual permissions for any user." },
  { id: "manage_badges", label: "Manage badges", description: "Award and remove profile badges." },
  { id: "feature_projects", label: "Feature projects", description: "Feature/unfeature projects and set whether they can be featured." },
  { id: "delete_projects", label: "Delete / reject projects", description: "Reject, restore, delete projects and remove thumbnails." },
  { id: "delete_comments", label: "Delete comments", description: "Delete other users' project comments." },
  { id: "manage_content", label: "Manage announcements & news", description: "Broadcasts, Blockaburra News, Recent changes and What's New." },
  { id: "manage_communities", label: "Manage communities", description: "Moderate any community: delete communities and messages, bypass membership for moderation." },
  { id: "view_reports", label: "View reports", description: "See the reports queue." },
  { id: "act_reports", label: "Act on reports", description: "Resolve/close reports." },
  { id: "view_error_log", label: "View error log", description: "See recent API errors in the panel." },
  { id: "view_audit_log", label: "View audit log", description: "See who did what in the panel." },
  { id: "site_settings", label: "Site settings", description: "Uploading/viewing/sign-up toggles and the profanity list." },
  { id: "export_data", label: "Export site data", description: "Download the metadata backup export (includes emails)." },
];
const ALL_PERMISSIONS = PERMISSION_CATALOGUE.map(p => p.id);
const MOD_PERMISSIONS = ["view_users", "edit_users", "ban_users", "manage_badges",
  "feature_projects", "delete_projects", "delete_comments", "manage_content",
  "manage_communities", "view_reports", "act_reports", "view_error_log", "view_audit_log"];
function roleOf(user) { return isOwner(user) || user.is_admin ? "admin" : user.is_mod ? "mod" : "user"; }
function roleDefaults(user) {
  if (user.id === OWNER_USER_ID || user.is_admin) return [...ALL_PERMISSIONS];
  if (user.is_mod) return [...MOD_PERMISSIONS];
  return [];
}
async function effectivePermissions(env, user) {
  await ensureAccountColumns(env);
  if (isOwner(user)) {
    // Self-heal the DB flags so the owner row itself can never drift into a
    // demoted/banned state, whatever wrote to it.
    if (user.is_admin === 0 || user.banned === 1 || user.must_change_password === 1) {
      try { await env.DB.prepare("UPDATE users SET is_admin=1, is_mod=0, banned=0, ban_reason='', unban_time=0, must_change_password=0 WHERE id=?").bind(OWNER_USER_ID).run(); } catch {}
      user.is_admin = 1; user.banned = 0; user.must_change_password = 0;
    }
    return [...ALL_PERMISSIONS];
  }
  const set = new Set(roleDefaults(user));
  const { results } = await env.DB.prepare("SELECT permission, granted FROM user_permissions WHERE user_id=?").bind(user.id).all();
  for (const r of results) {
    if (!ALL_PERMISSIONS.includes(r.permission)) continue;
    if (r.granted) set.add(r.permission); else set.delete(r.permission);
  }
  return ALL_PERMISSIONS.filter(p => set.has(p));
}
async function hasPermission(env, user, permission) {
  if (!user) return false;
  if (user.id === OWNER_USER_ID) return true;
  // requireUser() returns a partial row (no is_mod); load the full row so
  // mod role defaults (e.g. delete_projects) actually apply.
  let full = user;
  if (user.is_mod === undefined) {
    await ensureAccountColumns(env);
    full = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first();
    if (!full) return false;
  }
  return (await effectivePermissions(env, full)).includes(permission);
}
async function audit(env, actor, action, targetType = "", targetId = "", details = "") {
  try {
    await ensureAccountColumns(env);
    await env.DB.prepare("INSERT INTO admin_audit_log (actor_id, actor_name, action, target_type, target_id, details) VALUES (?,?,?,?,?,?)")
      .bind(actor ? actor.id : null, actor ? actor.username : "", String(action).slice(0, 80),
        String(targetType).slice(0, 40), String(targetId).slice(0, 80), String(details).slice(0, 500)).run();
    await env.DB.prepare("DELETE FROM admin_audit_log WHERE id NOT IN (SELECT id FROM admin_audit_log ORDER BY id DESC LIMIT 1000)").run();
  } catch (e) { console.error(JSON.stringify({ level: "error", route: "audit", message: String(e && e.message || e) })); }
}
// Returns {user: fullRow + .permissions[]} or {error}. 401 when signed out,
// 403 PermissionRequired:<perm> when signed in without the permission.
async function requirePermission(request, env, cors, permission) {
  const { user, error } = await requireUser(request, env, cors);
  if (error) return { error };
  await ensureAccountColumns(env);
  const full = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first();
  if (!full) return { error: json({ error: "Login required" }, 401, cors) };
  full.permissions = await effectivePermissions(env, full);
  if (permission && !full.permissions.includes(permission))
    return { error: json({ error: "PermissionRequired", permission, message: `You need the "${permission}" permission to do that.` }, 403, cors) };
  return { user: full };
}
async function requireAnyPermission(request, env, cors, permissions) {
  const { user, error } = await requirePermission(request, env, cors, null);
  if (error) return { error };
  if (!permissions.some(p => user.permissions.includes(p)))
    return { error: json({ error: "PermissionRequired", permission: permissions[0], message: "You do not have permission to do that." }, 403, cors) };
  return { user };
}
// Legacy name: any panel permission at all (used only where a specific
// permission is checked separately right after).
async function requireAdmin(request, env, cors) {
  const { user, error } = await requirePermission(request, env, cors, null);
  if (error) return { error };
  if (!user.permissions.length) return { error: json({ error: "AdminRequired" }, 403, cors) };
  return { user };
}
// Guard for acting on another account: non-admins can never touch admins,
// and nobody (except the owner themselves via normal account settings) can
// touch the owner account through the panel.
function guardTarget(actor, target, cors) {
  // Owner: locked against EVERYONE via panel/API, including other admins
  // and the owner account itself. (Self-service bio/avatar/password/email
  // endpoints don't route through here, so those still work for the owner.)
  if (isOwner(target)) return ownerProtected(cors);
  if (target.is_admin && !actor.is_admin)
    return json({ error: "AdminRequired", message: "Only admins can do that to an admin account." }, 403, cors);
  return null;
}
async function countEffectiveHolders(env, permission, excludeUserId = null) {
  const { results } = await env.DB.prepare(
    `SELECT u.* FROM users u WHERE u.id=1 OR u.is_admin=1 OR u.is_mod=1 OR u.id IN (SELECT user_id FROM user_permissions WHERE permission=? AND granted=1)`)
    .bind(permission).all();
  let n = 0;
  for (const u of results) {
    if (excludeUserId && u.id === excludeUserId) continue;
    if ((await effectivePermissions(env, u)).includes(permission)) n++;
  }
  return n;
}
async function targetUser(env, name) {
  await ensureAccountColumns(env);
  return env.DB.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE").bind(String(name || "")).first();
}
function sniffImage(bytes) {
  if (bytes.length > 8 && bytes[0]===0x89 && bytes[1]===0x50) return ["png","image/png"];
  if (bytes.length > 3 && bytes[0]===0xff && bytes[1]===0xd8) return ["jpg","image/jpeg"];
  if (bytes.length > 6 && String.fromCharCode(...bytes.slice(0,3))==="GIF") return ["gif","image/gif"];
  if (bytes.length > 12 && String.fromCharCode(...bytes.slice(0,4))==="RIFF" && String.fromCharCode(...bytes.slice(8,12))==="WEBP") return ["webp","image/webp"];
  if (bytes.length > 12 && String.fromCharCode(...bytes.slice(4,8))==="ftyp" && ["avif","avis"].includes(String.fromCharCode(...bytes.slice(8,12)))) return ["avif","image/avif"];
  if (bytes.length > 2 && bytes[0]===0x42 && bytes[1]===0x4d) return ["bmp","image/bmp"];
  return null;
}
async function storeAvatar(env, userId, request, cors) {
  if (!b2Configured(env)) return { error: storageNotConfigured(cors) };
  let form; try { form = await request.formData(); } catch { return { error: json({error:"InvalidFormData"},400,cors) }; }
  const pic = form.get("picture");
  if (!pic || typeof pic !== "object" || !pic.size) return { error: json({error:"NoPicture"},400,cors) };
  if (pic.size > 2000000) return { error: json({error:"PictureTooLarge"},413,cors) };
  const bytes = new Uint8Array(await pic.arrayBuffer());
  const sniff = sniffImage(bytes);
  if (!sniff) return { error: json({error:"UnsupportedPictureType"},400,cors) };
  // Unique object key per upload (was avatars/<id>.<ext>, overwritten in
  // place): the old key doubled as a stable cache identity, so browsers
  // and any intermediary could keep serving the previous picture at the
  // same URL after a change. A fresh key makes every upload a new ETag /
  // versioned URL; the previous object is deleted once D1 points at the new.
  const suffix = Date.now().toString(36) + bytesToHex(crypto.getRandomValues(new Uint8Array(4)));
  const key = `avatars/${userId}-${suffix}.${sniff[0]}`;
  try {
    await ensureAccountColumns(env);
    const prev = await env.DB.prepare("SELECT username, avatar_key FROM users WHERE id=?").bind(userId).first();
    await b2Put(env, key, bytes, sniff[1]);
    await env.DB.prepare("UPDATE users SET avatar_key=?, avatar_type=? WHERE id=?").bind(key, sniff[1], userId).run();
    if (prev && prev.avatar_key && prev.avatar_key !== key) await b2Delete(env, prev.avatar_key);
    return { ok: true, avatarUrl: prev ? avatarFields({ username: prev.username, avatar_key: key }).avatarUrl : null };
  } catch (err) {
    console.error(err);
    await logError(env, request, err).catch(() => {});
    return { error: json({ error: "StorageError", message: "Saving your profile picture to storage failed. Please try again." }, 502, cors) };
  }
}
async function v1SetPfp(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const r = await storeAvatar(env, user.id, request, cors);
  return r.error || json({ ok: true, avatarUrl: r.avatarUrl || null }, 200, cors);
}
async function v1SetPfpAdmin(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "edit_users"); if (error) return error;
  // target is a form field; peek by cloning
  const clone = request.clone();
  let target = ""; try { target = (await clone.formData()).get("target") || ""; } catch {}
  const t = await targetUser(env, target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (t.id !== user.id) { const guard = guardTarget(user, t, cors); if (guard) return guard; }
  const r = await storeAvatar(env, t.id, request, cors);
  if (!r.error) await audit(env, user, "set_avatar", "user", t.username);
  return r.error || json({ ok: true }, 200, cors);
}
async function v1SetBio(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request); await ensureAccountColumns(env);
  await env.DB.prepare("UPDATE users SET bio=? WHERE id=?").bind(cleanString(body && body.bio, 2000), user.id).run();
  return json({ ok: true }, 200, cors);
}
async function v1SetBioAdmin(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "edit_users"); if (error) return error;
  const body = await readJson(request); const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (t.id !== user.id) { const guard = guardTarget(user, t, cors); if (guard) return guard; }
  await env.DB.prepare("UPDATE users SET bio=? WHERE id=?").bind(cleanString(body.bio, 2000), t.id).run();
  await audit(env, user, "edit_bio", "user", t.username);
  return json({ ok: true }, 200, cors);
}
async function v1PrivateProfile(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request); await ensureAccountColumns(env);
  await env.DB.prepare("UPDATE users SET private_profile=?, can_following_see=? WHERE id=?")
    .bind(body && body.privateProfile ? 1 : 0, body && body.privateToFollowing ? 1 : 0, user.id).run();
  return json({ ok: true }, 200, cors);
}
async function v1SetEmail(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request); const email = cleanString(body && body.email, 254).toLowerCase();
  if (!isValidEmail(email)) return json({ error: "InvalidEmail" }, 400, cors);
  const taken = await env.DB.prepare("SELECT id FROM users WHERE email=? AND id<>?").bind(email, user.id).first();
  if (taken) return json({ error: "EmailTaken" }, 409, cors);
  await env.DB.prepare("UPDATE users SET email=? WHERE id=?").bind(email, user.id).run();
  return json({ ok: true, email }, 200, cors);
}
async function v1ChangePassword(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const oldPw = body && typeof body.old_password === "string" ? body.old_password : "";
  const newPw = body && typeof body.new_password === "string" ? body.new_password : "";
  if (newPw.length < 8) return json({ error: "PasswordTooShort" }, 400, cors);
  const full = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first();
  const { hash } = await hashPassword(oldPw, full.password_salt);
  if (!timingSafeEqual(hash, full.password_hash)) return json({ error: "WrongPassword" }, 401, cors);
  const fresh = await hashPassword(newPw);
  await ensureAccountColumns(env);
  await env.DB.prepare("UPDATE users SET password_salt=?, password_hash=?, must_change_password=0 WHERE id=?").bind(fresh.salt, fresh.hash, user.id).run();
  await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(user.id).run();
  const token = await createSession(env, user.id);
  return json({ ok: true, token }, 200, cors);
}
async function renameUser(env, userId, newName, cors) {
  if (Number(userId) === OWNER_USER_ID) return ownerProtected(cors);
  if (!isValidUsername(newName)) return json({ error: "InvalidUsername" }, 400, cors);
  if (newName.toLowerCase() === "admin") return json({ error: "UsernameTaken" }, 409, cors);
  const taken = await env.DB.prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE AND id<>?").bind(newName, userId).first();
  if (taken) return json({ error: "UsernameTaken" }, 409, cors);
  await env.DB.prepare("UPDATE users SET username=? WHERE id=?").bind(newName, userId).run();
  return null;
}
async function v1ChangeUsername(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const err = await renameUser(env, user.id, cleanString(body && body.newUsername, 24), cors);
  if (err) return err;
  const token = await createSession(env, user.id);
  return json({ ok: true, token, username: cleanString(body.newUsername, 24) }, 200, cors);
}
async function v1ChangeUsernameAdmin(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "edit_users"); if (error) return error;
  const body = await readJson(request); const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (t.id !== user.id) { const guard = guardTarget(user, t, cors); if (guard) return guard; }
  const err = await renameUser(env, t.id, cleanString(body.newUsername, 24), cors);
  if (!err) await audit(env, user, "rename_user", "user", t.username, cleanString(body.newUsername, 24));
  return err || json({ ok: true }, 200, cors);
}
async function v1GetOttCode(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  await ensureAuthTables(env);
  const code = bytesToHex(crypto.getRandomValues(new Uint8Array(24)));
  await env.DB.prepare("INSERT INTO oauth_codes (code_hash,user_id,expires_at) VALUES (?,?,?)")
    .bind(await sha256Hex(code), user.id, new Date(Date.now() + 5 * 60 * 1000).toISOString()).run();
  return json({ code }, 200, cors);
}
async function v1AddOAuth(request, env, url, cors) {
  // Linking an extra OAuth method needs a provider round-trip tied to the
  // signed-in account; until that flow exists, say so plainly instead of 404.
  return htmlPage("Linking sign-in methods", "<p>Linking an extra GitHub/Google sign-in to an existing Blockaburra account is not available yet. Signing in with GitHub/Google directly still works.</p>", 501);
}
async function v1RemoveOAuth(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request); await ensureAuthTables(env);
  await env.DB.prepare("DELETE FROM oauth_identities WHERE user_id=? AND provider=?").bind(user.id, cleanString(body && body.method, 32)).run();
  return json({ ok: true }, 200, cors);
}
async function v1OkAuthed(request, env, url, cors) {
  const { error } = await requireUser(request, env, cors); if (error) return error;
  return json({ ok: true }, 200, cors);
}
async function v1IsFollowing(request, env, url, cors) {
  await ensureAccountColumns(env);
  const a = await targetUser(env, url.searchParams.get("username"));
  const b = await targetUser(env, url.searchParams.get("target"));
  if (!a || !b) return json({ following: false }, 200, cors);
  const row = await env.DB.prepare("SELECT 1 AS x FROM follows WHERE follower_id=? AND following_id=?").bind(a.id, b.id).first();
  return json({ following: Boolean(row) }, 200, cors);
}
async function v1Follow(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request); const t = await targetUser(env, body && body.target);
  if (!t || t.id === user.id) return json({ error: "UserNotFound" }, 404, cors);
  if (body.toggle) await env.DB.prepare("INSERT OR IGNORE INTO follows (follower_id,following_id) VALUES (?,?)").bind(user.id, t.id).run();
  else await env.DB.prepare("DELETE FROM follows WHERE follower_id=? AND following_id=?").bind(user.id, t.id).run();
  if (body.toggle) await evaluateBadges(env, t.id).catch(() => {});
  return json({ ok: true, following: Boolean(body.toggle) }, 200, cors);
}
async function v1HasBlocked(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const t = await targetUser(env, url.searchParams.get("target"));
  if (!t) return json({ has_blocked: false }, 200, cors);
  const row = await env.DB.prepare("SELECT 1 AS x FROM blocks WHERE blocker_id=? AND blocked_id=?").bind(user.id, t.id).first();
  return json({ has_blocked: Boolean(row) }, 200, cors);
}
async function v1Block(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request); const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (body.active) await env.DB.prepare("INSERT OR IGNORE INTO blocks (blocker_id,blocked_id) VALUES (?,?)").bind(user.id, t.id).run();
  else await env.DB.prepare("DELETE FROM blocks WHERE blocker_id=? AND blocked_id=?").bind(user.id, t.id).run();
  return json({ ok: true }, 200, cors);
}
async function v1SetFeatured(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request); await ensureAccountColumns(env);
  const pid = Number(body && body.project) || null;
  if (pid) {
    const p = await env.DB.prepare("SELECT id FROM projects WHERE id=? AND user_id=?").bind(pid, user.id).first();
    if (!p) return json({ error: "ProjectNotFound" }, 404, cors);
  }
  await env.DB.prepare("UPDATE users SET featured_project=?, featured_title=? WHERE id=?")
    .bind(pid, cleanString(body && body.title, 120), user.id).run();
  return json({ ok: true }, 200, cors);
}
async function v1GetAdmins(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "view_users"); if (error) return error;
  const { results } = await env.DB.prepare("SELECT username FROM users WHERE is_admin=1 OR id=1 ORDER BY username").all();
  return json({ admins: results }, 200, cors);
}
async function v1GetMods(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "view_users"); if (error) return error;
  const { results } = await env.DB.prepare("SELECT username FROM users WHERE is_mod=1 AND is_admin=0 AND id<>1 ORDER BY username").all();
  return json({ mods: results }, 200, cors);
}
async function setUserRank(request, env, cors, body) {
  const { user, error } = await requirePermission(request, env, cors, "change_roles"); if (error) return { error };
  const t = await targetUser(env, body && body.target);
  if (!t) return { error: json({ error: "UserNotFound" }, 404, cors) };
  // Accept {rank:"new|member|mod|admin"} (panel rank picker) or the legacy
  // {admin, approver/mod} shape (old panel / assignPossition callers).
  let rankId = body && typeof body.rank === "string" ? body.rank : null;
  if (!rankId) rankId = body && body.admin ? "admin" : body && (body.approver ?? body.mod) ? "mod" : "member";
  if (!RANKS[rankId]) return { error: json({ error: "UnknownRank", message: "Rank must be new, member, mod or admin." }, 400, cors) };
  const wantAdmin = rankId === "admin", wantMod = rankId === "mod";
  if (isOwner(t)) return { error: ownerProtected(cors) };
  if (t.id === user.id) return { error: json({ error: "CannotChangeOwnRank", message: "You cannot change your own rank." }, 400, cors) };
  const guard = guardTarget(user, t, cors); if (guard) return { error: guard };
  if (!user.is_admin && (wantAdmin || t.is_admin))
    return { error: json({ error: "AdminRequired", message: "Only admins can grant or remove King Kookaburra (admin)." }, 403, cors) };
  if (t.is_admin && !wantAdmin) {
    const admins = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE is_admin=1").first();
    if (admins.n <= 1) return { error: json({ error: "LastAdmin", message: "Cannot demote the last King Kookaburra (admin)." }, 400, cors) };
    if ((await countEffectiveHolders(env, "manage_permissions", t.id)) < 1)
      return { error: json({ error: "LastPermissionManager", message: "Cannot remove the last person who can manage permissions." }, 400, cors) };
  }
  const rankLevel = rankId === "new" ? 0 : 1;
  await env.DB.prepare("UPDATE users SET is_admin=?, is_mod=?, rank_level=? WHERE id=?")
    .bind(wantAdmin ? 1 : 0, wantMod ? 1 : 0, rankLevel, t.id).run();
  await audit(env, user, "change_rank", "user", t.username, `${rankOfUser(t).id} -> ${rankId} (${RANKS[rankId].name})`);
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(t.id).first();
  return { result: json({ ok: true, role: roleOf(fresh), ...rankFields(fresh) }, 200, cors) };
}
async function v1AssignPosition(request, env, url, cors) {
  const body = await readJson(request);
  const { error, result } = await setUserRank(request, env, cors, body);
  return error || result;
}
async function v1AdminUserRank(request, env, url, cors) {
  const body = await readJson(request);
  const { error, result } = await setUserRank(request, env, cors, body);
  return error || result;
}
function cleanBadges(list) { return Array.isArray(list) ? [...new Set(list.filter(x => VALID_BADGES.has(x)))] : []; }
async function v1SetBadges(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_badges"); if (error) return error;
  const body = await readJson(request); const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  // Owner-lock exception, badges only: the owner may award/remove their
  // OWN badges. Anyone else targeting the owner is OwnerProtected, and
  // every other owner protection still applies everywhere else.
  if (isOwner(t) && !isOwner(user)) return ownerProtected(cors);
  if (t.id !== user.id) { const guard = guardTarget(user, t, cors); if (guard) return guard; }
  await env.DB.prepare("UPDATE users SET badges_json=? WHERE id=?").bind(JSON.stringify(cleanBadges(body.badges)), t.id).run();
  await audit(env, user, "set_badges", "user", t.username, cleanBadges(body.badges).join(","));
  return json({ ok: true, badges: cleanBadges(body.badges) }, 200, cors);
}
async function v1SetBadgesMultiple(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_badges"); if (error) return error;
  const body = await readJson(request);
  for (const name of (Array.isArray(body && body.targets) ? body.targets : [])) {
    const t = await targetUser(env, name); if (!t) continue;
    const next = body.removing ? parseBadges(t).filter(b => !(Array.isArray(body.badges) ? body.badges : []).includes(b))
      : [...new Set([...parseBadges(t), ...cleanBadges(body.badges)])];
    // Same badges-only exception as v1SetBadges: owner editing own badges
    // is allowed; anyone else targeting the owner is skipped (protected).
    if (isOwner(t) && !isOwner(user)) continue;
    if (t.id !== user.id && guardTarget(user, t, cors)) continue;
    await env.DB.prepare("UPDATE users SET badges_json=? WHERE id=?").bind(JSON.stringify(next), t.id).run();
    await audit(env, user, body.removing ? "remove_badges" : "award_badges", "user", t.username, cleanBadges(body.badges).join(","));
  }
  return json({ ok: true }, 200, cors);
}
async function v1Ban(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "ban_users"); if (error) return error;
  const body = await readJson(request); const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (isOwner(t)) return ownerProtected(cors);
  if (t.id === user.id) return json({ error: "CannotBanSelf", message: "You cannot ban yourself." }, 400, cors);
  const guard = guardTarget(user, t, cors); if (guard) return guard;
  const banned = body.toggle === false || body.banned === false ? 0 : 1;
  const until = Number(body.time || body.duration || 0);
  await env.DB.prepare("UPDATE users SET banned=?, ban_reason=?, unban_time=? WHERE id=?")
    .bind(banned, cleanString(body.reason, 500), banned && until ? Date.now() + until : 0, t.id).run();
  if (banned) await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(t.id).run();
  await audit(env, user, banned ? "ban_user" : "unban_user", "user", t.username,
    banned ? `${cleanString(body.reason, 200)}${until ? ` (${until}ms)` : " (permanent)"}` : "");
  return json({ ok: true, banned: Boolean(banned) }, 200, cors);
}
async function v1DeleteAccount(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "delete_users"); if (error) return error;
  const body = await readJson(request); const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (isOwner(t)) return ownerProtected(cors);
  if (t.id === user.id) return json({ error: "CannotDeleteSelf", message: "You cannot delete your own account from the panel." }, 400, cors);
  const guard = guardTarget(user, t, cors); if (guard) return guard;
  if (t.is_admin) {
    const admins = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE is_admin=1").first();
    if (admins.n <= 1) return json({ error: "LastAdmin", message: "Cannot delete the last admin." }, 400, cors);
  }
  await audit(env, user, "delete_user", "user", t.username);
  await deleteUserCompletely(env, t);
  return json({ ok: true }, 200, cors);
}
function v1AdminEmpty(key, permission = "view_reports") {
  return async (request, env, url, cors) => {
    const { error } = await requirePermission(request, env, cors, permission); if (error) return error;
    return json({ [key]: [] }, 200, cors);
  };
}
async function v1AdminEmptyList(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "view_users"); if (error) return error;
  return json([], 200, cors);
}
function v1AdminOk(permission = "site_settings") {
  return async (request, env, url, cors) => {
    const { user, error } = await requirePermission(request, env, cors, permission); if (error) return error;
    await audit(env, user, "admin_noop", "route", url.pathname);
    return json({ ok: true }, 200, cors);
  };
}
async function v1GetReports(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "view_reports"); if (error) return error;
  await ensureAccountColumns(env);
  const type = url.searchParams.get("type");
  const target = url.searchParams.get("target");
  let sql = "SELECT r.*, u.username AS reporter FROM reports r LEFT JOIN users u ON u.id=r.reporter_id WHERE r.resolved=0";
  const binds = [];
  if (type) { sql += " AND r.type=?"; binds.push(type); }
  if (target) { sql += " AND r.target_id=?"; binds.push(target); }
  sql += " ORDER BY r.created_at DESC LIMIT 200";
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  const flat = results.map(r => ({ id: r.id, type: r.type, targetID: r.target_id, target: r.target_id,
    author: "", reporter: { username: r.reporter || "" }, reason: r.reason, report: r.reason, date: r.created_at }));
  if (target) return json({ reports: flat }, 200, cors);
  // Panel list view groups by target, with details fetched per target.
  const groups = new Map();
  for (const r of flat) {
    const key = `${r.type}:${r.targetID}`;
    if (!groups.has(key)) groups.set(key, { ...r, details: null });
  }
  // Fill project author names where possible.
  for (const g of groups.values()) {
    if (g.type === "project" && /^\d+$/.test(g.targetID)) {
      const row = await env.DB.prepare("SELECT u.username AS author FROM projects p JOIN users u ON u.id=p.user_id WHERE p.id=?").bind(Number(g.targetID)).first();
      if (row) g.author = row.author;
    } else if (g.type === "user") g.author = g.targetID;
  }
  return json({ reports: [...groups.values()] }, 200, cors);
}
async function v1ResolveReport(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "act_reports"); if (error) return error;
  const body = await readJson(request); await ensureAccountColumns(env);
  if (body && body.target) await env.DB.prepare("UPDATE reports SET resolved=1 WHERE type=? AND target_id=?").bind(cleanString(body.type,32)||"project", String(body.target)).run();
  else await env.DB.prepare("UPDATE reports SET resolved=1 WHERE id=?").bind(Number(body && (body.id ?? body.reportID))).run();
  await audit(env, user, "resolve_report", "report", String((body && (body.target ?? body.id ?? body.reportID)) || ""), cleanString(body && body.type, 32));
  return json({ ok: true }, 200, cors);
}
async function v1SendReport(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "report", 20, 3600, String(user.id)); if (limited) return limited;
  const body = await readJson(request); await ensureAccountColumns(env);
  const type = cleanString(body && body.type, 32) || "project";
  const target = String((body && (body.target ?? body.targetID ?? body.id)) || "").slice(0, 64);
  const reason = cleanString(body && (body.reason ?? body.report), 1000);
  if (!["project", "user", "comment", "studio", "community", "community_message"].includes(type) || !target || !reason)
    return json({ error: "InvalidReport" }, 400, cors);
  if (type === "project") {
    const p = await visibleProject(request, env, target);
    if (!p) return json({ error: "ProjectNotFound" }, 404, cors);
  } else if (type === "user") {
    const t = await targetUser(env, target);
    if (!t) return json({ error: "UserNotFound" }, 404, cors);
    if (t.id === user.id) return json({ error: "CannotReportSelf" }, 400, cors);
  }
  await env.DB.prepare("INSERT INTO reports (type,target_id,reporter_id,reason) VALUES (?,?,?,?)")
    .bind(type, target, user.id, reason).run();
  return json({ ok: true }, 201, cors);
}
async function getSetting(env, key, fallback) {
  await ensureAccountColumns(env);
  const row = await env.DB.prepare("SELECT value FROM site_settings WHERE key=?").bind(key).first();
  return row ? row.value : fallback;
}
async function setSetting(env, key, value) {
  await ensureAccountColumns(env);
  await env.DB.prepare("INSERT INTO site_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(key, value).run();
}
async function v1GetSettingList(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "site_settings"); if (error) return error;
  try { return json(JSON.parse(await getSetting(env, "profanity", "[]")), 200, cors); } catch { return json([], 200, cors); }
}
async function v1SetProfanity(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "site_settings"); if (error) return error;
  const body = await readJson(request);
  await setSetting(env, "profanity", typeof (body && body.json) === "string" ? body.json : JSON.stringify(body || []));
  await audit(env, user, "site_setting", "setting", "profanity");
  return json({ ok: true }, 200, cors);
}
async function v1GetPolicy(request, env, url, cors) {
  return json({ tos: 0, privacyPolicy: 0, guidelines: 0 }, 200, cors);
}
function v1ToggleSetting(key) {
  return async (request, env, url, cors) => {
    const { user, error } = await requirePermission(request, env, cors, "site_settings"); if (error) return error;
    const body = await readJson(request);
    await setSetting(env, key, body && body.toggle ? "off" : "on");
    await audit(env, user, "site_setting", "setting", key, body && body.toggle ? "off" : "on");
    return json({ ok: true }, 200, cors);
  };
}
async function v1ProjectAdminAction(request, env, url, cors) {
  const actionName = url.pathname.split("/").pop();
  // Moderator-message actions are about a USER, not a project. They used to
  // fall through to the project lookup below, so the panel Messages tab
  // (username + message + Send) always failed with "ProjectNotFound".
  // Route them to the support-thread system instead.
  if (["modmessage", "modresponse", "deletemodmessage", "dispute"].includes(actionName))
    return v1LegacyModMessage(request, env, url, cors, actionName);
  const needed = ["manualfeature", "setCanBeFeatured"].includes(actionName) ? "feature_projects" : "delete_projects";
  const { user, error } = await requirePermission(request, env, cors, needed); if (error) return error;
  await ensureProjectColumns(env);
  const body = await readJson(request);
  const id = Number(body && (body.projectID ?? body.projectId ?? body.id ?? body.project));
  const p = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(id).first();
  if (!p) return json({ error: "ProjectNotFound" }, 404, cors);
  const action = url.pathname.split("/").pop();
  const value = body && (body.value ?? body.toggle ?? body.featured);
  if (action === "manualfeature") {
    if (value && !p.can_be_featured) return json({ error: "CannotBeFeatured" }, 400, cors);
    await env.DB.prepare("UPDATE projects SET featured=? WHERE id=?").bind(value === false ? 0 : 1, id).run();
    if (value !== false) {
      await evaluateBadges(env, p.user_id).catch(() => {});
      const studios = await env.DB.prepare("SELECT studio_id FROM studio_projects WHERE project_id=?").bind(id).all();
      for (const st of studios.results) await evaluateStudioMemberBadges(env, st.studio_id).catch(() => {});
      await notifyUser(env, p.user_id, "projectFeatured", { project: { id: p.id, title: p.title || "" } }).catch(() => {});
    }
  } else if (action === "setCanBeFeatured") {
    await env.DB.prepare("UPDATE projects SET can_be_featured=?, featured=CASE WHEN ? THEN featured ELSE 0 END WHERE id=?")
      .bind(value === false ? 0 : 1, value === false ? 0 : 1, id).run();
  } else if (action === "softreject") {
    await env.DB.prepare("UPDATE projects SET rejected=1, is_public=0, featured=0 WHERE id=?").bind(id).run();
  } else if (action === "hardreject") {
    await env.DB.prepare("UPDATE projects SET rejected=2, is_public=0, featured=0 WHERE id=?").bind(id).run();
  } else if (action === "restore") {
    await env.DB.prepare("UPDATE projects SET rejected=0, is_public=1 WHERE id=?").bind(id).run();
  } else if (action === "deletethumb") {
    if (p.thumbnail_key) await b2Delete(env, p.thumbnail_key);
    await env.DB.prepare("UPDATE projects SET thumbnail_key=NULL WHERE id=?").bind(id).run();
  }
  await audit(env, user, `project_${action}`, "project", id, p.title || "");
  return json({ ok: true }, 200, cors);
}
async function staffCanViewProject(env, user) {
  if (!user) return false;
  if (isOwner(user) || user.is_admin) return true;
  return (await hasPermission(env, user, "view_reports")) ||
    (await hasPermission(env, user, "delete_projects")) ||
    (await hasPermission(env, user, "feature_projects"));
}
const INTERACTION_TABLES = { love: "likes", like: "likes", vote: "votes", feature: "votes", favourite: "favourites", favorite: "favourites" };
async function interactionCounts(env, pid) {
  await ensurePart3Tables(env);
  const row = await env.DB.prepare(`SELECT
    (SELECT COUNT(*) FROM likes WHERE project_id=?) AS loves,
    (SELECT COUNT(*) FROM votes WHERE project_id=?) AS votes,
    (SELECT COUNT(*) FROM favourites WHERE project_id=?) AS favourites`).bind(pid, pid, pid).first();
  return row || { loves: 0, votes: 0, favourites: 0 };
}
async function v1UserState(request, env, url, cors) {
  const pid = Number(url.searchParams.get("projectId") || url.searchParams.get("projectID") || url.searchParams.get("id"));
  if (!(await visibleProject(request, env, pid))) return json({ error: "ProjectNotFound" }, 404, cors);
  const user = await currentUser(request, env);
  let loved = false, voted = false, favourited = false;
  if (user && !user.access_project_id) {
    await ensurePart3Tables(env);
    loved = Boolean(await env.DB.prepare("SELECT 1 AS x FROM likes WHERE project_id=? AND user_id=?").bind(pid, user.id).first());
    voted = Boolean(await env.DB.prepare("SELECT 1 AS x FROM votes WHERE project_id=? AND user_id=?").bind(pid, user.id).first());
    favourited = Boolean(await env.DB.prepare("SELECT 1 AS x FROM favourites WHERE project_id=? AND user_id=?").bind(pid, user.id).first());
  }
  const counts = await interactionCounts(env, pid);
  return json({ loved, voted, favourited, hasLoved: loved, hasVoted: voted, hasFavourited: favourited, ...counts }, 200, cors);
}
async function v1Interaction(request, env, url, cors, [kind]) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const pid = Number(body && (body.projectID ?? body.projectId ?? body.id));
  if (!(await visibleProject(request, env, pid))) return json({ error: "ProjectNotFound" }, 404, cors);
  // love/like -> likes, vote/feature -> votes, favourite -> favourites.
  // (Previously voteToggle wrongly wrote to favourites.)
  const table = INTERACTION_TABLES[String(kind).toLowerCase()] || "votes";
  await ensurePart3Tables(env);
  const existing = await env.DB.prepare(`SELECT 1 AS x FROM ${table} WHERE project_id=? AND user_id=?`).bind(pid, user.id).first();
  const desired = body && typeof body.toggle === "boolean" ? body.toggle : !existing;
  if (desired && !existing) await env.DB.prepare(`INSERT OR IGNORE INTO ${table} (project_id,user_id) VALUES (?,?)`).bind(pid, user.id).run();
  if (!desired && existing) await env.DB.prepare(`DELETE FROM ${table} WHERE project_id=? AND user_id=?`).bind(pid, user.id).run();
  if (desired && (table === "likes" || table === "votes")) {
    const owner = await env.DB.prepare("SELECT user_id FROM projects WHERE id=?").bind(pid).first();
    if (owner) await evaluateBadges(env, owner.user_id).catch(() => {});
  }
  return json({ ok: true, active: desired, kind: String(kind).toLowerCase(), ...(await interactionCounts(env, pid)) }, 200, cors);
}


// ---------- standing, auto-promotion, automatic badges, support ----------
// Standing is about PUNISHMENTS, not rank. Rank (New Chick / Kookaburra /
// Guard / King Kookaburra) says what someone can do; standing says whether
// a moderator has restricted the account:
//   1 = Full access (no punishments)   2 = Limited (reserved; no current
//   feature sets it)   3 = Temporarily suspended   4 = Suspended/banned.
// The owner is always standing 1. (The Settings page used to add 1 to this
// value, so every good account - including the owner - wrongly showed
// "Limited: does not have access to certain website features".)
function standingFields(user) {
  let standing = 1, label = "Full Access";
  if (user && !isOwner(user) && user.banned) {
    if (user.unban_time && user.unban_time > Date.now()) { standing = 3; label = "Temporarily Suspended"; }
    else { standing = 4; label = "Suspended"; }
  }
  const explanations = {
    1: "Your account is in good standing: no punishments, and nothing is restricted. Your rank (shown on your profile) is separate - it says what you can do, not whether you are in trouble.",
    2: "A moderator has limited some features on your account. Message the team from Settings if you think this is a mistake.",
    3: "Your account is temporarily suspended by a moderator. It will be reinstated automatically when the suspension ends.",
    4: "Your account has been suspended by a moderator. Message the team from Settings to appeal.",
  };
  return { standing, standingLabel: label, standingExplanation: explanations[standing],
    unbanTime: standing === 3 ? user.unban_time : 0,
    banReason: standing >= 3 ? (user.ban_reason || "") : "" };
}
// New Chick auto-promotes to Kookaburra as soon as the rank-up criteria are
// met (shared a project, or account is a day old). Checked on sign-in info
// and profile load; the manual Rank up button still works too.
async function maybeAutoPromote(env, user) {
  try {
    if (!user || rankOfUser(user).id !== "new") return false;
    if (!(await canRankUp(env, user))) return false;
    await env.DB.prepare("UPDATE users SET rank_level=1 WHERE id=? AND rank_level=0").bind(user.id).run();
    user.rank_level = 1;
    await notifyUser(env, user.id, "custom", { text: "You ranked up to Kookaburra (Regular user)! You now have full member access." }).catch(() => {});
    return true;
  } catch { return false; }
}

let supportTablesReady = false;
async function ensureSupportTables(env) {
  if (supportTablesReady) return;
  await ensureAccountColumns(env);
  await ensurePart3Tables(env);
  const stmts = [
    `CREATE TABLE IF NOT EXISTS support_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      subject TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
      created_by_staff INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS support_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL,
      sender_id INTEGER NOT NULL, is_staff INTEGER NOT NULL DEFAULT 0,
      body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    `CREATE TABLE IF NOT EXISTS user_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      type TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    "CREATE INDEX IF NOT EXISTS idx_support_threads_user ON support_threads(user_id, updated_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_support_messages_thread ON support_messages(thread_id, id)",
    "CREATE INDEX IF NOT EXISTS idx_notifications_user ON user_notifications(user_id, is_read, id DESC)",
  ];
  for (const q of stmts) await env.DB.prepare(q).run();
  supportTablesReady = true;
}
async function notifyUser(env, userId, type, payload) {
  await ensureSupportTables(env);
  await env.DB.prepare("INSERT INTO user_notifications (user_id,type,payload_json) VALUES (?,?,?)")
    .bind(userId, type, JSON.stringify(payload || {})).run();
}
async function notifyStaff(env, type, payload, exceptUserId) {
  await ensureSupportTables(env);
  const { results } = await env.DB.prepare(
    "SELECT id FROM users WHERE id=1 OR is_admin=1 OR is_mod=1").all();
  for (const r of results) if (r.id !== exceptUserId) await notifyUser(env, r.id, type, payload);
}
// Automatic achievement badges. Awarded once, never auto-revoked (staff can
// still remove manually in the panel). Ids/labels match Home badges.js:
//   studiofeatured part of a studio with a featured project
//   featured       Featured Creator (own project featured)
//   modfrontpaged  Featured by a Moderator (staff featured own project;
//                  only staff can feature, so this is awarded together
//                  with `featured` when a project is featured)
//   multifeature   2+ featured projects
//   studio         runs a studio with 20+ members
//   votes / likes  50+ across own projects    followers  50+ followers
async function evaluateBadges(env, userId) {
  await ensureSupportTables(env);
  const user = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(userId).first();
  if (!user) return [];
  const one = async (sql, ...binds) => (await env.DB.prepare(sql).bind(...binds).first()).n;
  const featuredProjects = await one("SELECT COUNT(*) AS n FROM projects WHERE user_id=? AND featured=1 AND rejected=0", userId);
  const earned = [];
  if (featuredProjects >= 1) earned.push("featured", "modfrontpaged");
  if (featuredProjects >= 2) earned.push("multifeature");
  const inFeaturedStudio = await one(`SELECT COUNT(*) AS n FROM studio_members m
    JOIN studio_projects sp ON sp.studio_id=m.studio_id
    JOIN projects p ON p.id=sp.project_id AND p.featured=1 AND p.rejected=0
    WHERE m.user_id=?`, userId);
  const ownsFeaturedStudio = await one(`SELECT COUNT(*) AS n FROM studios s
    JOIN studio_projects sp ON sp.studio_id=s.id
    JOIN projects p ON p.id=sp.project_id AND p.featured=1 AND p.rejected=0
    WHERE s.owner_id=?`, userId);
  if (inFeaturedStudio > 0 || ownsFeaturedStudio > 0) earned.push("studiofeatured");
  const bigStudio = await one(`SELECT COUNT(*) AS n FROM studios s
    WHERE s.owner_id=? AND (SELECT COUNT(*) FROM studio_members m WHERE m.studio_id=s.id) >= 20`, userId);
  if (bigStudio > 0) earned.push("studio");
  const votes = await one("SELECT COUNT(*) AS n FROM votes v JOIN projects p ON p.id=v.project_id WHERE p.user_id=?", userId);
  if (votes >= 50) earned.push("votes");
  const likes = await one("SELECT COUNT(*) AS n FROM likes l JOIN projects p ON p.id=l.project_id WHERE p.user_id=?", userId);
  if (likes >= 50) earned.push("likes");
  const followers = await one("SELECT COUNT(*) AS n FROM follows WHERE following_id=?", userId);
  if (followers >= 50) earned.push("followers");
  const current = parseBadges(user);
  const fresh = earned.filter(b => VALID_BADGES.has(b) && !current.includes(b));
  if (!fresh.length) return [];
  const next = [...current, ...fresh];
  await env.DB.prepare("UPDATE users SET badges_json=? WHERE id=?").bind(JSON.stringify(next), userId).run();
  for (const badge of fresh) await notifyUser(env, userId, "newBadge", { badge }).catch(() => {});
  return fresh;
}
async function evaluateStudioMemberBadges(env, studioId) {
  const { results } = await env.DB.prepare(
    "SELECT user_id FROM studio_members WHERE studio_id=? UNION SELECT owner_id FROM studios WHERE id=?")
    .bind(studioId, studioId).all();
  for (const r of results) await evaluateBadges(env, r.user_id).catch(() => {});
}
async function v1EvaluateMyBadges(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const awarded = await evaluateBadges(env, user.id);
  const full = await env.DB.prepare("SELECT badges_json FROM users WHERE id=?").bind(user.id).first();
  return json({ ok: true, awarded, badges: parseBadges(full || {}) }, 200, cors);
}
async function v1EvaluateAllBadges(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_badges"); if (error) return error;
  const { results } = await env.DB.prepare("SELECT id, username FROM users ORDER BY id").all();
  const report = [];
  for (const u of results) {
    const awarded = await evaluateBadges(env, u.id).catch(() => []);
    if (awarded.length) report.push({ username: u.username, awarded });
  }
  await audit(env, user, "evaluate_all_badges", "badges", "", JSON.stringify(report).slice(0, 500));
  return json({ ok: true, evaluated: results.length, report }, 200, cors);
}

// ----- inbox / notifications (Messages tab) -----
async function v1GetMessages(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  await ensureSupportTables(env);
  const page = Math.max(0, Number(url.searchParams.get("page")) || 0);
  const { results } = await env.DB.prepare(
    "SELECT * FROM user_notifications WHERE user_id=? ORDER BY id DESC LIMIT 20 OFFSET ?")
    .bind(user.id, page * 20).all();
  const messages = results.map(r => {
    let payload = {}; try { payload = JSON.parse(r.payload_json || "{}"); } catch {}
    return { id: String(r.id), read: Boolean(r.is_read), created_at: r.created_at,
      message: { type: r.type, ...payload } };
  });
  return json({ messages }, 200, cors);
}
async function v1MessageCount(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  await ensureSupportTables(env);
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM user_notifications WHERE user_id=?").bind(user.id).first();
  return json({ count: r.n }, 200, cors);
}
async function unreadNotificationCount(env, userId) {
  await ensureSupportTables(env);
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM user_notifications WHERE user_id=? AND is_read=0").bind(userId).first();
  return r ? r.n : 0;
}
async function v1UnreadMessageCount(request, env, url, cors) {
  const user = await currentUser(request, env);
  if (!user || user.access_project_id) return json({ count: 0 }, 200, cors);
  return json({ count: await unreadNotificationCount(env, user.id) }, 200, cors);
}
async function v1MarkMessageRead(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  await ensureSupportTables(env);
  await env.DB.prepare("UPDATE user_notifications SET is_read=1 WHERE id=? AND user_id=?")
    .bind(Number(body && (body.messageID ?? body.id)), user.id).run();
  return json({ ok: true, unreadCount: await unreadNotificationCount(env, user.id) }, 200, cors);
}
async function v1MarkAllMessagesRead(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  await ensureSupportTables(env);
  await env.DB.prepare("UPDATE user_notifications SET is_read=1 WHERE user_id=?").bind(user.id).run();
  return json({ ok: true, unreadCount: await unreadNotificationCount(env, user.id) }, 200, cors);
}

// ----- support threads: user <-> staff only, never user <-> user -----
async function isSupportStaff(env, user) {
  return hasPermission(env, user, "view_reports");
}
function supportThreadShape(t, lastBody) {
  return { id: t.id, userId: t.user_id, username: t.username || "", subject: t.subject || "",
    status: t.status, createdByStaff: Boolean(t.created_by_staff),
    created_at: t.created_at, updated_at: t.updated_at,
    messageCount: t.message_count || 0, lastMessage: lastBody || t.last_body || "" };
}
async function createSupportThread(env, { userId, subject, body, sender, isStaff }) {
  await ensureSupportTables(env);
  const result = await env.DB.prepare(
    "INSERT INTO support_threads (user_id,subject,status,created_by_staff) VALUES (?,?,?,?)")
    .bind(userId, cleanString(subject, 120) || "Support conversation", "open", isStaff ? 1 : 0).run();
  const threadId = result.meta.last_row_id;
  await env.DB.prepare("INSERT INTO support_messages (thread_id,sender_id,is_staff,body) VALUES (?,?,?,?)")
    .bind(threadId, sender.id, isStaff ? 1 : 0, body).run();
  if (isStaff) {
    await notifyUser(env, userId, "modMessage", { message: body, threadId, subject: cleanString(subject, 120) }).catch(() => {});
  } else {
    await notifyStaff(env, "custom", { text: `New support conversation from ${sender.username}: ${body.slice(0, 200)}`, threadId }, sender.id).catch(() => {});
  }
  return threadId;
}
async function v1SupportCreate(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "support", 10, 3600, String(user.id)); if (limited) return limited;
  const body = await readJson(request);
  const text = cleanString(body && (body.message ?? body.body), 4000);
  if (!text) return json({ error: "MessageRequired", message: "Write a message first." }, 400, cors);
  const threadId = await createSupportThread(env, { userId: user.id,
    subject: body && body.subject, body: text, sender: user, isStaff: false });
  return json({ ok: true, threadId, id: threadId }, 201, cors);
}
async function v1SupportStartForUser(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "view_reports"); if (error) return error;
  const body = await readJson(request);
  const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound", message: "That username does not exist." }, 404, cors);
  const text = cleanString(body && (body.message ?? body.body), 4000);
  if (!text) return json({ error: "MessageRequired", message: "Write a message first." }, 400, cors);
  const threadId = await createSupportThread(env, { userId: t.id,
    subject: (body && body.subject) || "Message from the Blockaburra team",
    body: text, sender: user, isStaff: true });
  await audit(env, user, "support_message_user", "user", t.username, text.slice(0, 200));
  return json({ ok: true, threadId, id: threadId }, 201, cors);
}
async function v1SupportList(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  await ensureSupportTables(env);
  const staff = await isSupportStaff(env, user);
  const all = staff && url.searchParams.get("all") === "1";
  const sql = `SELECT t.*, u.username,
      (SELECT COUNT(*) FROM support_messages m WHERE m.thread_id=t.id) AS message_count,
      (SELECT body FROM support_messages m WHERE m.thread_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_body
    FROM support_threads t JOIN users u ON u.id=t.user_id
    ${all ? "" : "WHERE t.user_id=?"} ORDER BY t.updated_at DESC, t.id DESC LIMIT 100`;
  const stmt = env.DB.prepare(sql);
  const { results } = all ? await stmt.all() : await stmt.bind(user.id).all();
  return json({ threads: results.map(t => supportThreadShape(t)), staff: Boolean(staff) }, 200, cors);
}
async function loadSupportThread(env, user, threadId) {
  await ensureSupportTables(env);
  const t = await env.DB.prepare(
    "SELECT t.*, u.username FROM support_threads t JOIN users u ON u.id=t.user_id WHERE t.id=?")
    .bind(threadId).first();
  if (!t) return null;
  if (t.user_id !== user.id && !(await isSupportStaff(env, user))) return null;
  return t;
}
async function v1SupportGet(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const t = await loadSupportThread(env, user, Number(url.searchParams.get("id")));
  if (!t) return json({ error: "ThreadNotFound" }, 404, cors);
  // Opening a support thread reads it: clear this user's notifications for
  // the thread so the unread badge drops immediately and stays down.
  await env.DB.prepare(
    "UPDATE user_notifications SET is_read=1 WHERE user_id=? AND is_read=0 AND CAST(json_extract(payload_json, '$.threadId') AS INTEGER)=?")
    .bind(user.id, t.id).run();
  const { results } = await env.DB.prepare(
    `SELECT m.*, u.username AS sender_name FROM support_messages m
     JOIN users u ON u.id=m.sender_id WHERE m.thread_id=? ORDER BY m.id`)
    .bind(t.id).all();
  return json({ thread: supportThreadShape(t), unreadCount: await unreadNotificationCount(env, user.id), messages: results.map(m => ({
    id: m.id, senderId: m.sender_id, senderName: m.sender_name,
    isStaff: Boolean(m.is_staff), body: m.body, created_at: m.created_at })) }, 200, cors);
}
async function supportReply(env, user, thread, text) {
  const staff = await isSupportStaff(env, user);
  const asStaff = staff && thread.user_id !== user.id;
  await env.DB.prepare("INSERT INTO support_messages (thread_id,sender_id,is_staff,body) VALUES (?,?,?,?)")
    .bind(thread.id, user.id, asStaff ? 1 : 0, text).run();
  await env.DB.prepare("UPDATE support_threads SET status='open', updated_at=datetime('now') WHERE id=?")
    .bind(thread.id).run();
  if (asStaff) {
    await notifyUser(env, thread.user_id, "modMessage", { message: text, threadId: thread.id, subject: thread.subject }).catch(() => {});
    await audit(env, user, "support_reply", "support_thread", thread.id, text.slice(0, 200));
  } else {
    await notifyStaff(env, "custom", { text: `${user.username} replied in support: ${text.slice(0, 200)}`, threadId: thread.id }, user.id).catch(() => {});
  }
  return asStaff;
}
async function v1SupportReply(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "support-reply", 30, 3600, String(user.id)); if (limited) return limited;
  const body = await readJson(request);
  const t = await loadSupportThread(env, user, Number(body && (body.threadId ?? body.id)));
  if (!t) return json({ error: "ThreadNotFound" }, 404, cors);
  const text = cleanString(body && (body.message ?? body.body), 4000);
  if (!text) return json({ error: "MessageRequired" }, 400, cors);
  if (t.status === "closed" && !(await isSupportStaff(env, user)))
    return json({ error: "ThreadClosed", message: "This conversation is closed. Start a new one from Settings." }, 400, cors);
  await supportReply(env, user, t, text);
  return json({ ok: true, threadId: t.id }, 200, cors);
}
async function v1SupportStatus(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const t = await loadSupportThread(env, user, Number(body && (body.threadId ?? body.id)));
  if (!t) return json({ error: "ThreadNotFound" }, 404, cors);
  const status = body && body.status === "closed" ? "closed" : "open";
  if (status === "open" && t.user_id !== user.id && !(await isSupportStaff(env, user)))
    return json({ error: "NotAllowed" }, 403, cors);
  await env.DB.prepare("UPDATE support_threads SET status=?, updated_at=datetime('now') WHERE id=?")
    .bind(status, t.id).run();
  if (await isSupportStaff(env, user)) await audit(env, user, "support_status", "support_thread", t.id, status);
  return json({ ok: true, threadId: t.id, status }, 200, cors);
}
// Legacy panel endpoints, now backed by support threads.
async function v1LegacyModMessage(request, env, url, cors, action) {
  const body = await readJson(request);
  if (action === "dispute") {
    // A user replying to a staff message: body {id/disputeID: thread, dispute/message: text}
    const { user, error } = await requireUser(request, env, cors); if (error) return error;
    const t = await loadSupportThread(env, user, Number(body && (body.disputeID ?? body.id ?? body.threadId)));
    if (!t || t.user_id !== user.id) return json({ error: "ThreadNotFound" }, 404, cors);
    const text = cleanString(body && (body.dispute ?? body.message), 4000);
    if (!text) return json({ error: "MessageRequired" }, 400, cors);
    await supportReply(env, user, t, text);
    return json({ ok: true, threadId: t.id }, 200, cors);
  }
  const { user, error } = await requirePermission(request, env, cors, "view_reports"); if (error) return error;
  if (action === "modmessage") {
    // Panel Messages tab: {target: username, message, disputable}
    const t = await targetUser(env, body && body.target);
    if (!t) return json({ error: "UserNotFound", message: "That username does not exist." }, 404, cors);
    const text = cleanString(body && body.message, 4000);
    if (!text) return json({ error: "MessageRequired", message: "Write a message first." }, 400, cors);
    const threadId = await createSupportThread(env, { userId: t.id,
      subject: "Message from the Blockaburra team", body: text, sender: user, isStaff: true });
    await audit(env, user, "support_message_user", "user", t.username, text.slice(0, 200));
    return json({ ok: true, threadId, id: threadId }, 200, cors);
  }
  if (action === "modresponse") {
    const rawId = Number(body && (body.disputeID ?? body.id ?? body.threadId));
    let t = await loadSupportThread(env, user, rawId);
    if (!t) { // panel passes the last message id; resolve its thread
      await ensureSupportTables(env);
      const m = await env.DB.prepare("SELECT thread_id FROM support_messages WHERE id=?").bind(rawId).first();
      if (m) t = await loadSupportThread(env, user, m.thread_id);
    }
    if (!t) return json({ error: "ThreadNotFound" }, 404, cors);
    const text = cleanString(body && body.message, 4000);
    if (!text) return json({ error: "MessageRequired" }, 400, cors);
    await supportReply(env, user, t, text);
    return json({ ok: true, threadId: t.id }, 200, cors);
  }
  // deletemodmessage: {messageID} (message id, or thread id from old panel)
  await ensureSupportTables(env);
  const mid = Number(body && (body.messageID ?? body.id));
  const m = await env.DB.prepare("SELECT * FROM support_messages WHERE id=?").bind(mid).first();
  if (m) await env.DB.prepare("DELETE FROM support_messages WHERE id=?").bind(mid).run();
  else {
    await env.DB.prepare("DELETE FROM support_messages WHERE thread_id=?").bind(mid).run();
    await env.DB.prepare("DELETE FROM support_threads WHERE id=?").bind(mid).run();
  }
  await audit(env, user, "support_delete_message", "support_message", mid, "");
  return json({ ok: true }, 200, cors);
}
async function v1GetDisputes(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "view_reports"); if (error) return error;
  await ensureSupportTables(env);
  const { results } = await env.DB.prepare(
    `SELECT t.*, u.username,
       (SELECT body FROM support_messages m WHERE m.thread_id=t.id AND m.is_staff=1 ORDER BY m.id LIMIT 1) AS staff_body,
       (SELECT body FROM support_messages m WHERE m.thread_id=t.id AND m.is_staff=0 ORDER BY m.id DESC LIMIT 1) AS user_body
     FROM support_threads t JOIN users u ON u.id=t.user_id
     ORDER BY t.updated_at DESC, t.id DESC LIMIT 50`).all();
  return json({ disputes: results.map(t => ({
    id: t.id, receiver: t.username, projectID: null, status: t.status,
    subject: t.subject, dispute: t.user_body || "",
    message: { message: t.staff_body || t.subject || "" } })) }, 200, cors);
}
async function v1GetMessageThread(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const rawId = Number(url.searchParams.get("id") || url.searchParams.get("disputeID") || url.searchParams.get("threadId"));
  let t = await loadSupportThread(env, user, rawId);
  if (!t) {
    await ensureSupportTables(env);
    const m = await env.DB.prepare("SELECT thread_id FROM support_messages WHERE id=?").bind(rawId).first();
    if (m) t = await loadSupportThread(env, user, m.thread_id);
  }
  if (!t) return json({ thread: [] }, 200, cors);
  const { results } = await env.DB.prepare(
    "SELECT * FROM support_messages WHERE thread_id=? ORDER BY id").bind(t.id).all();
  const thread = results.map(m => ({ id: m.id, threadId: t.id, projectID: null,
    message: { message: m.is_staff ? m.body : "" },
    dispute: m.is_staff ? "" : m.body, body: m.body, isStaff: Boolean(m.is_staff),
    created_at: m.created_at }));
  return json({ thread }, 200, cors);
}

// ---------- batch 3: site content (broadcasts/news/changes/what's new) ----------
// One table, `type` distinguishes: broadcast | news | change | whatsnew.
// Public reads only return published, currently-active rows. All writes go
// through requirePermission(..., "manage_content") checked server-side
// against D1 (admins and mods have it by default; see batch 2 permissions).
const CONTENT_TYPES = ["broadcast", "news", "change", "whatsnew"];
let contentTablesReady = false;
async function ensureContentTables(env) {
  if (contentTablesReady) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS site_content (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    link_url TEXT NOT NULL DEFAULT '',
    image_url TEXT NOT NULL DEFAULT '',
    author_id INTEGER,
    author_name TEXT NOT NULL DEFAULT 'Blockaburra',
    published INTEGER NOT NULL DEFAULT 1,
    starts_at TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_site_content_type ON site_content(type, published, created_at DESC)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
  // One-time genuine launch seed (flagged, so deleting it later sticks).
  const seeded = await env.DB.prepare("SELECT value FROM site_settings WHERE key='content_seeded_v1'").first();
  if (!seeded) {
    const seed = [
      ["change", "Blockaburra is live", "Blockaburra has launched: make block-based projects in the editor, share them, and remix with mates. Recent changes are now posted here by the Blockaburra team."],
      ["whatsnew", "Welcome to Blockaburra!", "Blockaburra is a free, Aussie-flavoured home for block-based coding. Make projects, share them, and remix with mates."],
      ["news", "Welcome to Blockaburra!", "Blockaburra is a free, Aussie-flavoured home for block-based coding. Make projects, share them, and remix with mates."],
    ];
    for (const [type, title, body] of seed)
      await env.DB.prepare("INSERT INTO site_content (type,title,body,author_name,published) VALUES (?,?,?,'Blockaburra',1)").bind(type, title, body).run();
    await env.DB.prepare("INSERT OR IGNORE INTO site_settings (key,value) VALUES ('content_seeded_v1','1')").run();
  }
  contentTablesReady = true;
}
function contentRow(r) {
  return {
    id: r.id, type: r.type, title: r.title || "", body: r.body || "",
    link: r.link_url || "", link_url: r.link_url || "",
    image: r.image_url || "", image_url: r.image_url || "",
    author: r.author_name || "Blockaburra", authorName: r.author_name || "Blockaburra",
    authorImage: `/api/v1/users/getpfp?username=${encodeURIComponent(r.author_name || "Blockaburra")}`,
    published: Boolean(r.published), starts_at: r.starts_at || null, expires_at: r.expires_at || null,
    created_at: r.created_at, updated_at: r.updated_at,
    cleanContent: [r.title, r.body].filter(Boolean).join(" — "),
  };
}
async function listContent(env, type, { publicOnly = true, limit = 50 } = {}) {
  await ensureContentTables(env);
  const now = new Date().toISOString();
  let sql = "SELECT * FROM site_content WHERE type=?";
  const binds = [type];
  if (publicOnly) {
    sql += " AND published=1 AND (starts_at IS NULL OR starts_at='' OR starts_at<=?) AND (expires_at IS NULL OR expires_at='' OR expires_at>?)";
    binds.push(now, now);
  }
  sql += " ORDER BY created_at DESC, id DESC LIMIT ?";
  binds.push(Math.min(Math.max(limit, 1), 100));
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return results.map(contentRow);
}
function normaliseContentType(v) {
  const t = String(v || "").toLowerCase();
  if (t === "broadcasts") return "broadcast";
  if (t === "changes" || t === "commit" || t === "commits") return "change";
  if (t === "whats-new" || t === "whats_new" || t === "update" || t === "updates") return "whatsnew";
  return CONTENT_TYPES.includes(t) ? t : null;
}
async function v1ContentList(request, env, url, cors, params) {
  const type = normaliseContentType((params && params[0]) || url.searchParams.get("type") || "news");
  if (!type) return json({ error: "InvalidContentType" }, 400, cors);
  const items = await listContent(env, type);
  return json({ items, [type]: items }, 200, cors);
}
// Recent changes: Blockaburra entries only (no GitHub/PenguinMod source).
// Shape stays compatible with the old homepage commit list.
async function v1Commits(request, env, url, cors) {
  const items = await listContent(env, "change");
  return json(items.map(i => ({
    ...i,
    html_url: i.link || "",
    commit: { message: i.cleanContent, author: { name: i.author, date: i.created_at } },
    author: { login: i.author, html_url: `/profile?user=${encodeURIComponent(i.author)}`, avatar_url: i.authorImage },
  })), 200, cors);
}
// What's New: latest published entry (old homepage expected a single object).
async function v1Updates(request, env, url, cors) {
  const items = await listContent(env, "whatsnew");
  const latest = items[0] || { title: "Welcome to Blockaburra!", body: "", cleanContent: "Welcome to Blockaburra!", authorName: "Blockaburra", authorImage: "", image: "" };
  return json({ ...latest, items }, 200, cors);
}
// My Feed announcements: published broadcasts + news, newest first.
async function v1MyFeed(request, env, url, cors) {
  await ensureContentTables(env);
  const now = new Date().toISOString();
  const { results } = await env.DB.prepare(
    `SELECT * FROM site_content WHERE type IN ('broadcast','news') AND published=1
      AND (starts_at IS NULL OR starts_at='' OR starts_at<=?)
      AND (expires_at IS NULL OR expires_at='' OR expires_at>?)
     ORDER BY created_at DESC, id DESC LIMIT 20`).bind(now, now).all();
  const feed = results.map(r => {
    const i = contentRow(r);
    return {
      id: i.id, type: "announcement", kind: i.type,
      username: i.author,
      data: { id: i.id, name: i.title, title: i.title, body: i.body, link: i.link, username: i.author },
      title: i.title, body: i.body, link: i.link, created_at: i.created_at,
    };
  });
  return json({ feed }, 200, cors);
}
function cleanContentInput(body) {
  const type = normaliseContentType(body && body.type);
  if (!type) return null;
  const link = cleanString(body.link ?? body.link_url, 500);
  const image = cleanString(body.image ?? body.image_url, 500);
  // Only http(s) or site-relative links/images; never javascript: etc.
  const safeUrl = (u) => (!u || u.startsWith("/") || /^https?:\/\//i.test(u)) ? u : "";
  const dateOrNull = (v) => {
    const s = cleanString(v, 40);
    if (!s) return null;
    const d = new Date(s);
    return isNaN(d) ? null : d.toISOString();
  };
  return {
    type,
    title: cleanString(body.title, 200),
    body: cleanString(body.body, 5000),
    link_url: safeUrl(link),
    image_url: safeUrl(image),
    published: body.published === false || body.published === 0 ? 0 : 1,
    starts_at: dateOrNull(body.starts_at),
    expires_at: dateOrNull(body.expires_at),
  };
}
async function v1AdminContentList(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "manage_content"); if (error) return error;
  await ensureContentTables(env);
  const type = normaliseContentType(url.searchParams.get("type") || "");
  const { results } = type
    ? await env.DB.prepare("SELECT * FROM site_content WHERE type=? ORDER BY created_at DESC, id DESC LIMIT 100").bind(type).all()
    : await env.DB.prepare("SELECT * FROM site_content ORDER BY created_at DESC, id DESC LIMIT 200").all();
  return json({ items: results.map(contentRow) }, 200, cors);
}
async function v1AdminContentCreate(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_content"); if (error) return error;
  const input = cleanContentInput(await readJson(request));
  if (!input) return json({ error: "InvalidContentType" }, 400, cors);
  if (!input.title && !input.body) return json({ error: "TitleOrBodyRequired", message: "Give it a title or some text first." }, 400, cors);
  await ensureContentTables(env);
  const res = await env.DB.prepare(
    `INSERT INTO site_content (type,title,body,link_url,image_url,author_id,author_name,published,starts_at,expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind(input.type, input.title, input.body, input.link_url, input.image_url, user.id, user.username, input.published, input.starts_at, input.expires_at).run();
  const row = await env.DB.prepare("SELECT * FROM site_content WHERE id=?").bind(res.meta.last_row_id).first();
  await audit(env, user, "content_create", "content", row.id, `${input.type}: ${input.title}`);
  return json({ ok: true, item: contentRow(row) }, 201, cors);
}
async function v1AdminContentUpdate(request, env, url, cors, params) {
  const { user, error } = await requirePermission(request, env, cors, "manage_content"); if (error) return error;
  const body = await readJson(request);
  const id = Number((params && params[0]) || (body && body.id));
  if (!id) return json({ error: "IdRequired" }, 400, cors);
  await ensureContentTables(env);
  const existing = await env.DB.prepare("SELECT * FROM site_content WHERE id=?").bind(id).first();
  if (!existing) return json({ error: "ContentNotFound" }, 404, cors);
  const input = cleanContentInput({ ...existing, link: existing.link_url, image: existing.image_url, ...body, type: (body && body.type) || existing.type });
  if (!input) return json({ error: "InvalidContentType" }, 400, cors);
  if (!input.title && !input.body) return json({ error: "TitleOrBodyRequired", message: "Give it a title or some text first." }, 400, cors);
  await env.DB.prepare(
    `UPDATE site_content SET type=?,title=?,body=?,link_url=?,image_url=?,published=?,starts_at=?,expires_at=?,updated_at=datetime('now') WHERE id=?`)
    .bind(input.type, input.title, input.body, input.link_url, input.image_url, input.published, input.starts_at, input.expires_at, id).run();
  await audit(env, user, "content_update", "content", id, `${input.type}: ${input.title}`);
  const row = await env.DB.prepare("SELECT * FROM site_content WHERE id=?").bind(id).first();
  return json({ ok: true, item: contentRow(row) }, 200, cors);
}
async function v1AdminContentDelete(request, env, url, cors, params) {
  const { user, error } = await requirePermission(request, env, cors, "manage_content"); if (error) return error;
  const body = request.method === "DELETE" ? null : await readJson(request);
  const id = Number((params && params[0]) || (body && body.id) || url.searchParams.get("id"));
  if (!id) return json({ error: "IdRequired" }, 400, cors);
  await ensureContentTables(env);
  const res = await env.DB.prepare("DELETE FROM site_content WHERE id=?").bind(id).run();
  if (!res.meta.changes) return json({ error: "ContentNotFound" }, 404, cors);
  await audit(env, user, "content_delete", "content", id);
  return json({ ok: true }, 200, cors);
}

// ---------- part 3: comments, download, studios, deletion, admin ----------
async function v1ListComments(request, env, url, cors) {
  const id = Number(url.searchParams.get("projectID") || url.searchParams.get("projectId") || url.searchParams.get("id"));
  const project = await visibleProject(request, env, id);
  if (!project) return json({ error: "ProjectNotFound" }, 404, cors);
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.body, c.created_at, u.username AS author, c.user_id
       FROM comments c JOIN users u ON u.id=c.user_id
      WHERE c.project_id=? ORDER BY c.created_at ASC LIMIT 200`).bind(id).all();
  return json({ comments: results, projectOwnerId: project.user_id }, 200, cors);
}
async function v1AddComment(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "comment", 30, 600, String(user.id)); if (limited) return limited;
  const body = await readJson(request);
  const id = Number(body && (body.projectID ?? body.projectId ?? body.id));
  const project = await visibleProject(request, env, id);
  if (!project) return json({ error: "ProjectNotFound" }, 404, cors);
  await ensureAccountColumns(env);
  const blocked = await env.DB.prepare("SELECT 1 AS x FROM blocks WHERE blocker_id=? AND blocked_id=?")
    .bind(project.user_id, user.id).first();
  if (blocked && project.user_id !== user.id) return json({ error: "Blocked" }, 403, cors);
  const text = cleanString(body && (body.body ?? body.text ?? body.comment), 1000);
  if (!text) return json({ error: "CommentCannotBeEmpty" }, 400, cors);
  const result = await env.DB.prepare("INSERT INTO comments (project_id,user_id,body) VALUES (?,?,?)")
    .bind(id, user.id, text).run();
  return json({ comment: { id: result.meta.last_row_id, body: text, author: user.username, user_id: user.id } }, 201, cors);
}
async function v1DeleteComment(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const commentId = Number(body && (body.commentID ?? body.commentId ?? body.id));
  const comment = await env.DB.prepare("SELECT * FROM comments WHERE id=?").bind(commentId).first();
  if (!comment) return json({ error: "CommentNotFound" }, 404, cors);
  // Author, the project owner (comments on their own project page), or
  // staff with delete_comments may delete. Checked server-side.
  const proj = await env.DB.prepare("SELECT user_id FROM projects WHERE id=?").bind(comment.project_id).first();
  const isProjectOwner = proj && proj.user_id === user.id;
  if (comment.user_id !== user.id && !isProjectOwner && !(await hasPermission(env, user, "delete_comments")))
    return json({ error: "NotAllowed", message: "Only the comment author, the project owner, or a moderator can delete this comment." }, 403, cors);
  await env.DB.prepare("DELETE FROM comments WHERE id=?").bind(commentId).run();
  if (comment.user_id !== user.id && !isProjectOwner) await audit(env, user, "delete_comment", "comment", commentId);
  return json({ ok: true }, 200, cors);
}
async function projectWrapperPayload(env, p) {
  const projRes = await b2Get(env, p.storage_key);
  if (!projRes.ok) return null;
  const projectBytes = [...new Uint8Array(await projRes.arrayBuffer())];
  let names = []; try { names = JSON.parse(p.assets_json || "[]"); } catch {}
  const assets = [];
  for (const name of names) {
    const r = await b2Get(env, `projects/${p.id}/assets/${name}`);
    if (r.ok) assets.push({ id: name, buffer: { type: "Buffer", data: [...new Uint8Array(await r.arrayBuffer())] } });
  }
  return { project: { type: "Buffer", data: projectBytes }, assets };
}
async function v1DownloadProject(request, env, url, cors) {
  const id = url.searchParams.get("projectID") || url.searchParams.get("projectId") || url.searchParams.get("id");
  const p = await visibleProject(request, env, id);
  if (!p || !p.storage_key) return json({ error: "ProjectNotFound" }, 404, cors);
  if (!b2Configured(env)) return storageNotConfigured(cors);
  const payload = await projectWrapperPayload(env, p);
  if (!payload) return json({ error: "ProjectFileNotFound" }, 404, cors);
  const safeTitle = String(p.title || "project").replace(/[^A-Za-z0-9 _-]/g, "").trim().slice(0, 60) || "project";
  return json(payload, 200, { ...cors, "Content-Disposition": `attachment; filename="${safeTitle}.pmp.json"` });
}
async function v1DownloadHardReject(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "view_reports"); if (error) return error;
  await ensureProjectColumns(env);
  const id = Number(url.searchParams.get("project") || url.searchParams.get("projectID"));
  const p = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(id).first();
  if (!p || !p.storage_key) return json({ error: "ProjectNotFound" }, 404, cors);
  if (!b2Configured(env)) return storageNotConfigured(cors);
  const payload = await projectWrapperPayload(env, p);
  if (!payload) return json({ error: "ProjectFileNotFound" }, 404, cors);
  return json(payload, 200, cors);
}
async function v1ProjectAccessToken(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const id = Number(body && (body.projectID ?? body.projectId ?? body.id));
  const p = await env.DB.prepare("SELECT id, user_id FROM projects WHERE id=?").bind(id).first();
  if (!p || (p.user_id !== user.id && !user.is_admin && !(await staffCanViewProject(env, user))))
    return json({ error: "ProjectNotFound" }, 404, cors);
  await ensurePart3Tables(env);
  const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare("INSERT INTO access_tokens (token_hash,user_id,project_id,expires_at) VALUES (?,?,?,?)")
    .bind(await sha256Hex(token), user.id, id, new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()).run();
  return json({ token, expiresInSeconds: 7200 }, 200, cors);
}
async function deleteUserCompletely(env, target) {
  if (isOwner(target)) throw new Error("OwnerProtected: the site owner account can never be deleted");
  await ensureProjectColumns(env); await ensureAccountColumns(env); await ensurePart3Tables(env); await ensureAuthTables(env); await ensureCommunityTables(env);
  const { results: projects } = await env.DB.prepare("SELECT * FROM projects WHERE user_id=?").bind(target.id).all();
  for (const p of projects) await deleteProjectFiles(env, p);
  if (target.avatar_key && b2Configured(env)) await b2Delete(env, target.avatar_key);
  const stmts = [
    ["DELETE FROM comments WHERE user_id=?", target.id],
    ["DELETE FROM likes WHERE user_id=?", target.id],
    ["DELETE FROM favourites WHERE user_id=?", target.id],
    ["DELETE FROM follows WHERE follower_id=? OR following_id=?", target.id, target.id],
    ["DELETE FROM blocks WHERE blocker_id=? OR blocked_id=?", target.id, target.id],
    ["UPDATE reports SET reporter_id=NULL WHERE reporter_id=?", target.id],
    ["DELETE FROM studio_projects WHERE added_by=?", target.id],
    ["DELETE FROM studio_members WHERE user_id=?", target.id],
    ["DELETE FROM support_messages WHERE thread_id IN (SELECT id FROM support_threads WHERE user_id=?)", target.id],
    ["DELETE FROM support_threads WHERE user_id=?", target.id],
    ["DELETE FROM user_notifications WHERE user_id=?", target.id],
    ["DELETE FROM community_messages WHERE user_id=?", target.id],
    ["DELETE FROM community_members WHERE user_id=?", target.id],
    ["DELETE FROM community_bans WHERE user_id=?", target.id],
    ["DELETE FROM studios WHERE owner_id=?", target.id],
    ["DELETE FROM access_tokens WHERE user_id=?", target.id],
    ["DELETE FROM oauth_codes WHERE user_id=?", target.id],
    ["DELETE FROM oauth_identities WHERE user_id=?", target.id],
    ["DELETE FROM sessions WHERE user_id=?", target.id],
    ["DELETE FROM user_permissions WHERE user_id=?", target.id],
    ["DELETE FROM projects WHERE user_id=?", target.id],
    ["DELETE FROM users WHERE id=?", target.id],
  ];
  try { const owned = await env.DB.prepare("SELECT id FROM communities WHERE owner_id=?").bind(target.id).all();
    for (const c of owned.results) await deleteCommunityRows(env, c.id); } catch {}
  for (const [sql, ...binds] of stmts) {
    try { await env.DB.prepare(sql).bind(...binds).run(); } catch (e) { console.error(JSON.stringify({ level: "error", route: "deleteUser", message: String(e && e.message || e) })); }
  }
}
async function v1DeleteOwnAccount(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  if (isOwner(user)) return ownerProtected(cors);
  if (user.is_admin) return json({ error: "AdminCannotDeleteSelf", message: "Admin accounts cannot delete themselves here. Ask another admin, or remove admin first." }, 400, cors);
  const body = await readJson(request);
  const password = body && typeof body.password === "string" ? body.password : "";
  const full = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(user.id).first();
  if (!full) return json({ error: "UserNotFound" }, 404, cors);
  const { hash } = await hashPassword(password, full.password_salt);
  if (!password || !timingSafeEqual(hash, full.password_hash)) return json({ error: "WrongPassword" }, 401, cors);
  await deleteUserCompletely(env, full);
  return json({ ok: true }, 200, { ...cors, "Set-Cookie": sessionCookie("", 0) });
}
async function v1AdminErrors(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "view_error_log"); if (error) return error;
  await ensurePart3Tables(env);
  const { results } = await env.DB.prepare("SELECT id, route, method, message, created_at FROM error_log ORDER BY id DESC LIMIT 50").all();
  return json({ errors: results, note: "Also see Cloudflare dashboard > Workers > blockaburra-api > Logs for live tail." }, 200, cors);
}
async function v1AdminExport(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "export_data"); if (error) return error;
  await audit(env, user, "export_data", "site", "");
  await ensureProjectColumns(env); await ensureAccountColumns(env); await ensurePart3Tables(env);
  const tables = {
    users: "SELECT id, username, email, is_admin, created_at FROM users",
    projects: "SELECT id, user_id, title, description, instructions, notes, remix_of, is_public, featured, rejected, size_bytes, created_at, updated_at FROM projects",
    comments: "SELECT * FROM comments",
    studios: "SELECT * FROM studios",
    studio_members: "SELECT * FROM studio_members",
    studio_projects: "SELECT * FROM studio_projects",
    reports: "SELECT * FROM reports",
  };
  const out = { exportedAt: new Date().toISOString(), note: "Metadata backup only. Project files stay in B2; password hashes/sessions are never exported." };
  for (const [name, sql] of Object.entries(tables)) {
    try { out[name] = (await env.DB.prepare(sql).all()).results; } catch { out[name] = []; }
  }
  return json(out, 200, { ...cors, "Content-Disposition": 'attachment; filename="blockaburra-d1-export.json"' });
}
// ---------- batch 2: expanded control panel endpoints ----------
function pageParams(url, defaultSize = 25) {
  const page = Math.max(parseInt(url.searchParams.get("page") || "1", 10) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(url.searchParams.get("pageSize") || String(defaultSize), 10) || defaultSize, 1), 100);
  return { page, pageSize, offset: (page - 1) * pageSize };
}
async function v1MyPermissions(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, null); if (error) return error;
  return json({ username: user.username, id: user.id, role: roleOf(user), ...rankFields(user), ...ownerFields(user),
    isAdmin: isOwner(user) || Boolean(user.is_admin), isMod: Boolean(user.is_mod),
    permissions: user.permissions, panelAccess: user.permissions.length > 0,
    catalogue: PERMISSION_CATALOGUE, modPermissions: MOD_PERMISSIONS }, 200, cors);
}
function adminUserShape(u, actor) {
  const canSeeEmail = actor.permissions.includes("edit_users") || actor.permissions.includes("export_data");
  return { id: u.id, username: u.username, email: canSeeEmail ? u.email : "",
    role: roleOf(u), isAdmin: isOwner(u) || Boolean(u.is_admin), isMod: Boolean(u.is_mod), ...ownerFields(u), ...rankFields(u),
    banned: !isOwner(u) && Boolean(u.banned), banReason: isOwner(u) ? "" : u.ban_reason || "", unbanTime: isOwner(u) ? 0 : u.unban_time || 0,
    badges: parseBadges(u), bio: u.bio || "", joined: u.created_at,
    projectCount: u.project_count ?? undefined, mustChangePassword: !isOwner(u) && Boolean(u.must_change_password) };
}
async function v1AdminUsers(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "view_users"); if (error) return error;
  await ensureAccountColumns(env); await ensureProjectColumns(env);
  const { page, pageSize, offset } = pageParams(url);
  const q = cleanString(url.searchParams.get("search"), 64);
  const role = cleanString(url.searchParams.get("role"), 16);
  const banned = url.searchParams.get("banned");
  let where = "WHERE 1=1"; const binds = [];
  if (q) { where += " AND (u.username LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')"; binds.push(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`); }
  if (role === "admin") where += " AND (u.is_admin=1 OR u.id=1)";
  else if (role === "mod") where += " AND u.is_mod=1 AND u.is_admin=0";
  else if (role === "user") where += " AND u.is_admin=0 AND u.is_mod=0 AND u.id<>1";
  if (banned === "1" || banned === "true") where += " AND u.banned=1 AND u.id<>1";
  if (banned === "0" || banned === "false") where += " AND u.banned=0";
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM users u ${where}`).bind(...binds).first()).n;
  const { results } = await env.DB.prepare(
    `SELECT u.*, (SELECT COUNT(*) FROM projects p WHERE p.user_id=u.id) AS project_count
       FROM users u ${where} ORDER BY u.id ASC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ users: results.map(u => adminUserShape(u, user)), total, page, pageSize,
    pages: Math.max(Math.ceil(total / pageSize), 1) }, 200, cors);
}
async function v1AdminUserGet(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "view_users"); if (error) return error;
  const t = await targetUser(env, url.searchParams.get("target"));
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  await ensureProjectColumns(env);
  const counts = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM projects WHERE user_id=?) AS projects,
            (SELECT COUNT(*) FROM comments WHERE user_id=?) AS comments,
            (SELECT COUNT(*) FROM reports WHERE target_id=? AND resolved=0) AS openReports`)
    .bind(t.id, t.id, t.username).first();
  const out = adminUserShape(t, user);
  out.counts = counts;
  out.permissions = await effectivePermissions(env, t);
  return json({ user: out }, 200, cors);
}
async function v1AdminUserUpdate(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "edit_users"); if (error) return error;
  const body = await readJson(request);
  const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (t.id !== user.id) { const guard = guardTarget(user, t, cors); if (guard) return guard; }
  const changes = [];
  if (body.username !== undefined && cleanString(body.username, 24) !== t.username) {
    const err = await renameUser(env, t.id, cleanString(body.username, 24), cors);
    if (err) return err;
    changes.push(`username ${t.username} -> ${cleanString(body.username, 24)}`);
  }
  if (body.bio !== undefined) {
    await env.DB.prepare("UPDATE users SET bio=? WHERE id=?").bind(cleanString(body.bio, 2000), t.id).run();
    changes.push("bio");
  }
  if (body.email !== undefined) {
    const email = cleanString(body.email, 254).toLowerCase();
    if (!isValidEmail(email)) return json({ error: "InvalidEmail" }, 400, cors);
    const taken = await env.DB.prepare("SELECT id FROM users WHERE email=? AND id<>?").bind(email, t.id).first();
    if (taken) return json({ error: "EmailTaken" }, 409, cors);
    await env.DB.prepare("UPDATE users SET email=? WHERE id=?").bind(email, t.id).run();
    changes.push("email");
  }
  if (body.avatarReset) {
    const fresh = await env.DB.prepare("SELECT avatar_key FROM users WHERE id=?").bind(t.id).first();
    if (fresh && fresh.avatar_key && b2Configured(env)) await b2Delete(env, fresh.avatar_key);
    await env.DB.prepare("UPDATE users SET avatar_key=NULL, avatar_type=NULL WHERE id=?").bind(t.id).run();
    changes.push("avatar reset");
  }
  if (!changes.length) return json({ error: "NothingToChange" }, 400, cors);
  await audit(env, user, "edit_user", "user", t.username, changes.join(", "));
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id=?").bind(t.id).first();
  return json({ ok: true, user: adminUserShape(fresh, user) }, 200, cors);
}
async function v1AdminResetPassword(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "reset_passwords"); if (error) return error;
  const body = await readJson(request);
  const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (isOwner(t)) return ownerProtected(cors);
  if (t.id === user.id) return json({ error: "CannotResetOwnPassword", message: "Use Change password in Settings for your own account." }, 400, cors);
  const guard = guardTarget(user, t, cors); if (guard) return guard;
  let temp = typeof (body && body.temporaryPassword) === "string" ? body.temporaryPassword : "";
  if (temp && temp.length < 10) return json({ error: "PasswordTooShort", message: "Temporary password must be at least 10 characters." }, 400, cors);
  if (!temp) temp = "Bb-" + bytesToHex(crypto.getRandomValues(new Uint8Array(9)));
  const fresh = await hashPassword(temp);
  await ensureAccountColumns(env);
  await env.DB.prepare("UPDATE users SET password_salt=?, password_hash=?, must_change_password=1 WHERE id=?")
    .bind(fresh.salt, fresh.hash, t.id).run();
  await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(t.id).run();
  await audit(env, user, "reset_password", "user", t.username, "temporary password set, change forced");
  // Returned once to the admin who asked; never stored or logged in plain text.
  return json({ ok: true, username: t.username, temporaryPassword: temp, mustChangePassword: true }, 200, cors);
}
async function permissionStateFor(env, t) {
  await ensureAccountColumns(env);
  const { results } = await env.DB.prepare("SELECT permission, granted FROM user_permissions WHERE user_id=?").bind(t.id).all();
  const overrides = {};
  for (const r of results) if (ALL_PERMISSIONS.includes(r.permission)) overrides[r.permission] = Boolean(r.granted);
  return { username: t.username, id: t.id, role: roleOf(t), isAdmin: isOwner(t) || Boolean(t.is_admin), isMod: Boolean(t.is_mod),
    ...ownerFields(t),
    roleDefaults: roleDefaults(t), overrides: isOwner(t) ? {} : overrides, effective: await effectivePermissions(env, t),
    catalogue: PERMISSION_CATALOGUE, modPermissions: MOD_PERMISSIONS };
}
async function v1AdminPermissionsGet(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, null); if (error) return error;
  const targetName = url.searchParams.get("target") || user.username;
  const t = await targetUser(env, targetName);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (t.id !== user.id && !user.permissions.includes("manage_permissions"))
    return json({ error: "PermissionRequired", permission: "manage_permissions" }, 403, cors);
  return json(await permissionStateFor(env, t), 200, cors);
}
const SENSITIVE_PERMISSIONS = ["manage_permissions", "change_roles", "delete_users", "site_settings", "export_data", "reset_passwords"];
async function v1AdminPermissionsSet(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_permissions"); if (error) return error;
  const body = await readJson(request);
  const t = await targetUser(env, body && body.target);
  if (!t) return json({ error: "UserNotFound" }, 404, cors);
  if (isOwner(t)) return ownerProtected(cors);
  if (t.id === user.id) return json({ error: "CannotChangeOwnPermissions", message: "You cannot change your own permissions." }, 400, cors);
  const guard = guardTarget(user, t, cors); if (guard) return guard;
  const wanted = body && body.permissions && typeof body.permissions === "object" ? body.permissions : null;
  if (!wanted) return json({ error: "PermissionsRequired" }, 400, cors);
  for (const [perm, value] of Object.entries(wanted)) {
    if (!ALL_PERMISSIONS.includes(perm)) return json({ error: "UnknownPermission", permission: perm }, 400, cors);
    if (value !== true && value !== false && value !== null)
      return json({ error: "InvalidPermissionValue", permission: perm, message: "Use true (grant), false (revoke) or null (back to role default)." }, 400, cors);
    // Nobody can hand out a permission they do not hold themselves, and
    // non-admins can never hand out the sensitive ones (no escalation).
    if (value === true && !user.permissions.includes(perm))
      return json({ error: "CannotGrantUnheldPermission", permission: perm }, 403, cors);
    if (value === true && !user.is_admin && SENSITIVE_PERMISSIONS.includes(perm))
      return json({ error: "AdminRequired", permission: perm, message: "Only admins can grant that permission." }, 403, cors);
  }
  // Lockout: never strip the last effective manage_permissions holder.
  const before = await effectivePermissions(env, t);
  const simulated = new Set(before);
  const defaults = new Set(roleDefaults(t));
  for (const [perm, value] of Object.entries(wanted)) {
    if (value === true) simulated.add(perm);
    else if (value === false) simulated.delete(perm);
    else if (defaults.has(perm)) simulated.add(perm); else simulated.delete(perm);
  }
  if (before.includes("manage_permissions") && !simulated.has("manage_permissions")
      && (await countEffectiveHolders(env, "manage_permissions", t.id)) < 1)
    return json({ error: "LastPermissionManager", message: "Cannot remove the last person who can manage permissions." }, 400, cors);
  const changes = [];
  for (const [perm, value] of Object.entries(wanted)) {
    if (value === null)
      await env.DB.prepare("DELETE FROM user_permissions WHERE user_id=? AND permission=?").bind(t.id, perm).run();
    else
      await env.DB.prepare(`INSERT INTO user_permissions (user_id, permission, granted, updated_by, updated_at)
        VALUES (?,?,?,?,datetime('now')) ON CONFLICT(user_id, permission)
        DO UPDATE SET granted=excluded.granted, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
        .bind(t.id, perm, value ? 1 : 0, user.id).run();
    changes.push(`${perm}=${value === null ? "default" : value ? "grant" : "revoke"}`);
  }
  await audit(env, user, "set_permissions", "user", t.username, changes.join(", "));
  return json({ ok: true, ...(await permissionStateFor(env, t)) }, 200, cors);
}
async function v1AdminProjects(request, env, url, cors) {
  const { error } = await requireAnyPermission(request, env, cors, ["feature_projects", "delete_projects", "view_reports"]);
  if (error) return error;
  await ensureProjectColumns(env);
  const { page, pageSize, offset } = pageParams(url);
  const q = cleanString(url.searchParams.get("search"), 64);
  const author = cleanString(url.searchParams.get("author"), 24);
  let where = "WHERE 1=1"; const binds = [];
  if (q) { where += " AND p.title LIKE ? ESCAPE '\\'"; binds.push(`%${escapeLike(q)}%`); }
  if (author) { where += " AND u.username=? COLLATE NOCASE"; binds.push(author); }
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM projects p JOIN users u ON u.id=p.user_id ${where}`).bind(...binds).first()).n;
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.title, p.is_public, p.featured, p.can_be_featured, p.rejected, p.views, p.created_at, p.updated_at,
            u.username AS author,
            (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count,
            (SELECT COUNT(*) FROM comments c WHERE c.project_id=p.id) AS comment_count
       FROM projects p JOIN users u ON u.id=p.user_id ${where}
      ORDER BY p.id DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ projects: results.map(p => ({ ...p, isPublic: Boolean(p.is_public), featured: Boolean(p.featured),
      canBeFeatured: Boolean(p.can_be_featured) })), total, page, pageSize,
    pages: Math.max(Math.ceil(total / pageSize), 1) }, 200, cors);
}
async function v1AdminProjectGet(request, env, url, cors) {
  const { user, error } = await requireAnyPermission(request, env, cors, ["feature_projects", "delete_projects", "view_reports"]);
  if (error) return error;
  await ensureProjectColumns(env); await ensurePart3Tables(env);
  const id = Number(url.searchParams.get("id") || url.searchParams.get("projectID"));
  const proj = await env.DB.prepare(`SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count,
    (SELECT COUNT(*) FROM votes v WHERE v.project_id=p.id) AS vote_count,
    (SELECT COUNT(*) FROM favourites f WHERE f.project_id=p.id) AS favourite_count
    FROM projects p JOIN users u ON u.id=p.user_id WHERE p.id=?`).bind(id).first();
  if (!proj) return json({ error: "ProjectNotFound" }, 404, cors);
  if (proj.is_public !== 1 || proj.rejected)
    await audit(env, user, "view_private_project", "project", proj.id, proj.title || "");
  const { results: comments } = await env.DB.prepare(
    `SELECT c.id, c.body, c.created_at, u.username AS author FROM comments c
     JOIN users u ON u.id=c.user_id WHERE c.project_id=? ORDER BY c.id DESC LIMIT 100`).bind(id).all();
  return json({ project: { ...v1ProjectShape(proj), isPublic: proj.is_public === 1, rejected: proj.rejected,
    instructions: proj.instructions || "", notes: proj.notes || "" }, comments }, 200, cors);
}
async function v1AdminProjectDelete(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "delete_projects"); if (error) return error;
  await ensureProjectColumns(env);
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.projectID ?? body.projectId));
  const p = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(id).first();
  if (!p) return json({ error: "ProjectNotFound" }, 404, cors);
  await deleteProjectFiles(env, p);
  await env.DB.prepare("DELETE FROM comments WHERE project_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM likes WHERE project_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM favourites WHERE project_id=?").bind(id).run();
  try { await env.DB.prepare("DELETE FROM studio_projects WHERE project_id=?").bind(id).run(); } catch {}
  try { await env.DB.prepare("DELETE FROM community_projects WHERE project_id=?").bind(id).run(); } catch {}
  try { await env.DB.prepare("DELETE FROM votes WHERE project_id=?").bind(id).run(); } catch {}
  try { await env.DB.prepare("UPDATE users SET featured_project=NULL, featured_title='' WHERE featured_project=?").bind(id).run(); } catch {}
  await env.DB.prepare("DELETE FROM projects WHERE id=?").bind(id).run();
  await audit(env, user, "delete_project", "project", id, p.title || "");
  return json({ ok: true }, 200, cors);
}
async function v1AdminComments(request, env, url, cors) {
  const { error } = await requireAnyPermission(request, env, cors, ["delete_comments", "view_reports"]);
  if (error) return error;
  const { page, pageSize, offset } = pageParams(url);
  const q = cleanString(url.searchParams.get("search"), 64);
  const author = cleanString(url.searchParams.get("author"), 24);
  let where = "WHERE 1=1"; const binds = [];
  if (q) { where += " AND c.body LIKE ? ESCAPE '\\'"; binds.push(`%${escapeLike(q)}%`); }
  if (author) { where += " AND u.username=? COLLATE NOCASE"; binds.push(author); }
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM comments c JOIN users u ON u.id=c.user_id ${where}`).bind(...binds).first()).n;
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.body, c.created_at, c.project_id, u.username AS author, p.title AS project_title
       FROM comments c JOIN users u ON u.id=c.user_id LEFT JOIN projects p ON p.id=c.project_id ${where}
      ORDER BY c.id DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ comments: results, total, page, pageSize, pages: Math.max(Math.ceil(total / pageSize), 1) }, 200, cors);
}
async function v1AdminCommentDelete(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "delete_comments"); if (error) return error;
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.commentID ?? body.commentId));
  const c = await env.DB.prepare("SELECT * FROM comments WHERE id=?").bind(id).first();
  if (!c) return json({ error: "CommentNotFound" }, 404, cors);
  await env.DB.prepare("DELETE FROM comments WHERE id=?").bind(id).run();
  await audit(env, user, "delete_comment", "comment", id, String(c.body || "").slice(0, 120));
  return json({ ok: true }, 200, cors);
}
async function v1AdminCommunities(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "manage_communities"); if (error) return error;
  await ensureCommunityTables(env);
  const { page, pageSize, offset } = pageParams(url);
  const q = cleanString(url.searchParams.get("search"), 64);
  const where = q ? "WHERE c.name LIKE ? ESCAPE '\\'" : ""; const binds = q ? [`%${escapeLike(q)}%`] : [];
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM communities c ${where}`).bind(...binds).first()).n;
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.name, c.description, c.is_public, c.created_at, u.username AS owner,
            (SELECT COUNT(*) FROM community_members m WHERE m.community_id=c.id) AS member_count,
            (SELECT COUNT(*) FROM community_messages msg WHERE msg.community_id=c.id AND msg.deleted=0) AS message_count,
            (SELECT COUNT(*) FROM community_channels ch WHERE ch.community_id=c.id) AS channel_count
       FROM communities c JOIN users u ON u.id=c.owner_id ${where}
      ORDER BY c.id DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ communities: results.map(c => ({ ...c, isPublic: Boolean(c.is_public) })),
    total, page, pageSize, pages: Math.max(Math.ceil(total / pageSize), 1) }, 200, cors);
}
async function v1AdminCommunityGet(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_communities"); if (error) return error;
  await ensureCommunityTables(env); await ensurePart3Tables(env);
  const id = Number(url.searchParams.get("id") || url.searchParams.get("communityId"));
  const community = await fetchCommunity(env, id);
  if (!community) return json({ error: "CommunityNotFound" }, 404, cors);
  if (!community.is_public)
    await audit(env, user, "view_private_community", "community", community.id, community.name || "");
  const { results: channels } = await env.DB.prepare(
    "SELECT id,name,topic FROM community_channels WHERE community_id=? ORDER BY id").bind(id).all();
  const { results: members } = await env.DB.prepare(
    `SELECT u.id, u.username, m.role FROM community_members m JOIN users u ON u.id=m.user_id
     WHERE m.community_id=? ORDER BY u.username LIMIT 500`).bind(id).all();
  const projects = await communityProjectsList(env, id);
  return json({ community: communityShape(community), channels, members, projects }, 200, cors);
}
async function v1AdminCommunityDelete(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_communities"); if (error) return error;
  await ensureCommunityTables(env);
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.communityId));
  const c = await env.DB.prepare("SELECT * FROM communities WHERE id=?").bind(id).first();
  if (!c) return json({ error: "CommunityNotFound" }, 404, cors);
  await deleteCommunityRows(env, id);
  await audit(env, user, "delete_community", "community", id, c.name || "");
  return json({ ok: true }, 200, cors);
}
async function v1AdminCommunityMessages(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_communities"); if (error) return error;
  await ensureCommunityTables(env);
  const { page, pageSize, offset } = pageParams(url, 50);
  const communityId = Number(url.searchParams.get("communityId") || url.searchParams.get("id"));
  const q = cleanString(url.searchParams.get("search"), 64);
  let where = "WHERE msg.deleted=0"; const binds = [];
  if (communityId) { where += " AND msg.community_id=?"; binds.push(communityId); }
  if (q) { where += " AND msg.body LIKE ? ESCAPE '\\'"; binds.push(`%${escapeLike(q)}%`); }
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM community_messages msg ${where}`).bind(...binds).first()).n;
  if (communityId) {
    const c = await fetchCommunity(env, communityId);
    if (c && !c.is_public) await audit(env, user, "view_private_community", "community", c.id, c.name || "");
  }
  const { results } = await env.DB.prepare(
    `SELECT msg.id, msg.body, msg.created_at, msg.community_id, msg.channel_id,
            u.username AS author, c.name AS community_name, ch.name AS channel_name
       FROM community_messages msg JOIN users u ON u.id=msg.user_id
       LEFT JOIN communities c ON c.id=msg.community_id
       LEFT JOIN community_channels ch ON ch.id=msg.channel_id ${where}
      ORDER BY msg.id DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ messages: results, total, page, pageSize, pages: Math.max(Math.ceil(total / pageSize), 1) }, 200, cors);
}
async function v1AdminCommunityMessageDelete(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "manage_communities"); if (error) return error;
  await ensureCommunityTables(env);
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.messageId));
  const msg = await env.DB.prepare("SELECT * FROM community_messages WHERE id=?").bind(id).first();
  if (!msg) return json({ error: "MessageNotFound" }, 404, cors);
  await env.DB.prepare("UPDATE community_messages SET deleted=1, body='' WHERE id=?").bind(id).run();
  await audit(env, user, "delete_community_message", "community_message", id, `community ${msg.community_id}`);
  return json({ ok: true }, 200, cors);
}
async function v1AdminReports(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "view_reports"); if (error) return error;
  await ensureAccountColumns(env);
  const { page, pageSize, offset } = pageParams(url);
  const resolved = url.searchParams.get("resolved");
  const type = cleanString(url.searchParams.get("type"), 32);
  let where = "WHERE 1=1"; const binds = [];
  if (resolved === "0" || resolved === "false") where += " AND r.resolved=0";
  if (resolved === "1" || resolved === "true") where += " AND r.resolved=1";
  if (type) { where += " AND r.type=?"; binds.push(type); }
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM reports r ${where}`).bind(...binds).first()).n;
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.type, r.target_id, r.reason, r.resolved, r.created_at, u.username AS reporter
       FROM reports r LEFT JOIN users u ON u.id=r.reporter_id ${where}
      ORDER BY r.resolved ASC, r.id DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ reports: results.map(r => ({ ...r, resolved: Boolean(r.resolved) })),
    total, page, pageSize, pages: Math.max(Math.ceil(total / pageSize), 1) }, 200, cors);
}
async function settingOn(env, key) { try { return (await getSetting(env, key, "on")) !== "off"; } catch { return true; } }
async function siteSettingsState(env) {
  return {
    uploading: (await getSetting(env, "uploading", "on")) !== "off",
    viewing: (await getSetting(env, "viewing", "on")) !== "off",
    accountCreation: (await getSetting(env, "accountCreation", "on")) !== "off",
  };
}
async function v1AdminSettingsGet(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "site_settings"); if (error) return error;
  return json({ settings: await siteSettingsState(env) }, 200, cors);
}
async function v1AdminSettingsSet(request, env, url, cors) {
  const { user, error } = await requirePermission(request, env, cors, "site_settings"); if (error) return error;
  const body = await readJson(request);
  const changes = [];
  for (const key of ["uploading", "viewing", "accountCreation"]) {
    if (body && typeof body[key] === "boolean") {
      await setSetting(env, key, body[key] ? "on" : "off");
      changes.push(`${key}=${body[key] ? "on" : "off"}`);
    }
  }
  if (!changes.length) return json({ error: "NothingToChange" }, 400, cors);
  await audit(env, user, "site_settings", "setting", "", changes.join(", "));
  return json({ ok: true, settings: await siteSettingsState(env) }, 200, cors);
}
async function v1AdminAudit(request, env, url, cors) {
  const { error } = await requirePermission(request, env, cors, "view_audit_log"); if (error) return error;
  await ensureAccountColumns(env);
  const { page, pageSize, offset } = pageParams(url, 50);
  const q = cleanString(url.searchParams.get("search"), 64);
  const where = q ? "WHERE (actor_name LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR target_id LIKE ? ESCAPE '\\')" : "";
  const binds = q ? [`%${escapeLike(q)}%`, `%${escapeLike(q)}%`, `%${escapeLike(q)}%`] : [];
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_audit_log ${where}`).bind(...binds).first()).n;
  const { results } = await env.DB.prepare(
    `SELECT id, actor_id, actor_name, action, target_type, target_id, details, created_at
       FROM admin_audit_log ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(...binds, pageSize, offset).all();
  return json({ entries: results, total, page, pageSize, pages: Math.max(Math.ceil(total / pageSize), 1) }, 200, cors);
}

// Studios (minimal viable)
function studioShape(r) {
  return { id: r.id, title: r.title, name: r.title, description: r.description || "",
    owner: { id: r.owner_id, username: r.owner_username || "" },
    members: r.member_count || 0, projects: r.project_count || 0,
    followers: r.follower_count || 0, openToAll: Boolean(r.open_to_all),
    linkedCommunity: r.linked_community_id ? { id: r.linked_community_id, name: r.linked_community_name || "", isPublic: r.linked_community_public === 1 } : null,
    createdAt: r.created_at };
}
async function studioRole(env, studio, user) {
  if (!user) return null;
  if (studio.owner_id === user.id || user.is_admin) return "manager";
  const m = await env.DB.prepare("SELECT role FROM studio_members WHERE studio_id=? AND user_id=?")
    .bind(studio.id, user.id).first();
  return m ? (m.role || "curator") : null;
}
async function fetchStudio(env, id) {
  await ensurePart3Tables(env);
  return env.DB.prepare(`SELECT s.*, u.username AS owner_username,
    (SELECT COUNT(*) FROM studio_members m WHERE m.studio_id=s.id) AS member_count,
    (SELECT COUNT(*) FROM studio_projects sp JOIN projects p ON p.id=sp.project_id WHERE sp.studio_id=s.id AND p.is_public=1 AND p.rejected=0) AS project_count,
    (SELECT COUNT(*) FROM studio_followers f WHERE f.studio_id=s.id) AS follower_count,
    lc.name AS linked_community_name, lc.is_public AS linked_community_public
    FROM studios s JOIN users u ON u.id=s.owner_id
    LEFT JOIN communities lc ON lc.id=s.linked_community_id WHERE s.id=?`).bind(Number(id)).first();
}
async function v1StudioList(request, env, url, cors) {
  await ensurePart3Tables(env);
  const me = await currentUser(request, env);
  const q = cleanString(url.searchParams.get("query"), 64);
  const page = Math.max(parseInt(url.searchParams.get("page") || "0", 10) || 0, 0);
  const { results } = await env.DB.prepare(`SELECT s.*, u.username AS owner_username,
    (SELECT COUNT(*) FROM studio_members m WHERE m.studio_id=s.id) AS member_count,
    (SELECT COUNT(*) FROM studio_projects sp JOIN projects p ON p.id=sp.project_id WHERE sp.studio_id=s.id AND p.is_public=1 AND p.rejected=0) AS project_count,
    (SELECT COUNT(*) FROM studio_followers f WHERE f.studio_id=s.id) AS follower_count,
    lc.name AS linked_community_name, lc.is_public AS linked_community_public
    FROM studios s JOIN users u ON u.id=s.owner_id
    LEFT JOIN communities lc ON lc.id=s.linked_community_id
    WHERE s.title LIKE ? ESCAPE '\\' ORDER BY s.created_at DESC LIMIT 20 OFFSET ?`)
    .bind(`%${escapeLike(q)}%`, page * 20).all();
  let mine = new Set();
  if (me) {
    const rows = await env.DB.prepare("SELECT studio_id FROM studio_members WHERE user_id=?").bind(me.id).all();
    mine = new Set(rows.results.map(r => r.studio_id));
  }
  return json(results.map(r => ({ ...studioShape(r), isMember: mine.has(r.id), isOwner: Boolean(me && me.id === r.owner_id) })), 200, cors);
}
async function v1StudioGet(request, env, url, cors) {
  const id = Number(url.searchParams.get("id") || url.searchParams.get("studioID"));
  const studio = await fetchStudio(env, id);
  if (!studio) return json({ error: "StudioNotFound" }, 404, cors);
  const { results: members } = await env.DB.prepare(
    `SELECT u.id, u.username, CASE WHEN u.id=? THEN 'manager' ELSE COALESCE(m.role,'curator') END AS role
     FROM studio_members m JOIN users u ON u.id=m.user_id WHERE m.studio_id=?
     ORDER BY CASE WHEN u.id=? THEN 0 WHEN m.role='manager' THEN 1 ELSE 2 END, u.username`)
    .bind(studio.owner_id, id, studio.owner_id).all();
  await ensureProjectColumns(env);
  await ensurePart3Tables(env);
  const { results: projects } = await env.DB.prepare(`SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count,
    (SELECT COUNT(*) FROM votes v WHERE v.project_id=p.id) AS vote_count,
    (SELECT COUNT(*) FROM favourites f WHERE f.project_id=p.id) AS favourite_count
    FROM studio_projects sp JOIN projects p ON p.id=sp.project_id JOIN users u ON u.id=p.user_id
    WHERE sp.studio_id=? AND p.is_public=1 AND p.rejected=0 ORDER BY sp.project_id DESC LIMIT 50`).bind(id).all();
  const me = await currentUser(request, env);
  const following = me ? Boolean(await env.DB.prepare(
    "SELECT 1 AS x FROM studio_followers WHERE studio_id=? AND user_id=?").bind(id, me.id).first()) : false;
  return json({ ...studioShape(studio), members, projects: projects.map(v1ProjectShape),
    isMember: Boolean(me && members.some(m => m.id === me.id)),
    isOwner: Boolean(me && me.id === studio.owner_id),
    myRole: me ? await studioRole(env, studio, me) : null,
    isFollowing: following }, 200, cors);
}
async function v1StudioCreate(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "studio", 10, 3600, String(user.id)); if (limited) return limited;
  const body = await readJson(request);
  const title = cleanString(body && (body.title ?? body.name), 80);
  if (!title) return json({ error: "TitleRequired" }, 400, cors);
  await ensurePart3Tables(env);
  const result = await env.DB.prepare("INSERT INTO studios (title,description,owner_id) VALUES (?,?,?)")
    .bind(title, cleanString(body && body.description, 1000), user.id).run();
  await env.DB.prepare("INSERT OR IGNORE INTO studio_members (studio_id,user_id,role) VALUES (?,?, 'manager')")
    .bind(result.meta.last_row_id, user.id).run();
  await env.DB.prepare("INSERT OR IGNORE INTO studio_followers (studio_id,user_id) VALUES (?,?)")
    .bind(result.meta.last_row_id, user.id).run();
  return json({ id: result.meta.last_row_id, ok: true }, 201, cors);
}
async function v1StudioJoinLeave(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.studioID ?? body.studioId));
  const studio = await fetchStudio(env, id);
  if (!studio) return json({ error: "StudioNotFound" }, 404, cors);
  if (url.pathname.endsWith("/join")) {
    await env.DB.prepare("INSERT OR IGNORE INTO studio_members (studio_id,user_id,role) VALUES (?,?, 'curator')").bind(id, user.id).run();
    await evaluateBadges(env, studio.owner_id).catch(() => {});
    await evaluateBadges(env, user.id).catch(() => {});
  } else {
    if (studio.owner_id === user.id) return json({ error: "OwnerCannotLeave" }, 400, cors);
    await env.DB.prepare("DELETE FROM studio_members WHERE studio_id=? AND user_id=?").bind(id, user.id).run();
  }
  return json({ ok: true }, 200, cors);
}
async function v1StudioAddProject(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const studioId = Number(body && (body.studioID ?? body.studioId ?? body.id));
  const projectId = Number(body && (body.projectID ?? body.projectId));
  const studio = await fetchStudio(env, studioId);
  if (!studio) return json({ error: "StudioNotFound" }, 404, cors);
  const role = await studioRole(env, studio, user);
  if (!role && !studio.open_to_all) return json({ error: "JoinStudioFirst" }, 403, cors);
  const p = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(projectId).first();
  if (!p || p.is_public !== 1 || p.rejected) return json({ error: "ProjectNotFound" }, 404, cors);
  // Curators (and anyone, if open) add their own projects; managers
  // can curate any public project into the studio.
  if (p.user_id !== user.id && role !== "manager")
    return json({ error: "OnlyYourOwnProjects" }, 403, cors);
  await env.DB.prepare("INSERT OR IGNORE INTO studio_projects (studio_id,project_id,added_by) VALUES (?,?,?)")
    .bind(studioId, projectId, user.id).run();
  if (p.featured) await evaluateStudioMemberBadges(env, studioId).catch(() => {});
  return json({ ok: true }, 200, cors);
}
async function v1StudioRemoveProject(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const studioId = Number(body && (body.studioID ?? body.studioId ?? body.id));
  const projectId = Number(body && (body.projectID ?? body.projectId));
  const studio = await fetchStudio(env, studioId);
  if (!studio) return json({ error: "StudioNotFound" }, 404, cors);
  const row = await env.DB.prepare("SELECT * FROM studio_projects WHERE studio_id=? AND project_id=?").bind(studioId, projectId).first();
  if (!row) return json({ error: "ProjectNotFound" }, 404, cors);
  const proj = await env.DB.prepare("SELECT user_id FROM projects WHERE id=?").bind(projectId).first();
  if (row.added_by !== user.id && (!proj || proj.user_id !== user.id) &&
      (await studioRole(env, studio, user)) !== "manager")
    return json({ error: "NotAllowed" }, 403, cors);
  await env.DB.prepare("DELETE FROM studio_projects WHERE studio_id=? AND project_id=?").bind(studioId, projectId).run();
  return json({ ok: true }, 200, cors);
}
async function v1StudioDelete(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.studioID ?? body.studioId));
  const studio = await fetchStudio(env, id);
  if (!studio) return json({ error: "StudioNotFound" }, 404, cors);
  if (studio.owner_id !== user.id && !user.is_admin) return json({ error: "NotAllowed" }, 403, cors);
  await env.DB.prepare("DELETE FROM studio_projects WHERE studio_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM studio_members WHERE studio_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM studio_followers WHERE studio_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM studio_comments WHERE studio_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM studios WHERE id=?").bind(id).run();
  return json({ ok: true }, 200, cors);
}


async function v1StudioMine(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  await ensurePart3Tables(env); await ensureCommunityTables(env);
  const { results } = await env.DB.prepare(`SELECT s.*, u.username AS owner_username,
    (SELECT COUNT(*) FROM studio_members m WHERE m.studio_id=s.id) AS member_count,
    (SELECT COUNT(*) FROM studio_projects sp JOIN projects p ON p.id=sp.project_id WHERE sp.studio_id=s.id AND p.is_public=1 AND p.rejected=0) AS project_count,
    (SELECT COUNT(*) FROM studio_followers f WHERE f.studio_id=s.id) AS follower_count,
    lc.name AS linked_community_name, lc.is_public AS linked_community_public,
    COALESCE((SELECT role FROM studio_members mm WHERE mm.studio_id=s.id AND mm.user_id=?), '') AS my_role
    FROM studios s JOIN users u ON u.id=s.owner_id
    LEFT JOIN communities lc ON lc.id=s.linked_community_id
    WHERE s.owner_id=? OR s.id IN (SELECT studio_id FROM studio_members WHERE user_id=?)
    ORDER BY s.title`).bind(user.id, user.id, user.id).all();
  return json({ studios: results.map(r => ({ ...studioShape(r), isMember: true,
    isOwner: r.owner_id === user.id, myRole: r.owner_id === user.id ? "manager" : (r.my_role || "curator") })) }, 200, cors);
}
async function v1StudioUpdate(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.studioID ?? body.studioId));
  const studio = await fetchStudio(env, id);
  if (!studio) return json({ error: "StudioNotFound" }, 404, cors);
  if ((await studioRole(env, studio, user)) !== "manager") return json({ error: "NotAllowed" }, 403, cors);
  const title = body.title !== undefined ? cleanString(body.title, 80) : studio.title;
  if (!title) return json({ error: "TitleRequired" }, 400, cors);
  const description = body.description !== undefined ? cleanString(body.description, 1000) : studio.description;
  const open = body.openToAll !== undefined ? (body.openToAll ? 1 : 0) : (studio.open_to_all || 0);
  let linked = studio.linked_community_id || null;
  if (body.linkedCommunityId !== undefined) {
    linked = body.linkedCommunityId ? Number(body.linkedCommunityId) : null;
    if (linked) {
      await ensureCommunityTables(env);
      const c = await env.DB.prepare("SELECT * FROM communities WHERE id=?").bind(linked).first();
      if (!c) return json({ error: "CommunityNotFound" }, 404, cors);
      const cm = await communityMembership(env, linked, user.id);
      if (!user.is_admin && c.owner_id !== user.id && !(cm && (cm.role === "owner" || cm.role === "mod")))
        return json({ error: "NotAllowed", message: "You need to own or moderate that community to link it." }, 403, cors);
    }
  }
  await env.DB.prepare("UPDATE studios SET title=?, description=?, open_to_all=?, linked_community_id=? WHERE id=?")
    .bind(title, description, open, linked, id).run();
  return json({ ok: true }, 200, cors);
}
async function v1StudioFollow(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.studioID ?? body.studioId));
  if (!(await fetchStudio(env, id))) return json({ error: "StudioNotFound" }, 404, cors);
  if (url.pathname.endsWith("/follow"))
    await env.DB.prepare("INSERT OR IGNORE INTO studio_followers (studio_id,user_id) VALUES (?,?)").bind(id, user.id).run();
  else
    await env.DB.prepare("DELETE FROM studio_followers WHERE studio_id=? AND user_id=?").bind(id, user.id).run();
  return json({ ok: true }, 200, cors);
}
async function v1StudioComments(request, env, url, cors) {
  const id = Number(url.searchParams.get("id") || url.searchParams.get("studioID"));
  if (!(await fetchStudio(env, id))) return json({ error: "StudioNotFound" }, 404, cors);
  const { results } = await env.DB.prepare(`SELECT c.id, c.body, c.created_at, u.id AS user_id, u.username
    FROM studio_comments c JOIN users u ON u.id=c.user_id
    WHERE c.studio_id=? AND c.deleted=0 ORDER BY c.id DESC LIMIT 100`).bind(id).all();
  return json({ comments: results }, 200, cors);
}
async function v1StudioCommentAdd(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "studio-comment", 30, 3600, String(user.id)); if (limited) return limited;
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.studioID ?? body.studioId));
  if (!(await fetchStudio(env, id))) return json({ error: "StudioNotFound" }, 404, cors);
  const text = cleanString(body && body.body, 1000);
  if (!text) return json({ error: "CommentRequired" }, 400, cors);
  const problem = await communityTextProblem(env, text);
  if (problem) return json({ error: "BlockedContent", message: problem }, 400, cors);
  const r = await env.DB.prepare("INSERT INTO studio_comments (studio_id,user_id,body) VALUES (?,?,?)")
    .bind(id, user.id, text).run();
  return json({ id: r.meta.last_row_id, ok: true }, 201, cors);
}
async function v1StudioCommentDelete(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const commentId = Number(body && (body.commentId ?? body.id));
  await ensurePart3Tables(env);
  const c = await env.DB.prepare("SELECT * FROM studio_comments WHERE id=?").bind(commentId).first();
  if (!c) return json({ error: "CommentNotFound" }, 404, cors);
  const studio = await fetchStudio(env, c.studio_id);
  if (c.user_id !== user.id && (await studioRole(env, studio, user)) !== "manager" &&
      !(await isSiteStaff(env, user)))
    return json({ error: "NotAllowed" }, 403, cors);
  await env.DB.prepare("UPDATE studio_comments SET deleted=1 WHERE id=?").bind(commentId).run();
  return json({ ok: true }, 200, cors);
}
async function v1StudioMemberAction(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const id = Number(body && (body.id ?? body.studioID ?? body.studioId));
  const studio = await fetchStudio(env, id);
  if (!studio) return json({ error: "StudioNotFound" }, 404, cors);
  if ((await studioRole(env, studio, user)) !== "manager") return json({ error: "NotAllowed" }, 403, cors);
  const username = cleanString(body && body.username, 64);
  const target = username
    ? await env.DB.prepare("SELECT id, username FROM users WHERE username=? COLLATE NOCASE").bind(username).first()
    : await env.DB.prepare("SELECT id, username FROM users WHERE id=?").bind(Number(body && body.userId)).first();
  if (!target) return json({ error: "UserNotFound" }, 404, cors);
  if (url.pathname.endsWith("/invite")) {
    await env.DB.prepare("INSERT OR IGNORE INTO studio_members (studio_id,user_id,role) VALUES (?,?, 'curator')")
      .bind(id, target.id).run();
    return json({ ok: true, username: target.username }, 200, cors);
  }
  if (target.id === studio.owner_id) return json({ error: "OwnerProtected" }, 403, cors);
  if (url.pathname.endsWith("/role")) {
    if (studio.owner_id !== user.id && !user.is_admin) return json({ error: "OnlyOwner" }, 403, cors);
    const role = body.role === "manager" ? "manager" : "curator";
    await env.DB.prepare("INSERT INTO studio_members (studio_id,user_id,role) VALUES (?,?,?) ON CONFLICT(studio_id,user_id) DO UPDATE SET role=excluded.role")
      .bind(id, target.id, role).run();
    return json({ ok: true, role }, 200, cors);
  }
  await env.DB.prepare("DELETE FROM studio_members WHERE studio_id=? AND user_id=?").bind(id, target.id).run();
  return json({ ok: true }, 200, cors);
}
async function v1CommunityLinkStudio(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const communityId = Number(body && (body.communityId ?? body.id));
  const studioId = body && body.studioId ? Number(body.studioId) : null;
  await ensureCommunityTables(env);
  const c = await env.DB.prepare("SELECT * FROM communities WHERE id=?").bind(communityId).first();
  if (!c) return json({ error: "CommunityNotFound" }, 404, cors);
  const cm = await communityMembership(env, communityId, user.id);
  if (!user.is_admin && c.owner_id !== user.id && !(cm && (cm.role === "owner" || cm.role === "mod")))
    return json({ error: "NotAllowed" }, 403, cors);
  if (studioId) {
    const studio = await fetchStudio(env, studioId);
    if (!studio) return json({ error: "StudioNotFound" }, 404, cors);
    if ((await studioRole(env, studio, user)) !== "manager") return json({ error: "NotAllowed" }, 403, cors);
    await env.DB.prepare("UPDATE studios SET linked_community_id=? WHERE id=?").bind(communityId, studioId).run();
  } else {
    await env.DB.prepare("UPDATE studios SET linked_community_id=NULL WHERE linked_community_id=?").bind(communityId).run();
  }
  return json({ ok: true }, 200, cors);
}

// ---------- Batch 5: Communities (Discord-like, kids-site safe) ----------
// No DMs. Login required to join/chat. Public communities are discoverable;
// private ones are invite-only. Site admin/mod can remove anything.
let communityTablesReady = false;
async function ensureCommunityTables(env) {
  if (communityTablesReady) return;
  await ensureAccountColumns(env);
  const stmts = [
    "CREATE TABLE IF NOT EXISTS communities (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', icon TEXT NOT NULL DEFAULT '', owner_id INTEGER NOT NULL, is_public INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
    "CREATE TABLE IF NOT EXISTS community_members (community_id INTEGER NOT NULL, user_id INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'member', joined_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(community_id,user_id))",
    "CREATE TABLE IF NOT EXISTS community_bans (community_id INTEGER NOT NULL, user_id INTEGER NOT NULL, banned_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(community_id,user_id))",
    "CREATE TABLE IF NOT EXISTS community_channels (id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL, name TEXT NOT NULL, topic TEXT NOT NULL DEFAULT '', created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(community_id,name))",
    "CREATE TABLE IF NOT EXISTS community_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, community_id INTEGER NOT NULL, channel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, body TEXT NOT NULL DEFAULT '', deleted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
    "CREATE TABLE IF NOT EXISTS community_invites (code TEXT PRIMARY KEY, community_id INTEGER NOT NULL, created_by INTEGER, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
    "CREATE INDEX IF NOT EXISTS idx_comm_msg_channel ON community_messages(channel_id, id)",
    "CREATE INDEX IF NOT EXISTS idx_comm_members_user ON community_members(user_id)",
    "CREATE INDEX IF NOT EXISTS idx_communities_public ON communities(is_public, created_at DESC)",
  ];
  for (const s of stmts) await env.DB.prepare(s).run();
  communityTablesReady = true;
}
const COMMUNITY_BAD_WORDS = ["fuck","shit","bitch","bastard","dick","pussy","cunt","nigger","nigga","faggot","retard","whore","slut","porn","sexchat","kys","kill yourself"];
async function communityTextProblem(env, text) {
  const t = String(text || "");
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(t)) return "Please don't share email addresses in chat.";
  if (/(?:\+?\d[\s\-()]*){8,}\d/.test(t.replace(/[a-z]/gi, "")) && /\d{3}[\s\-]\d{3,}/.test(t)) return "Please don't share phone numbers in chat.";
  let extra = [];
  try { const v = JSON.parse(await getSetting(env, "profanity", "[]")); if (Array.isArray(v)) extra = v.filter(x => typeof x === "string"); } catch {}
  const norm = " " + t.toLowerCase().replace(/[@4]/g, "a").replace(/[1!|]/g, "i").replace(/3/g, "e").replace(/0/g, "o").replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ") + " ";
  const squashed = norm.replace(/ /g, "");
  for (const w of [...COMMUNITY_BAD_WORDS, ...extra]) {
    const word = String(w).toLowerCase().replace(/[^a-z ]+/g, "").trim();
    if (!word) continue;
    if (norm.includes(" " + word + " ") || (word.length >= 5 && squashed.includes(word.replace(/ /g, ""))))
      return "That message has language that isn't allowed on Blockaburra. Please reword it.";
  }
  return null;
}
function cleanCommunityIcon(v) {
  const s = cleanString(v, 300);
  if (!s) return "";
  if (/^https:\/\//i.test(s)) return s;
  return [...s].slice(0, 4).join("");
}
function communityShape(r, extra = {}) {
  return { id: r.id, name: r.name, description: r.description || "", icon: r.icon || "",
    isPublic: r.is_public === 1, owner: { id: r.owner_id, username: r.owner_username || "" },
    memberCount: r.member_count || 0, createdAt: r.created_at, ...extra };
}
async function fetchCommunity(env, id) {
  await ensureCommunityTables(env);
  if (!Number.isInteger(Number(id)) || Number(id) <= 0) return null;
  return env.DB.prepare(`SELECT c.*, u.username AS owner_username,
    (SELECT COUNT(*) FROM community_members m WHERE m.community_id=c.id) AS member_count
    FROM communities c JOIN users u ON u.id=c.owner_id WHERE c.id=?`).bind(Number(id)).first();
}
async function communityMembership(env, communityId, userId) {
  if (!userId) return null;
  return env.DB.prepare("SELECT * FROM community_members WHERE community_id=? AND user_id=?").bind(communityId, userId).first();
}
async function isSiteStaff(env, user) {
  if (!user) return false;
  return hasPermission(env, user, "manage_communities");
}
// Returns {community, member, staff} or {error:Response}. opts.member=true
// requires membership (site staff bypass for moderation reads/deletes).
async function communityContext(request, env, cors, id, opts = {}) {
  await ensureCommunityTables(env);
  const community = await fetchCommunity(env, id);
  if (!community) return { error: json({ error: "CommunityNotFound" }, 404, cors) };
  const me = opts.user !== undefined ? opts.user : await currentUser(request, env);
  const staff = await isSiteStaff(env, me);
  const member = me ? await communityMembership(env, community.id, me.id) : null;
  if (!community.is_public && !member && !staff && !opts.invitePreview)
    return { error: json({ error: "CommunityNotFound" }, 404, cors) };
  if (opts.member && !member && !staff)
    return { error: json({ error: "JoinCommunityFirst", message: "Join this community first." }, 403, cors) };
  return { community, member, staff, me };
}
function canModerateCommunity(ctx) {
  return ctx.staff || (ctx.member && (ctx.member.role === "owner" || ctx.member.role === "mod"));
}
async function makeInvite(env, communityId, userId) {
  const code = bytesToHex(crypto.getRandomValues(new Uint8Array(9)));
  await env.DB.prepare("INSERT INTO community_invites (code,community_id,created_by) VALUES (?,?,?)").bind(code, communityId, userId).run();
  return code;
}
async function currentInvite(env, communityId) {
  const row = await env.DB.prepare("SELECT code FROM community_invites WHERE community_id=? AND revoked=0 ORDER BY created_at DESC LIMIT 1").bind(communityId).first();
  return row ? row.code : null;
}
async function v1CommunityList(request, env, url, cors) {
  await ensureCommunityTables(env);
  const q = cleanString(url.searchParams.get("query"), 64);
  const page = Math.max(parseInt(url.searchParams.get("page") || "0", 10) || 0, 0);
  const { results } = await env.DB.prepare(`SELECT c.*, u.username AS owner_username,
    (SELECT COUNT(*) FROM community_members m WHERE m.community_id=c.id) AS member_count
    FROM communities c JOIN users u ON u.id=c.owner_id
    WHERE c.is_public=1 AND (c.name LIKE ? ESCAPE '\\' OR c.description LIKE ? ESCAPE '\\')
    ORDER BY member_count DESC, c.created_at DESC LIMIT 30 OFFSET ?`)
    .bind(`%${escapeLike(q)}%`, `%${escapeLike(q)}%`, page * 30).all();
  const me = await currentUser(request, env);
  let mine = new Set();
  if (me) {
    const rows = await env.DB.prepare("SELECT community_id FROM community_members WHERE user_id=?").bind(me.id).all();
    mine = new Set(rows.results.map(r => r.community_id));
  }
  return json({ communities: results.map(r => communityShape(r, { isMember: mine.has(r.id) })) }, 200, cors);
}
async function v1CommunityMine(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  await ensureCommunityTables(env);
  const { results } = await env.DB.prepare(`SELECT c.*, u.username AS owner_username, m.role AS my_role,
    (SELECT COUNT(*) FROM community_members mm WHERE mm.community_id=c.id) AS member_count
    FROM community_members m JOIN communities c ON c.id=m.community_id JOIN users u ON u.id=c.owner_id
    WHERE m.user_id=? ORDER BY c.name`).bind(user.id).all();
  return json({ communities: results.map(r => communityShape(r, { isMember: true, myRole: r.my_role })) }, 200, cors);
}
async function v1CommunityCreate(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "community-create", 5, 3600, String(user.id)); if (limited) return limited;
  const body = await readJson(request);
  const name = cleanString(body && body.name, 60);
  const description = cleanString(body && body.description, 500);
  if (name.length < 3) return json({ error: "NameTooShort", message: "Give your community a name (at least 3 characters)." }, 400, cors);
  const problem = await communityTextProblem(env, name + " " + description);
  if (problem) return json({ error: "NotAllowed", message: problem }, 400, cors);
  await ensureCommunityTables(env);
  const owned = await env.DB.prepare("SELECT COUNT(*) AS n FROM communities WHERE owner_id=?").bind(user.id).first();
  if (owned.n >= 10 && !user.is_admin) return json({ error: "TooManyCommunities", message: "You already own 10 communities." }, 400, cors);
  const isPublic = body && body.isPublic === false ? 0 : 1;
  const result = await env.DB.prepare("INSERT INTO communities (name,description,icon,owner_id,is_public) VALUES (?,?,?,?,?)")
    .bind(name, description, cleanCommunityIcon(body && body.icon), user.id, isPublic).run();
  const id = result.meta.last_row_id;
  await env.DB.prepare("INSERT INTO community_members (community_id,user_id,role) VALUES (?,?,'owner')").bind(id, user.id).run();
  const ch = await env.DB.prepare("INSERT INTO community_channels (community_id,name,topic,created_by) VALUES (?,'general','Say g''day!',?)").bind(id, user.id).run();
  const invite = await makeInvite(env, id, user.id);
  return json({ ok: true, id, channelId: ch.meta.last_row_id, inviteCode: invite,
    invitePath: `/community?invite=${invite}` }, 201, cors);
}
async function v1CommunityGet(request, env, url, cors) {
  await ensureCommunityTables(env);
  let id = url.searchParams.get("id");
  const invite = cleanString(url.searchParams.get("invite"), 64);
  let viaInvite = false;
  if (!id && invite) {
    const row = await env.DB.prepare("SELECT community_id FROM community_invites WHERE code=? AND revoked=0").bind(invite).first();
    if (!row) return json({ error: "InviteNotFound", message: "That invite link isn't valid any more." }, 404, cors);
    id = row.community_id; viaInvite = true;
  }
  const ctx = await communityContext(request, env, cors, id, { invitePreview: viaInvite });
  if (ctx.error) return ctx.error;
  const { community, member, staff } = ctx;
  const { results: channels } = await env.DB.prepare(
    "SELECT id,name,topic FROM community_channels WHERE community_id=? ORDER BY id").bind(community.id).all();
  let members = [];
  if (member || staff) {
    const rows = await env.DB.prepare(`SELECT u.id, u.username, m.role FROM community_members m
      JOIN users u ON u.id=m.user_id WHERE m.community_id=?
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'mod' THEN 1 ELSE 2 END, u.username LIMIT 500`).bind(community.id).all();
    members = rows.results;
  }
  const banned = ctx.me ? Boolean(await env.DB.prepare("SELECT 1 AS x FROM community_bans WHERE community_id=? AND user_id=?").bind(community.id, ctx.me.id).first()) : false;
  if (!community.is_public && staff && !member && ctx.me)
    await audit(env, ctx.me, "view_private_community", "community", community.id, community.name || "");
  const projects = (community.is_public || member || staff) ? await communityProjectsList(env, community.id) : [];
  await ensurePart3Tables(env);
  const linkedRows = await env.DB.prepare(`SELECT s.id, s.title, s.description,
    (SELECT COUNT(*) FROM studio_projects sp JOIN projects p ON p.id=sp.project_id
     WHERE sp.studio_id=s.id AND p.is_public=1 AND p.rejected=0) AS project_count,
    (SELECT COUNT(*) FROM studio_followers f WHERE f.studio_id=s.id) AS follower_count
    FROM studios s WHERE s.linked_community_id=? ORDER BY s.title`).bind(community.id).all();
  const linkedStudios = linkedRows.results.map(r => ({ id: r.id, title: r.title,
    description: r.description || "", projects: r.project_count || 0, followers: r.follower_count || 0 }));
  return json({ community: communityShape(community, {
      isMember: Boolean(member), myRole: member ? member.role : null, isStaff: staff, banned,
      linkedStudios,
      inviteCode: member || staff ? await currentInvite(env, community.id) : null }),
    channels, members, projects, linkedStudios }, 200, cors);
}
async function joinCommunity(env, community, user, cors) {
  const banned = await env.DB.prepare("SELECT 1 AS x FROM community_bans WHERE community_id=? AND user_id=?").bind(community.id, user.id).first();
  if (banned) return json({ error: "BannedFromCommunity", message: "You've been banned from this community." }, 403, cors);
  await env.DB.prepare("INSERT OR IGNORE INTO community_members (community_id,user_id,role) VALUES (?,?,'member')").bind(community.id, user.id).run();
  return json({ ok: true, id: community.id }, 200, cors);
}
async function v1CommunityJoin(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "community-join", 30, 3600, String(user.id)); if (limited) return limited;
  const body = await readJson(request); await ensureCommunityTables(env);
  const code = cleanString(body && (body.invite ?? body.code), 64);
  if (code || url.pathname.endsWith("joininvite")) {
    const row = await env.DB.prepare("SELECT community_id FROM community_invites WHERE code=? AND revoked=0").bind(code).first();
    if (!row) return json({ error: "InviteNotFound", message: "That invite link isn't valid any more." }, 404, cors);
    const community = await fetchCommunity(env, row.community_id);
    if (!community) return json({ error: "CommunityNotFound" }, 404, cors);
    return joinCommunity(env, community, user, cors);
  }
  const community = await fetchCommunity(env, body && (body.id ?? body.communityId));
  if (!community || !community.is_public) return json({ error: "CommunityNotFound" }, 404, cors);
  return joinCommunity(env, community, user, cors);
}
async function v1CommunityLeave(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.id ?? body.communityId), { user, member: true });
  if (ctx.error) return ctx.error;
  if (ctx.community.owner_id === user.id)
    return json({ error: "OwnerCannotLeave", message: "Owners can't leave. Delete the community instead, or ask an admin." }, 400, cors);
  await env.DB.prepare("DELETE FROM community_members WHERE community_id=? AND user_id=?").bind(ctx.community.id, user.id).run();
  return json({ ok: true }, 200, cors);
}
async function v1CommunityUpdate(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.id ?? body.communityId), { user });
  if (ctx.error) return ctx.error;
  if (ctx.community.owner_id !== user.id && !ctx.staff) return json({ error: "NotAllowed" }, 403, cors);
  const name = cleanString(body && body.name, 60) || ctx.community.name;
  const description = body && typeof body.description === "string" ? cleanString(body.description, 500) : ctx.community.description;
  const problem = await communityTextProblem(env, name + " " + description);
  if (problem) return json({ error: "NotAllowed", message: problem }, 400, cors);
  await env.DB.prepare("UPDATE communities SET name=?, description=?, icon=?, is_public=? WHERE id=?")
    .bind(name, description, body && body.icon !== undefined ? cleanCommunityIcon(body.icon) : ctx.community.icon,
      body && body.isPublic === false ? 0 : body && body.isPublic === true ? 1 : ctx.community.is_public, ctx.community.id).run();
  return json({ ok: true }, 200, cors);
}
async function deleteCommunityRows(env, id) {
  for (const t of ["community_messages","community_channels","community_members","community_bans","community_invites"])
    await env.DB.prepare(`DELETE FROM ${t} WHERE community_id=?`).bind(id).run();
  try { await env.DB.prepare("DELETE FROM community_projects WHERE community_id=?").bind(id).run(); } catch {}
  await env.DB.prepare("DELETE FROM communities WHERE id=?").bind(id).run();
}
async function v1CommunityDelete(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.id ?? body.communityId), { user });
  if (ctx.error) return ctx.error;
  if (ctx.community.owner_id !== user.id && !ctx.staff) return json({ error: "NotAllowed" }, 403, cors);
  await deleteCommunityRows(env, ctx.community.id);
  return json({ ok: true }, 200, cors);
}
async function v1CommunityInviteRegen(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.id ?? body.communityId), { user, member: true });
  if (ctx.error) return ctx.error;
  if (!canModerateCommunity(ctx)) return json({ error: "NotAllowed" }, 403, cors);
  await env.DB.prepare("UPDATE community_invites SET revoked=1 WHERE community_id=?").bind(ctx.community.id).run();
  const code = await makeInvite(env, ctx.community.id, user.id);
  return json({ ok: true, inviteCode: code, invitePath: `/community?invite=${code}` }, 200, cors);
}
async function v1CommunityChannelCreate(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.communityId ?? body.id), { user, member: true });
  if (ctx.error) return ctx.error;
  if (!canModerateCommunity(ctx)) return json({ error: "NotAllowed", message: "Only the owner and mods can add channels." }, 403, cors);
  const name = cleanString(body && body.name, 32).toLowerCase().replace(/^#+/, "").replace(/[^a-z0-9\- ]/g, "").trim().replace(/\s+/g, "-");
  if (!name) return json({ error: "NameRequired", message: "Channel names use letters, numbers and dashes." }, 400, cors);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM community_channels WHERE community_id=?").bind(ctx.community.id).first();
  if (count.n >= 20) return json({ error: "TooManyChannels" }, 400, cors);
  try {
    const r = await env.DB.prepare("INSERT INTO community_channels (community_id,name,topic,created_by) VALUES (?,?,?,?)")
      .bind(ctx.community.id, name, cleanString(body && body.topic, 200), user.id).run();
    return json({ ok: true, channel: { id: r.meta.last_row_id, name } }, 201, cors);
  } catch { return json({ error: "ChannelExists", message: "A channel with that name already exists." }, 400, cors); }
}
async function v1CommunityChannelDelete(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.communityId ?? body.id), { user, member: true });
  if (ctx.error) return ctx.error;
  if (ctx.community.owner_id !== user.id && !ctx.staff) return json({ error: "NotAllowed" }, 403, cors);
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM community_channels WHERE community_id=?").bind(ctx.community.id).first();
  if (count.n <= 1) return json({ error: "LastChannel", message: "A community needs at least one channel." }, 400, cors);
  const channelId = Number(body && body.channelId);
  await env.DB.prepare("DELETE FROM community_messages WHERE community_id=? AND channel_id=?").bind(ctx.community.id, channelId).run();
  await env.DB.prepare("DELETE FROM community_channels WHERE community_id=? AND id=?").bind(ctx.community.id, channelId).run();
  return json({ ok: true }, 200, cors);
}
function communityMessageShape(r) {
  return { id: r.id, channelId: r.channel_id, communityId: r.community_id,
    author: r.author, authorId: r.user_id, role: r.author_role || "member",
    body: r.deleted ? "" : r.body, deleted: Boolean(r.deleted), createdAt: r.created_at };
}
async function v1CommunityMessages(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const ctx = await communityContext(request, env, cors,
    url.searchParams.get("communityId") ?? url.searchParams.get("community_id") ?? url.searchParams.get("id"), { user, member: true });
  if (ctx.error) return ctx.error;
  let channelId = Number(url.searchParams.get("channelId") ?? url.searchParams.get("channel_id"));
  let channel = channelId > 0
    ? await env.DB.prepare("SELECT * FROM community_channels WHERE id=? AND community_id=?").bind(channelId, ctx.community.id).first()
    : await env.DB.prepare("SELECT * FROM community_channels WHERE community_id=? ORDER BY id LIMIT 1").bind(ctx.community.id).first();
  if (!channel) return json({ error: "ChannelNotFound", message: "That channel doesn't exist in this community." }, 404, cors);
  channelId = channel.id;
  const after = Number(url.searchParams.get("after") || 0);
  const base = `SELECT msg.*, u.username AS author, m.role AS author_role FROM community_messages msg
    JOIN users u ON u.id=msg.user_id LEFT JOIN community_members m ON m.community_id=msg.community_id AND m.user_id=msg.user_id
    WHERE msg.channel_id=?`;
  let results;
  if (after > 0) {
    results = (await env.DB.prepare(base + " AND msg.id>? ORDER BY msg.id ASC LIMIT 100").bind(channelId, after).all()).results;
  } else {
    results = (await env.DB.prepare(base + " ORDER BY msg.id DESC LIMIT 100").bind(channelId).all()).results.reverse();
  }
  return json({ messages: results.map(communityMessageShape) }, 200, cors);
}
async function v1CommunitySend(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "community-chat", 20, 60, String(user.id)); if (limited) return limited;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors,
    body && (body.communityId ?? body.community_id ?? body.id), { user, member: true });
  if (ctx.error) return ctx.error;
  // Members can chat; site staff (incl. the owner) can also chat without
  // joining first — previously an admin/owner who hadn't joined got a bare
  // 403 JoinCommunityFirst and sending looked broken.
  if (!ctx.member && !ctx.staff)
    return json({ error: "JoinCommunityFirst", message: "Join this community first, then you can send messages." }, 403, cors);
  if (!isOwner(user)) {
    const bannedHere = await env.DB.prepare("SELECT 1 AS x FROM community_bans WHERE community_id=? AND user_id=?")
      .bind(ctx.community.id, user.id).first();
    if (bannedHere) return json({ error: "BannedFromCommunity", message: "You've been banned from this community." }, 403, cors);
  }
  let channelId = Number(body && (body.channelId ?? body.channel_id));
  let channel = channelId > 0
    ? await env.DB.prepare("SELECT * FROM community_channels WHERE id=? AND community_id=?").bind(channelId, ctx.community.id).first()
    : await env.DB.prepare("SELECT * FROM community_channels WHERE community_id=? ORDER BY id LIMIT 1").bind(ctx.community.id).first();
  if (!channel) return json({ error: "ChannelNotFound", message: "That channel doesn't exist in this community." }, 404, cors);
  channelId = channel.id;
  const text = cleanString(body && (body.body ?? body.text ?? body.message ?? body.content), 500);
  if (!text) return json({ error: "MessageCannotBeEmpty", message: "Type a message first." }, 400, cors);
  const problem = await communityTextProblem(env, text);
  if (problem) return json({ error: "NotAllowed", message: problem }, 400, cors);
  const r = await env.DB.prepare("INSERT INTO community_messages (community_id,channel_id,user_id,body) VALUES (?,?,?,?)")
    .bind(ctx.community.id, channelId, user.id, text).run();
  const row = await env.DB.prepare("SELECT * FROM community_messages WHERE id=?").bind(r.meta.last_row_id).first();
  return json({ ok: true, message: communityMessageShape({ ...row, author: user.username, author_role: ctx.member ? ctx.member.role : "staff" }) }, 201, cors);
}
async function v1CommunityMessageDelete(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request); await ensureCommunityTables(env);
  const msg = await env.DB.prepare("SELECT * FROM community_messages WHERE id=?").bind(Number(body && (body.id ?? body.messageId))).first();
  if (!msg) return json({ error: "MessageNotFound" }, 404, cors);
  const ctx = await communityContext(request, env, cors, msg.community_id, { user });
  if (ctx.error) return ctx.error;
  if (msg.user_id !== user.id && !canModerateCommunity(ctx)) return json({ error: "NotAllowed" }, 403, cors);
  await env.DB.prepare("UPDATE community_messages SET deleted=1, body='' WHERE id=?").bind(msg.id).run();
  return json({ ok: true }, 200, cors);
}
async function communityProjectsList(env, communityId) {
  await ensurePart3Tables(env); await ensureProjectColumns(env);
  const { results } = await env.DB.prepare(`SELECT p.*, u.username AS author,
    (SELECT COUNT(*) FROM likes l WHERE l.project_id=p.id) AS like_count,
    (SELECT COUNT(*) FROM votes v WHERE v.project_id=p.id) AS vote_count,
    (SELECT COUNT(*) FROM favourites f WHERE f.project_id=p.id) AS favourite_count,
    cp.added_by, au.username AS added_by_username, cp.created_at AS shared_at
    FROM community_projects cp JOIN projects p ON p.id=cp.project_id
    JOIN users u ON u.id=p.user_id LEFT JOIN users au ON au.id=cp.added_by
    WHERE cp.community_id=? AND p.is_public=1 AND p.rejected=0
    ORDER BY cp.created_at DESC LIMIT 100`).bind(communityId).all();
  return results.map(r => ({ ...v1ProjectShape(r), addedBy: r.added_by_username || "", addedById: r.added_by, sharedAt: r.shared_at }));
}
async function v1CommunityProjects(request, env, url, cors) {
  const ctx = await communityContext(request, env, cors,
    url.searchParams.get("communityId") ?? url.searchParams.get("id"), {});
  if (ctx.error) return ctx.error;
  return json({ projects: await communityProjectsList(env, ctx.community.id) }, 200, cors);
}
async function v1CommunityProjectAdd(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.communityId ?? body.id), { user, member: true });
  if (ctx.error) return ctx.error;
  const projectId = Number(body && (body.projectID ?? body.projectId ?? body.project));
  await ensureProjectColumns(env);
  const proj = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(projectId).first();
  if (!proj) return json({ error: "ProjectNotFound", message: "That project doesn't exist." }, 404, cors);
  if (proj.is_public !== 1 || proj.rejected)
    return json({ error: "ProjectNotShared", message: "Share your project first (make it public), then add it to a community." }, 400, cors);
  // Members share their own projects; community owner/mods and site staff
  // may add any public project.
  if (proj.user_id !== user.id && !canModerateCommunity(ctx))
    return json({ error: "OnlyYourOwnProjects", message: "You can only share your own projects to a community." }, 403, cors);
  await ensurePart3Tables(env);
  await env.DB.prepare("INSERT OR IGNORE INTO community_projects (community_id,project_id,added_by) VALUES (?,?,?)")
    .bind(ctx.community.id, projectId, user.id).run();
  return json({ ok: true, projects: await communityProjectsList(env, ctx.community.id) }, 200, cors);
}
async function v1CommunityProjectRemove(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.communityId ?? body.id), { user });
  if (ctx.error) return ctx.error;
  const projectId = Number(body && (body.projectID ?? body.projectId ?? body.project));
  await ensurePart3Tables(env);
  const row = await env.DB.prepare("SELECT * FROM community_projects WHERE community_id=? AND project_id=?")
    .bind(ctx.community.id, projectId).first();
  if (!row) return json({ error: "ProjectNotFound", message: "That project isn't in this community." }, 404, cors);
  const proj = await env.DB.prepare("SELECT user_id FROM projects WHERE id=?").bind(projectId).first();
  const isProjectOwner = proj && proj.user_id === user.id;
  if (row.added_by !== user.id && !isProjectOwner && !canModerateCommunity(ctx))
    return json({ error: "NotAllowed", message: "Only the person who shared it, the project owner, or a community mod can remove it." }, 403, cors);
  await env.DB.prepare("DELETE FROM community_projects WHERE community_id=? AND project_id=?")
    .bind(ctx.community.id, projectId).run();
  return json({ ok: true, projects: await communityProjectsList(env, ctx.community.id) }, 200, cors);
}
async function v1ProjectCommunities(request, env, url, cors) {
  const pid = Number(url.searchParams.get("projectId") || url.searchParams.get("projectID") || url.searchParams.get("id"));
  if (!(await visibleProject(request, env, pid))) return json({ error: "ProjectNotFound" }, 404, cors);
  await ensureCommunityTables(env); await ensurePart3Tables(env);
  const me = await currentUser(request, env);
  const staff = me ? await isSiteStaff(env, me) : false;
  const { results } = await env.DB.prepare(`SELECT c.*, u.username AS owner_username,
    (SELECT COUNT(*) FROM community_members m WHERE m.community_id=c.id) AS member_count,
    EXISTS(SELECT 1 FROM community_members mm WHERE mm.community_id=c.id AND mm.user_id=?) AS is_member
    FROM community_projects cp JOIN communities c ON c.id=cp.community_id
    JOIN users u ON u.id=c.owner_id WHERE cp.project_id=? ORDER BY c.name`)
    .bind(me ? me.id : 0, pid).all();
  const communities = results
    .filter(c => c.is_public === 1 || c.is_member || staff)
    .map(c => communityShape(c, { isMember: Boolean(c.is_member) }));
  const { results: studioRows } = await env.DB.prepare(`SELECT s.*, u.username AS owner_username,
    (SELECT COUNT(*) FROM studio_members m WHERE m.studio_id=s.id) AS member_count,
    (SELECT COUNT(*) FROM studio_projects sp WHERE sp.studio_id=s.id) AS project_count
    FROM studio_projects sp JOIN studios s ON s.id=sp.studio_id
    JOIN users u ON u.id=s.owner_id WHERE sp.project_id=? ORDER BY s.title`).bind(pid).all();
  return json({ communities, studios: studioRows.map(studioShape) }, 200, cors);
}
async function v1CommunityReport(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const limited = await rateLimit(request, env, cors, "report", 20, 3600, String(user.id)); if (limited) return limited;
  const body = await readJson(request); await ensureCommunityTables(env); await ensureAccountColumns(env);
  const reason = cleanString(body && (body.reason ?? body.report), 1000);
  if (!reason) return json({ error: "ReasonRequired", message: "Tell the mods what happened." }, 400, cors);
  let type = "community", target = "";
  if (body && body.messageId) {
    const msg = await env.DB.prepare("SELECT * FROM community_messages WHERE id=?").bind(Number(body.messageId)).first();
    if (!msg) return json({ error: "MessageNotFound" }, 404, cors);
    if (msg.user_id === user.id) return json({ error: "CannotReportSelf" }, 400, cors);
    type = "community_message"; target = String(msg.id);
    const author = await env.DB.prepare("SELECT username FROM users WHERE id=?").bind(msg.user_id).first();
    await env.DB.prepare("INSERT INTO reports (type,target_id,reporter_id,reason) VALUES (?,?,?,?)")
      .bind(type, target, user.id, `[community ${msg.community_id}, channel ${msg.channel_id}, author ${author ? author.username : msg.user_id}] ${msg.deleted ? "(deleted) " : ""}${msg.body.slice(0, 300)} — ${reason}`).run();
  } else if (body && body.username) {
    const t = await targetUser(env, cleanString(body.username, 64));
    if (!t) return json({ error: "UserNotFound" }, 404, cors);
    if (t.id === user.id) return json({ error: "CannotReportSelf" }, 400, cors);
    type = "user"; target = t.username;
    await env.DB.prepare("INSERT INTO reports (type,target_id,reporter_id,reason) VALUES (?,?,?,?)")
      .bind(type, target, user.id, `[community ${cleanString(body.communityId, 16)}] ${reason}`).run();
  } else {
    const ctx = await communityContext(request, env, cors, body && (body.communityId ?? body.id), { user });
    if (ctx.error) return ctx.error;
    target = String(ctx.community.id);
    await env.DB.prepare("INSERT INTO reports (type,target_id,reporter_id,reason) VALUES (?,?,?,?)")
      .bind(type, target, user.id, `[${ctx.community.name}] ${reason}`).run();
  }
  return json({ ok: true }, 201, cors);
}
async function v1CommunityMemberAction(request, env, url, cors) {
  const { user, error } = await requireUser(request, env, cors); if (error) return error;
  const body = await readJson(request);
  const ctx = await communityContext(request, env, cors, body && (body.communityId ?? body.id), { user, member: true });
  if (ctx.error) return ctx.error;
  if (!canModerateCommunity(ctx)) return json({ error: "NotAllowed" }, 403, cors);
  const action = url.pathname.split("/").pop(); // kick | ban | unban | role
  const target = await targetUser(env, cleanString(body && body.username, 64));
  if (!target) return json({ error: "UserNotFound" }, 404, cors);
  if (isOwner(target) && !isOwner(user)) return ownerProtected(cors);
  if (target.id === ctx.community.owner_id) return json({ error: "CannotTouchOwner" }, 400, cors);
  if (target.id === user.id) return json({ error: "CannotTouchSelf" }, 400, cors);
  const targetMember = await communityMembership(env, ctx.community.id, target.id);
  const actorIsOwner = ctx.community.owner_id === user.id;
  if (!actorIsOwner && !ctx.staff && targetMember && targetMember.role === "mod")
    return json({ error: "NotAllowed", message: "Mods can't kick, ban or change other mods. Ask the owner." }, 403, cors);
  if (action === "role") {
    if (!actorIsOwner && !ctx.staff) return json({ error: "NotAllowed", message: "Only the owner can change roles." }, 403, cors);
    const role = body && body.role === "mod" ? "mod" : "member";
    if (!targetMember) return json({ error: "NotAMember" }, 400, cors);
    await env.DB.prepare("UPDATE community_members SET role=? WHERE community_id=? AND user_id=?").bind(role, ctx.community.id, target.id).run();
  } else if (action === "kick") {
    await env.DB.prepare("DELETE FROM community_members WHERE community_id=? AND user_id=?").bind(ctx.community.id, target.id).run();
  } else if (action === "ban") {
    await env.DB.prepare("INSERT OR IGNORE INTO community_bans (community_id,user_id,banned_by) VALUES (?,?,?)").bind(ctx.community.id, target.id, user.id).run();
    await env.DB.prepare("DELETE FROM community_members WHERE community_id=? AND user_id=?").bind(ctx.community.id, target.id).run();
  } else if (action === "unban") {
    await env.DB.prepare("DELETE FROM community_bans WHERE community_id=? AND user_id=?").bind(ctx.community.id, target.id).run();
  } else return json({ error: "NotFound" }, 404, cors);
  return json({ ok: true }, 200, cors);
}

// ---------- Cloud variables (Scratch/TurboWarp websocket protocol) ----------
// Editor/player connect to wss://<api>/cloud?project_id=<id>[&token=<session>]
// then speak newline-delimited JSON: {method:"handshake"|"set"|"create"|
// "rename"|"delete", user, project_id, name, value, new_name}. The server
// replies with {method:"set", name, value} lines. One SQLite-backed Durable
// Object per project stores the values and broadcasts updates to every
// connected client, so values persist and sync live.
// Access: public projects are readable by anyone (anonymous included) and
// writable by any signed-in, non-banned user. Private projects are only
// readable/writable by their owner (or an admin). Everyone else gets close
// code 4004, which the editor treats as "disabled, do not reconnect".
const CLOUD_MAX_VARS = 10; // same cap as Scratch
const CLOUD_MAX_NAME = 100;
const CLOUD_MAX_VALUE = 256; // digits, same cap as Scratch
const CLOUD_VALUE_RE = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

async function cloudUser(request, env, url) {
  const token = url.searchParams.get("token");
  if (token) {
    const row = await env.DB.prepare(
      `SELECT u.id, u.username, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > datetime('now')`
    ).bind(await sha256Hex(token)).first();
    if (row) { if (row.id === 1) row.is_admin = 1; return row; }
    return null;
  }
  return currentUser(request, env);
}

function cloudDeny() {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(4004, "Cloud variables are not available for this project");
  return new Response(null, { status: 101, webSocket: pair[0] });
}

async function handleCloud(request, env, url, cors) {
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
    return json({ ok: true, service: "blockaburra-cloud", protocol: "scratch-cloud-websocket",
      usage: "Connect via websocket to /cloud?project_id=<id> and send a handshake message." }, 426, cors);
  }
  if (!env.CLOUD) return json({ error: "Cloud variables are not configured" }, 503, cors);
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (origin && !allowed.includes(origin)) return json({ error: "Origin not allowed" }, 403, cors);
  const projectId = url.searchParams.get("project_id") || "";
  if (!/^\d+$/.test(projectId) || projectId === "0") return cloudDeny();
  const project = await env.DB.prepare("SELECT id, user_id, is_public FROM projects WHERE id = ?")
    .bind(Number(projectId)).first();
  if (!project) return cloudDeny();
  const user = await cloudUser(request, env, url);
  const isOwnerOrAdmin = Boolean(user && (user.id === project.user_id || user.is_admin));
  if (project.is_public !== 1 && !isOwnerOrAdmin) return cloudDeny();
  const canWrite = Boolean(user) && !(await isBanned(env, user.id));
  const stub = env.CLOUD.get(env.CLOUD.idFromName(`project:${project.id}`));
  const forwardUrl = new URL(url);
  forwardUrl.searchParams.delete("token");
  const headers = new Headers(request.headers);
  headers.set("x-bb-project-id", String(project.id));
  headers.set("x-bb-username", user ? user.username : "player");
  headers.set("x-bb-can-write", canWrite ? "1" : "0");
  return stub.fetch(new Request(forwardUrl, { method: "GET", headers }));
}

export class CloudVariables {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async fetch(request) {
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket")
      return new Response("Expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({
      projectId: request.headers.get("x-bb-project-id") || "",
      username: request.headers.get("x-bb-username") || "player",
      canWrite: request.headers.get("x-bb-can-write") === "1",
      bucket: 40, lastRefill: Date.now(),
    });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  validName(name) {
    return typeof name === "string" && name.startsWith("☁") &&
      name.length >= 2 && name.length <= CLOUD_MAX_NAME && !/[\u0000-\u001f\u007f]/.test(name);
  }
  validValue(value) {
    const v = String(value);
    return v.length <= CLOUD_MAX_VALUE && CLOUD_VALUE_RE.test(v) ? v : null;
  }
  takeToken(ws, att) {
    const now = Date.now();
    att.bucket = Math.min(40, att.bucket + ((now - att.lastRefill) / 1000) * 20); // 20 writes/sec sustained
    att.lastRefill = now;
    if (att.bucket < 1) { ws.serializeAttachment(att); return false; }
    att.bucket -= 1;
    ws.serializeAttachment(att);
    return true;
  }
  broadcast(sender, name, value) {
    const line = JSON.stringify({ method: "set", name, value }) + "\n";
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === sender) continue;
      try { ws.send(line); } catch {}
    }
  }
  async sendAll(ws) {
    const vars = await this.ctx.storage.list({ prefix: "var:" });
    let out = "";
    for (const [key, value] of vars) out += JSON.stringify({ method: "set", name: key.slice(4), value }) + "\n";
    if (out) { try { ws.send(out); } catch {} }
  }

  async webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment() || {};
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (String(msg.project_id ?? att.projectId) !== String(att.projectId)) continue;
      if (msg.method === "handshake") { await this.sendAll(ws); continue; }
      if (!att.canWrite) continue; // anonymous visitors are read-only
      if (!this.takeToken(ws, att)) continue; // rate limited: drop, stay connected
      if (msg.method === "set" || msg.method === "create") {
        if (!this.validName(msg.name)) continue;
        const value = this.validValue(msg.value ?? "0");
        if (value === null) continue;
        const key = "var:" + msg.name;
        const existing = await this.ctx.storage.get(key);
        if (existing === undefined) {
          const vars = await this.ctx.storage.list({ prefix: "var:" });
          if (vars.size >= CLOUD_MAX_VARS) continue;
          if (msg.method === "create" || existing === undefined) {
            await this.ctx.storage.put(key, value);
            this.broadcast(ws, msg.name, value);
          }
        } else if (msg.method === "set" && existing !== value) {
          await this.ctx.storage.put(key, value);
          this.broadcast(ws, msg.name, value);
        }
      } else if (msg.method === "rename") {
        if (!this.validName(msg.name) || !this.validName(msg.new_name)) continue;
        const value = await this.ctx.storage.get("var:" + msg.name);
        if (value === undefined) continue;
        await this.ctx.storage.delete("var:" + msg.name);
        await this.ctx.storage.put("var:" + msg.new_name, value);
        this.broadcast(ws, msg.new_name, value);
      } else if (msg.method === "delete") {
        if (!this.validName(msg.name)) continue;
        await this.ctx.storage.delete("var:" + msg.name);
      }
    }
  }
  async webSocketClose(ws) { try { ws.close(); } catch {} }
  async webSocketError(ws) { try { ws.close(); } catch {} }
}
