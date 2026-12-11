/**
 * =====================================================================
 *  KAPS CUP  -  Claude Code -> multi-provider proxy (Cloudflare Worker)   v3.8
 *  Self-healing multi-model / multi-key proxy
 * =====================================================================
 *  Claude Code (Anthropic API format) ko Groq (OpenAI format) me translate karta hai.
 *  v2 ke saare features (agent workflow, tool repair, memory workflow) as-is hain.
 *  v3 me naya: model pool, key rotation, cooldown, health, live status line,
 *  token usage, /health, /proxy/status, /proxy/models.
 *
 *  SECRETS / VARS  (wrangler secret put ... / dashboard > Settings > Variables)
 *    GROQ_API_KEYS     "k1,k2,k3"  (rotation)      | fallback: GROQ_API_KEY
 *    PROXY_TOKEN       (optional) client auth: Claude Code me ANTHROPIC_AUTH_TOKEN = PROXY_TOKEN
 *    ADMIN_TOKEN       (optional) /proxy/* ke liye alag token (na ho to PROXY_TOKEN use hota hai)
 *    models.json       (src/models.json) models ki list + tpm limits: yahin se add/remove karo
 *    MODEL_POOL        optional env override (comma list of refs) - models.json par bhaari
 *    <PROVIDER>_API_KEYS  OPENROUTER_API_KEYS, NVIDIA_API_KEYS, CEREBRAS_API_KEYS, MISTRAL_API_KEYS,
 *                      SAMBANOVA_API_KEYS (comma list). Key na ho to us provider ke models skip.
 *    MEMORY            "1" = server-side Execution Memory chalu (default BAND - CPU bachane ke liye;
 *                      memory PROJECT_MEMORY.md me local disk par rehti hai)
 *    MEMORY_FLUSH_MS   default 20000  (routine updates is gap par memory me likhe jaate hain;
 *                      model switch / task done / error / naya task turant likhe jaate hain)
 *    MEMORY_MAX_KB     default 200 (ek project ki memory ka hard size limit; upar jaane par purani history trim)
 *    MEMORY_TTL_DAYS   default 60 (idle project ki memory itne din baad khud delete)
 *    HANDOFF_TURNS     default 2      (model switch ke baad kitne turns tak brief inject ho)
 *    MEMORY_BRIEF_CHARS default 1800  (handoff brief ka max size)
 *    ALLOW_PAID        "1" = models.json ke paid:true models chalu
 *    BALANCE_PCT       default 100 (models.json me bhi) = best model pehle aur usi par tike rehna; kam karoge to load models me failega
 *    MAX_HOPS          default 5 (ek request me max kitne model/key combos try honge)
 *    TARGET_MODEL      ab ignore hota hai (order models.json se); per-request header X-Target-Model chalta hai
 *    FAST_MODEL        default openai/gpt-oss-20b   (haiku/background calls)
 *    FALLBACK_MODELS   extra fallback models (comma separated, pool ke baad)
 *    MODEL_NO_TOOLS    comma list: jin models ko tool requests me skip karna hai
 *    COOLDOWN_MS       default 600000 (10 min) rate-limit cooldown (long limits)
 *    SHORT_LIMIT_MS    default 20000  retry-after isse chhota ho to sirf utna hi cooldown
 *    TRANSIENT_COOLDOWN_MS default 15000 (502/503/504/timeout ke baad)
 *    REQUEST_TIMEOUT_MS    default 45000 (ek upstream call ka timeout)
 *    MAX_ATTEMPTS      default 5   (ek model/key combo par max attempts)
 *    BACKOFF_BASE_MS   default 400 (exponential backoff + jitter)
 *    MAX_CONCURRENT    default 20  (ek isolate me parallel requests)
 *    STATUS_LINE       "0" = chat me status line band
 *    ALLOWED_TOOLS     default Bash,Read,Write,Edit,Glob,Grep,LS
 *    HISTORY_CHARS     default 10000
 *    TOOL_RESULT_CHARS default 2500
 *    MAX_OUTPUT_TOKENS default 6000
 *    MAX_CONTINUES     default 3
 *    MAX_TOOL_CALLS    default 80
 *    MAX_WAIT_MS       default 25000 (cooldown ke liye max wait)
 *    ENFORCE_MEMORY    "0" = PROJECT_MEMORY.md workflow band
 *    WORKSPACE_DIRS    default project,projects,htdocs,www
 *    DEBUG             "1" = wrangler tail me logs
 *    ADAPTIVE          "0" = observed-reliability ranking band (default ON). models.json "score" sirf prior hai;
 *                      asli success/failure dekh kar rank adjust hota hai (429 ko quality failure nahi gina jaata).
 *                      MODEL_POOL set ho to order fixed rehta hai.
 *    MEM_KV            (optional KV namespace binding) = Execution Memory restart/isolate-recycle ke baad bhi bachi rahe.
 *                      Binding na ho to pehle jaisa: sirf isolate memory.
 *    TIERING           "0" = band. Default ON: halke steps (memory read / ls / memory update) top models par kharch nahi hote
 *                      (6+ tool-capable models ho tabhi) aur unki history aadhi bheji jaati hai. Heavy steps (code likhna/fix) hamesha top model par.
 *    (daily quota)     Groq jaisi "tokens per day (TPD)" limit 429 message se seekhi jaati hai (Limit/Used), har success par ghatayi jaati hai,
 *                      aur rolling refill (limit/86400 per sec) maani jaati hai. Bache hue tokens me fit hone wali requests chalti rehti hain;
 *                      jo fit nahi hoti wo bina bheje agle model par jaati hain. Quota kam (<20%) ho to history thodi chhoti bheji jaati hai.
 *  Per-request override: header  X-Target-Model: <model-ref>
 *                        header  X-Agent-Role: planner|architect|coder|reviewer|tester|debugger|researcher|documenter
 *                        (role sirf un models ko boost karta hai jinke models.json entry me "roles": [...] likha ho)
 * =====================================================================
 */

import MODEL_FILE from "./models.json";

const VERSION = "3.8.0";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};
const MOD_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const EXPLORE_TOOLS = new Set(["Read", "Glob", "Grep", "LS"]);
const PATH_KEYS = ["file_path", "path", "notebook_path"];
const BASH_ERR_RE = /(parse error|syntax error|fatal error|traceback \(most recent|cannot find module|npm err!|command not found|unexpected token)/i;
const INTENT_RE = /\b(let me|i(?:'|’)ll|i will|i am going to|i(?:'|’)m going to|now i|next,? i|let(?:'|’)s|going to|first,? i|ab main|ab hum|chalo)\b/i;
const DONE_RE = /\b(done|completed|finished|ready|all set|created|updated|fixed|implemented|working|successfully|ban gaya|ho gaya|complete)\b/i;
const ACTION_RE = /\b(build|create|make|add|fix|update|change|edit|modify|implement|write|generate|run|start|install|setup|set up|refactor|rename|delete|remove|deploy|debug|improve|optimi[sz]e|convert|migrate|integrate|connect|design|continue|resume|finish|complete|test|bana|banao|banado|kar|karo|kro|kardo|jodo|badlo|badal|theek|thik|sahi|hatao|hata|chalu|chalao|pura|poora|aage|badho|lagao|likho)\b/i;
const QUESTION_RE = /^(what|why|how|when|where|who|which|explain|describe|tell me|is |are |does |do |kya|kyu|kyun|kaise|kaun|kab|kahan|samjhao|batao)\b/i;
const GENERIC_RE = /^(continue|resume|go on|keep going|finish|complete it|done\??|aage badho|pura kro|pura karo|chalu rakho|retry|try again|ok|okay|haan|yes)\b/i;

// ---------------------------------------------------------------------
// tiny helpers
// ---------------------------------------------------------------------
class ProxyError extends Error {
  constructor(status, message, type, retryAfter) {
    super(message);
    this.status = status;
    this.type = type || errType(status);
    this.retryAfter = retryAfter;
  }
}
function errType(s) {
  if (s === 401) return "authentication_error";
  if (s === 403) return "permission_error";
  if (s === 404) return "not_found_error";
  if (s === 429) return "rate_limit_error";
  if (s === 529) return "overloaded_error";
  if (s >= 500) return "api_error";
  return "invalid_request_error";
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (p = "toolu_") => p + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
const safeJson = (s, d = null) => { try { return JSON.parse(s); } catch { return d; } };
const norm = (p) => String(p || "").replace(/\\/g, "/");
const isAbs = (p) => /^(?:[A-Za-z]:)?\//.test(p) || p.startsWith("~");
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stripReminders = (s) => String(s || "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "");
const stripLineNos = (s) => String(s || "").replace(/^\s*\d+[→\t|]\s?/gm, "");
const sigPart = (v) => (typeof v === "string" ? (v.length > 160 ? v.length + ":" + v.slice(0, 64) + "~" + v.slice(-64) : v) : JSON.stringify(v));
function sigOf(name, input) {
  let s = name;
  for (const k in input) s += "|" + k + "=" + sigPart(input[k]);
  return s;
}
// provider error messages me kabhi key ka hissa aa sakta hai - client ko jaane se pehle mask karo
const redact = (s) => String(s ?? "").replace(/\b(gsk_|sk-or-v1-|sk-ant-|sk-|nvapi-|csk-|xai-)[A-Za-z0-9_\-]{8,}/g, "$1***");
// constant-time compare (length bhi leak nahi hoti)
function safeEq(a, b) {
  a = String(a ?? ""); b = String(b ?? "");
  let d = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const ROLES = new Set(["planner", "architect", "coder", "reviewer", "tester", "debugger", "researcher", "documenter"]);
const log = (C, ...a) => { if (C.debug) console.log("[proxy]", ...a); };

function clip(s, max) {
  s = String(s ?? "");
  if (s.length <= max) return s;
  const h = Math.floor(max * 0.65);
  return s.slice(0, h) + `\n...[${s.length - max} chars omitted]...\n` + s.slice(-(max - h));
}

function extractText(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c?.type === "image") return "[image]";
        if (typeof c?.text === "string") return c.text;
        if (typeof c?.content === "string") return c.content;
        if (Array.isArray(c?.content)) return extractText(c.content);
        return "";
      })
      .join("\n");
  }
  return "";
}

function pureUserPrompt(content, max = 4000) {
  if (!content) return "";
  const txt =
    typeof content === "string"
      ? content
      : Array.isArray(content)
      ? content.filter((c) => c.type === "text" && c.text).map((c) => c.text).join(" ")
      : "";
  return stripReminders(txt).trim().slice(0, max);
}


function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, "x-proxy-version": VERSION, ...extra },
  });
}
function anthropicError(message, status = 400, type, extra = {}) {
  return json({ type: "error", error: { type: type || errType(status), message: redact(message) } }, status, extra);
}
function errorFrom(e) {
  if (e instanceof ProxyError) {
    const extra = e.retryAfter ? { "retry-after": String(Math.ceil(e.retryAfter / 1000)) } : {};
    return anthropicError(e.message, e.status, e.type, extra);
  }
  return anthropicError(`Proxy Error: ${e?.message || e}`, 500, "api_error");
}

// ---------------------------------------------------------------------
// Worker entry
// ---------------------------------------------------------------------
// ---------------------------------------------------------------------
// Health / routing manager  (sirf isolate memory - koi KV nahi)
// ---------------------------------------------------------------------
const ST = {
  combos: new Map(),    // "model|keyId" -> stats
  badKeys: new Map(),   // keyId -> until   (401/403)
  badModels: new Map(), // model -> until   (not found / decommissioned)
  tpm: new Map(),       // model -> tokens/min limit (429 se seekha)
  g: { total: 0, ok: 0, fail: 0, fallbacks: 0, lastSwitch: null, activeModel: null, ms: 0, inTok: 0, outTok: 0, started: Date.now() },
  inflight: 0,
};
const MAX_COMBOS = 200;
const DEFAULT_POOL = "openai/gpt-oss-120b,qwen/qwen3.8-27b,llama-3.3-70b-versatile,openai/gpt-oss-20b";

const maskKey = (k, i) => `k${i + 1}…${String(k).slice(-4)}`;
const numOrNull = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(+v) ? +v : null);
const iso = (t) => (t ? new Date(t).toISOString() : null);

function getKeysBy(env, clientKey, C) {
  const out = {};
  for (const [p, def] of Object.entries(C.providers)) {
    const ks = (def.keys || []).flatMap((n) => String(env[n] || "").split(",")).map((s) => s.trim()).filter(Boolean);
    const uniq = [...new Set(ks)];
    if (p === "groq" && !uniq.length && !env.PROXY_TOKEN && clientKey) uniq.push(clientKey);
    if (uniq.length) out[p] = uniq;
  }
  return out;
}
const kidsOf = (keysBy) => Object.fromEntries(Object.entries(keysBy).map(([p, ks]) => [p, ks.map((k, i) => `${p}#${maskKey(k, i)}`)]));
const mm = (C, ref) => C.modelMeta.get(ref) || { provider: "groq", id: ref, ref };
const countKeys = (keysBy) => Object.values(keysBy).reduce((n, k) => n + k.length, 0);

// sirf wahi models jinke provider ki API key maujood hai (models.json par seedha bharosa, live /models fetch nahi)
function usableRefs(C, keysBy) {
  return C.modelPool.filter((ref) => keysBy[mm(C, ref).provider]?.length);
}

function combo(model, kid) {
  const id = model + "|" + kid;
  let c = ST.combos.get(id);
  if (!c) {
    if (ST.combos.size >= MAX_COMBOS) ST.combos.delete(ST.combos.keys().next().value);
    c = { id, model, key: kid, total: 0, ok: 0, fail: 0, rl: 0, avgMs: 0, lastOk: null, until: 0, reason: "", lastError: "", remTok: null, remReq: null, remAt: 0, dayLimit: null, dayRem: null, dayAt: 0, fails: 0, lastUsed: 0, busy: 0 };
    ST.combos.set(id, c);
  }
  return c;
}
function comboState(c, now = Date.now()) {
  if (c.until > now) return c.reason === "rl" ? "RATE_LIMITED" : "UNAVAILABLE";
  if (c.busy > 0) return "BUSY";
  if (c.fails > 0) return "RECOVERING";
  return "AVAILABLE";
}
function coolDown(c, ms, reason, err) {
  c.until = Date.now() + ms; c.reason = reason; c.lastError = String(err || "").slice(0, 200);
}
function noteOk(c, ms) {
  c.ok++; c.fails = 0; c.until = 0; c.reason = "";
  c.avgMs = c.avgMs ? Math.round(c.avgMs * 0.8 + ms * 0.2) : ms;
  c.lastOk = iso(Date.now());
  ST.g.ok++; ST.g.ms += ms;
}
function noteFail(c, kind, msg) {
  c.fail++; c.fails++; c.lastError = String(msg || "").slice(0, 200);
  if (kind === "rl") c.rl++;
  ST.g.fail++;
}
function sweep() {
  const now = Date.now();
  for (const [k, u] of ST.badKeys) if (u < now) ST.badKeys.delete(k);
  for (const [k, u] of ST.badModels) if (u < now) ST.badModels.delete(k);
  for (const [id, c] of ST.combos) if (c.until < now && c.lastUsed < now - 6 * 3600000 && !c.busy) ST.combos.delete(id);
}
const backoff = (C, n) => Math.min(C.backoffMaxMs, C.backoffBaseMs * 2 ** n) * (0.5 + Math.random() * 0.5);

// available (model,key) combos. Tier A = jinka usage < balance% (best-first), Tier B = baaki (kam used pehle).
// Is tarah best model pehle 50% tak bharta hai, phir agla model, sab 50% ke baad hi 100% tak jaate hain.
function pickCombos({ models, kidsBy, C, needTools, skip }) {
  const now = Date.now();
  const A = [], Bt = [];
  for (const model of models) {
    const prov = mm(C, model).provider;
    const kids = kidsBy[prov] || [];
    if (!kids.length) continue;
    if (ST.badModels.get(model) > now) continue;
    if (needTools && C.noToolModels.has(model)) continue;
    if (skip.has("m:" + model)) continue;
    const tpm = tpmOf(model, C);
    const list = [];
    kids.forEach((kid, ki) => {
      if (ST.badKeys.get(kid) > now) return;
      const c = combo(model, kid);
      if (c.until > now || skip.has(c.id)) return;
      const fresh = now - c.remAt < 20000;
      const low = fresh && ((c.remTok !== null && c.remTok < 300) || (c.remReq !== null && c.remReq <= 0));
      const rem = tpm ? remainingTok(model, c, C) : null;
      const frac = tpm && rem !== null ? Math.max(0, 1 - rem / tpm) : 0;
      list.push({ model, prov, ki, c, low, frac });
    });
    list.sort((a, b) => (a.low - b.low) || (a.c.fails - b.c.fails) || (a.frac - b.frac) || (a.c.lastUsed - b.c.lastUsed));
    for (const x of list) (x.frac < C.balance ? A : Bt).push(x);
  }
  Bt.sort((x, y) => x.frac - y.frac);
  return [...A, ...Bt];
}

function modelState(model, kids) {
  const now = Date.now();
  if (ST.badModels.get(model) > now) return "UNAVAILABLE";
  const usable = kids.filter((k) => !(ST.badKeys.get(k) > now));
  if (!usable.length) return "UNAVAILABLE";
  const states = usable.map((k) => comboState(combo(model, k), now));
  if (states.includes("AVAILABLE")) return "AVAILABLE";
  if (states.includes("RECOVERING")) return "RECOVERING";
  if (states.includes("BUSY")) return "BUSY";
  return states.includes("RATE_LIMITED") ? "RATE_LIMITED" : "UNAVAILABLE";
}

