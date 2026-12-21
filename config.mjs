// Central config for the TrussC docs-ai RAG pipeline (Ollama-backed; portable).
// Everything talks to Ollama over HTTP, so the same code runs on Mac and the
// Linux/A1000 box — just point OLLAMA_URL at it.
//
// No machine-specific paths are baked in: corpus-source locations default to the
// standard sibling-checkout layout and are all env-overridable (see below). A
// deployed server needs none of them — it reads the committed chunks.embedded.json.
import { dirname, resolve, join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));

export const OLLAMA = process.env.OLLAMA_URL || 'http://localhost:11434';

export const GEN_MODEL = process.env.GEN_MODEL || 'qwen3.5:4b';  // chosen: fits 8GB w/ headroom + long ctx; accuracy via the verify pass
export const EMBED_MODEL = process.env.EMBED_MODEL || 'bge-m3'; // multilingual ja/ko/en
export const TOP_K = Number(process.env.TOP_K || 8);           // non-example chunks fed to the model per question
// Bound (output): accept up to 10 ranked, 6 related and 6 near cards, inspecting the first 5 neighbours per shown card; stop at 16 unique suggestions. Excess targets are omitted (offline eval may override, e.g. total 24).
export const RELATED_MIX = Object.freeze({ counts: Object.freeze({ ranked: 10, related: 6, near: 6 }),
    order: Object.freeze(['ranked', Object.freeze(['related', 'near'])]), nearPerShown: 5, total: 16 });
export const PIN_K = Number(process.env.PIN_K || 6);           // carried-over "important" chunks from earlier turns (LLM-curated)
export const HYBRID = process.env.HYBRID !== '0';             // fuse BM25 (lexical) with bge (dense) via RRF; HYBRID=0 to disable
export const RRF_K = Number(process.env.RRF_K || 60);         // Reciprocal Rank Fusion constant (standard ~60)
// Supplementary sources (example/addon) are capped dynamically as floor((k-1)/2) —
// k=4→1, k=8→3 — so they don't crowd a small result but grow with k (rag.retrieveMulti).

// Cross-encoder rerank: re-score the top RRF candidates with a reranker service
// (bge-reranker-v2-m3) that reads query+doc together, killing lexical noise the
// bi-encoder/BM25 let through. Off unless a reranker is running (RERANK=1).
export const RERANK = process.env.RERANK === '1';
export const RERANK_URL = (process.env.RERANK_URL || 'http://127.0.0.1:8790').replace(/\/+$/, '');
export const RERANK_CANDIDATES = Number(process.env.RERANK_CANDIDATES || 30);
// Bound (realtime): one reranker request (800-char rerank text: median 1.65 s, p90 2.25 s on
// 2026-10-27). Overflow aborts the request; the fallback keeps the RRF order and logs one line.
export const RERANK_TIMEOUT_MS = numberEnv('RERANK_TIMEOUT_MS', 5000);

// Generation context window. Bigger = more room for history + rich chunks, but more
// KV-cache VRAM. ~24k is generous for several turns; tune once we measure how many
// turns actually fit (target ~10). Cap it rather than letting Ollama default to 32k.
export const NUM_CTX = Number(process.env.NUM_CTX || 24000);
export const EMBED_ON_CPU = process.env.EMBED_ON_CPU === '1'; // keep bge-m3 off the GPU to save VRAM
// How long Ollama keeps a model resident in VRAM after a request. Unset (the
// default) sends no keep_alive, so the server's OLLAMA_KEEP_ALIVE decides (6h on
// this box, shared with vault-search). Ollama applies the value of the LAST request
// to a model, so a per-client value would override the server setting for everyone.
// Set it only for a standalone setup: '-1' = forever, '30m'/'8h' = unload after idle.
// NOTE: Ollama wants a NUMBER for second-counts / -1 (a bare "-1" string fails to
// parse as a Go duration), but a duration STRING like "30m"/"8h". So coerce a
// purely-numeric value to a Number and leave duration strings as-is.
// undefined drops out of JSON.stringify, so the request carries no keep_alive.
const _ka = process.env.KEEP_ALIVE;
export const KEEP_ALIVE = !_ka ? undefined : /^-?\d+$/.test(_ka) ? Number(_ka) : _ka;
// Thinking mode OFF by default: it's accurate but ~40–80s/answer (verbose at every
// level) — too slow for chat. We get accuracy instead from the deterministic
// fabrication check in rag.mjs (draft is ~1s). Set THINK=1 to force it on.
export const THINK = process.env.THINK === '1';