// ---------------------------------------------------------------------
// Adaptive ranking: models.json "score" = prior (haath se likha andaza). Asli observations se adjust hota hai.
// 429 = capacity ka masla, quality ka nahi -> reliability me nahi ginte. Kam samples (<5) par prior hi chalta hai.
// ---------------------------------------------------------------------
const MIN_SAMPLES = 5;
function observed(model) {
  let ok = 0, hard = 0, ms = 0, n = 0;
  for (const c of ST.combos.values()) {
    if (c.model !== model) continue;
    ok += c.ok; hard += Math.max(0, c.fail - c.rl);
    if (c.avgMs) { ms += c.avgMs; n++; }
  }
  const total = ok + hard;
  return { ok, hard, total, rate: total ? ok / total : null, avg_ms: n ? Math.round(ms / n) : null };
}
function effScore(model, C, role) {
  const meta = mm(C, model);
  let s = meta.score ?? 50;
  const o = observed(model);
  if (C.adaptive && o.total >= MIN_SAMPLES) s += Math.max(-30, Math.min(5, (o.rate - 0.9) * 40));
  if (role && Array.isArray(meta.roles) && meta.roles.includes(role)) s += 8;
  return s;
}
function rankModels(refs, C, role) {
  if (C.fixedOrder || (!C.adaptive && !role)) return refs;
  const sc = new Map(refs.map((r) => [r, effScore(r, C, role)]));
  return refs.map((r, i) => ({ r, i })).sort((a, b) => sc.get(b.r) - sc.get(a.r) || a.i - b.i).map((x) => x.r);
}

const tpmOf = (model, C) => ST.tpm.get(model) ?? C.modelMeta.get(model)?.tpm ?? C.providers[mm(C, model).provider]?.tpm ?? null;
// is combo me abhi ek minute ke kitne tokens bache hain (header/429 se seekha + refill ka andaza)
function minuteRemaining(model, c, C) {
  const tpm = tpmOf(model, C);
  if (c.remTok !== null && c.remAt) {
    const age = (Date.now() - c.remAt) / 1000;
    if (!tpm) return age < 20 ? c.remTok : null;
    return Math.min(tpm, c.remTok + (tpm / 60) * age);
  }
  return tpm;
}
// DAILY (TPD) budget: 429 message ("Limit X, Used Y") se seekha, har success par ghatta hai, rolling refill = limit/86400 per sec.
// Seekhne se pehle null (unknown) - kuch invent nahi karte.
function dayRemaining(c) {
  if (c.dayLimit === null || c.dayRem === null) return null;
  const age = (Date.now() - c.dayAt) / 1000;
  return Math.min(c.dayLimit, c.dayRem + (c.dayLimit / 86400) * age);
}
function dayUse(c, tokens) {
  const r = dayRemaining(c);
  if (r === null || !tokens) return;
  c.dayRem = Math.max(0, r - tokens); c.dayAt = Date.now();
}
// quota 20% se kam bacha ho to history thodi chhoti bhejo (kaam rukta nahi, bas har step sasta ho jaata hai)
const stretchOf = (c) => { const r = dayRemaining(c); return r !== null && c.dayLimit && r < c.dayLimit * 0.2 ? 0.6 : 1; };
function remainingTok(model, c, C) {
  const m = minuteRemaining(model, c, C), d = dayRemaining(c);
  return d === null ? m : m === null ? d : Math.min(m, d);
}

const fmtK = (n) => {
  n = Math.max(0, Math.round(n));
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(n);
};
function statusLine(meta, usage) {
  const parts = [meta.model];
  if (meta.remTok !== null || meta.remReq !== null) {
    parts.push(`Rem: ${meta.remTok !== null ? fmtK(meta.remTok) : "?"} tok, ${meta.remReq !== null ? meta.remReq : "?"} req`);
  }
  if (usage && (usage.input || usage.output)) parts.push(`Used: ${fmtK(usage.input || 0)} in, ${fmtK(usage.output || 0)} out`);
  if (meta.trace && meta.trace.length) parts.push(`skipped: ${meta.trace.slice(0, 4).join(", ")}`);
  if (meta.fallbackFrom) parts.push(`↩ fallback from ${meta.fallbackFrom}`);
  return `⚡ [${parts.join(" | ")}]`;
}
// status line sirf text ke aage jaati hai - tool blocks / JSON ko kabhi nahi chhoota
function applyStatus(r, C) {
  if (!C.statusLine || !r || !r.meta) return r;
  const text = r.text || "";
  if (text.startsWith("⚡ [")) return r;
  const line = statusLine(r.meta, r.usage);
  if (text) return { ...r, text: line + "\n\n" + text };
  if (!r.calls.length) return { ...r, text: line + "\n\nDone." };
  if (r.meta.fallbackFrom || r.meta.trace?.length) return { ...r, text: line };  // tool-only reply: sirf fallback event dikhao
  return r;
}
const stripStatus = (s) => String(s || "").replace(/^\s*⚡ \[[^\n]*\]\s*/, "");
function metaHeaders(meta, status) {
  const h = { "X-Proxy-Status": status || "ok" };
  if (meta?.model) h["X-Active-Model"] = meta.model;
  if (meta?.trace?.length) h["X-Switch-Trace"] = meta.trace.join(" -> ");
  if (meta && (meta.remTok !== null || meta.remReq !== null)) {
    h["X-Remaining-Info"] = `${meta.remTok !== null ? fmtK(meta.remTok) : "?"} tok, ${meta.remReq !== null ? meta.remReq : "?"} req`;
  }
  return h;
}