// --- Generation backend -----------------------------------------------------
// 'ollama' (default; local qwen on the box) or 'anthropic' (hosted Claude Haiku —
// lower hallucination, faster, better JA fluency; A/B against the 4B). Only the
// GENERATION call switches; embeddings always stay on Ollama/bge-m3 (the corpus is
// embedded with it). When 'anthropic', set ANTHROPIC_API_KEY in the env; the model
// defaults to Haiku 5.5 at effort low (owner 2026-10-21; override with ANTHROPIC_MODEL
// and HAIKU_EFFORT, e.g. ANTHROPIC_MODEL=claude-haiku-4-5-20251001 for the 4.5 path).
export const GEN_BACKEND = process.env.GEN_BACKEND || 'ollama';
export const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
export const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
// Local fallback for 'anthropic': a failed Haiku answer is redone with the local model
// (one pass, no extra searches, lower quality). After LOCAL_FALLBACK_AFTER failures in
// a row, Haiku is skipped for LOCAL_FALLBACK_REST_MS. LOCAL_FALLBACK=0 turns it off.
export const LOCAL_FALLBACK = process.env.LOCAL_FALLBACK !== '0';
export const LOCAL_FALLBACK_AFTER = numberEnv('LOCAL_FALLBACK_AFTER', 3, { integer: true });
export const LOCAL_FALLBACK_REST_MS = numberEnv('LOCAL_FALLBACK_REST_MS', 300000);
export const LOCAL_TIMEOUT_MS = numberEnv('LOCAL_TIMEOUT_MS', 120000);

// Base URL for "see also" reference links. '' = site-relative (once embedded in
// trussc.org). Default to the live site so the standalone demo's links are clickable.
export const REF_BASE = process.env.REF_BASE ?? 'https://trussc.org';

// --- Corpus sources (only needed to (re)build the corpus, not to serve) ------
// Default to the standard sibling-checkout layout — the TrussC core and trussc.org
// site repos cloned next to this one:
//     …/TrussC          (core repo: docs, examples)
//     …/trussc.org      (site repo: generated/, examples/, chat-widget.js)
//     …/trussc-docs-ai  (this repo)
// Point TRUSSC_REPO / SITE_REPO elsewhere (or override each path below) for other
// layouts. None of these are read by the running server.
const TRUSSC_REPO = process.env.TRUSSC_REPO || resolve(HERE, '../TrussC');
const SITE_REPO   = process.env.SITE_REPO   || resolve(HERE, '../trussc.org');

// concept: the hand-written half of FOR_AI_ASSISTANT.md (task/how-to/idioms).
const forAiGuide = join(TRUSSC_REPO, 'docs/guides/FOR_AI_ASSISTANT.md');
export const FOR_AI = process.env.FOR_AI || (existsSync(forAiGuide) ? forAiGuide : join(TRUSSC_REPO, 'docs/FOR_AI_ASSISTANT.md'));
// symbols: the SAME merged data the website renders (emit-web output) — names match
// the reference page exactly (deep-links resolve), and it carries enum values,
// operators, properties, related, curated multilingual prose.
export const TRUSSC_API = process.env.TRUSSC_API || join(SITE_REPO, 'generated/trussc-api.js');
// openFrameworks → TrussC mapping (trussc-api.js doesn't carry `of`; join it in).
export const OF_MAPPING = process.env.OF_MAPPING || join(SITE_REPO, 'generated/of-mapping.json');
// sketch-lua: the Lua-flavored TWIN of the reference (TrussSketch playground). Same
// global (`TrussCAPI`) and schema as trussc-api.js — it module.exports the object, so
// build-chunks require()s it. Feeds the lang:'lua' corpus (rag prefers it in sketch mode).
export const SKETCH_LUA_REF = process.env.SKETCH_LUA_REF || join(SITE_REPO, 'generated/trusssketch-ref.js');
// examples: site manifest + on-disk sources (src/tcApp.cpp).
export const EXAMPLES_JSON = process.env.EXAMPLES_JSON || join(SITE_REPO, 'examples/examples.json');
export const EXAMPLES_SRC = process.env.EXAMPLES_SRC || join(TRUSSC_REPO, 'examples');

// docs: hand-written TrussC prose (how-to / design). Curated set — vendored library
// docs and internal design memos are excluded. FOR_AI is handled separately above.
export const DOCS_DIR = process.env.DOCS_DIR || join(TRUSSC_REPO, 'docs');
// addons: official addon READMEs. The registry (same one trussc.org renders) defines
// "official"; a local cached copy keeps the build deterministic/offline. Refresh with:
//   curl -s https://raw.githubusercontent.com/TrussC-org/trussc-addons/gh-pages/registry.json -o addon-registry.json
export const ADDON_REGISTRY = process.env.ADDON_REGISTRY || new URL('./addon-registry.json', import.meta.url).pathname;
export const ADDONS_DIR = process.env.ADDONS_DIR || join(TRUSSC_REPO, 'addons');
// releases: GitHub release notes, cached locally by fetch-releases.mjs so the
// build stays deterministic/offline (same pattern as the addon registry).
export const RELEASES_JSON = process.env.RELEASES_JSON || new URL('./releases.json', import.meta.url).pathname;
export const RELEASES_REPO = process.env.RELEASES_REPO || 'TrussC-org/TrussC';
// issues: the open `bug` issues (known problems + workarounds), cached the same way
// by fetch-issues.mjs. A closed issue drops out on the next rebuild.
export const ISSUES_JSON = process.env.ISSUES_JSON || new URL('./issues.json', import.meta.url).pathname;
export const ISSUES_REPO = process.env.ISSUES_REPO || RELEASES_REPO;

// The chat widget is a trussc.org site asset (served same-origin by GitHub Pages
// in prod). The dev server serves this same file so there's one source of truth;
// it's optional (guarded) since the deployed API box may not have the site repo.
export const WIDGET_FILE = process.env.WIDGET_FILE || join(SITE_REPO, 'chat-widget.js');

export const CHUNKS = new URL('./chunks.jsonl', import.meta.url).pathname;
// EMBEDDED is overridable so an eval can run the current code against another corpus.
export const EMBEDDED = process.env.EMBEDDED || new URL('./chunks.embedded.json', import.meta.url).pathname;
// embed.mjs writes the rebuilt corpus here; update-corpus.sh swaps it into EMBEDDED only
// after the count guard and the fair eval gate pass (the live file stays untouched otherwise).
export const EMBEDDED_NEXT = process.env.EMBEDDED_NEXT || (/\.json$/.test(EMBEDDED) ? EMBEDDED.replace(/\.json$/, '.next.json') : EMBEDDED + '.next');

// --- Usage stats ------------------------------------------------------------
// One JSON line per request appended to STATS_DIR/YYYY-MM-DD.jsonl (no DB, no deps). Analyze with
// jq later. STATS_SALT keys the per-IP hash — set a real secret in prod so IPs
// can't be reversed/correlated. Set STATS=0 to disable logging entirely.
export const STATS = process.env.STATS !== '0';
export const STATS_DIR = process.env.STATS_DIR || new URL('../docs-ai-stats/', import.meta.url).pathname;
export const STATS_SALT = process.env.STATS_SALT || 'trussc-docs-ai-dev';
// Bound (configuration): retention must be an integer in 1..3650 days; invalid/out-of-range values fail startup.
const retention = process.env.STATS_RETENTION_DAYS ?? '183';
export const STATS_RETENTION_DAYS = Number(retention);
if (/^\d+$/.exec(retention)?.[0] !== retention || !Number.isInteger(STATS_RETENTION_DAYS) || STATS_RETENTION_DAYS < 1 || STATS_RETENTION_DAYS > 3650) {
    throw new Error('STATS_RETENTION_DAYS must be an integer from 1 to 3650');
}
// Bound (configuration): daily stats files are created 0600; 640 lets the directory's group read
// them (service user writes, operator reads). Any other value fails startup.
const fileMode = process.env.STATS_FILE_MODE ?? '600';
if (fileMode !== '600' && fileMode !== '640') throw new Error('STATS_FILE_MODE must be 600 or 640');
export const STATS_FILE_MODE = parseInt(fileMode, 8);