function adminAuth(request, env, url) {
  const want = env.ADMIN_TOKEN || env.PROXY_TOKEN;
  if (!want) return 403;
  const given =
    request.headers.get("x-api-key") ||
    (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") ||
    url.searchParams.get("token") || "";
  return safeEq(given, want) ? 200 : 401;
}

function statusReport(C, keysBy) {
  const now = Date.now();
  const kidsBy = kidsOf(keysBy);
  const pool = usableRefs(C, keysBy);
  const rows = pool.map((m) => {
    const kids = kidsBy[mm(C, m).provider];
    const cs = kids.map((k) => combo(m, k));
    const until = Math.max(0, ...cs.map((c) => c.until));
    const st = modelState(m, kids);
    const tpm = tpmOf(m, C);
    const rem = tpm ? Math.round(Math.min(...cs.map((c) => remainingTok(m, c, C) ?? tpm))) : null;
    return { model: m, state: st, used_pct: tpm && rem !== null ? Math.round((1 - rem / tpm) * 100) : null, cooldown_remaining_s: until > now && st !== "AVAILABLE" ? Math.ceil((until - now) / 1000) : 0 };
  });
  const avail = rows.filter((r) => r.state === "AVAILABLE" || r.state === "BUSY" || r.state === "RECOVERING").map((r) => r.model);
  const total = countKeys(keysBy);
  return {
    version: VERSION,
    note: "Counters ek Worker isolate ke hain (restart/naye isolate par reset).",
    uptime_s: Math.round((now - ST.g.started) / 1000),
    active_model: ST.g.activeModel,
    models_in_file: C.modelPool.length,
    usable_models: pool.length,
    available_models: avail,
    cooldown_models: rows.filter((r) => !avail.includes(r.model)),
    balance_pct: Math.round(C.balance * 100),
    adaptive: C.adaptive && !C.fixedOrder,
    memory: { enabled: C.memory, persistence: MEM_PERSIST },
    providers: Object.fromEntries(Object.entries(keysBy).map(([p, ks]) => [p, { keys: ks.length, models: pool.filter((m) => mm(C, m).provider === p).length }])),
    api_keys: { total, available: Object.values(kidsBy).flat().filter((k) => !(ST.badKeys.get(k) > now)).length },
    requests: { total: ST.g.total, successful: ST.g.ok, failed: ST.g.fail, inflight: ST.inflight },
    fallback_count: ST.g.fallbacks,
    last_model_switch: ST.g.lastSwitch,
    avg_response_ms: ST.g.ok ? Math.round(ST.g.ms / ST.g.ok) : 0,
    tokens_used: { input: ST.g.inTok, output: ST.g.outTok, total: ST.g.inTok + ST.g.outTok },
  };
}
function modelsReport(C, keysBy, all) {
  const now = Date.now();
  const kidsBy = kidsOf(keysBy);
  const pool = usableRefs(C, keysBy);
  const refs = all ? C.modelPool : rankModels(pool, C);
  return {
    in_file: C.modelPool.length, usable: pool.length,
    models: refs.map((m, i) => {
      const meta = mm(C, m);
      const kids = kidsBy[meta.provider] || [];
      return {
        priority: i + 1, model: m, provider: meta.provider, score: meta.score ?? null, effective_score: Math.round(effScore(m, C) * 10) / 10, observed: observed(m), roles: meta.roles || null,
        usable: pool.includes(m), tools_enabled: !C.noToolModels.has(m),
        state: kids.length ? modelState(m, kids) : "NO_KEY",
        keys: kids.map((k) => {
          const c = combo(m, k);
          return {
            key: k, state: ST.badKeys.get(k) > now ? "UNAVAILABLE" : comboState(c, now),
            total: c.total, ok: c.ok, failed: c.fail, rate_limited: c.rl, avg_ms: c.avgMs,
            last_ok: c.lastOk, cooldown_until: c.until > now ? iso(c.until) : null,
            remaining_tokens: c.remTok, remaining_requests: c.remReq, day_limit: c.dayLimit, day_remaining: dayRemaining(c) === null ? null : Math.round(dayRemaining(c)), last_error: c.lastError || null,
          };
        }),
      };
    }),
  };
}

// ---------------------------------------------------------------------
// Worker entry
// ---------------------------------------------------------------------
export default {
  async fetch(request, env, ctx) {
    const C = cfg(env);
    MEM_PERSIST = env.MEM_KV ? "kv" : "isolate-memory";
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    // ---- diagnostics ----
    if (path === "/health") {
      const kb = getKeysBy(env, "", C);
      return json({ status: "ok", service: "kaps-cup", version: VERSION, adaptive: C.adaptive && !C.fixedOrder, models: C.modelPool.length, providers: Object.keys(kb), api_keys: countKeys(kb), time: new Date().toISOString() });
    }
    if (path.startsWith("/proxy/memory")) {
      const a = adminAuth(request, env, url);
      if (a === 403) return anthropicError("Admin endpoints disabled: set ADMIN_TOKEN or PROXY_TOKEN.", 403);
      if (a !== 200) return anthropicError("Invalid admin token.", 401);
      return memAdmin(request, env, C, url, path);
    }
    if (path === "/proxy/status" || path === "/proxy/models") {
      const a = adminAuth(request, env, url);
      if (a === 403) return anthropicError("Admin endpoints disabled: set ADMIN_TOKEN or PROXY_TOKEN.", 403);
      if (a !== 200) return anthropicError("Invalid admin token.", 401);
      const kb = getKeysBy(env, "", C);
      return json(path === "/proxy/status" ? statusReport(C, kb) : modelsReport(C, kb, url.searchParams.get("all") === "1"));
    }

    // /v1/models and /v1/models/:id  (Claude Code model validation)
    if (path.includes("/v1/models")) return handleModels(path);

    // token counter (no Groq tokens used)
    if (path.includes("/count_tokens")) {
      let t = "";
      try { t = await request.text(); } catch {}
      return json({ input_tokens: Math.ceil(t.length / 3.6) });
    }

    if (request.method !== "POST") {
      return json({ status: "ok", service: "kaps-cup / claude-code-groq-proxy", version: VERSION });
    }

    const clientKey =
      request.headers.get("x-api-key") ||
      (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");

    if (env.PROXY_TOKEN && !safeEq(clientKey, env.PROXY_TOKEN)) {
      return anthropicError("Invalid proxy token.", 401);
    }

    const keys = getKeysBy(env, clientKey, C);
    if (!countKeys(keys)) return anthropicError("No provider API key found (GROQ_API_KEYS / OPENROUTER_API_KEYS / ... missing in Worker secrets).", 401);

    let body, inTok = 1;
    try { const raw = await request.text(); inTok = Math.ceil(raw.length / 3.6); body = JSON.parse(raw); } catch { return anthropicError("Invalid JSON body.", 400); }
    if (!body || typeof body !== "object" || !Array.isArray(body.messages)) {
      return anthropicError("Invalid request: 'messages' array is required.", 400);
    }

    if (ST.inflight >= C.maxConcurrent) {
      return anthropicError("Proxy is busy, retry shortly.", 429, "rate_limit_error", { "retry-after": "2", "X-Proxy-Status": "busy" });
    }

    sweep();

    const requestedModel = body.model || "claude-3-5-sonnet-20241022";
    const targetOverride = request.headers.get("X-Target-Model") || "";
    const roleHdr = (request.headers.get("X-Agent-Role") || "").trim().toLowerCase();
    const role = ROLES.has(roleHdr) ? roleHdr : "";
    const ac = new AbortController();
    // Execution Memory: sirf tool/agent requests ke liye (plain chat, title, summary me nahi)
    const mem = C.memory && Array.isArray(body.tools) && body.tools.length ? await memBegin({ env, C, body }).catch(() => null) : null;
    const job = async () => {
      ST.inflight++;
      try {
        const r = await runProxy({ body, env, C, keys, requestedModel, targetOverride, role, signal: ac.signal, mem });
        if (r.usage) { ST.g.inTok += r.usage.input || 0; ST.g.outTok += r.usage.output || 0; }
        if (mem) { try { memAfter(mem, r); } catch {} }
        return applyStatus(r, C);
      } catch (e) {
        if (mem) { try { memFail(mem, e); } catch {} }
        throw e;
      } finally {
        ST.inflight--;
        if (mem && ctx?.waitUntil) ctx.waitUntil(memSave(mem));
      }
    };

    if (body.stream) {
      const hdr = { "X-Proxy-Status": "streaming", "X-Active-Model": ST.g.activeModel || C.mainModel };
      return streamResponse(job, requestedModel, ctx, inTok, ac, hdr);
    }

    try {
      const r = await job();
      const h = metaHeaders(r.meta, r.meta?.fallbackFrom ? "fallback" : "ok");
      if (r.usage) { h["X-Tokens-Input"] = String(r.usage.input || 0); h["X-Tokens-Output"] = String(r.usage.output || 0); }
      return json(buildMessage(r, requestedModel), 200, h);
    } catch (e) {
      const res = errorFrom(e);
      res.headers.set("X-Proxy-Status", "error");
      return res;
    }
  },
};

const CFG_CACHE = new WeakMap();
function cfg(env) {
  if (env && typeof env === "object") {
    let c = CFG_CACHE.get(env);
    if (!c) { c = buildCfg(env); CFG_CACHE.set(env, c); }
    return c;
  }
  return buildCfg(env || {});
}
function buildCfg(env) {
  const num = (v, d) => (v !== undefined && v !== null && v !== "" && Number.isFinite(+v) ? +v : d);
  const list = (v, d) => String(v ?? d).split(",").map((s) => s.trim()).filter(Boolean);
  const providers = MODEL_FILE?.providers && Object.keys(MODEL_FILE.providers).length
    ? MODEL_FILE.providers
    : { groq: { url: GROQ_URL, models_url: "https://api.groq.com/openai/v1/models", keys: ["GROQ_API_KEYS", "GROQ_API_KEY"] } };
  const all = (Array.isArray(MODEL_FILE?.models) ? MODEL_FILE.models : [])
    .filter((m) => m && m.id && providers[m.provider || "groq"])
    .map((m, i) => {
      const provider = m.provider || "groq";
      return { ...m, provider, order: i, ref: provider === "groq" ? m.id : `${provider}:${m.id}` };
    });
  const allowPaid = env.ALLOW_PAID === "1";
  const on = all.filter((m) => m.enabled !== false || (allowPaid && m.paid));
  const sorted = [...on].sort((a, b) => (b.score || 0) - (a.score || 0) || a.order - b.order);
  const base = env.MODEL_POOL ? list(env.MODEL_POOL, "") : sorted.length ? sorted.map((m) => m.ref) : list(undefined, DEFAULT_POOL);
  const pool = [...new Set(base)];
  const meta = new Map(all.map((m) => [m.ref, m]));
  const noTools = new Set([...list(env.MODEL_NO_TOOLS, ""), ...all.filter((m) => m.tools === false).map((m) => m.ref)]);
  return {
    providers,
    modelPool: pool,
    modelMeta: meta,
    mainModel: pool[0],
    balance: Math.min(1, Math.max(0.05, num(env.BALANCE_PCT, MODEL_FILE?.balance_pct ?? 100) / 100)),
    maxHops: num(env.MAX_HOPS, 5),
    memory: env.MEMORY === "1",
    memFlushMs: num(env.MEMORY_FLUSH_MS, 20000),
    memCacheMs: num(env.MEMORY_CACHE_MS, 30000),
    handoffTurns: num(env.HANDOFF_TURNS, 2),
    memBriefChars: num(env.MEMORY_BRIEF_CHARS, 1800),
    memMaxKb: num(env.MEMORY_MAX_KB, 200),
    memTtlDays: num(env.MEMORY_TTL_DAYS, 60),
    fastModel: env.FAST_MODEL || "openai/gpt-oss-20b",
    fallbackModels: list(env.FALLBACK_MODELS, ""),
    noToolModels: noTools,
    allowedTools: new Set(list(env.ALLOWED_TOOLS, "Bash,Read,Write,Edit,Glob,Grep,LS")),
    workspaceDirs: list(env.WORKSPACE_DIRS, "project,projects,htdocs,www"),
    maxOut: num(env.MAX_OUTPUT_TOKENS, 6000),
    historyChars: num(env.HISTORY_CHARS, 10000),
    toolResultChars: num(env.TOOL_RESULT_CHARS, 2500),
    blueprintChars: num(env.BLUEPRINT_CHARS, 2500),
    claudeMdChars: num(env.CLAUDE_MD_CHARS, 1200),
    maxContinues: num(env.MAX_CONTINUES, 3),
    maxToolCalls: num(env.MAX_TOOL_CALLS, 80),
    maxWaitMs: num(env.MAX_WAIT_MS, 25000),
    temperature: num(env.TEMPERATURE, 0.1),
    cooldownMs: num(env.COOLDOWN_MS, 600000),
    shortLimitMs: num(env.SHORT_LIMIT_MS, 20000),
    transientCooldownMs: num(env.TRANSIENT_COOLDOWN_MS, 15000),
    timeoutMs: num(env.REQUEST_TIMEOUT_MS, 45000),
    maxAttempts: num(env.MAX_ATTEMPTS, 5),
    backoffBaseMs: num(env.BACKOFF_BASE_MS, 400),
    backoffMaxMs: num(env.BACKOFF_MAX_MS, 4000),
    maxConcurrent: num(env.MAX_CONCURRENT, 20),
    statusLine: env.STATUS_LINE !== "0",
    enforceMemory: env.ENFORCE_MEMORY !== "0",
    debug: env.DEBUG === "1",
    adaptive: env.ADAPTIVE !== "0",
    tiering: env.TIERING !== "0",
    fixedOrder: !!env.MODEL_POOL,
  };
}


// =====================================================================
//  EXECUTION MEMORY + INTELLIGENT MODEL HANDOFF
//  Model badal sakta hai, kaam wahin se aage badhta hai jahan pichla model chhod gaya.
//  - Evidence-based: sab kuch Claude Code ke asli tool_use / tool_result traffic se aata hai
//    (model ke "ho gaya" dawe se nahi). attempted -> completed -> verified alag track hote hain.
//  - 7 logical JSON files ek hi document me. Export se alag files.
//  - Storage: sirf isolate memory (persist nahi hota, koi KV nahi). Default band: MEMORY=1 se chalu.
//  - Model injection sirf system message me (user ko kabhi nahi dikhta), sirf zaroorat par.
// =====================================================================
const MEM_SCHEMA = 1;
const MEM_PREFIX = "kaps:mem:";
const MEM_FILES = ["PROJECT_INDEX", "PROJECT_STATE", "EXECUTION_LOG", "TASK_REGISTRY", "DECISIONS", "MODEL_HANDOFF", "MEMORY_VERSION"];
const MEMC = new Map();     // pk -> { doc, at, dirty, lastFlush, prevStr }
const MEM_LOCAL = new Map(); // pk -> doc
let MEM_PERSIST = "isolate-memory";
const MEM_STOP = new Set("the and for with this that from into your you are was were have has had not but can could should would please make add create update change use using need want just also then now new file files code project yes kar karo karna hai hain ko ka ki ke mein par aur ye wo isko usko abhi bhi nahi haan jo se me".split(" "));
const FOLLOW_RE = /^\s*(ok(ay)?|yes|yep|haan|ha|han|continue|next|aage|proceed|go on|go ahead|thik hai|theek hai|done\??|retry|try again|phir se|fir se|aur|and|also|sahi hai|resume)\b/i;
const BUGFIX_RE = /\b(bug|error|fix|broken|not working|doesn'?t work|fail(ed|s|ing)?|crash|issue|wrong|galat|kaam nahi|nahi chal|problem)\b/i;
const INSTR_RE = /\b(must|never|don'?t|do not|always|only|should not|shouldn'?t|make sure|ensure|without|mat\b|nahi karna|hamesha|zaroor|sirf|bina|chahiye)\b/i;
const WEAK_FEATURES = new Set(["index", "main", "app", "readme", "package", "config", "style", "styles", "script", "scripts", "test", "tests", "utils", "helper", "helpers", "common", "misc"]);
const GENERIC_DIRS = new Set(["src", "app", "lib", "public", "resources", "views", "assets", "tests", "test", "dist", "build", "js", "css", "includes", "controllers", "models", "routes", "pages", "components", "utils", "helpers", "config", "server", "client", "backend", "frontend", "project", "projects", "htdocs", "www"]);

const fnv = (s) => { let h = 0x811c9dc5; s = String(s); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, "0"); };
const toks = (s) => [...new Set(String(s || "").toLowerCase().replace(/[^a-z0-9_\-\/\.\u0900-\u097f ]+/g, " ").split(/[\s\/\._\-]+/).filter((w) => w.length >= 3 && !MEM_STOP.has(w)))];
const jacc = (a, b) => { if (!a.length || !b.length) return 0; const B = new Set(b); let i = 0; for (const x of a) if (B.has(x)) i++; return i / (a.length + b.length - i); };
const overlap = (q, k) => { if (!q.length || !k.length) return 0; const K = new Set(k); let i = 0; for (const x of q) if (K.has(x)) i++; return i / Math.sqrt(q.length * k.length); };
const capList = (arr, n) => (arr.length > n ? arr.slice(arr.length - n) : arr);
const pushUniq = (arr, v, n) => { if (!arr.includes(v)) arr.push(v); if (arr.length > n) arr.splice(0, arr.length - n); };
const slug = (s) => String(s || "project").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "project";

// ---------------- document model ----------------
function newDoc(pk, name, cwd) {
  const ts = iso(Date.now());
  const f = (extra = {}) => ({ version: 1, updated: ts, ...extra });
  return {
    schema: MEM_SCHEMA, rev: 0, project: { key: pk, name, cwd, created: ts },
    seq: { task: 0, exec: 0, decision: 0 },
    cursor: { sid: null, seen: [], files: [] }, callModels: {},
    f: {
      PROJECT_INDEX: f({ latest_rev: 0, memory_files: {}, features: {}, tasks: {} }),
      PROJECT_STATE: f({ status: "idle", active_area: null, current_task: null, completed_milestones: [], pending_milestones: [], blockers: [], architecture: {}, constraints: [] }),
      EXECUTION_LOG: f({ entries: [] }),
      TASK_REGISTRY: f({ tasks: {} }),
      DECISIONS: f({ items: [] }),
      MODEL_HANDOFF: f({ last_model: null, previous_model: null, next_model: null, previous_execution_id: null, task_id: null, completed: [], verified: [], pending: [], next_action: null, relevant_files: [], relevant_functions: [], constraints: [], known_errors: [], memory_refs: [], reason: null, switched_at: null, pending_injection: null, pending_calls: [] }),
      MEMORY_VERSION: f({ schema: MEM_SCHEMA, checksums: {} }),
    },
    archives: [],
  };
}
// version validation + missing parts repair (migration hook)
function validateDoc(d, pk, name, cwd) {
  if (!d || typeof d !== "object" || !d.f) return null;
  const base = newDoc(pk, name, cwd);
  for (const k of Object.keys(base)) if (d[k] === undefined) d[k] = base[k];
  for (const k of MEM_FILES) if (!d.f[k]) d.f[k] = base.f[k];
  for (const [k, v] of Object.entries(base.f.MODEL_HANDOFF)) if (d.f.MODEL_HANDOFF[k] === undefined) d.f.MODEL_HANDOFF[k] = v;
  d.schema = Math.max(d.schema || 1, MEM_SCHEMA);
  return d;
}
function pack(doc, prevStr) {
  const d = JSON.stringify(doc);
  return { raw: JSON.stringify({ sum: fnv(d), d, p: prevStr && prevStr.length < 100000 ? prevStr : "" }), d };
}
// corruption detection: checksum mismatch -> pichla good version
function unpack(raw) {
  if (!raw) return { doc: null };
  const env = safeJson(raw, null);
  if (!env || typeof env.d !== "string") return { doc: null };
  if (fnv(env.d) === env.sum) { const doc = safeJson(env.d, null); if (doc) return { doc, prevStr: env.d }; }
  if (env.p) { const doc = safeJson(env.p, null); if (doc) return { doc, prevStr: env.p, recovered: true }; }
  return { doc: null };
}

async function memLoad(env, C, proj) {
  const hit = MEMC.get(proj.pk);
  if (hit && (hit.dirty || Date.now() - hit.at < C.memCacheMs)) return hit;
  let prevStr = "", recovered = false, stored = null;
  if (!MEM_LOCAL.has(proj.pk) && env?.MEM_KV) {
    try { const un = unpack(await env.MEM_KV.get(MEM_PREFIX + proj.pk)); stored = un.doc; prevStr = un.prevStr || ""; recovered = !!un.recovered; } catch {}
  }
  const doc = validateDoc(MEM_LOCAL.get(proj.pk) || stored || null, proj.pk, proj.name, proj.cwd);
  const ent = { doc: doc || newDoc(proj.pk, proj.name, proj.cwd), at: Date.now(), dirty: !doc, lastFlush: doc ? Date.now() : 0, prevStr, recovered };
  if (MEMC.size >= 20) for (const [k, v] of MEMC) if (!v.dirty) { MEMC.delete(k); break; }
  MEMC.set(proj.pk, ent);
  return ent;
}
// archives: purane entries ko chhota summary bana do (size bounded)
function compactDoc(doc) {
  const L = doc.f.EXECUTION_LOG.entries;
  if (L.length > 120) {
    const old = L.splice(0, 60);
    const files = {};
    for (const e of old) for (const p of e.files_modified || []) files[p] = (files[p] || 0) + 1;
    doc.archives.push({ id: `A-${doc.archives.length + 1}`, kind: "execution_log", entries: old.length, from: old[0]?.started, to: old[old.length - 1]?.updated, tasks: [...new Set(old.map((e) => e.task))], models: [...new Set(old.map((e) => e.model))], top_files: Object.entries(files).sort((a, b) => b[1] - a[1]).slice(0, 15).map((x) => x[0]), failed: old.filter((e) => e.status === "failed").length });
    doc.f.EXECUTION_LOG.version++;
  }
  const T = doc.f.TASK_REGISTRY.tasks, ids = Object.keys(T);
  if (ids.length > 120) {
    const cur = doc.f.PROJECT_STATE.current_task;
    const drop = ids.filter((i) => i !== cur && ["Verified", "Completed", "Failed"].includes(T[i].status)).slice(0, Math.max(30, ids.length - 100));
    if (drop.length) {
      doc.archives.push({ id: `A-${doc.archives.length + 1}`, kind: "tasks", tasks: drop.map((i) => ({ id: i, title: clip(T[i].title, 80), files: (T[i].files_modified || []).slice(0, 5) })) });
      for (const i of drop) delete T[i];
      doc.f.TASK_REGISTRY.version++;
    }
  }
  const FT = doc.f.PROJECT_INDEX.features, fn = Object.keys(FT);
  if (fn.length > 60) { for (const n of fn.sort((a, b) => String(FT[a].updated).localeCompare(String(FT[b].updated))).slice(0, fn.length - 60)) delete FT[n]; doc.f.PROJECT_INDEX.version++; }
  if (doc.archives.length > 30) doc.archives.splice(0, doc.archives.length - 30);
  const D = doc.f.DECISIONS.items;
  if (D.length > 80) D.splice(0, D.length - 80);
}
// hard limit: value MEMORY_MAX_KB se bada na ho (level 1-3 par aur aggressive trim)
function shrinkDoc(doc, lvl) {
  const k = lvl === 1 ? 0.6 : lvl === 2 ? 0.3 : 0.1;
  const L = doc.f.EXECUTION_LOG.entries, keepL = Math.max(10, Math.floor(120 * k));
  if (L.length > keepL) L.splice(0, L.length - keepL);
  doc.archives.splice(0, Math.max(0, doc.archives.length - Math.max(3, Math.floor(30 * k))));
  const T = doc.f.TASK_REGISTRY.tasks, cur = doc.f.PROJECT_STATE.current_task;
  const ids = Object.keys(T).sort((a, b) => String(T[a].created).localeCompare(String(T[b].created)));
  const keepT = Math.max(15, Math.floor(120 * k));
  for (const i of ids.slice(0, Math.max(0, ids.length - keepT))) if (i !== cur) delete T[i];
  for (const t of Object.values(T)) { t.history = t.history.slice(-5); t.files_inspected = t.files_inspected.slice(-10); t.files_created = t.files_created.slice(-20); t.files_modified = t.files_modified.slice(-20); t.tests = t.tests.slice(-5); t.err_counts = {}; t.prompt = clip(t.prompt, 200); }
  const D = doc.f.DECISIONS.items, keepD = Math.max(10, Math.floor(80 * k));
  if (D.length > keepD) D.splice(0, D.length - keepD);
  const FT = doc.f.PROJECT_INDEX.features, fn = Object.keys(FT), keepF = Math.max(10, Math.floor(60 * k));
  for (const n of fn.sort((a, b) => String(FT[a].updated).localeCompare(String(FT[b].updated))).slice(0, Math.max(0, fn.length - keepF))) delete FT[n];
  for (const f of Object.values(FT)) f.files = f.files.slice(-Math.max(5, Math.floor(30 * k)));
  doc.cursor.seen = doc.cursor.seen.slice(-Math.floor(400 * k)); doc.cursor.files = doc.cursor.files.slice(-Math.floor(300 * k));
}
function finalizeDoc(doc) {
  compactDoc(doc);
  const idx = doc.f.PROJECT_INDEX, ver = doc.f.MEMORY_VERSION;
  doc.rev++;
  ver.checksums = {};
  for (const k of MEM_FILES) if (k !== "MEMORY_VERSION" && k !== "PROJECT_INDEX") ver.checksums[k] = fnv(JSON.stringify(doc.f[k]));
  ver.rev = doc.rev; ver.updated = iso(Date.now());
  idx.latest_rev = doc.rev;
  idx.memory_files = Object.fromEntries(MEM_FILES.map((k) => [k + ".json", { version: doc.f[k].version, updated: doc.f[k].updated, sum: ver.checksums[k] || null }]));
  const tasks = doc.f.TASK_REGISTRY.tasks;
  idx.tasks = Object.fromEntries(Object.values(tasks).map((t) => [t.id, { title: clip(t.title, 70), status: t.status, features: t.features, depends_on: t.depends_on }]));
  idx.updated = ver.updated; idx.version = idx.version || 1;
}
async function memSave(m, force) {
  const ent = MEMC.get(m.pk);
  if (!ent || !ent.dirty) return false;
  if (!force && !m.important && Date.now() - ent.lastFlush < m.C.memFlushMs) return false;
  finalizeDoc(ent.doc);
  const cap = m.C.memMaxKb * 1024;
  let { raw, d } = pack(ent.doc, ent.prevStr);
  for (let lvl = 0; raw.length > cap && lvl < 4; lvl++) {      // pehle backup copy hatao, phir purani history
    if (lvl > 0) shrinkDoc(ent.doc, lvl);
    ({ raw, d } = pack(ent.doc, ""));
  }
  try {
    MEM_LOCAL.set(m.pk, ent.doc);
    if (m.env?.MEM_KV) await m.env.MEM_KV.put(MEM_PREFIX + m.pk, raw, { expirationTtl: Math.max(60, Math.round(m.C.memTtlDays * 86400)) });
    ent.dirty = false; ent.lastFlush = Date.now(); ent.prevStr = d; ent.at = Date.now();
    return true;
  } catch { return false; }
}
function touch(m, name) {
  const f = m.doc.f[name]; f.version++; f.updated = iso(Date.now());
  const ent = MEMC.get(m.pk); if (ent) ent.dirty = true;
}
function patchFile(m, name, patch) {
  const f = m.doc.f[name]; let ch = false;
  for (const [k, v] of Object.entries(patch)) if (JSON.stringify(f[k]) !== JSON.stringify(v)) { f[k] = v; ch = true; }
  if (ch) touch(m, name);
  return ch;
}

// ---------------- project / session / prompt ----------------
function memProject(rawSys, msgs) {
  const mm1 = /(?:Primary working directory|Working directory|cwd)\s*[:=]\s*([^\n]+)/i.exec(rawSys || "");
  const cwd = mm1 ? mm1[1].trim() : "";
  const name = cwd ? cwd.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "project" : "default";
  return { pk: `${slug(name)}-${fnv((cwd || "no-cwd").toLowerCase())}`, name, cwd };
}
function realPrompt(msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const x = msgs[i];
    if (x.role !== "user") continue;
    const t = stripReminders(Array.isArray(x.content) ? x.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n") : extractText(x.content)).trim();
    if (t) return t;
  }
  return "";
}

// ---------------- tool result -> evidence ----------------
function fnNames(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/(?:function\s+([A-Za-z_$][\w$]*)|\bdef\s+([A-Za-z_]\w*)|\bclass\s+([A-Za-z_]\w*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>)/g)) {
    const n = m[1] || m[2] || m[3] || m[4]; if (n && !out.includes(n)) out.push(n); if (out.length >= 8) break;
  }
  return out;
}
function classifyResult(u, b, model) {
  const text = extractText(b.content) || "";
  const head = text.slice(0, 400), tail = text.slice(-400);
  const inp = u.input || {};
  const path = inp.file_path || inp.path || inp.notebook_path || inp.pattern || "";
  const errored = !!b.is_error || /^\s*(error|failed|no such file|cannot |permission denied|<tool_use_error>)/i.test(head) || /did not match|not unique|string to replace not found/i.test(head);
  const ev = { tool: u.name, target: String(path || inp.command || "").slice(0, 200), model, ok: !errored };
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(u.name)) {
    ev.kind = "change"; ev.write = u.name === "Write";
    ev.fns = fnNames(inp.content || inp.new_string || (Array.isArray(inp.edits) ? inp.edits.map((e) => e.new_string).join("\n") : ""));
  } else if (/^(Read|Glob|Grep|LS)$/.test(u.name)) {
    ev.kind = "inspect";
    if (u.name === "LS" || u.name === "Glob") ev.listed = text.split("\n").map((l) => l.replace(/^[\s\-•]+/, "").trim()).filter((l) => /\.[a-z0-9]{1,5}$/i.test(l) && l.length < 160).slice(0, 40);
  } else if (u.name === "Bash") {
    const cmd = String(inp.command || "");
    ev.kind = "bash"; ev.cmd = cmd.slice(0, 200); ev.target = ev.cmd;
    ev.isTest = /\b(npm|pnpm|yarn)\s+(run\s+)?(test|lint|build|check|typecheck)\b|\b(pytest|jest|vitest|mocha|phpunit|go test|cargo (test|build|check)|mvn (test|verify)|gradle test|make test|composer test|node --check|php -l|python -m (pytest|unittest))\b|\btsc(\s|$)/i.test(cmd);
    const failSig = /(\b\d+\s+(failed|failing)\b)|\bFAIL\b|AssertionError|Traceback|npm ERR!|SyntaxError|exit (code|status):?\s*[1-9]|Command failed/i.test(head + tail);
    ev.ok = !errored && !failSig;
  } else ev.kind = "other";
  if (!ev.ok) ev.err = clip(head.replace(/\s+/g, " "), 200);
  return ev;
}
function memIngest(m, body) {
  const msgs = body.messages, cur = m.doc.cursor;
  const seen = new Set(cur.seen), uses = new Map(), events = [];
  const start = Math.max(0, msgs.length - 80);
  for (let i = start; i < msgs.length; i++) {
    const x = msgs[i];
    if (x.role === "assistant" && Array.isArray(x.content)) for (const b of x.content) if (b.type === "tool_use") uses.set(b.id, { name: b.name, input: b.input || {} });
  }
  for (let i = start; i < msgs.length; i++) {
    const x = msgs[i];
    if (x.role !== "user" || !Array.isArray(x.content)) continue;
    for (const b of x.content) {
      if (b.type !== "tool_result" || seen.has(b.tool_use_id)) continue;
      const u = uses.get(b.tool_use_id);
      if (!u) continue;
      seen.add(b.tool_use_id);
      events.push({ ...classifyResult(u, b, m.doc.callModels[b.tool_use_id] || null), id: b.tool_use_id });
    }
  }
  cur.seen = capList([...seen], 400);
  return events;
}

// ---------------- features / tasks / decisions ----------------
function featureOf(path, cwd) {
  let p = String(path || "").replace(/\\/g, "/");
  if (cwd) p = p.replace(cwd.replace(/\\/g, "/"), "");
  const parts = p.split("/").filter(Boolean);
  if (!parts.length) return null;
  const dirs = parts.slice(0, -1).filter((d) => !GENERIC_DIRS.has(d.toLowerCase()) && !/^(\.|node_modules)/.test(d));
  const stem = (parts[parts.length - 1] || "").replace(/\.[^.]+$/, "");
  const name = (dirs[dirs.length - 1] || stem).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return name.length >= 2 && !WEAK_FEATURES.has(name) ? name : null;
}
function noteFeature(m, t, path) {
  const name = featureOf(path, m.doc.project.cwd);
  if (!name) return;
  const F = m.doc.f.PROJECT_INDEX.features;
  const ft = F[name] || (F[name] = { name, keywords: [], files: [], tasks: [], related: [], updated: null });
  pushUniq(ft.files, String(path).slice(0, 160), 30);
  for (const k of toks(path).concat(t.keywords.slice(0, 5))) pushUniq(ft.keywords, k, 20);
  pushUniq(ft.tasks, t.id, 20);
  ft.updated = iso(Date.now());
  if (!t.features.includes(name)) t.features.push(name);
  // dependency-aware: ek task me chhue gaye features ek dusre se related
  for (const o of t.features) if (o !== name) { pushUniq(ft.related, o, 8); const fo = F[o]; if (fo) pushUniq(fo.related, name, 8); }
  touch(m, "PROJECT_INDEX");
}
function setStatus(m, t, to, reason, important = true) {
  if (t.status === to) return;
  t.history.push({ from: t.status, to, at: iso(Date.now()), reason: clip(reason, 120) });
  t.history = capList(t.history, 20);
  t.status = to; t.updated = iso(Date.now());
  touch(m, "TASK_REGISTRY");
  if (important) m.important = true;
}
function createTask(m, prompt, depends) {
  const doc = m.doc, pt = toks(prompt);
  const id = `T-${++doc.seq.task}`;
  const sentences = String(prompt).split(/(?<=[.!?\n])\s+/).map((s) => s.trim()).filter((s) => s.length > 12 && /\b(must|should|need|chahiye|hona chahiye|make sure|ensure|karna hai)\b/i.test(s)).slice(0, 3).map((s) => clip(s, 160));
  const t = { id, title: clip(prompt.replace(/\s+/g, " "), 160), prompt: clip(prompt, 400), status: "In Progress", kind: "work", wants_change: /\b(add|create|build|implement|fix|update|change|write|make|refactor|install|delete|remove|rename|migrate|banao|bana|karo|badlo)\b/i.test(prompt) || BUGFIX_RE.test(prompt), created: iso(Date.now()), updated: iso(Date.now()), keywords: pt.slice(0, 12), features: [], depends_on: depends || [], acceptance: [...sentences, "changes applied without tool errors", "build/test command passes (if the project has one)"], files_created: [], files_modified: [], files_inspected: [], functions: {}, tests: [], open_errors: {}, err_counts: {}, change_seq: 0, verified_seq: -1, claimed_complete: false, last_note: null, history: [{ from: null, to: "In Progress", at: iso(Date.now()), reason: "task started" }] };
  doc.f.TASK_REGISTRY.tasks[id] = t;
  touch(m, "TASK_REGISTRY");
  m.task = t; m.important = true;
  patchFile(m, "PROJECT_STATE", { current_task: id });
  return t;
}
function detectTask(m) {
  const R = m.doc.f.TASK_REGISTRY.tasks, S = m.doc.f.PROJECT_STATE;
  const cur = S.current_task ? R[S.current_task] : null;
  if (m.mid && cur) { m.kind = "mid"; m.task = cur; return; }
  const prompt = m.prompt;
  if (!prompt) { if (cur) { m.kind = "mid"; m.task = cur; } return; }
  const pt = toks(prompt);
  const follow = FOLLOW_RE.test(prompt) || (pt.length <= 3 && !!cur);
  const bug = BUGFIX_RE.test(prompt);
  const sim = cur ? jacc(pt, cur.keywords) : 0;
  const closed = (t) => t && ["Completed", "Verified", "Failed", "Blocked"].includes(t.status);
  const featTok = (t) => t.features.flatMap((f) => toks(f));
  if (cur && (follow || sim >= 0.2)) {
    m.task = cur; m.kind = follow ? "followup" : "continuation";
    if (closed(cur) && (follow || bug)) { setStatus(m, cur, "Reopened", follow ? "user follow-up" : "user reported issue: " + clip(prompt, 80)); m.kind = "reopen"; }
    else if (closed(cur)) { m.task = createTask(m, prompt, [cur.id]); m.kind = "new"; }
    return;
  }
  const cand = Object.values(R).filter((t) => ["Completed", "Verified"].includes(t.status) && t.id !== cur?.id).map((t) => ({ t, s: Math.max(jacc(pt, t.keywords), overlap(pt, featTok(t))) })).sort((a, b) => b.s - a.s)[0];
  if (bug && cand && cand.s >= 0.25) {
    setStatus(m, cand.t, "Reopened", "bug/new requirement: " + clip(prompt, 80));
    patchFile(m, "PROJECT_STATE", { current_task: cand.t.id });
    m.task = cand.t; m.kind = "reopen"; return;
  }
  const deps = Object.values(R).map((t) => ({ id: t.id, s: Math.max(jacc(pt, t.keywords), overlap(pt, featTok(t))) })).filter((x) => x.s >= 0.3).sort((a, b) => b.s - a.s).slice(0, 3).map((x) => x.id);
  createTask(m, prompt, deps); m.kind = "new";
}
function extractInstructions(m) {
  if (m.mid || !m.prompt || !m.task) return;
  const D = m.doc.f.DECISIONS.items;
  const sents = m.prompt.split(/(?<=[.!?\n])\s+/).map((s) => s.trim()).filter((s) => s.length >= 12 && s.length <= 220 && INSTR_RE.test(s)).slice(0, 3);
  for (const s of sents) {
    const h = fnv(s.toLowerCase());
    if (D.some((d) => d.hash === h)) continue;
    const st = toks(s);
    for (const o of D) if (!o.superseded_by && o.type === "user_instruction" && jacc(st, toks(o.text)) >= 0.6) o.superseded_by = `D-${m.doc.seq.decision + 1}`;
    D.push({ id: `D-${++m.doc.seq.decision}`, hash: h, type: "user_instruction", text: s, task: m.task.id, at: iso(Date.now()), protected: true });
    touch(m, "DECISIONS");
  }
}
function retrieveFeatures(m) {
  const t = m.task, F = m.doc.f.PROJECT_INDEX.features;
  const q = m.mid && t ? t.keywords : toks(m.prompt).concat(t ? t.keywords : []);
  const scored = Object.values(F).map((f) => ({ f, s: overlap(q, f.keywords.concat(f.name)) })).filter((x) => x.s >= 0.15).sort((a, b) => b.s - a.s).slice(0, 2);
  const names = scored.map((x) => x.f.name);
  const rel = [...new Set(scored.flatMap((x) => x.f.related))].filter((n) => !names.includes(n)).slice(0, 2);
  return { names, related: rel };
}

// ---------------- apply evidence ----------------
function execFor(m, model) {
  const L = m.doc.f.EXECUTION_LOG.entries, t = m.task;
  const mdl = model || m.doc.f.MODEL_HANDOFF.last_model || "unknown";
  let e = null;
  for (let i = L.length - 1; i >= Math.max(0, L.length - 6); i--) if (L[i].task === t.id && L[i].model === mdl && Date.now() - L[i].t1 < 30 * 60000) { e = L[i]; break; }
  if (!e) {
    e = { id: `E-${++m.doc.seq.exec}`, task: t.id, model: mdl, session: String(m.sid).slice(0, 8), started: iso(Date.now()), updated: iso(Date.now()), status: "attempted", attempted: [], completed: [], verified: [], failed: [], inspected: [], files_created: [], files_modified: [], tests: [], errors: [], remaining: [], t1: Date.now() };
    L.push(e);
  }
  e.t1 = Date.now(); e.updated = iso(Date.now());
  touch(m, "EXECUTION_LOG");
  return e;
}
const deriveExec = (e) => (e.verified.length ? "verified" : e.failed.length && !e.completed.length ? "failed" : e.completed.length ? "completed" : "attempted");
function applyEvent(m, ev) {
  const t = m.task; if (!t) return;
  const doc = m.doc, known = doc.cursor.files, key = `${ev.tool}|${ev.target}`;
  const e = execFor(m, ev.model);
  { const pc = doc.f.MODEL_HANDOFF.pending_calls || [], k = `${ev.tool} ${String(ev.target).slice(0, 80)}`, ix = pc.indexOf(k); if (ix >= 0) { pc.splice(ix, 1); touch(m, "MODEL_HANDOFF"); } }
  const label = `${ev.tool} ${ev.target}`.slice(0, 160);
  if (t.status === "Reopened") setStatus(m, t, "In Progress", "work resumed", false);
  if (ev.ok) {
    if (t.open_errors[key]) { delete t.open_errors[key]; touch(m, "TASK_REGISTRY"); }
    pushUniq(e.completed, label, 40);
  } else {
    t.open_errors[key] = { tool: ev.tool, target: ev.target, msg: ev.err || "failed", at: iso(Date.now()) };
    t.err_counts[key] = (t.err_counts[key] || 0) + 1;
    pushUniq(e.failed, label, 40); pushUniq(e.errors, clip(ev.err || "", 160), 10);
    m.important = true;
    if (t.err_counts[key] === 3) {
      m.doc.f.DECISIONS.items.push({ id: `D-${++doc.seq.decision}`, hash: fnv(key), type: "limitation", text: clip(`${key} keeps failing: ${ev.err}`, 200), task: t.id, at: iso(Date.now()), protected: false });
      touch(m, "DECISIONS");
    }
  }
  if (ev.kind === "change" && ev.ok) {
    const isNew = ev.write && !known.includes(ev.target);
    pushUniq(isNew ? t.files_created : t.files_modified, ev.target, 60);
    pushUniq(isNew ? e.files_created : e.files_modified, ev.target, 40);
    pushUniq(known, ev.target, 300);
    t.change_seq++;
    if (ev.fns?.length) t.functions[ev.target] = [...new Set([...(t.functions[ev.target] || []), ...ev.fns])].slice(0, 8);
    noteFeature(m, t, ev.target);
  } else if (ev.kind === "inspect") {
    pushUniq(t.files_inspected, ev.target, 60); pushUniq(e.inspected, ev.target, 40);
    for (const p of ev.listed || []) pushUniq(known, p, 300);
    if (ev.tool === "Read" && ev.ok) pushUniq(known, ev.target, 300);
  } else if (ev.kind === "bash" && ev.isTest) {
    t.tests.push({ cmd: ev.cmd, ok: ev.ok, at: iso(Date.now()), after_change: t.change_seq });
    t.tests = capList(t.tests, 12);
    e.tests.push({ cmd: ev.cmd, ok: ev.ok }); e.tests = capList(e.tests, 8);
    if (ev.ok && t.change_seq > 0) { t.verified_seq = t.change_seq; pushUniq(e.verified, ev.cmd, 20); }
  }
  e.status = deriveExec(e);
  if (t.status === "Completed" && t.change_seq > 0 && t.verified_seq === t.change_seq && !Object.keys(t.open_errors).length) setStatus(m, t, "Verified", "tests/build passed after last change");
  touch(m, "TASK_REGISTRY");
}
const callTarget = (c) => String(c.input?.file_path || c.input?.path || c.input?.command || c.input?.pattern || "").slice(0, 80);

function endTurn(m, t, r, e) {
  t.claimed_complete = true; t.last_note = clip(r.text || "", 300);
  const open = Object.values(t.open_errors);
  const blocking = open.filter((x) => t.wants_change || !/^(Read|Glob|Grep|LS)$/.test(x.tool));
  let to;
  if (blocking.length) to = "Blocked";
  else if (t.change_seq === 0) { to = "Completed"; t.kind = t.wants_change ? "no-change" : "inquiry"; }
  else if (t.verified_seq === t.change_seq && !open.length) to = "Verified";
  else to = "Completed";
  if (t.status !== to) setStatus(m, t, to, to === "Blocked" ? "ended with unresolved errors" : to === "Verified" ? "model finished; tests passed after last change" : t.kind === "no-change" ? "model finished but no file change was observed" : "model finished; changes applied, not yet verified");
  e.remaining = to === "Blocked" ? blocking.slice(0, 4).map((x) => `fix ${x.tool} ${x.target}`) : t.kind === "no-change" ? ["no file change observed for a change request"] : to === "Completed" && t.kind !== "inquiry" ? ["verification not observed (no passing test/build after last change)"] : [];
}
function refreshHandoff(m) {
  const t = m.task; if (!t) return;
  const H = m.doc.f.MODEL_HANDOFF, doc = m.doc;
  const open = Object.values(t.open_errors).slice(0, 5);
  const verified = t.verified_seq >= 0 && t.verified_seq === t.change_seq ? t.tests.filter((x) => x.ok).slice(-3).map((x) => x.cmd) : [];
  const done = [...t.files_created.map((f) => `created ${f}`), ...t.files_modified.map((f) => `modified ${f}`)].slice(-12);
  const pending = [];
  for (const o of open) pending.push(`fix: ${o.tool} ${o.target} (${clip(o.msg, 80)})`);
  for (const c of H.pending_calls || []) pending.push(`awaiting result: ${c}`);
  if (["In Progress", "Reopened"].includes(t.status)) {
    if (t.change_seq > 0 && t.verified_seq !== t.change_seq) pending.push("verify changes (run build/test)");
    if (t.change_seq === 0) pending.push(`start work: ${clip(t.title, 100)}`);
  }
  const L = doc.f.EXECUTION_LOG.entries, last = L[L.length - 1];
  const rf = [...new Set([...open.map((o) => o.target), ...t.files_modified.slice(-6), ...t.files_created.slice(-3)])].filter(Boolean).slice(0, 8);
  const next = {
    task_id: t.id, previous_execution_id: last?.id || null, completed: done, verified,
    pending: pending.slice(0, 8), next_action: pending[0] || (t.status === "Verified" ? "task verified - wait for next user request" : "wait for user / review result"),
    relevant_files: rf, relevant_functions: rf.flatMap((f) => (t.functions[f] || []).map((n) => `${f}:${n}`)).slice(0, 8),
    constraints: doc.f.DECISIONS.items.filter((d) => d.protected && !d.superseded_by).slice(-5).map((d) => clip(d.text, 140)),
    known_errors: open.map((o) => `${o.tool} ${o.target}: ${clip(o.msg, 100)}`),
    memory_refs: [`TASK_REGISTRY:${t.id}`, ...t.features.map((f) => `PROJECT_INDEX:features.${f}`), last ? `EXECUTION_LOG:${last.id}` : null].filter(Boolean),
  };
  patchFile(m, "MODEL_HANDOFF", next);
}
function refreshState(m) {
  const doc = m.doc, tasks = Object.values(doc.f.TASK_REGISTRY.tasks), t = m.task;
  const ext = {};
  for (const f of doc.cursor.files) { const x = (/\.([a-z0-9]{1,5})$/i.exec(f) || [])[1]; if (x) ext[x.toLowerCase()] = (ext[x.toLowerCase()] || 0) + 1; }
  const brief = (x) => ({ id: x.id, title: clip(x.title, 80), status: x.status });
  patchFile(m, "PROJECT_STATE", {
    status: !t ? "idle" : ["In Progress", "Reopened"].includes(t.status) ? "active" : t.status === "Blocked" ? "blocked" : t.status === "Failed" ? "failed" : "idle",
    active_area: t?.features?.[0] || doc.f.PROJECT_STATE.active_area,
    current_task: t?.id || doc.f.PROJECT_STATE.current_task,
    completed_milestones: tasks.filter((x) => ["Verified", "Completed"].includes(x.status)).slice(-15).map(brief),
    pending_milestones: tasks.filter((x) => ["In Progress", "Reopened", "Blocked", "Failed", "Not Started"].includes(x.status)).map(brief),
    blockers: t ? Object.values(t.open_errors).slice(0, 5).map((e) => `${e.tool} ${e.target}: ${clip(e.msg, 80)}`) : [],
    architecture: Object.fromEntries(Object.entries(ext).sort((a, b) => b[1] - a[1]).slice(0, 6)),
    constraints: doc.f.DECISIONS.items.filter((d) => d.protected && !d.superseded_by).slice(-6).map((d) => clip(d.text, 120)),
  });
}