// Jev card selection. Credentials are read only from the service environment.
function numberEnv(name, fallback, { integer = false } = {}) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
        console.warn(`Warning: ${name} must be finite and non-negative; using default`);
        return fallback;
    }
    return integer ? Math.floor(n) : n;
}
export const MAX_BODY_BYTES = numberEnv('MAX_BODY_BYTES', 262144, { integer: true });
export const TYPESAFE_API_KEY = process.env.TYPESAFE_API_KEY || '';
export const JEV_URL = process.env.JEV_URL || 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = process.env.JEV_MODEL || 'jev-latest';
export const JEV_POOL_TOKENS = numberEnv('JEV_POOL_TOKENS', 28000);
export const JEV_TOKENS_PER_CHAR = numberEnv('JEV_TOKENS_PER_CHAR', 0.4);
export const JEV_CARD_CHARS = numberEnv('JEV_CARD_CHARS', 2000, { integer: true });
export const JEV_TIMEOUT_MS = numberEnv('JEV_TIMEOUT_MS', 1500);
export const JEV_PICK = process.env.JEV_PICK === 'fixed' ? 'fixed' : 'threshold';
export const JEV_PICK_K = numberEnv('JEV_PICK_K', 8, { integer: true });
export const JEV_PICK_MIN_P = numberEnv('JEV_PICK_MIN_P', 0.4);
export const JEV_PICK_MIN = numberEnv('JEV_PICK_MIN', 4, { integer: true });
export const JEV_PICK_MAX = numberEnv('JEV_PICK_MAX', 16, { integer: true });
// Bound (configuration): operator-only search-hint threshold stays within 0..1. Overflow clamps with a warning and is not counted.
const hintBelow = numberEnv('JEV_SEARCH_HINT_BELOW', 0.7);
export const JEV_SEARCH_HINT_BELOW = Math.max(0, Math.min(1, hintBelow));
if (hintBelow > 1) console.warn('Warning: JEV_SEARCH_HINT_BELOW clamped to 0..1');
export const JEV_RATE_MAX = numberEnv('JEV_RATE_MAX', 20, { integer: true });
export const JEV_RATE_WIN_MS = numberEnv('JEV_RATE_WIN_MS', 60000);
export const JEV_DAILY_TOKENS = numberEnv('JEV_DAILY_TOKENS', 20000000);
export const RETRIEVAL = process.env.RETRIEVAL === 'rerank' ? 'rerank' : 'jev';
// Bound (configuration): operator-only search rounds stay within 1..10. Overflow clamps with a warning and is not counted.
export const DEFAULT_MAX_SEARCH_ROUNDS = 4;
const rounds = numberEnv('MAX_SEARCH_ROUNDS', DEFAULT_MAX_SEARCH_ROUNDS);
export const MAX_SEARCH_ROUNDS = Math.floor(Math.max(1, Math.min(10, rounds)));
if (rounds < 1 || rounds > 10) console.warn('Warning: MAX_SEARCH_ROUNDS clamped to 1..10');

// Local limits on hosted generation time, output and paid input; enforced in rag.mjs.
export const HAIKU_TIMEOUT_MS = numberEnv('HAIKU_TIMEOUT_MS', 60000);
export const HAIKU_MAX_RESPONSE_BYTES = numberEnv('HAIKU_MAX_RESPONSE_BYTES', 1048576, { integer: true });
export const HAIKU_CARD_CHARS = numberEnv('HAIKU_CARD_CHARS', 8000, { integer: true });
export const HAIKU_MAX_INPUT_TOKENS = numberEnv('HAIKU_MAX_INPUT_TOKENS', 24000);
export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// Bound (configuration): operator-only effort is an allowed level; unset means DEFAULT_HAIKU_EFFORT and an empty value
// means the model's own default. Invalid values warn and use DEFAULT_HAIKU_EFFORT. Only effort-capable models receive it.
export const DEFAULT_HAIKU_EFFORT = 'low';
const effort = process.env.HAIKU_EFFORT;
export const HAIKU_EFFORT = effort === undefined ? DEFAULT_HAIKU_EFFORT : effort === '' ? undefined
    : EFFORT_LEVELS.includes(effort) ? effort : DEFAULT_HAIKU_EFFORT;
if (effort && !EFFORT_LEVELS.includes(effort)) console.warn(`Warning: HAIKU_EFFORT must be low|medium|high|xhigh|max; using ${DEFAULT_HAIKU_EFFORT}`);
// Bound (configuration): operator-only thinking is off or unset (model default); invalid values warn and use the default.
const thinking = process.env.HAIKU_THINKING;
export const HAIKU_THINKING = thinking === 'off' ? thinking : undefined;
if (thinking && !HAIKU_THINKING) console.warn('Warning: HAIKU_THINKING must be off or unset; using model default');
// Bound (configuration): adaptive generation allows 1536..32768 total output tokens, including thinking; overflow clamps with a warning.
const adaptiveMaxTokens = numberEnv('HAIKU_ADAPTIVE_MAX_TOKENS', 8192, { integer: true });
export const HAIKU_ADAPTIVE_MAX_TOKENS = Math.max(1536, Math.min(32768, adaptiveMaxTokens));
if (adaptiveMaxTokens < 1536 || adaptiveMaxTokens > 32768) console.warn('Warning: HAIKU_ADAPTIVE_MAX_TOKENS clamped to 1536..32768');
// Exception messages from keyed transports are never retained. Only known native
// class names are useful diagnostics; arbitrary upstream names are not trusted.
export function transportClass(error) {
    try {
        const name = error?.constructor?.name;
        return ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'DOMException', 'AbortError'].includes(name) ? name : 'Error';
    } catch { return 'Error'; }
}