// ---------------- lifecycle hooks ----------------
async function memBegin({ env, C, body }) {
  const msgs = body.messages, rawSys = extractText(body.system);
  const proj = memProject(rawSys, msgs);
  let ent;
  try { ent = await memLoad(env, C, proj); } catch { return null; }
  const doc = ent.doc;
  const sid = body.metadata?.user_id ? fnv(String(body.metadata.user_id)) : fnv((realPrompt(msgs.slice(0, 1)) || "") + proj.cwd);
  const last = msgs[msgs.length - 1];
  const m = { env, C, pk: proj.pk, doc, proj, sid, sidChanged: doc.cursor.sid !== sid, important: false, kind: "none", task: null, switch: null, trimmed: false, briefCache: new Map(), features: { names: [], related: [] }, recovered: ent.recovered };
  m.mid = last?.role === "user" && Array.isArray(last.content) && last.content.some((b) => b.type === "tool_result");
  m.prompt = realPrompt(msgs);
  const R = doc.f.TASK_REGISTRY.tasks, curId = doc.f.PROJECT_STATE.current_task;
  const hadTask = !!(curId && R[curId]);
  if (hadTask) m.task = R[curId]; else detectTask(m);
  const events = memIngest(m, body);
  if (!m.task && events.length) createTask(m, m.prompt || "(resumed work)", []);
  for (const ev of events) applyEvent(m, ev);
  if (hadTask) detectTask(m);
  if (m.sidChanged) { doc.cursor.sid = sid; touch(m, "PROJECT_STATE"); }
  extractInstructions(m);
  m.features = retrieveFeatures(m);
  refreshHandoff(m); refreshState(m);
  if (m.recovered) m.important = true;
  return m;
}
// har model attempt se pehle: kya is model ko brief chahiye? (commit() tab chalta hai jab request sach me bhejni ho)
function memBrief(m, model, lastFail) {
  if (!m || !m.task) return null;
  const H = m.doc.f.MODEL_HANDOFF, last = H.last_model;
  const switched = !!last && last !== model;
  let why = null;
  if (switched) why = "switch";
  else if (H.pending_injection && H.pending_injection.to === model && H.pending_injection.turns > 0) why = "switch-followup";
  else if (m.sidChanged && ["continuation", "followup", "reopen"].includes(m.kind) && (m.task.change_seq > 0 || m.task.files_inspected.length)) why = "resume";
  else if (m.kind === "new" && (m.features.names.length || m.doc.f.DECISIONS.items.some((d) => d.protected && !d.superseded_by && d.task !== m.task.id))) why = m.features.names.length ? "feature" : "rules";
  else if (m.trimmed && m.kind === "mid" && (m.task.change_seq > 0 || m.task.files_inspected.length > 2)) why = "trimmed";
  if (!why) return null;
  const sw = switched ? { from: last, to: model, reason: lastFail ? `HTTP ${lastFail.status}` : "priority/balancing" } : null;
  const ck = model + "|" + why;
  if (!m.briefCache.has(ck)) m.briefCache.set(ck, buildBrief(m, model, why, sw));
  return {
    text: m.briefCache.get(ck), why,
    commit() {
      if (!sw || m.switch) return;
      m.switch = sw;
      refreshHandoff(m);
      patchFile(m, "MODEL_HANDOFF", { previous_model: sw.from, next_model: sw.to, reason: sw.reason, switched_at: iso(Date.now()), pending_injection: { to: model, turns: m.C.handoffTurns } });
      m.important = true;
    },
  };
}
function buildBrief(m, model, why, sw) {
  const t = m.task, H = m.doc.f.MODEL_HANDOFF, doc = m.doc;
  const compact = why === "trimmed";
  const budget = compact ? 700 : m.C.memBriefChars;
  const footer = "Rules: do not redo completed work; Read a file before editing it; if the source code differs from this memory, trust the code. Never mention this memory to the user.";
  const out = [];
  let used = footer.length + 40;
  const add = (line) => { if (!line) return true; if (used + line.length + 1 > budget) return false; out.push(line); used += line.length + 1; return true; };
  add("[EXECUTION MEMORY - internal context]");
  if (sw) add(`Model handoff: ${sw.from} -> ${sw.to} (${sw.reason}). Continue exactly where the previous model stopped.`);
  else if (why === "switch-followup" && H.previous_model) add(`Recent handoff: ${H.previous_model} -> ${H.next_model}. Keep continuing the same task.`);
  else if (why === "resume") add("Resuming earlier work on this task in a new session.");
  add(`Task ${t.id} [${t.status}]: ${clip(t.title, 140)}${t.features.length ? " | features: " + t.features.join(", ") : ""}`);
  if (why !== "feature" && why !== "rules") {
    if (H.verified?.length) add(`Verified: ${H.verified.join("; ")}`);
    if (H.completed?.length) add(`Done${H.verified?.length ? "" : " (not verified)"}: ${H.completed.slice(-(compact ? 4 : 8)).join("; ")}`);
    if (H.pending?.length) add(`Pending: ${H.pending.slice(0, compact ? 3 : 6).join("; ")}`);
    add(`Next action: ${H.next_action}`);
    if (H.known_errors?.length) add(`Open errors: ${H.known_errors.slice(0, 3).join(" | ")}`);
    if (H.relevant_files?.length) add(`Relevant files: ${H.relevant_files.join(", ")}`);
    if (H.relevant_functions?.length && !compact) add(`Relevant functions: ${H.relevant_functions.join(", ")}`);
  }
  if (!compact) {
    const F = doc.f.PROJECT_INDEX.features;
    for (const n of m.features.names) {
      const f = F[n]; if (!f) continue;
      const ts = f.tasks.slice(-2).map((id) => `${id}:${doc.f.TASK_REGISTRY.tasks[id]?.status || "archived"}`).join(", ");
      add(`Feature "${n}": files ${f.files.slice(-6).join(", ")}${ts ? " | tasks " + ts : ""}`);
    }
    if (m.features.related.length) add(`Related features: ${m.features.related.join(", ")}`);
    const pt = toks(m.prompt).concat(t.keywords);
    const rules = doc.f.DECISIONS.items.filter((d) => d.protected && !d.superseded_by && (d.task === t.id || overlap(pt, toks(d.text)) >= 0.1)).slice(-5);
    if (rules.length) { add("User rules (do not reverse without reason):"); for (const d of rules) add(`- ${clip(d.text, 150)}`); }
    if (why === "switch" || why === "resume") {
      for (const e of doc.f.EXECUTION_LOG.entries.filter((x) => x.task === t.id).slice(-2)) add(`History ${e.id} [${e.model}] ${e.status}: ${clip([...e.completed, ...e.failed.map((f) => "FAILED " + f)].join("; "), 160)}`);
    }
  }
  out.push(footer);
  return out.join("\n");
}
function injectBrief(messages, text) {
  if (!text) return messages;
  const out = messages.slice();
  if (out[0] && out[0].role === "system") out[0] = { ...out[0], content: out[0].content + "\n\n" + text };
  else out.unshift({ role: "system", content: text });
  return out;
}
function memAfter(m, r) {
  if (!m || !m.task || !r || !r.meta) return;
  const t = m.task, H = m.doc.f.MODEL_HANDOFF, model = r.meta?.model || H.last_model || "unknown";
  const calls = r.calls || [];
  const e = execFor(m, model);
  for (const c of calls) { pushUniq(e.attempted, `${c.name} ${callTarget(c)}`.slice(0, 160), 40); m.doc.callModels[c.id] = model; }
  const cm = Object.keys(m.doc.callModels); if (cm.length > 200) for (const k of cm.slice(0, cm.length - 200)) delete m.doc.callModels[k];
  if (t.status === "Reopened" && calls.length) setStatus(m, t, "In Progress", "work resumed", false);
  if (!calls.length) endTurn(m, t, r, e);
  e.status = deriveExec(e);
  const pi = H.pending_injection;
  const hpatch = { last_model: model, pending_calls: calls.map((c) => `${c.name} ${callTarget(c)}`).slice(0, 8) };
  if (pi && pi.to === model && !m.switch) hpatch.pending_injection = pi.turns > 1 ? { to: pi.to, turns: pi.turns - 1 } : null;
  patchFile(m, "MODEL_HANDOFF", hpatch);
  refreshHandoff(m); refreshState(m);
  if (m.switch) m.important = true;
}
function memFail(m, err) {
  if (!m || !m.task) return;
  const t = m.task, st = err?.status || 500;
  const e = execFor(m, m.doc.f.MODEL_HANDOFF.last_model);
  pushUniq(e.errors, clip(`provider ${st}: ${err?.message || err}`, 160), 10);
  if (st === 400) setStatus(m, t, "Failed", "request rejected by provider: " + clip(err?.message, 80));
  const H = m.doc.f.MODEL_HANDOFF;
  patchFile(m, "MODEL_HANDOFF", { known_errors: capList([...(H.known_errors || []), `provider ${st}: ${clip(err?.message || "", 100)}`], 6), reason: `provider error ${st}` });
  refreshState(m); m.important = true;
}

// ---------------- admin: /proxy/memory ----------------
async function memAdmin(request, env, C, url, path) {
  const docs = new Map();
  for (const [pk, ent] of MEMC) docs.set(pk, ent.doc);
  for (const [pk, d] of MEM_LOCAL) if (!docs.has(pk)) docs.set(pk, d);
  if (env.MEM_KV) {   // restart ke baad jo projects sirf KV me bache hain, unhe bhi dikhao
    try {
      const { keys } = await env.MEM_KV.list({ prefix: MEM_PREFIX, limit: 50 });
      for (const k of keys) {
        const pk = k.name.slice(MEM_PREFIX.length);
        if (docs.has(pk)) continue;
        const un = unpack(await env.MEM_KV.get(k.name));
        const doc = un.doc && validateDoc(un.doc, pk, un.doc.project?.name, un.doc.project?.cwd);
        if (doc) docs.set(pk, doc);
      }
    } catch {}
  }
  const want = url.searchParams.get("project");
  const pick = () => { if (want) return docs.get(want) ? [want, docs.get(want)] : null; const all = [...docs.entries()].sort((a, b) => String(b[1].f.MEMORY_VERSION.updated).localeCompare(String(a[1].f.MEMORY_VERSION.updated))); return all[0] || null; };
  if (path === "/proxy/memory/reset") {
    if (request.method !== "POST") return anthropicError("Use POST.", 405);
    const p = pick(); if (!p) return anthropicError("No such project.", 404);
    if (url.searchParams.get("confirm") !== "1") return anthropicError(`Add ?confirm=1 to delete memory of "${p[0]}" (irreversible).`, 400);
    MEMC.delete(p[0]); MEM_LOCAL.delete(p[0]);
    if (env.MEM_KV) { try { await env.MEM_KV.delete(MEM_PREFIX + p[0]); } catch {} }
    return json({ deleted: p[0] });
  }
  if (path === "/proxy/memory/export") {
    const p = pick(); if (!p) return anthropicError("No memory yet.", 404);
    const [pk, doc] = p; finalizeDoc(doc);
    const files = {};
    for (const k of MEM_FILES) files[k + ".json"] = { file: k + ".json", ...doc.f[k] };
    for (const a of doc.archives) files[`archives/${a.id}.json`] = a;
    return json({ project: doc.project, schema: doc.schema, rev: doc.rev, exported_at: iso(Date.now()), files });
  }
  const list = [...docs.entries()].map(([pk, d]) => {
    const tasks = Object.values(d.f.TASK_REGISTRY.tasks), by = {};
    for (const t of tasks) by[t.status] = (by[t.status] || 0) + 1;
    return { project: pk, name: d.project.name, current_task: d.f.PROJECT_STATE.current_task, status: d.f.PROJECT_STATE.status, tasks: by, last_model: d.f.MODEL_HANDOFF.last_model, rev: d.rev, updated: d.f.MEMORY_VERSION.updated };
  });
  const p = want ? pick() : null;
  return json({ persistence: env.MEM_KV ? "kv" : "isolate-memory", projects: list, ...(p ? { state: p[1].f.PROJECT_STATE, handoff: p[1].f.MODEL_HANDOFF } : {}) });
}

function handleModels(path) {
  const parts = path.split("/v1/models/");
  const mk = (id, name, at) => ({ type: "model", id, display_name: name, created_at: at });
  if (parts[1]) {
    const id = decodeURIComponent(parts[1]).replace(/\/+$/, "");
    return json(mk(id, id, "2024-10-22T00:00:00Z"));
  }
  const data = [
    mk("claude-3-5-sonnet-20241022", "Claude 3.5 Sonnet", "2024-10-22T00:00:00Z"),
    mk("claude-3-5-haiku-20241022", "Claude 3.5 Haiku", "2024-10-22T00:00:00Z"),
    mk("claude-sonnet-4-20250514", "Claude Sonnet 4", "2025-05-14T00:00:00Z"),
    mk("claude-opus-4-1-20250805", "Claude Opus 4.1", "2025-08-05T00:00:00Z"),
    mk("claude-sonnet-4-5-20250929", "Claude Sonnet 4.5", "2025-09-29T00:00:00Z"),
    mk("claude-haiku-4-5-20251001", "Claude Haiku 4.5", "2025-10-01T00:00:00Z"),
  ];
  return json({ data, has_more: false, first_id: data[0].id, last_id: data[data.length - 1].id });
}

// ---------------------------------------------------------------------
// Response building (JSON + SSE)
// ---------------------------------------------------------------------
const textResult = (t) => ({ text: t, calls: [], stop: "end_turn", usage: { input: 0, output: Math.ceil(t.length / 4) } });

function buildMessage(r, model) {
  const content = [];
  if (r.text) content.push({ type: "text", text: r.text });
  for (const c of r.calls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
  if (!content.length) content.push({ type: "text", text: "Done." });
  return {
    id: "msg_" + uid(""),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: r.calls.length ? "tool_use" : r.stop || "end_turn",
    stop_sequence: null,
    usage: { input_tokens: r.usage.input || 0, output_tokens: r.usage.output || 0 },
  };
}

function streamResponse(job, model, ctx, inTok, ac, hdr = {}) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  let closed = false;
  const onClose = () => { if (!closed) { closed = true; try { ac?.abort(); } catch {} } };
  const send = async (event, data) => {
    if (closed) return;
    try { await writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { onClose(); }
  };
  writer.closed.catch(onClose);
  const run = (async () => {
    let timer;
    try {
      await send("message_start", {
        type: "message_start",
        message: {
          id: "msg_" + uid(""), type: "message", role: "assistant", content: [], model,
          stop_reason: null, stop_sequence: null,
          usage: { input_tokens: inTok, output_tokens: 1 },
        },
      });
      // keep-alive: lambe tasks / retries me connection zinda rahe
      timer = setInterval(() => { send("ping", { type: "ping" }); }, 4000);
      const r = await job();
      clearInterval(timer);
      if (closed) return;
      await emitBlocks(send, r);
      await send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: r.calls.length ? "tool_use" : r.stop || "end_turn", stop_sequence: null },
        usage: { input_tokens: r.usage?.input || 0, output_tokens: r.usage?.output || 1 },
      });
      await send("message_stop", { type: "message_stop" });
    } catch (e) {
      clearInterval(timer);
      const type = e instanceof ProxyError ? e.type : "api_error";
      await send("error", { type: "error", error: { type, message: redact(e?.message || String(e)) } });
    } finally {
      clearInterval(timer);
      closed = true;
      try { await writer.close(); } catch {}
    }
  })();
  if (ctx?.waitUntil) ctx.waitUntil(run);
  return new Response(readable, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "x-proxy-version": VERSION, ...CORS, ...hdr },
  });
}

async function emitBlocks(send, r) {
  let idx = 0;
  const text = r.text || (r.calls.length ? "" : "Done.");
  if (text) {
    await send("content_block_start", { type: "content_block_start", index: idx, content_block: { type: "text", text: "" } });
    await send("content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "text_delta", text } });
    await send("content_block_stop", { type: "content_block_stop", index: idx });
    idx++;
  }
  for (const c of r.calls) {
    await send("content_block_start", { type: "content_block_start", index: idx, content_block: { type: "tool_use", id: c.id, name: c.name, input: {} } });
    await send("content_block_delta", { type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: JSON.stringify(c.input) } });
    await send("content_block_stop", { type: "content_block_stop", index: idx });
    idx++;
  }
}

// ---------------------------------------------------------------------
// Main orchestration
// ---------------------------------------------------------------------
function detectNoise(sysLower, lowerLast, hasTools) {
  const wantsJson = sysLower.includes("json");
  if (sysLower.includes("new conversation topic") || sysLower.includes("isnewtopic")) {
    return JSON.stringify({ isNewTopic: false, title: null });
  }
  if (
    sysLower.includes("5-10 word title") || sysLower.includes("concise title") ||
    sysLower.includes("summarize this coding session") || sysLower.includes("sentence-case title") ||
    lowerLast.includes("please write a 5-10 word title") || lowerLast.includes("generate a concise title")
  ) {
    return wantsJson ? JSON.stringify({ title: "Coding Task" }) : "Coding Task";
  }
  if (!hasTools && (lowerLast === "ping" || lowerLast === "test")) return "OK";
  return null;
}

function lastMsgText(m) {
  const c = m?.content;
  if (typeof c === "string") return c.slice(0, 3000);
  if (!Array.isArray(c)) return "";
  let o = "";
  for (const b of c) if (b?.type === "text" && typeof b.text === "string") o += b.text.slice(0, 3000) + "\n";
  return o;
}

async function runProxy({ body, env, C, keys, requestedModel, targetOverride, role, signal, mem }) {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const rawSys = extractText(body.system);
  const lastText = stripReminders(lastMsgText(msgs[msgs.length - 1])).trim().toLowerCase();
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;

  // 0 Groq tokens: background noise ("ping"/"test" shortcut sirf tools-less requests par)
  const noise = detectNoise(rawSys.toLowerCase(), lastText, hasTools);
  if (noise) return textResult(noise);

  const isHaiku = /haiku/i.test(requestedModel);
  const usable = usableRefs(C, keys);
  const ranked = rankModels(usable, C, role);
  const mainModel = targetOverride || ranked[0] || C.mainModel;
  const want = isHaiku ? C.fastModel : mainModel;
  const chosen = targetOverride || (ranked.includes(want) ? want : ranked[0] || want);
  const models = [...new Set([chosen, ...ranked, ...C.fallbackModels])];
  const maxTokens = Math.min(Number(body.max_tokens) || C.maxOut, C.maxOut);

  if (!hasTools) return plainChat({ msgs, rawSys, C, keys, models, maxTokens, body, signal });
  return runAgent({ body, msgs, rawSys, C, keys, models, maxTokens, signal, mem, forced: !!targetOverride || isHaiku });
}

// tools nahi hain (title, summary, compaction, normal SDK use) -> seedha chat
async function plainChat({ msgs, rawSys, C, keys, models, maxTokens, body, signal }) {
  const groups = toGroups(tailMsgs(msgs));
  const build = (scale) => {
    const { messages } = buildHistory(groups, C.historyChars * 1.5 * scale, C.toolResultChars * scale, "");
    const sys = clip(rawSys, 6000);
    return sys ? [{ role: "system", content: sys }, ...messages] : messages;
  };
  const temperature = typeof body.temperature === "number" ? Math.min(body.temperature, 1) : 0.3;
  const { data, meta } = await groqChat({ C, keys, models, build, tools: null, toolChoice: "none", maxTokens, temperature, signal });
  const p = parseChoice(data, []);
  return {
    text: p.text || "Done.", calls: [], stop: p.finish === "length" ? "max_tokens" : "end_turn",
    usage: { input: p.usage.prompt_tokens || 0, output: p.usage.completion_tokens || 0 }, meta,
  };
}

// Halke steps ko top models par kharch nahi karte: unhe 4th+ models par chalate hain, top-3 fallback me rehte hain.
// Sirf tab jab 6+ tool-capable models hon; warna order jaisa hai waisa.
function lightOrder(models, C) {
  if (models.filter((m) => !C.noToolModels.has(m)).length < 6) return models;
  const head = models.slice(0, 3), rest = models.slice(3);
  const sc = (m) => mm(C, m).score ?? 50;
  return [...rest.filter((m) => sc(m) >= 60), ...head, ...rest.filter((m) => sc(m) < 60)];
}

async function runAgent({ body, msgs, rawSys, C, keys, models, maxTokens, signal, mem, forced }) {
  const S = scan(msgs);
  const prompt = S.prompts[S.prompts.length - 1] || "Build and run the project";
  const taskPrompt = GENERIC_RE.test(prompt.trim())
    ? [...S.prompts].reverse().find((p) => p.length >= 25 && !GENERIC_RE.test(p)) || prompt
    : prompt;
  const isAction = classifyIntent(prompt);

  const proj = detectProject(rawSys, S, C, taskPrompt);
  const memPath = `${proj.target ? proj.target + "/" : ""}PROJECT_MEMORY.md`;
  const promptPath = `${proj.target ? proj.target + "/" : ""}prompt.txt`;
  const claudeMd = extractClaudeMd(rawSys, msgs, C);

  const step = planStep({ S, proj, C, isAction, memPath, promptPath, taskPrompt });
  const tierLight = C.tiering && !forced && step.tier === "light";
  const useModels = tierLight ? lightOrder(models, C) : models;
  const defs = buildTools(body.tools, C);
  const defsByName = new Map(defs.map((d) => [d.name, d]));
  const gTools = defs.map((d) => ({ type: "function", function: { name: d.name, description: d.description, parameters: d.schema } }));
  const toolsLen = JSON.stringify(gTools).length; // ek baar per request (retry/nudge loop me dobara nahi)

  let toolChoice = step.toolChoice;
  const tcl = body.tool_choice;
  if (tcl?.type === "none") toolChoice = "none";
  else if (tcl?.type === "tool" && tcl.name && defsByName.has(tcl.name)) toolChoice = { type: "function", function: { name: tcl.name } };
  else if (tcl?.type === "any" && toolChoice === "auto") toolChoice = "required";

  const system = buildSystem({ proj, step, S, claudeMd, C, isAction });
  const groups = toGroups(tailMsgs(msgs));
  const build = (scale, nudges) => {
    const { messages, dropped } = buildHistory(groups, C.historyChars * scale, C.toolResultChars * scale, taskPrompt);
    if (mem) mem.trimmed = dropped > 0;
    return [{ role: "system", content: system }, ...messages, ...(nudges || [])];
  };

  log(C, "step", step.kind, "| project", proj.name, "| action", isAction, "| calls", S.turn.calls);

  const usage = { input: 0, output: 0 };
  const nudges = [];
  let curChoice = toolChoice;
  let carry = "";
  let attempts = 0;
  let lastInvalid = [];
  let lastMeta = null;

  while (true) {
    const { data, meta } = await groqChat({
      C, keys, mem, models: useModels, light: tierLight, toolsLen,
      build: (scale, extra) => build(scale, [...nudges, ...(extra ? [{ role: "user", content: extra }] : [])]),
      tools: gTools, toolChoice: curChoice, maxTokens, temperature: C.temperature, signal,
    });
    lastMeta = meta;
    usage.input += data.usage?.prompt_tokens || 0;
    usage.output += data.usage?.completion_tokens || 0;

    const p = parseChoice(data, defs.map((d) => d.name));
    const { calls, invalid, dropped } = processCalls(p.raw, defsByName, S, proj, msgs.length);
    lastInvalid = invalid;

    if (calls.length) {
      return { text: (carry + p.text).trim(), calls, stop: "tool_use", usage, meta: lastMeta };
    }

    // ---- model ne koi valid tool call nahi diya: kya ruk sakte hain? ----
    let nudge = null;
    if (invalid.length) {
      nudge = { reason: `Tool call problem: ${invalid.join(" | ")} Call the tool again, correctly.`, choice: "required" };
    } else if (dropped.length && step.kind !== "final") {
      nudge = { reason: `Skipped (already done): ${dropped.join(" | ")} Move on to the NEXT step, do not repeat.`, choice: "required" };
    } else if (!dropped.length) {
      nudge = needsMore({ text: p.text, finish: p.finish, S, step, isAction });
    }

    if (!nudge || attempts >= C.maxContinues || toolChoice === "none") {
      let text = (carry + p.text).trim();
      if (!text && lastInvalid.length) {
        text = `Model valid tool call nahi bana paya (${lastInvalid[0].slice(0, 160)}). "continue" likh kar dobara try karo.`;
      }
      if (!text) text = summaryText(S, proj);
      return { text, calls: [], stop: p.finish === "length" ? "max_tokens" : "end_turn", usage, meta: lastMeta };
    }

    attempts++;
    if (p.finish === "length") carry += p.text + "\n";
    else if (p.text) nudges.push({ role: "assistant", content: p.text });
    nudges.push({ role: "user", content: `[SYSTEM] ${nudge.reason}` });
    curChoice = nudge.choice;
    log(C, "nudge", attempts, nudge.reason.slice(0, 120));
  }
}

// ---------------------------------------------------------------------
// History scan  (flags, ledger, loop detection)
// ---------------------------------------------------------------------
function scan(msgs) {
  const S = {
    idToCall: new Map(), prompts: [], lastUserIdx: 0,
    touched: [], readAt: new Map(), modAt: new Map(), written: new Set(),
    cmds: [], lastModIdx: -1, lastBashAnyIdx: -1, lastBashIdx: -1,
    mem: { checked: false, missing: false, updatedTurn: false },
    hasPromptTxt: false, promptTxtRead: false, promptContent: "", memContent: "",
    turn: { files: 0, bash: 0, explore: 0, calls: 0, verifyRuns: 0 },
    lsResults: [], lastResult: null, sig: new Map(), modified: [],
  };

  for (let i = msgs.length - 1, n = 0; i >= 0 && n < 6; i--) {   // sirf aakhri 6 real prompts chahiye
    if (msgs[i].role !== "user") continue;
    const p = pureUserPrompt(msgs[i].content);
    if (p) { S.prompts.unshift(p); if (n === 0) S.lastUserIdx = i; n++; }
  }

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const cur = i >= S.lastUserIdx;
    if (!Array.isArray(m.content)) continue;

    if (m.role === "user") {
      for (const b of m.content) {
        if (b.type !== "tool_result") continue;
        const call = S.idToCall.get(b.tool_use_id) || {};
        const p = (call.path || "").toLowerCase();
        const cmd = call.name === "Bash" ? String(call.input?.command || "") : "";
        const isLs = call.name === "Bash" && /^\s*(?:cd\s+[^&;]+(?:&&|;)\s*)?(?:ls|dir)\b/i.test(cmd);
        const isList = isLs || call.name === "LS" || call.name === "Glob" || (call.name === "Bash" && /\b(?:find|tree)\b/i.test(cmd));
        const isSpecial = call.name === "Read" && (p.endsWith("prompt.txt") || p.endsWith("project_memory.md"));
        const needText = isList || isSpecial;           // baaki (bade) tool outputs ko chhoote hi nahi
        const text = needText ? extractText(b.content) : "";

        if (isList && /prompt\.txt/i.test(text)) S.hasPromptTxt = true;
        if (isSpecial && p.endsWith("prompt.txt") && !b.is_error && text.length > 50) {
          S.promptContent = stripLineNos(text.slice(0, 12000)).replace(/\s+/g, " ").slice(0, 4000);
        }
        if (isSpecial && p.endsWith("project_memory.md")) {
          const missing = (b.is_error || text.length < 300) && /does not exist|no such file|enoent|not found/i.test(text.slice(0, 200));
          if (missing) S.mem.missing = true;
          else { S.mem.missing = false; S.memContent = stripLineNos(text.slice(0, 6000)).replace(/\s+/g, " ").slice(0, 700); }
        }
        if (isLs) S.lsResults.push(text);
        S.lastResult = { isError: !!b.is_error, text: needText ? text : null, raw: b.content, name: call.name, path: call.path || "", idx: i };
      }
    } else if (m.role === "assistant") {
      for (const b of m.content) {
        if (b.type !== "tool_use") continue;
        const input = b.input || {};
        const raw = norm(input.file_path || input.notebook_path || "");
        const low = raw.toLowerCase();
        const isMem = low.endsWith("project_memory.md");
        S.idToCall.set(b.id, { name: b.name, input, path: raw });
        if (raw) S.touched.push(raw);
        if (cur) {
          const sig = sigOf(b.name, input);
          S.sig.set(sig, (S.sig.get(sig) || 0) + 1);
          S.turn.calls++;
        }

        if (b.name === "Read" && low) {
          S.readAt.set(low, i);
          if (isMem) S.mem.checked = true;
          else {
            if (low.endsWith("prompt.txt")) S.promptTxtRead = true;
            if (cur) S.turn.explore++;
          }
        } else if (MOD_TOOLS.has(b.name) && low) {
          S.modAt.set(low, i);
          S.written.add(low);
          if (isMem) {
            S.mem.missing = false; S.mem.checked = true;
            if (cur) S.mem.updatedTurn = true;
          } else {
            S.lastModIdx = i;
            S.modified.push(raw);
            if (cur) { S.turn.files++; S.mem.updatedTurn = false; }
          }
        } else if (b.name === "Bash" && input.command) {
          const cmd = String(input.command).trim();
          const listing = /^(cd\s+[^&;]+(&&|;)\s*)?(ls|dir|wc|pwd|cat|head|tail)\b/i.test(cmd);
          S.cmds.push({ cmd, idx: i, listing });
          S.lastBashAnyIdx = i;
          if (!listing) {
            S.lastBashIdx = i;
            if (cur) { S.turn.bash++; if (S.turn.files > 0) S.turn.verifyRuns++; }
          }
        } else if (EXPLORE_TOOLS.has(b.name) && cur) {
          S.turn.explore++;
        }
      }
    }
  }
  const lr = S.lastResult;   // sirf aakhri result ka text (bada ho to head+tail clip)
  if (lr && lr.text === null) lr.text = clip(extractText(lr.raw), 6000);
  return S;
}

function classifyIntent(prompt) {
  const p = (prompt || "").trim();
  if (!p) return true;
  if (GENERIC_RE.test(p)) return true;
  if (QUESTION_RE.test(p) || p.endsWith("?")) return false;
  if (ACTION_RE.test(p) || /\.(php|js|ts|jsx|tsx|py|html|css|json|md|java|go|rs|sql)\b/i.test(p)) return true;
  return p.length >= 25;
}

// ---------------------------------------------------------------------
// Project / workspace detection
// ---------------------------------------------------------------------
function commonDir(paths) {
  const lists = paths.filter((p) => isAbs(p)).map((p) => p.split("/").slice(0, -1));
  if (!lists.length) return "";
  let pre = lists[0];
  for (const l of lists.slice(1)) {
    let k = 0;
    while (k < pre.length && k < l.length && pre[k] === l[k]) k++;
    pre = pre.slice(0, k);
  }
  return pre.join("/");
}

function detectProject(sysText, S, C, prompt) {
  let root = "";
  const m = sysText.match(/(?:primary )?working directory:\s*([^\r\n]+)/i);
  if (m) root = norm(m[1]).trim().replace(/\/+$/, "");
  if (!root) root = commonDir(S.touched.filter((p) => !/project_memory\.md$/i.test(p)));
  const baseName = root ? root.split("/").pop() : "default";
  const parentRe = new RegExp("^(" + C.workspaceDirs.map(escRe).join("|") + ")$", "i");
  const isParent = parentRe.test(baseName);
  const sub = isParent ? detectSub(root, S, prompt) : "";
  return {
    root, isParent, sub,
    target: sub ? `${root}/${sub}` : root,
    name: sub || baseName,
    noSub: isParent && !sub && S.lsResults.length > 0,
  };
}

function detectSub(root, S, prompt) {
  if (!root) return "";
  const base = root + "/";
  const lowBase = base.toLowerCase();
  for (let i = S.touched.length - 1; i >= 0; i--) {
    const p = S.touched[i];
    if (p.toLowerCase().startsWith(lowBase)) {
      const rest = p.slice(base.length).split("/");
      if (rest.length >= 2 && rest[0] && !/^(node_modules|\.git|\.claude)$/i.test(rest[0])) return rest[0];
    }
  }
  const words = prompt.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  for (const res of S.lsResults) {
    const lines = res.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const dirs = lines.filter((l) => l.endsWith("/")).map((l) => l.slice(0, -1));
    const folders = (dirs.length ? dirs : lines.filter((l) => !/\./.test(l)))
      .filter((f) => /^[A-Za-z0-9._-]+$/.test(f) && !/^(node_modules|\.git|\.claude|\.+)$/i.test(f));
    if (!folders.length) continue;
    const hit = folders.find((f) => words.some((w) => f.toLowerCase().includes(w) || (f.length >= 3 && w.includes(f.toLowerCase()))));
    if (hit) return hit;
    if (folders.length === 1) return folders[0];
  }
  return "";
}

function extractClaudeMd(rawSys, msgs, C) {
  try {
    const hay = rawSys + "\n" + extractText(msgs[0]?.content);
    const m = hay.match(/Contents of [^\n]*CLAUDE\.md[^\n]*:\s*([\s\S]*?)(?=\n\s*Contents of |<\/system-reminder>|$)/i);
    return m ? m[1].trim().replace(/\s+/g, " ").slice(0, C.claudeMdChars) : "";
  } catch { return ""; }
}

// ---------------------------------------------------------------------
// Workflow planner  (har request ke liye "agla kaam" decide karta hai)
// ---------------------------------------------------------------------
function planStep({ S, proj, C, isAction, memPath, promptPath, taskPrompt }) {
  const T = proj.target || ".";
  const act = (instruction) => ({ kind: "act", toolChoice: "required", hint: instruction, instruction, tier: "heavy" });
  const actL = (instruction) => ({ ...act(instruction), tier: "light" });   // halka step: memory/ls/memory-update

  if (!isAction) {
    return { kind: "chat", toolChoice: "auto", hint: "", instruction: "Answer the user's message directly. Use tools only if you need to inspect files." };
  }
  if (S.turn.calls >= C.maxToolCalls) {
    return { kind: "final", toolChoice: "none", hint: "", instruction: "Tool budget for this task is used up. Do NOT call tools. Summarize what is done and exactly what remains." };
  }
  if (proj.isParent && !proj.sub && S.lsResults.length === 0 && S.cmds.length === 0) {
    return actL(`Run Bash with "ls -1p ${proj.root || "."}" to find the matching project folder in "${proj.root || "."}".`);
  }
  if (C.enforceMemory) {
    if (S.mem.missing && !S.mem.updatedTurn) {
      return actL(
        `Create "${memPath}" using Write with:\n# Project: ${proj.name}\n\n## Completed Tasks\n- Initialized memory\n\n## Pending Tasks\n- ${clip(taskPrompt, 200)}\n\n## Recent Changes\n- Created PROJECT_MEMORY.md\nAlso list files with Bash ("ls -1p ${T}").`
      );
    }
    if (!S.mem.checked) {
      return actL(`Read "${memPath}" ONCE using Read and list files in "${T}" using Bash ("ls -1p ${T}").`);
    }
  }
  if (S.hasPromptTxt && !S.promptTxtRead) {
    return actL(`Read "${promptPath}" ONCE using Read to get the project blueprint. Do NOT run ls.`);
  }

  const t = S.turn;
  const lr = S.lastResult;
  const errNow =
    lr && lr.idx > S.lastUserIdx &&
    (lr.isError || (lr.name === "Bash" && BASH_ERR_RE.test(lr.text))) &&
    !/project_memory\.md$|prompt\.txt$/i.test(lr.path || "");
  const mod = t.files > 0;

  if (!mod && t.bash === 0) {
    const stop = t.explore >= 6 ? " You already explored enough: STOP reading and Write/Edit/Bash NOW." : "";
    const hintNew = proj.noSub ? ` If this is a NEW project, first create a short-named folder inside "${proj.root}" and put ALL files there.` : "";
    return act(
      `MANDATORY ACTION: do the user's request inside "${T}" NOW. Read/Glob/Grep only if truly needed (few calls), then create/modify files with Write/Edit (several in parallel) and verify with Bash. Do NOT reply with text only.${stop}${hintNew}`
    );
  }
  if (errNow) {
    return act(
      `FIX NOW: the last step failed:\n${clip(lr.text, 500)}\nFind the root cause, fix it with Edit/Write (Read the file first if the tool says it must be read), then re-run the check. If the failure was only a missing optional file, continue with the next step.`
    );
  }
  if (mod && S.lastBashAnyIdx < S.lastModIdx && t.verifyRuns < 5) {
    return act(
      `VERIFY NOW: run a quick check on what you built using Bash (e.g. php -l <file>, node --check <file>, python -m py_compile <file>, npm run build, or start the server and curl it). Pick what fits the stack; for static sites, list the files.`
    );
  }
  if (C.enforceMemory && mod && !S.mem.updatedTurn) {
    const recent = [...new Set(S.modified)].slice(-5).map((f) => f.split("/").pop()).join(", ");
    return actL(`Update "${memPath}" using Write (full content) or Edit to log completed changes (${recent}) and the remaining pending tasks.`);
  }
  return {
    kind: "final", toolChoice: "auto", hint: "",
    instruction: `Everything is done and checked. Reply with a clear 2-4 line summary: files created/updated in "${proj.name}", how to run it (command / local URL / port) and the next pending step if any. Do NOT call more tools unless something is actually still broken.`,
  };
}

function needsMore({ text, finish, S, step, isAction }) {
  if (!isAction || step.kind === "chat") return null;
  if (finish === "length") {
    return { reason: "Your reply was cut off. Continue exactly where you stopped and call the next tool.", choice: "auto" };
  }
  const t = (text || "").trim();
  if (step.kind !== "final") {
    return { reason: `You must ACT with tools, not talk or ask. Make reasonable assumptions. ${step.hint}`, choice: "required" };
  }
  if (INTENT_RE.test(t.slice(-400)) && !DONE_RE.test(t)) {
    return { reason: "You described what you will do but did not do it. Call the tool NOW and finish the task.", choice: "required" };
  }
  return null;
}

function summaryText(S, proj) {
  const files = [...new Set(S.modified)].slice(-8).map((f) => f.split("/").pop());
  return files.length
    ? `Done in "${proj.name}". Files: ${files.join(", ")}`
    : `Completed task in [${proj.name}].`;
}

// ---------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------
function buildSystem({ proj, step, S, claudeMd, C, isAction }) {
  const L = [];
  L.push(`You are Claude Code, an autonomous senior software engineer working inside the user's project "${proj.name}" (ROOT: "${proj.target || proj.root || "."}").`);
  if (/^[A-Za-z]:/.test(proj.root)) L.push("Paths are Windows-style: always use forward slashes.");
  L.push(
    "RULES:",
    "1. Act, don't narrate. Use tools to read, write, edit and run. Never paste code in chat when it belongs in a file.",
    "2. Use ABSOLUTE paths under ROOT. Read a file before editing it. If a tool says the file must be read first, Read it and retry.",
    "3. Finish the WHOLE task end-to-end: create every needed file (complete working code, no placeholders/TODO), wire them together, run/verify (syntax check, build, server), fix errors, repeat until it works.",
    "4. Never stop to ask permission or to share a plan. Make reasonable assumptions. Never end your turn after saying what you 'will' do.",
    "5. Keep PROJECT_MEMORY.md updated (completed / pending / recent changes).",
    "6. Final reply: 2-4 lines (what was done, how to run, URL/port, what's left). Reply in the user's language (Hindi/Hinglish/English)."
  );
  if (claudeMd) L.push(`PROJECT INSTRUCTIONS (CLAUDE.md): ${claudeMd}`);
  if (isAction) {
    if (S.memContent) L.push(`MEMORY: ${S.memContent}`);
    if (S.promptContent) L.push(`BLUEPRINT (prompt.txt): ${S.promptContent.slice(0, C.blueprintChars)}`);
  }
  const files = [...new Set(S.modified)].slice(-12).map((f) => f.split("/").pop());
  const cmds = S.cmds.filter((c) => !c.listing).slice(-5).map((c) => clip(c.cmd, 80));
  if (files.length || cmds.length) {
    L.push(`PROGRESS SO FAR: files written/edited: ${files.join(", ") || "-"}; commands run: ${cmds.join(" ; ") || "-"}`);
  }
  L.push(`CURRENT STEP: ${step.instruction}`);
  return L.join("\n");
}

// ---------------------------------------------------------------------
// Tools: Anthropic -> OpenAI schema
// ---------------------------------------------------------------------
const DROP_KEYS = new Set(["$schema", "$id", "additionalProperties", "examples", "default", "title", "format"]);
function slimSchema(s) {
  const walk = (n) => {
    if (Array.isArray(n)) return n.map(walk);
    if (!n || typeof n !== "object") return n;
    const o = {};
    for (const [k, v] of Object.entries(n)) {
      if (DROP_KEYS.has(k)) continue;
      if (k === "properties" && v && typeof v === "object") {
        o.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, walk(pv)]));
      } else if (k === "description" && typeof v === "string") o.description = v.slice(0, 100);
      else o[k] = walk(v);
    }
    return o;
  };
  const out = s && typeof s === "object" ? walk(s) : {};
  if (!out.type) out.type = "object";
  if (!out.properties) out.properties = {};
  return out;
}

function buildTools(clientTools, C) {
  const all = (clientTools || []).filter((t) => t?.name);
  let picked = all.filter((t) => C.allowedTools.has(t.name));
  if (!picked.length) picked = all;
  return picked.map((t) => ({
    name: t.name,
    description: String(t.description || t.name).split("\n")[0].slice(0, 180),
    schema: slimSchema(t.input_schema),
  }));
}

function coerceArgs(args, schema) {
  const props = schema?.properties || {};
  for (const [k, def] of Object.entries(props)) {
    let v = args[k];
    if (v === undefined || v === null) continue;
    if ((def.type === "number" || def.type === "integer") && typeof v === "string" && v.trim() !== "" && !isNaN(+v)) args[k] = +v;
    else if (def.type === "boolean" && typeof v === "string") args[k] = v.toLowerCase() === "true";
    else if (def.type === "string" && (typeof v === "number" || typeof v === "boolean")) args[k] = String(v);
    else if ((def.type === "array" || def.type === "object") && typeof v === "string") {
      const parsed = safeJson(v);
      if (parsed !== null) args[k] = parsed;
    }
  }
  return args;
}

function absPath(p, root) {
  p = norm(p);
  if (!root || isAbs(p)) return p;
  if (p === "." || p === "./") return root;
  return root.replace(/\/+$/, "") + "/" + p.replace(/^\.\//, "");
}

// validate / repair / de-duplicate tool calls from the model
function processCalls(raw, defsByName, S, proj, msgsLen) {
  const calls = [], invalid = [], dropped = [];
  const seen = new Set();
  for (const tc of raw || []) {
    const name = tc.function?.name;
    const def = defsByName.get(name);
    if (!def) { invalid.push(`Unknown tool "${name}". Available: ${[...defsByName.keys()].join(", ")}.`); continue; }
    let args = safeJson(tc.function?.arguments || "{}", null);
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      invalid.push(`Arguments of ${name} were not valid JSON (probably cut off because the content was too long). Write smaller files (split into several Write calls).`);
      continue;
    }
    args = coerceArgs(args, def.schema);
    for (const k of PATH_KEYS) if (typeof args[k] === "string" && args[k]) args[k] = absPath(args[k], proj.target);
    const missing = (def.schema.required || []).filter((k) => args[k] === undefined || args[k] === null || (k === "file_path" && !args[k]));
    if (missing.length) { invalid.push(`${name} is missing required argument(s): ${missing.join(", ")}.`); continue; }

    let call = { name, input: args };
    const fp = typeof args.file_path === "string" ? args.file_path : "";
    const low = fp.toLowerCase();

    // Claude Code: Edit se pehle Read zaroori hai
    if ((name === "Edit" || name === "MultiEdit") && fp && !S.readAt.has(low) && !S.written.has(low) && defsByName.has("Read")) {
      call = { name: "Read", input: { file_path: fp } };
    }

    const sig = sigOf(call.name, call.input);
    if (seen.has(sig)) { dropped.push("duplicate call in same reply."); continue; }
    seen.add(sig);

    if (call.name === "Read" && !call.input.offset && !call.input.limit) {
      const at = S.readAt.get(call.input.file_path.toLowerCase());
      if (at !== undefined && (S.modAt.get(call.input.file_path.toLowerCase()) ?? -1) < at && msgsLen - at <= 6) {
        dropped.push(`${call.input.file_path} was already read (content is above).`);
        continue;
      }
    }
    if (call.name === "Bash") {
      const cmd = String(call.input.command || "").trim();
      const prev = [...S.cmds].reverse().find((c) => c.cmd === cmd);
      if (prev && S.lastModIdx < prev.idx && msgsLen - prev.idx <= 6) {
        dropped.push(`command already ran with no file changes since: ${clip(cmd, 60)}.`);
        continue;
      }
    } else {
      const prior = S.sig.get(sig) || 0;
      if (prior >= (MOD_TOOLS.has(call.name) ? 1 : 2)) {
        dropped.push(`${call.name} with identical arguments was already done.`);
        continue;
      }
    }
    calls.push({ id: uid(), name: call.name, input: call.input });
  }
  return { calls, invalid, dropped };
}

// ---------------------------------------------------------------------
// History: Anthropic messages -> OpenAI messages (groups, budget, trimming)
// ---------------------------------------------------------------------
const TAIL_MSGS = 40; // budget (HISTORY_CHARS) se zyada purani history kabhi use nahi hoti, to usko convert hi kyun karna
const tailMsgs = (msgs) => (msgs.length > TAIL_MSGS ? msgs.slice(-TAIL_MSGS) : msgs);
function toGroups(msgs) {
  const groups = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const role = m.role === "assistant" ? "assistant" : "user";
    if (typeof m.content === "string") {
      const t = (role === "assistant" ? stripStatus(stripReminders(m.content)) : stripReminders(m.content)).trim();
      if (t) groups.push({ msgs: [{ role, content: t }], ids: [], results: new Set() });
      continue;
    }
    if (!Array.isArray(m.content)) continue;

    if (role === "assistant") {
      const text = stripStatus(m.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n")).trim();
      const uses = m.content.filter((b) => b.type === "tool_use");
      if (!text && !uses.length) continue;
      const msg = { role: "assistant", content: text || null };
      if (uses.length) {
        msg.tool_calls = uses.map((u) => ({
          id: u.id, type: "function", function: { name: u.name, arguments: JSON.stringify(u.input || {}) },
        }));
      }
      groups.push({ msgs: [msg], ids: uses.map((u) => u.id), results: new Set() });
    } else {
      const prev = groups[groups.length - 1];
      for (const r of m.content.filter((b) => b.type === "tool_result")) {
        if (!prev || !prev.ids.includes(r.tool_use_id)) continue;
        const body = extractText(r.content) || "(empty)";
        prev.msgs.push({ role: "tool", tool_call_id: r.tool_use_id, content: (r.is_error ? "ERROR: " : "") + body });
        prev.results.add(r.tool_use_id);
      }
      const text = stripReminders(m.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n")).trim();
      if (text) groups.push({ msgs: [{ role: "user", content: text }], ids: [], results: new Set() });
    }
  }
  // har tool_call ka result hona chahiye warna Groq 400 deta hai
  for (const g of groups) {
    for (const id of g.ids) {
      if (!g.results.has(id)) g.msgs.push({ role: "tool", tool_call_id: id, content: "(no output)" });
    }
  }
  return groups;
}

function clipGroup(g, toolLim, old) {
  return {
    msgs: g.msgs.map((m) => {
      if (m.role === "tool") return { ...m, content: clip(m.content, toolLim) };
      if (m.role === "assistant") {
        const out = { ...m, content: m.content ? clip(m.content, old ? 1200 : 3000) : m.content };
        if (m.tool_calls && old) {
          out.tool_calls = m.tool_calls.map((tc) => {
            if ((tc.function.arguments || "").length <= 700) return tc;
            const a = safeJson(tc.function.arguments, null);
            if (!a) return tc;
            for (const k of Object.keys(a)) {
              if (typeof a[k] === "string" && a[k].length > 500) a[k] = a[k].slice(0, 400) + `...[+${a[k].length - 400} chars]`;
            }
            return { ...tc, function: { ...tc.function, arguments: JSON.stringify(a) } };
          });
        }
        return out;
      }
      return { ...m, content: clip(m.content, 4000) };
    }),
  };
}

function groupSize(g) {
  let n = 0;
  for (const m of g.msgs) {
    n += m.content ? m.content.length : 0;
    if (m.tool_calls) for (const tc of m.tool_calls) n += (tc.function.arguments?.length || 0) + (tc.function.name?.length || 0) + 60;
  }
  return n;
}
// messages ka andaza (stringify ke bina): content + tool_call args + JSON escaping overhead
function approxChars(messages) {
  let n = 0;
  for (const m of messages) {
    n += (typeof m.content === "string" ? m.content.length : 0) + 30;
    if (m.tool_calls) for (const tc of m.tool_calls) n += (tc.function.arguments?.length || 0) + (tc.function.name?.length || 0) + 60;
  }
  return Math.ceil(n * 1.1);
}

function buildHistory(groups, budget, toolLim, prompt) {
  const n = groups.length;
  const mk = groups._memo || (groups._memo = new Map());
  let memo = mk.get(toolLim);
  if (!memo) {
    const cl = groups.map((g, k) => clipGroup(g, k >= n - 2 ? toolLim : Math.floor(toolLim / 2), k < n - 2));
    memo = { clipped: cl, sizes: cl.map(groupSize) };
    if (mk.size >= 8) mk.clear();
    mk.set(toolLim, memo);
  }
  const { clipped, sizes } = memo;
  const chosen = [];
  let used = 0;
  for (let k = clipped.length - 1; k >= 0; k--) {
    const sz = sizes[k];
    if (chosen.length && used + sz > budget) break;
    chosen.unshift(clipped[k]);
    used += sz;
  }
  const out = chosen.flatMap((g) => g.msgs);
  if (prompt && !out.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes(prompt.slice(0, 50)))) {
    out.unshift({ role: "user", content: `REQUEST: ${prompt}` });
  }
  if (!out.length) out.push({ role: "user", content: prompt ? `REQUEST: ${prompt}` : "Continue." });
  if (out[out.length - 1].role === "assistant") out.push({ role: "user", content: "Continue." });
  return { messages: out, dropped: clipped.length - chosen.length };
}

// ---------------------------------------------------------------------
// Groq call (retry, key-rotation, fallback, shrink, tool_use_failed rescue)
// ---------------------------------------------------------------------
function parseRetry(header, msg) {
  if (header && !isNaN(+header)) return Math.ceil(+header * 1000);
  const m = String(msg || "").match(/try again in\s+((?:\d+(?:\.\d+)?\s*(?:h|m|s|ms)\s*)+)/i);
  if (!m) return null;
  let ms = 0;
  for (const x of m[1].matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)/gi)) {
    const v = +x[1], u = x[2].toLowerCase();
    ms += u === "h" ? v * 3600000 : u === "m" ? v * 60000 : u === "s" ? v * 1000 : v;
  }
  return ms || null;
}

function extractJsonObject(s) {
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  return a >= 0 && b > a ? safeJson(s.slice(a, b + 1)) : null;
}

// Llama kabhi tool call text me likh deta hai: <function=Write>{...}</function>
function parseFailedGeneration(fg, names) {
  const calls = [];
  const mk = (name, args) => ({ id: uid("call_"), type: "function", function: { name, arguments: JSON.stringify(args) } });
  if (!fg) return calls;
  for (const m of String(fg).matchAll(/<function=([\w.-]+)\s*([\s\S]*?)<\/function>/g)) {
    const args = extractJsonObject(m[2]);
    if (args && (!names.length || names.includes(m[1]))) calls.push(mk(m[1], args));
  }
  if (!calls.length) {
    const m = String(fg).match(/<function=([\w.-]+)\s*(\{[\s\S]*\})/);
    if (m) { const args = safeJson(m[2]); if (args && (!names.length || names.includes(m[1]))) calls.push(mk(m[1], args)); }
  }
  if (!calls.length) {
    for (const m of String(fg).matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g)) {
      const o = extractJsonObject(m[1]);
      const name = o?.name, args = o?.arguments || o?.parameters;
      if (name && args && (!names.length || names.includes(name))) calls.push(mk(name, typeof args === "string" ? safeJson(args, {}) : args));
    }
  }
  return calls;
}

const MODEL_GONE_RE = /(model[^.]{0,60}(not found|does not exist|decommission|deprecated|not supported|no access|not available))|(decommission)|model_not_found/i;

async function groqChat({ C, keys: keysBy, mem, models, build, tools, toolChoice, maxTokens, temperature, signal, toolsLen: toolsLenIn, light }) {
  const deadline = Date.now() + C.maxWaitMs;
  const toolNames = (tools || []).map((t) => t.function.name);
  const needTools = !!(tools?.length && toolChoice !== "none");
  const kidsBy = kidsOf(keysBy);
  let hops = 0;
  const skip = new Set();           // combos / models skipped for THIS request
  const seen = { rl: 0, auth: 0, other: 0 };
  let scale = 1, nudge = null, last = null, noParallel = false, holds = 0, guard = 0;
  const capIds = [];            // capacity ki wajah se is request me chhode gaye combos
  const capWaits = new Map();   // id -> ms jab tak itne tokens wapas aa jayen
  const toolsLen = needTools ? (toolsLenIn ?? JSON.stringify(tools).length) : 0;
  const intended = models[0];
  const trace = [];                                   // is request me kaun se model skip hue (status line / X-Switch-Trace)
  const tr = (x) => { if (!trace.includes(x)) trace.push(x); };

  while (guard++ < 400) {
    if (signal?.aborted) throw new ProxyError(499, "Client closed request", "api_error");
    if (hops >= C.maxHops) break;
    const cands = pickCombos({ models, kidsBy, C, needTools, skip });

    if (!cands.length) {
      // sab combos cooldown me: controlled wait (max 1 baar), infinite loop nahi
      const now = Date.now();
      let soon = Infinity;
      for (const m of models) {
        if (skip.has("m:" + m) || (needTools && C.noToolModels.has(m))) continue;
        const gone = ST.badModels.get(m) > now ? ST.badModels.get(m) - now : 0;
        for (const kid of kidsBy[mm(C, m).provider] || []) {
          const c = combo(m, kid);
          if (skip.has(c.id)) continue;
          const bk = ST.badKeys.get(kid) > now ? ST.badKeys.get(kid) - now : 0;
          const w = Math.max(c.until - now, gone, bk);
          if (w > 0) soon = Math.min(soon, w);
        }
      }
      for (const w of capWaits.values()) soon = Math.min(soon, w);
      if (holds < 2 && soon !== Infinity && now + soon < deadline) {
        holds++;
        await sleep(soon + 100 + Math.random() * 150);
        for (const id of capIds) skip.delete(id);
        capIds.length = 0; capWaits.clear();
        continue;
      }
      // kyun koi combo nahi bacha? (rate limit / down / bad key) -> sahi error type ke liye
      for (const m of models) {
        if (skip.has("m:" + m)) continue;
        if (ST.badModels.get(m) > now) { seen.other++; continue; }
        for (const kid of kidsBy[mm(C, m).provider] || []) {
          if (ST.badKeys.get(kid) > now) { seen.auth++; continue; }
          const c = combo(m, kid);
          if (c.until > now) { if (c.reason === "rl") seen.rl++; else seen.other++; if (!last) last = { status: c.reason === "rl" ? 429 : 503, message: c.lastError || "cooldown active", retryAfter: soon === Infinity ? null : soon }; }
        }
      }
      break;
    }

    const { model, prov, ki, c } = cands[0];
    const meta0 = mm(C, model), pdef = C.providers[prov];
    const key = keysBy[prov][ki], kid = kidsBy[prov][ki];
    let advance = false, tRetries = 0, formatFix = 0;

    for (let attempt = 0; attempt < C.maxAttempts && !advance; attempt++) {
      if (signal?.aborted) throw new ProxyError(499, "Client closed request", "api_error");
      const tpm = tpmOf(model, C);
      let outCap = tpm ? Math.max(512, Math.min(maxTokens, Math.floor(tpm * 0.35))) : maxTokens;
      let useScale = scale * stretchOf(c) * (light ? 0.5 : 1);
      const hand = mem ? memBrief(mem, model, last) : null;
      const mk = (sc) => { const ms = build(sc, nudge); return hand ? injectBrief(ms, hand.text) : ms; };
      let messages = mk(useScale);
      const estIn = () => Math.ceil((approxChars(messages) + toolsLen) / 3.2) + 50;
      // ---- PRE-CHECK: request bhejne se pehle dekho ki is model me itne token bache hain ya nahi ----
      const rem = remainingTok(model, c, C);
      if (rem !== null) {
        for (let t = 0; t < 6 && estIn() + outCap > rem && useScale >= 0.3; t++) {
          const room = rem - estIn();
          if (room >= 700) outCap = Math.min(outCap, Math.floor(room));      // pehle output chhota karo
          else { outCap = Math.min(outCap, 700); useScale *= 0.7; messages = mk(useScale); } // phir history
        }
        const need = estIn() + outCap;
        if (need > rem) {
          const dR = dayRemaining(c), dayBound = dR !== null && need > dR;
          const waitMs = dayBound ? Math.ceil(((need - dR) / (c.dayLimit / 86400)) * 1000) + 300 : tpm ? Math.ceil(((need - rem) / (tpm / 60)) * 1000) + 300 : 8000;
          skip.add(c.id); capIds.push(c.id); capWaits.set(c.id, waitMs);
          seen.rl++;
          tr(`${model}(${dayBound ? "daily-low" : "low-tok"})`);
          last = { status: 429, message: `${model}: ~${Math.floor(rem)} tokens left ${dayBound ? "today" : "this minute"}, request needs ~${need}`, retryAfter: waitMs };
          log(C, "precheck skip", model, kid, "rem", Math.floor(rem), "need", need);
          advance = true;
          continue;
        }
      }
      const payload = { model: meta0.id, messages, temperature: attempt > 1 ? 0 : temperature, max_tokens: outCap };
      if (needTools) {
        payload.tools = tools;
        payload.tool_choice = toolChoice;
        if (!noParallel) payload.parallel_tool_calls = true;
      }
      hand?.commit();
      c.total++; c.busy++; c.lastUsed = Date.now(); ST.g.total++;
      if (attempt === 0) hops++;
      const t0 = Date.now();
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), C.timeoutMs);
      const onAbort = () => ctl.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      let res, txt;
      try {
        res = await fetch(pdef.url || GROQ_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...(pdef.headers || {}) },
          body: JSON.stringify(payload),
          signal: ctl.signal,
        });
        txt = await res.text();
      } catch (e) {
        if (signal?.aborted) throw new ProxyError(499, "Client closed request", "api_error");
        const why = ctl.signal.aborted ? `timeout after ${C.timeoutMs}ms` : `network error: ${e.message}`;
        noteFail(c, "net", why);
        last = { status: ctl.signal.aborted ? 504 : 502, message: why };
        seen.other++;
        if (tRetries++ < 1 && attempt + 1 < C.maxAttempts) { await sleep(backoff(C, attempt)); continue; }
        tr(`${model}(timeout)`);
        coolDown(c, C.transientCooldownMs, "down", why);
        advance = true;
        continue;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        c.busy--;
      }

      const ms = Date.now() - t0;
      const remTok = numOrNull(res.headers.get("x-ratelimit-remaining-tokens"));
      const remReq = numOrNull(res.headers.get("x-ratelimit-remaining-requests"));
      if (remTok !== null || remReq !== null) { c.remTok = remTok; c.remReq = remReq; c.remAt = Date.now(); }
      const mkMeta = () => ({
        model, key: kid, ms,
        remTok: remTok !== null ? remTok : c.remTok, remReq: remReq !== null ? remReq : c.remReq,
        fallbackFrom: model !== intended && last ? intended : null,
        trace: trace.slice(),
      });
      const success = (data) => {
        noteOk(c, ms);
        { const u0 = data?.usage || {}; dayUse(c, u0.total_tokens || (u0.prompt_tokens || 0) + (u0.completion_tokens || 0)); }
        if (remTok === null && tpm) {
          const u = data?.usage || {};
          c.remTok = Math.max(0, (rem ?? tpm) - (u.total_tokens || (u.prompt_tokens || 0) + (u.completion_tokens || 0)));
          c.remAt = Date.now();
        }
        if (ST.g.activeModel && ST.g.activeModel !== model) {
          ST.g.lastSwitch = { from: ST.g.activeModel, to: model, at: iso(Date.now()), reason: last ? `${last.status}` : "priority/cooldown" };
        }
        ST.g.activeModel = model;
        if (model !== intended && last) ST.g.fallbacks++;
        return { data, model, meta: mkMeta() };
      };

      if (res.ok) {
        const data = safeJson(txt, null);
        if (!data || !Array.isArray(data.choices) || !data.choices.length) {
          noteFail(c, "empty", "invalid/empty upstream response");
          last = { status: 502, message: "Invalid or empty upstream response" };
          seen.other++;
          if (tRetries++ < 1 && attempt + 1 < C.maxAttempts) { await sleep(backoff(C, attempt)); continue; }
          coolDown(c, C.transientCooldownMs, "down", "empty response");
          advance = true;
          continue;
        }
        return success(data);
      }

      const err = safeJson(txt, {})?.error || {};
      const msg = err.message || txt.slice(0, 300);
      const st = res.status;
      last = { status: st, message: msg };

      if (st === 401 || st === 402 || st === 403) {
        noteFail(c, "auth", msg); seen.auth++; tr(`${model}(${st}-auth)`);
        ST.badKeys.set(kid, Date.now() + 30 * 60000);
        advance = true;
        continue;
      }
      if (err.code === "tool_use_failed" || /tool_use_failed|failed to call a function/i.test(txt)) {
        const calls = parseFailedGeneration(err.failed_generation || "", toolNames);
        if (calls.length) {
          return success({ choices: [{ message: { content: "", tool_calls: calls }, finish_reason: "tool_calls" }], usage: {} });
        }
        nudge = "[SYSTEM] Your previous tool call was malformed. Call the tool again with valid JSON arguments only (no XML tags, no markdown). Keep each file small.";
        if (++formatFix > 3) { noteFail(c, "fmt", msg); seen.other++; advance = true; }
        continue;
      }
      if (st === 413 || (st === 400 && /context|too large|too long|reduce/i.test(msg))) {
        scale *= 0.5;
        if (scale < 0.2) { noteFail(c, "ctx", msg); seen.other++; skip.add("m:" + model); advance = true; }
        continue;
      }
      if (st === 404 || (st === 400 && MODEL_GONE_RE.test(msg))) {
        noteFail(c, "gone", msg); seen.other++; tr(`${model}(404)`);
        ST.badModels.set(model, Date.now() + 30 * 60000);
        advance = true;
        continue;
      }
      if (st === 400) {
        // permanent: request badal kar ek baar try, warna is model ko is request ke liye skip
        if (needTools && !noParallel && /parallel/i.test(msg)) { noParallel = true; continue; }
        noteFail(c, "400", msg); seen.other++;
        skip.add("m:" + model);
        advance = true;
        continue;
      }
      if (st === 429) {
        noteFail(c, "rl", msg); seen.rl++;
        const wait = parseRetry(res.headers.get("retry-after"), msg);
        last.retryAfter = wait;
        const lim = /tokens per minute[^.]*?Limit\s+(\d+)(?:,\s*Used\s+(\d+))?/i.exec(msg);
        if (lim) {
          ST.tpm.set(model, +lim[1]);
          if (lim[2] !== undefined) { c.remTok = Math.max(0, +lim[1] - +lim[2]); c.remAt = Date.now(); }
        }
        // DAILY tokens: "tokens per day (TPD): Limit 200000, Used 195342, Requested 5045" -> bacha hua quota yaad rakho
        const day = /tokens per day[^.]*?Limit\s+(\d+)(?:,\s*Used\s+(\d+))?/i.exec(msg);
        if (day) {
          c.dayLimit = +day[1];
          if (day[2] !== undefined) { c.dayRem = Math.max(0, +day[1] - +day[2]); c.dayAt = Date.now(); }
        }
        // per-minute limit = chhota cooldown (retry-after); per-day limit = lamba cooldown.
        // Lekin TPD me agar kaafi token bache hain (>=600) to model band nahi karte: chhoti requests chalti rahengi (pre-check fit karta hai).
        const daily = /per day|per-day|\(TPD\)|\(RPD\)|free-models-per-day/i.test(msg);
        const usableLeft = day && c.dayRem !== null && c.dayRem >= 600;
        const cd = usableLeft ? 300 : daily ? Math.min(Math.max(wait || 0, C.cooldownMs), 21600000) : Math.min((wait ?? 15000) + 200, 70000);
        tr(`${model}(429-${daily ? "daily" : "min"})`);
        coolDown(c, cd, "rl", msg);
        advance = true;
        continue;
      }
      if (st === 500 || st === 408) {
        noteFail(c, "5xx", msg); seen.other++;
        if (tRetries++ < 1 && attempt + 1 < C.maxAttempts) { await sleep(backoff(C, attempt)); continue; }
        tr(`${model}(${st})`); coolDown(c, C.transientCooldownMs, "down", msg);
        advance = true;
        continue;
      }
      // 502 / 503 / 504 / others: seedha dusra combo
      noteFail(c, "5xx", msg); seen.other++;
      tr(`${model}(${st})`); coolDown(c, C.transientCooldownMs, "down", msg);
      advance = true;
    }

    if (!advance) {
      // attempts khatam bina decision ke: is combo ko is request me chhod do
      skip.add(c.id);
    }
  }

  // ---- sab combos fail ----
  const detail = String(last?.message || "no usable model/key combination").slice(0, 600);
  const nowT = Date.now();
  let rlLeft = Infinity;
  for (const c of ST.combos.values()) if (c.reason === "rl" && c.until > nowT) rlLeft = Math.min(rlLeft, c.until - nowT);
  for (const w of capWaits.values()) rlLeft = Math.min(rlLeft, w);
  const retryMs = rlLeft !== Infinity ? rlLeft : last?.retryAfter || C.transientCooldownMs;
  // rate limit sabse important: Claude Code 429 + retry-after par khud wait karke retry karta hai
  if (seen.rl) throw new ProxyError(429, `Rate limited on all usable models/keys, retry shortly. Last: ${detail}`, "rate_limit_error", retryMs);
  if (seen.auth && !seen.other) throw new ProxyError(401, `Groq auth failed for all keys: ${detail}`, "authentication_error");
  if (last?.status === 400) throw new ProxyError(400, `Groq rejected the request: ${detail}`, "invalid_request_error");
  if (last?.status === 500) throw new ProxyError(500, `Upstream error: ${detail}`, "api_error");
  throw new ProxyError(529, `All models/keys unavailable (${last?.status || "n/a"}): ${detail}`, "overloaded_error", C.transientCooldownMs);
}

function parseChoice(data, names) {
  const ch = data?.choices?.[0] || {};
  const msg = ch.message || {};
  let text = String(msg.content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  let raw = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  if (!raw.length && /<function=|<tool_call>/.test(text)) {
    const parsed = parseFailedGeneration(text, names);
    if (parsed.length) {
      raw = parsed;
      text = text.replace(/<function=[\s\S]*?<\/function>/g, "").replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "").trim();
    }
  }
  return { text, raw, finish: ch.finish_reason, usage: data?.usage || {} };
}
