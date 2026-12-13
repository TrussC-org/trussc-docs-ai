// Slice source docs into retrieval chunks → chunks.jsonl (one JSON object/line).
// Sources:
//   concept  — hand-written half of FOR_AI_ASSISTANT.md (task/how-to/idioms), by heading
//   symbol   — the merged web data (trussc-api.js) + oF mapping (of-mapping.json):
//              rich cards (signatures, enum values, properties, operators, related,
//              multilingual prose) whose NAMES match the reference page (links resolve)
//   example  — examples.json + each example's src/tcApp.cpp (APIs used + excerpt)
//   issue    — open `bug` issues (issues.json, cached by fetch-issues.mjs): summary + workaround
import { readFileSync, writeFileSync, existsSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { FOR_AI, TRUSSC_API, SKETCH_LUA_REF, OF_MAPPING, EXAMPLES_JSON, EXAMPLES_SRC, DOCS_DIR, ADDON_REGISTRY, ADDONS_DIR, RELEASES_JSON, ISSUES_JSON, CHUNKS } from './config.mjs';
import { addonDirectories, regularPath, withCacheLock } from './addon-cache.mjs';
import { validateRegistry } from './fetch-addons.mjs';

const require = createRequire(import.meta.url);
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
// MCP cards carry English only: the agent reading them translates, ja/ko roughly
// doubled card size and token cost, and per-language text measured no better on
// ja questions (fair eval, 2026-10-20). The website keeps all languages.
const descBlock = (o) => (o.desc ? [o.desc] : []);

// Split markdown into [{crumb, text}] by ## / ### headings (### nested under its ##
// as "H2 > H3"). Opt in to #### for "H2 > H3 > H4" migration topics.
// Content before the first heading is dropped (same as the original).
function splitHeadings(md, { splitH4 = false, maxSections = Infinity, onOverflow = () => {} } = {}) {
    const out = [];
    let h2 = '', h3 = '', cur = null;
    const flush = () => {
        const text = cur?.body.join('\n').trim();
        // Empty groups, rules and comments are not useful migration intro cards.
        if (text && (!splitH4 || /[\p{L}\p{N}]/u.test(text.replace(/<!--[\s\S]*?-->/g, '')))) {
            out.push({ crumb: cur.crumb, text });
        }
        cur = null;
    };
    const clean = (s) => s.replace(/[*`]/g, '').trim();   // drop markdown emphasis/code marks from headings
    // Iterate lazily so a bounded README never materializes its remaining lines.
    for (const match of md.matchAll(/[^\n]*(?:\n|$)/g)) {
        const line = match[0].replace(/\n$/, '');
        const m2 = /^## (.+)/.exec(line), m3 = /^### (.+)/.exec(line);
        const m4 = splitH4 && /^#### (.+)/.exec(line);
        if (m2 || m3 || m4) {
            flush();
            if (out.length >= maxSections) { onOverflow(); return out; }
            if (m2) { h2 = clean(m2[1]); h3 = ''; }
            if (m3) h3 = clean(m3[1]);
            const heading = m2 ? h2 : m3 ? h3 : clean(m4[1]);
            const crumb = m4 ? [h2, h3, heading].filter(Boolean).join(' > ')
                : h2 && h2 !== heading ? `${h2} > ${heading}` : heading;
            cur = { crumb, body: [] };
        }
        else if (cur) cur.body.push(line);
    }
    flush();
    return out;
}

// --- Source: FOR_AI concept half -------------------------------------------
function chunkForAi(path) {
    let md = readFileSync(path, 'utf8');
    const cut = md.indexOf('\n## API Index');
    if (cut !== -1) md = md.slice(0, cut);
    return splitHeadings(md).map(({ crumb, text }) =>
        ({ id: 'concept:' + slug(crumb), source: 'for-ai', lang: 'cpp', title: crumb, text: `# ${crumb}\n\n${text}` }));
}

// --- Source: hand-written TrussC docs --------------------------------------
// Curated list of high-value prose (how-to / design / migration). Vendored library
// docs, license/security boilerplate, and internal design memos are NOT included.
// FOR_AI_ASSISTANT.md is handled by chunkForAi (skip here to avoid duplicates).
const DOC_FILES = [
    [['../README.md'], 'TrussC'],                         // repo root, relative to docs/
    [['architecture/README.md', 'ARCHITECTURE.md'], 'Architecture'],
    [['GET_STARTED.md'], 'Get Started'],
    [['guides/HEADLESS_LINUX.md', 'GET_STARTED_CONSOLE_MODE.md'], 'Get Started (console mode)'],
    [['guides/TrussC_vs_openFrameworks.md', 'TrussC_vs_openFrameworks.md'], 'TrussC vs openFrameworks'],
    [['guides/ADDONS.md', 'ADDONS.md'], 'Addons'],
    [['guides/BUILD_SYSTEM.md', 'BUILD_SYSTEM.md'], 'Build System'],
    [['guides/AI_AUTOMATION.md', 'AI_AUTOMATION.md'], 'AI Automation (MCP)'],
    [['guides/INSTALLATION_WINDOWS.md', 'INSTALLATION_WINDOWS.md'], 'Installation (Windows)'],
    [['ROADMAP.md'], 'Roadmap'],
    [['guides/MIGRATION_0_9.md'], 'Migrating to v0.9.0', { splitH4: true }],
    [['guides/DEBUGGING.md'], 'Debugging'],
    [['guides/PROFILER.md'], 'Profiler'],
    [['RECIPES.md'], 'Recipes'],
];
function chunkDocs(docsDir) {
    if (!existsSync(docsDir)) return [];
    const chunks = [];
    for (const [candidates, label, options] of DOC_FILES) {
        // Prefer the new layout, with the old layout as a fallback.
        const paths = candidates.map(rel => join(docsDir, rel));
        const path = paths.find(path => existsSync(path));
        if (!path) throw new Error(`Missing doc "${label}"; tried: ${paths.join(', ')}`);
        for (const { crumb, text } of splitHeadings(readFileSync(path, 'utf8'), options)) {
            const title = `${label} > ${crumb}`;
            chunks.push({ id: 'doc:' + slug(label + ' ' + crumb), source: 'for-ai', lang: 'common', title, text: `# ${title}\n\n${text}` });
        }
    }
    return chunks;
}

// --- Source: official addon READMEs ----------------------------------------
// "Official" = present in the registry trussc.org renders. We ingest the README of
// each one available bundled locally or in the external cache, with registry metadata
// (description / category / keywords) so the card retrieves well. Long READMEs are
// capped (the tail is usually license/build detail).
const ADDON_README_CAP = 8000;
function chunkAddons(reg, addonDirs) {
    const chunks = [];
    const missing = [];
    for (const a of reg) {
        const keywords = Array.isArray(a.keywords) ? a.keywords : [];
        const meta = { category: a.category || null, url: a.url || null, keywords, addon: a.name };
        const head = [
            `# ${a.name}  (official addon — ${a.category || 'addon'})`,
            a.description || null,
            a.author ? `Author: ${a.author}${a.license ? ` · ${a.license}` : ''}` : null,
            keywords.length ? `keywords: ${keywords.join(', ')}` : null,
            `Add to a project: \`trusscli addon add ${a.name}\``,
        ].filter(Boolean).join('\n');

        // The registry card always goes in, so every official addon is findable even
        // when it is not cloned here (README-less ones like tcxBox2d were being
        // dropped entirely before) and whatever else follows.
        chunks.push({ id: 'addon:' + a.name, source: 'addon', lang: 'common', title: `${a.name} (addon)`, text: head, meta });

        const admitted = addonDirs.get(a.name);
        const dir = admitted?.dir;
        const readme = dir && regularPath(dir, 'README.md');
        if (!readme || !lstatSync(readme).isFile()) { if (!dir) missing.push(a.name); continue; }
        const body = readFileSync(readme, 'utf8').replace(/\r/g, '');

        // Split the README the way docs are split, one chunk per section. A whole
        // README in a single chunk gets one embedding for "install + API + samples +
        // troubleshooting" at once, which matches every question about the addon
        // weakly and none of them strongly — and anything past ADDON_README_CAP was
        // simply discarded (tcxPhysics is 24 kB, three times the cap).
        // Bound (security): at most 200 sections per admitted external README.
        // The content's admitted origin sets the cap, independently of registry
        // flags. Both README and example ingestion use this same source record.
        const sections = splitHeadings(body, admitted.capped ? { maxSections: 200,
            onOverflow: () => console.warn(`Warning: ${a.name} README exceeds 200 sections; remainder skipped`) } : {});
        if (!sections.length) {
            // No ## / ### at all: keep the README whole rather than dropping it,
            // since splitHeadings ignores text before the first heading.
            const text = body.length > ADDON_README_CAP
                ? body.slice(0, ADDON_README_CAP) + '\n\n… (README truncated)'
                : body;
            if (text.trim()) chunks.push({ id: `addon:${a.name}#readme`, source: 'addon', lang: 'common', title: `${a.name} (addon README)`, text: `${a.name}\n\n${text}`, meta });
            continue;
        }
        const usedIds = new Set(), nextSuffix = new Map();
        for (const sec of sections) {
            let text = sec.text;
            if (text.length > ADDON_README_CAP) text = text.slice(0, ADDON_README_CAP) + '\n\n… (section truncated)';
            // Name the addon inside the text too: a section titled "Usage" says
            // nothing on its own, and the crumb is what makes it retrievable.
            chunks.push({
                id: sectionId(`addon:${a.name}#`, sec.crumb, usedIds, nextSuffix),
                source: 'addon', lang: 'common',
                title: `${a.name} > ${sec.crumb} (addon)`,
                text: `# ${a.name} — ${sec.crumb}\n\n${text}`,
                meta,
            });
        }
    }
    if (missing.length) {
        console.warn(`  Warning: ${missing.length} registry addon(s) unavailable in bundled sources or external cache — README + examples absent from the corpus:`);
        console.warn(`     ${missing.join(', ')}`);
        console.warn('     refresh external sources with node fetch-addons.mjs');
    }
    return chunks;
}

// Stable id fragment for a heading crumb ("Joints > Motors" -> "joints-motors")
function slugify(s) {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'section';
}

// Unique id for a heading within one document. The slug keeps only ASCII, so a
// Japanese heading ("概要", "注意事項") comes out empty and falls back to "section",
// and two headings that differ only in their non-ASCII part collide ("使い方 3: …"
// and "使い方 3: … > 型バリエーション"). tcxIME had six chunks sharing one id, so
// trussc_get / pinning could only ever reach the first. Only those cases get a short
// hash of the full crumb appended; every other id stays exactly what it was.
function sectionId(prefix, crumb, used, nextSuffix) {
    const slug = slugify(crumb);
    let id = prefix + slug;
    const hasAscii = /[a-z0-9]/i.test(crumb);   // no ASCII at all → slugify fell back to "section"
    if (!hasAscii || used.has(id)) {
        id = `${prefix}${slug}-${createHash('sha1').update(crumb).digest('hex').slice(0, 6)}`;
    }
    const base = prefix + slug;
    if (used.has(id)) {
        let n = nextSuffix.get(base) || 2;
        do { id = `${base}-${n++}`; } while (used.has(id));
        nextSuffix.set(base, n);
    }
    used.add(id);
    return id;
}

// --- openFrameworks index: TrussC symbol name -> [of names] ----------------
function loadOfIndex(path) {
    const m = JSON.parse(readFileSync(path, 'utf8'));
    const idx = new Map();
    for (const group of [...(m.functions || []), ...(m.types || [])]) {
        for (const mp of group.mappings || []) {
            const tc = (mp.tc || '').split('(')[0].trim();   // "getWindowWidth()" -> "getWindowWidth"
            if (!tc || !mp.of) continue;
            if (!idx.has(tc)) idx.set(tc, []);
            idx.get(tc).push(mp.of);
        }
    }
    return idx;
}

// --- Source: symbols from trussc-api.js (rich) -----------------------------
function chunkApi(api, ofIdx, stats = { truncatedNotes: 0 }) {
    const chunks = [];
    // Bound (platform): keep API notes within a retrieval card's prose budget. Overflow truncates with a marker line and is counted in the build summary.
    // Characters mean UTF-16 code units (String.length / slice); keep equal to
    // API_NOTES_BUDGET_CHARACTERS in TrussC docs/reference/check.js. That authoring
    // check caps details per language; this cap covers the whole notes block.
    const API_NOTES_BUDGET_CHARACTERS = 10000;
    const truncatedMarker = '(details truncated; see the full reference)';
    // One budget per card, shared by all locales, references, keywords and snippets
    // (including nested members). Count formatted characters and note separators;
    // headers/signatures/descriptions and the overflow marker are outside this cap.
    const budgets = new WeakMap();
    const budget = (lines) => {
        if (!budgets.has(lines)) budgets.set(lines, { used: 0, truncated: false });
        return budgets.get(lines);
    };
    const remaining = (b) => Math.max(0, API_NOTES_BUDGET_CHARACTERS - b.used - (b.used ? 1 : 0));
    // Consume fragments lazily, before joining lists or formatting long prose.
    const noteLine = (lines, parts) => {
        const b = budget(lines);
        if (b.truncated) return;
        let text = '', left = remaining(b);
        for (const part of parts) {
            text += part.slice(0, left);
            if (part.length > left) { b.truncated = true; break; }
            left -= part.length;
        }
        if (text) { lines.push(text); b.used += text.length + (b.used ? 1 : 0); }
    };
    function* listParts(prefix, items, value = (item) => item) {
        yield prefix;
        let first = true;
        for (const item of items) {
            if (!first) yield ', ';
            yield value(item);
            first = false;
        }
    }
    const ofLine = (name) => (ofIdx.has(name) ? `openFrameworks: ${ofIdx.get(name).join(', ')} → use ${name} in TrussC.` : null);
    const deprNote = (dep) => {
        if (!dep) return null;
        const r = typeof dep === 'string' ? dep : dep.reason || '';
        return `⚠ Deprecated: ${r}${dep && dep.replacement ? ` Use ${dep.replacement}.` : ''}`;
    };
    const push = (id, title, lines, meta) => {
        if (budgets.get(lines)?.truncated) { lines.push(truncatedMarker); stats.truncatedNotes++; }
        chunks.push({ id: 'symbol:' + id, source: 'reference', lang: 'cpp', title, text: lines.filter((l) => l != null && l !== '').join('\n'), meta });
    };

    // Shared function-card prose, also used by types, members and constants.
    const references = (lines, o) => {
        if (o.related?.length) noteLine(lines, listParts('Related: ', o.related));
        if (o.examples?.length) noteLine(lines, listParts('Examples: ', o.examples, (e) => e.name || e));
    };
    const notes = (lines, o) => {
        if (o.details) noteLine(lines, [o.details]);
        const snippet = o.snippet || o.constructor?.snippet;
        const b = budget(lines);
        if (snippet && !b.truncated) {
            // Scan only the prefix that fits, tracking the longest backtick run.
            // Include both fences in the budget and keep a complete closing fence.
            const left = remaining(b);
            let run = 0, maxRun = 0, kept = 0, fenceLength = 3;
            for (let i = 0; i < Math.min(snippet.length, left); i++) {
                run = snippet[i] === '`' ? run + 1 : 0;
                maxRun = Math.max(maxRun, run);
                const nextFence = Math.max(3, maxRun + 1);
                if (i + 1 + 2 * nextFence + 5 > left) break;
                kept = i + 1;
                fenceLength = nextFence;
            }
            if (kept) {
                const fence = '`'.repeat(fenceLength);
                noteLine(lines, [`${fence}cpp\n`, snippet.slice(0, kept), `\n${fence}`]);
            }
            if (kept < snippet.length) b.truncated = true;
        }
        if (o.platformNote) noteLine(lines, ['Platform: ', o.platformNote]);
    };
    const keywords = (lines, o) => {
        if (o.keywords?.length) noteLine(lines, listParts('keywords: ', o.keywords));
    };

    // functions — group overloads by name into one card
    const fnGroups = new Map();
    for (const cat of api.categories || []) for (const f of cat.functions || []) {
        if (!fnGroups.has(f.name)) fnGroups.set(f.name, { cat: cat.name, items: [] });
        fnGroups.get(f.name).items.push(f);
    }
    for (const [name, g] of fnGroups) {
        const f0 = g.items[0];
        const lines = [`# ${name}   (function · ${g.cat})`, ofLine(name), ...descBlock(f0)];
        const seen = new Set(), sigs = [];
        for (const f of g.items) {
            const s = `  ${f.return_type || 'void'} ${name}(${f.params_typed || f.params || ''})`;
            if (!seen.has(s)) { seen.add(s); sigs.push(s); }
        }
        if (sigs.length) lines.push('', 'Signatures:', ...sigs);
        references(lines, f0);
        notes(lines, f0);
        const dep = g.items.find((x) => x.deprecated)?.deprecated;
        if (deprNote(dep)) lines.push('', deprNote(dep));
        keywords(lines, f0);
        push(name, name, lines, { kind: 'function', category: g.cat, related: f0.related || [], deprecated: !!dep });
    }

    // Member cards emitted in full (declared, not inherited). An inherited member
    // becomes a stub only when its declaring card is one of these; otherwise (nested
    // or filtered base) it keeps its full card so no prose is lost.
    const fullMembers = new Set();
    for (const t of api.types || [])
        for (const m of (t.methods || []).concat(t.static_methods || []))
            if (!m.inherited) fullMembers.add(`${t.name}::${m.name}`);

    // types — overview card + granular per-method/static cards
    for (const t of api.types || []) {
        const lines = [`# ${t.name}   (type)`, ofLine(t.name), ...descBlock(t)];
        if (t.constructor?.signatures?.length) lines.push('', 'Constructor:', ...t.constructor.signatures.map((s) => `  ${t.name}(${s})`));
        if (t.properties?.length) { lines.push('', 'Properties:'); for (const p of t.properties) lines.push(`  ${p.type} ${p.name}${p.desc ? ` — ${p.desc}` : ''}`); }
        if (t.methods?.length) lines.push('', `Methods: ${t.methods.map((m) => m.name).join(', ')}`);
        if (t.static_methods?.length) lines.push(`Static methods: ${t.static_methods.map((m) => m.name).join(', ')}`);
        if (t.operators?.length) { lines.push('', 'Operators:'); for (const o of t.operators) lines.push(`  ${o.signature || o.cpp}${o.desc ? ` — ${o.desc}` : ''}`); }
        references(lines, t);
        if (t.nested?.length) lines.push('', `Nested types: ${t.nested.map((n) => n.name).join(', ')}`);
        notes(lines, t);
        keywords(lines, t);
        push(t.name, t.name, lines, { kind: 'type', related: t.related || [] });

        // Nested types and enums get their own card, keyed by the qualified name
        // (symbol:Ray::Hit). Methods advertise them by the bare name -- the
        // signature reads `Hit Ray::intersectSphere(float radius)` -- so without a
        // card of their own there is nothing to retrieve when someone asks what
        // that return value holds.
        for (const n of t.nested || []) {
            const nl = [`# ${n.name}   (${n.kind === 'enum' ? 'nested enum' : 'nested type'} of ${t.name})`, ofLine(n.name), ...descBlock(n)];
            if (n.constructor?.signatures?.length) nl.push('', 'Constructor:', ...n.constructor.signatures.map((s) => `  ${n.short}(${s})`));
            if (n.properties?.length) { nl.push('', 'Properties:'); for (const p of n.properties) nl.push(`  ${p.type} ${p.name}${p.desc ? ` — ${p.desc}` : ''}`); }
            for (const m of (n.methods || []).concat(n.static_methods || [])) {
                for (const sg of m.signatures || []) {
                    const sig = typeof sg === 'string' ? { ret: m.return, params: sg } : sg;
                    nl.push(`  ${sig.ret || 'void'} ${n.name}::${m.name}(${sig.params || ''})`);
                }
                references(nl, m);
                notes(nl, m);
                keywords(nl, m);
            }
            if (n.values?.length) { nl.push('', 'Values:'); for (const v of n.values) nl.push(`  ${n.short}::${v.name}${v.value !== undefined && v.value !== null ? ` = ${v.value}` : ''}${v.desc ? ` — ${v.desc}` : ''}`); }
            references(nl, n);
            notes(nl, n);
            keywords(nl, n);
            push(n.name, n.name, nl, { kind: n.kind === 'enum' ? 'enum' : 'type', owner: t.name });
        }

        const member = (m, kindLabel, kind) => {
            const id = `${t.name}::${m.name}`;
            // A member copied from a public base (emit-web tags it `inherited`) gets a
            // short stub: the name stays searchable, but the full card lives once, on
            // the declaring type, instead of one near-identical copy per inheritor.
            if (m.inherited && fullMembers.has(`${m.inherited}::${m.name}`)) {
                const base = `${m.inherited}::${m.name}`;
                const sl = [`# ${id}   (${kindLabel} of ${t.name}, inherited from ${m.inherited})`,
                    `\`${id}\` — inherited from \`${base}\`. See that card for details.`];
                if (m.signatures?.length) {
                    sl.push('', 'Signatures:');
                    for (const s of m.signatures) {
                        const sig = typeof s === 'string' ? { ret: m.return, params: s } : s;
                        sl.push(`  ${sig.ret || 'void'} ${id}(${sig.params || ''})`);
                    }
                }
                stats.inheritedStubs = (stats.inheritedStubs || 0) + 1;
                push(id, id, sl, { kind, owner: t.name, inherited: m.inherited, base });
                return;
            }
            const ml = [`# ${id}   (${kindLabel} of ${t.name})`, ofLine(id), ...descBlock(m)];
            // Overloads carry their own return type. They used to share the
            // member's single `return`, so an overload set that disagreed was
            // advertised with the wrong type -- Ray::intersectSphere's out-param
            // form read as returning Hit when it returns bool.
            if (m.signatures?.length) {
                ml.push('', 'Signatures:');
                for (const s of m.signatures) {
                    const sig = typeof s === 'string' ? { ret: m.return, params: s } : s;
                    ml.push(`  ${sig.ret || 'void'} ${id}(${sig.params || ''})`);
                }
            }
            references(ml, m);
            notes(ml, m);
            if (deprNote(m.deprecated)) ml.push('', deprNote(m.deprecated));
            keywords(ml, m);
            push(id, id, ml, { kind, owner: t.name, ...(m.related?.length ? { related: m.related } : {}) });
        };
        for (const m of t.methods || []) member(m, 'method', 'method');
        for (const m of t.static_methods || []) member(m, 'static method', 'static');
    }

    // enums — WITH values (the gap in the old source)
    for (const e of api.enums || []) {
        const lines = [`# ${e.name}   (enum)`, ...descBlock(e)];
        if (e.values?.length) { lines.push('', 'Values:'); for (const v of e.values) lines.push(`  ${e.name}::${v.name}${v.value != null ? ` = ${v.value}` : ''}${v.desc ? ` — ${v.desc}` : ''}`); }
        if (e.related?.length) lines.push('', `Related: ${e.related.join(', ')}`);
        if (e.keywords?.length) lines.push(`keywords: ${e.keywords.join(', ')}`);
        push(e.name, e.name, lines, { kind: 'enum' });
    }

    // macros + constants
    for (const m of api.macros || []) push(m.name, m.name, [`# ${m.name}   (macro)`, ...descBlock(m), m.signature ? `\n${m.signature}` : null], { kind: 'macro' });
    for (const c of api.constants || []) {
        const lines = [`# ${c.name}   (constant)`, ...descBlock(c), c.value != null ? `Value: ${c.value}` : null];
        references(lines, c);
        notes(lines, c);
        keywords(lines, c);
        push(c.name, c.name, lines, { kind: 'var' });
    }

    return chunks;
}

// --- Source: examples ------------------------------------------------------
// The web player shows tcApp.cpp + tcApp.h (fixed tabs) + additionalFiles. Mirror
// that: read each file IN FULL (no truncation), deliver them concatenated as one
// chunk per example, but embed a vector PER FILE (plus the whole combined text) so
// a query that matches only the .h or only the .glsl still surfaces the whole set.
// A chunk is thus { text: combined, embedTexts: [per-file...] } and is a HIT if the
// combined OR any file vector matches. main.cpp is window boilerplate → skipped,
// same as the player.
const LIFECYCLE = new Set(['setup', 'update', 'draw', 'exit']);
function exampleApis(src, nameSet) {
    const used = new Set();
    for (const m of src.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
        const w = m[1];
        if (w.length >= 4 && !LIFECYCLE.has(w) && nameSet.has(w)) used.add(w);
    }
    return [...used];
}
// Only the first file's leading // block describes the example. Never scan code
// (including log messages) or later files for prose. addBriefs sanitizes/caps this.
function exampleBrief(files, apis, boilerplate) {
    const prose = [];
    for (const raw of files[0].src.trimStart().split('\n')) {
        const comment = /^\s*\/\/(.*)$/s.exec(raw);
        if (!comment) break;
        const line = briefText(comment[1]);
        if (!line || /^[-=*_\/\s]+$/.test(line)) continue;
        const filename = line.replace(/^[-=*_\s]+|[-=*_\s]+$/g, '');
        if (/^(?:file:\s*)?[\w./\\-]+\.(?:cpp|h|hpp|cc|cxx|glsl)$/i.test(filename)) continue;
        prose.push(line);
    }
    return prose.join(' ') || (apis.length ? `APIs used: ${apis.join(', ')}` : boilerplate);
}
// Addon examples: each official addon ships example-*/ dirs whose src/ shows how to
// actually USE the addon (the physics Mod pattern, joints, etc.) — content README
// never covers. Ingest them through the SAME shape as core examples (source:'example',
// per-file vectors, lean-trimmed on delivery) so they share the example quota and need
// no mechanism change; id is namespaced `example:<addon>/<name>` and meta.addon is set
// so we can split them out later if they prove noisy. Scoped by env ADDON_EXAMPLES
// ('' = off, 'all', or a comma list of addon names) while we measure.
const ADDON_EXAMPLES = (process.env.ADDON_EXAMPLES || '').trim();
function chunkAddonExamples(reg, addonDirs, nameSet) {
    if (!ADDON_EXAMPLES) return [];
    const only = ADDON_EXAMPLES === 'all' ? null : new Set(ADDON_EXAMPLES.split(',').map((s) => s.trim()));
    const lang = (rel) => (rel.endsWith('.glsl') ? 'glsl' : 'cpp');
    const chunks = [];
    for (const a of reg) {
        if (only && !only.has(a.name)) continue;
        const addonDir = addonDirs.get(a.name)?.dir;
        if (!addonDir) continue;
        let entries;
        try { entries = readdirSync(addonDir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
            if (!e.isDirectory() || !e.name.startsWith('example-')) continue;
            const srcDir = regularPath(addonDir, e.name, 'src'); // ONLY src/ — never build dirs (Jolt/etc source)
            if (!srcDir || !lstatSync(srcDir).isDirectory()) continue;
            let srcFiles;
            try { srcFiles = readdirSync(srcDir); } catch { continue; }
            // usage source only: tcApp.* first, then extra headers/impls; main.cpp is window boilerplate → skip
            const want = srcFiles
                .filter((f) => /\.(cpp|h|glsl)$/.test(f) && f !== 'main.cpp')
                .sort((x, y) => (x.startsWith('tcApp') ? -1 : y.startsWith('tcApp') ? 1 : x.localeCompare(y)));
            const files = [];
            for (const rel of want) {
                const p = regularPath(srcDir, rel);
                if (p && lstatSync(p).isFile()) files.push({ rel, src: readFileSync(p, 'utf8').replace(/\r/g, '') });
            }
            if (!files.length) continue;
            const name = e.name.replace(/^example-/, '');
            const label = `${a.name}/${name}`;
            const apis = exampleApis(files.map((f) => f.src).join('\n'), nameSet);
            const boilerplate = `A usage example for the ${a.name} addon.`;
            const brief = exampleBrief(files, apis, boilerplate);
            const head = [`# ${label}  (${a.name} addon example)`, boilerplate, apis.length ? `APIs used: ${apis.slice(0, 50).join(', ')}` : null].filter(Boolean).join('\n');
            const block = (f) => `// ===== ${f.rel} =====\n\`\`\`${lang(f.rel)}\n${f.src}\n\`\`\``;
            const text = `${head}\n\n${files.map(block).join('\n\n')}`;
            const embedTexts = files.map((f) => `${label} (${a.name} addon example) — ${f.rel}\n${f.src}`);
            chunks.push({ id: 'example:' + label, source: 'example', lang: 'cpp', title: `${label} (addon example)`, text, embedTexts, meta: { group: `${a.name} addon`, addon: a.name, webSupported: false, apis, files: files.map((f) => f.rel), brief } });
        }
    }
    return chunks;
}
const EXAMPLE_README_CAP = 4000;
function chunkExamples(jsonPath, srcRoot, nameSet) {
    const j = JSON.parse(readFileSync(jsonPath, 'utf8'));
    const chunks = [];
    const lang = (rel) => (rel.endsWith('.glsl') ? 'glsl' : 'cpp');
    for (const [group, g] of Object.entries(j.examples || {})) {
        for (const it of g.items || []) {
            const dir = join(srcRoot, group, it.name, 'src');
            const want = ['tcApp.cpp', 'tcApp.h', ...(it.additionalFiles || [])];
            const seen = new Set(), files = [];
            for (const rel of want) {
                if (seen.has(rel)) continue;
                seen.add(rel);
                const p = join(dir, rel);
                if (existsSync(p)) files.push({ rel, src: readFileSync(p, 'utf8').replace(/\r/g, '') });
            }
            if (!files.length) continue;
            const web = it.webSupported !== false;
            const apis = exampleApis(files.map((f) => f.src).join('\n'), nameSet);
            const boilerplate = `A TrussC example${web ? ' (runs in the web player)' : ''}.`;
            const brief = exampleBrief(files, apis, boilerplate);
            const head = [`# ${it.name}  (example — ${group})`, boilerplate, apis.length ? `APIs used: ${apis.slice(0, 50).join(', ')}` : null].filter(Boolean).join('\n');
            const readme = join(dir, '..', 'README.md');
            if (existsSync(readme)) {
                const body = readFileSync(readme, 'utf8').replace(/\r/g, '');
                const src = body.length > EXAMPLE_README_CAP
                    ? body.slice(0, EXAMPLE_README_CAP) + '\n\n… (README truncated)'
                    : body;
                files.unshift({ rel: 'README.md', src });
            }
            const block = (f) => `// ===== ${f.rel} =====\n` + (f.rel === 'README.md' ? f.src : `\`\`\`${lang(f.rel)}\n${f.src}\n\`\`\``);
            const text = `${head}\n\n${files.map(block).join('\n\n')}`;
            // Per-file embed vectors; the header line carries the example name/group so
            // a file vector also responds to "<name> example" / "<group>" queries.
            const embedTexts = files.map((f) => `${it.name} (example — ${group}) — ${f.rel}\n${f.src}`);
            chunks.push({ id: 'example:' + it.name, source: 'example', lang: 'cpp', title: `${it.name} (example)`, text, embedTexts, meta: { group, webSupported: web, apis, files: files.map((f) => f.rel), brief } });
        }
    }
    return chunks;
}

// --- Source: Lua reference (generated/trusssketch-ref.js) -------------------
// TrussSketch is the in-browser Lua playground (trussc.org/sketch). Its API is a
// Lua-flavored TWIN of the C++ reference: the SAME symbols, but Lua syntax — methods
// with ':' (fbo:begin()), fields/statics/enum values/constants with '.' (v.x,
// Vec2.fromAngle, BlendMode.Add), Type(...) / Type.new(...) constructors, and
// reserved-word renames (end_fbo/end_shader/end_cam). We ingest it as a SEPARATE
// lang:'lua' corpus (source:'sketch-lua') so sketch-mode retrieval can PREFER the Lua
// twin over the C++ card (rag.mjs), while normal C++ chat excludes lang:'lua' entirely.
//
// Granularity mirrors the C++ reference chunking so titles line up 1:1 for the
// twin-dedup in rag.mjs: one chunk per function symbol (overloads grouped), one per
// type (methods + properties + statics INLINE — not per-member like C++, so the Lua
// renames like end_fbo travel with their type), one per enum. Plus a grouped Tasks
// chunk (spawn/wait/forever — TrussSketch-only, no C++ twin) and a single constants
// overview. Title = the bare symbol name, IDENTICAL to the C++ reference title.
const luaDesc = (o) => (o.desc ? [o.desc] : []);   // English only, like the C++ cards
const luaRet = (rt) => (rt && rt !== '(nothing)' && rt !== 'void' && rt !== '' ? ` -> ${rt}` : '');
const luaSig = (m) => ((m.signatures && m.signatures.length ? m.signatures : ['']).map((s) => `${m.name}(${s})`).join(' | ')) + luaRet(m.return);
function chunkSketchLua(luaApi) {
    const out = [];
    const push = (name, kind, lines, meta) =>
        out.push({ id: 'lua:' + name, source: 'sketch-lua', lang: 'lua', title: name, text: lines.filter((l) => l != null && l !== '').join('\n'), meta: { kind, ...meta } });

    // functions — group overloads by name into one card (mirrors chunkApi). The Tasks
    // trio is pulled into its own grouped chunk below, so skip it here.
    const TASKS = new Set(['spawn', 'wait', 'forever']);
    const fnGroups = new Map();
    for (const cat of luaApi.categories || []) for (const f of cat.functions || []) {
        if (TASKS.has(f.name)) continue;
        if (!fnGroups.has(f.name)) fnGroups.set(f.name, { cat: cat.name, items: [] });
        fnGroups.get(f.name).items.push(f);
    }
    for (const [name, g] of fnGroups) {
        const f0 = g.items[0];
        const lines = [`# ${name}   (Lua function · ${g.cat})`, ...luaDesc(f0)];
        const seen = new Set(), sigs = [];
        for (const f of g.items) {
            const s = `  ${name}(${f.params_typed || f.params || ''})${luaRet(f.return_type)}`;
            if (!seen.has(s)) { seen.add(s); sigs.push(s); }
        }
        if (sigs.length) lines.push('', 'Lua signatures:', ...sigs);
        if (f0.keywords?.length) lines.push('', `keywords: ${f0.keywords.join(', ')}`);
        push(name, 'function', lines, { category: g.cat, keywords: f0.keywords || [] });
    }

    // types — one card, methods + properties + statics INLINE. Constructor works as
    // BOTH Type(...) and Type.new(...) in Lua (see lua:gotchas).
    for (const t of luaApi.types || []) {
        const lines = [`# ${t.name}   (Lua type)`, ...luaDesc(t)];
        const ctorSigs = (t.constructor && t.constructor.signatures) || [];   // own prop from JSON.parse; shadows Object.prototype
        if (ctorSigs.length) {
            lines.push('', `Construct with ${t.name}(...) or ${t.name}.new(...):`);
            for (const s of ctorSigs) lines.push(`  ${t.name}(${s})`);
        }
        if (t.properties?.length) { lines.push('', 'Properties (access with .):'); for (const p of t.properties) lines.push(`  ${p.name}${p.type ? ` (${p.type})` : ''}${p.desc ? ` — ${p.desc}` : ''}`); }
        if (t.methods?.length) { lines.push('', 'Methods (call with :):'); for (const m of t.methods) lines.push(`  ${luaSig(m)}${m.desc ? ` — ${m.desc}` : ''}`); }
        if (t.static_methods?.length) { lines.push('', 'Static functions (call with .):'); for (const m of t.static_methods) lines.push(`  ${luaSig(m)}${m.desc ? ` — ${m.desc}` : ''}`); }
        if (t.operators?.length) { lines.push('', 'Operators:'); for (const o of t.operators) lines.push(`  ${o.signature || o.cpp || ''}${o.desc ? ` — ${o.desc}` : ''}`); }
        if (t.related?.length) lines.push('', `Related: ${t.related.join(', ')}`);
        if (t.keywords?.length) lines.push(`keywords: ${t.keywords.join(', ')}`);
        push(t.name, 'type', lines, { keywords: t.keywords || [], related: t.related || [] });
    }

    // enums — accessed with '.', e.g. BlendMode.Add
    for (const e of luaApi.enums || []) {
        const lines = [`# ${e.name}   (Lua enum)`, ...luaDesc(e)];
        if (e.values?.length) { lines.push('', 'Values (access with .):'); for (const v of e.values) lines.push(`  ${e.name}.${v.name}${v.value != null ? ` = ${v.value}` : ''}${v.desc ? ` — ${v.desc}` : ''}`); }
        if (e.related?.length) lines.push('', `Related: ${e.related.join(', ')}`);
        if (e.keywords?.length) lines.push(`keywords: ${e.keywords.join(', ')}`);
        push(e.name, 'enum', lines, { keywords: e.keywords || [] });
    }

    // Tasks trio (spawn / wait / forever) — TrussSketch-only cooperative coroutines,
    // no C++ twin. Grouped because they only make sense together.
    const tasksCat = (luaApi.categories || []).find((c) => c.name === 'Tasks');
    if (tasksCat) {
        const lines = ['# Tasks: spawn / wait / forever   (Lua — TrussSketch cooperative tasks)',
            'TrussSketch runs cooperative tasks (coroutines) so you can animate or sequence things over time without blocking draw().', ''];
        for (const f of tasksCat.functions || []) {
            lines.push(`  ${f.name}(${f.params_typed || f.params || ''}) — ${f.desc || ''}`);
        }
        lines.push('', 'Inside a task, wait(sec) pauses just that task. forever(fn) repeats fn forever, with an implicit wait(0) each loop so it yields.',
            'keywords: spawn, wait, forever, task, coroutine, async, animation, sequence, タスク, 待つ, 繰り返し');
        out.push({ id: 'lua:tasks', source: 'sketch-lua', lang: 'lua', title: 'Tasks (spawn/wait/forever)', text: lines.join('\n'), meta: { kind: 'tasks', keywords: ['spawn', 'wait', 'forever', 'task', 'coroutine'] } });
    }

    // constants overview — one card listing every global constant (used by bare name)
    if (luaApi.constants?.length) {
        const lines = ['# TrussSketch constants   (Lua)', 'Global constants available in every sketch (use the bare name):', ''];
        for (const c of luaApi.constants) lines.push(`  ${c.name}${c.desc ? ` — ${c.desc}` : ''}`);
        lines.push('', 'keywords: constant, key code, TAU, PI, angle, direction, blend, mouse button, 定数, キー');
        out.push({ id: 'lua:constants', source: 'sketch-lua', lang: 'lua', title: 'TrussSketch constants', text: lines.join('\n'), meta: { kind: 'constants', keywords: (luaApi.constants || []).map((c) => c.name) } });
    }

    return out;
}

// --- Hand-written: Lua gotchas (the sharp edges of the Lua binding) ---------
// Force-pinned in sketch mode (rag.mjs) so every TrussSketch answer respects the
// Lua-vs-C++ syntax differences even when the specific symbol chunk didn't surface.
function chunkLuaGotchas() {
    const text = `# TrussSketch Lua gotchas (read me first)

TrussSketch runs Lua 5.4, not C++. The API NAMES are the same as TrussC C++, but the syntax differs. Watch these:

- Everything is a GLOBAL — no namespace prefix, ever: write \`drawCircle(300, 300, 40)\`, \`Fbo()\`, \`colors.red\`, \`TAU\`. NEVER write \`tc.drawCircle\`, \`tc::\`, or \`trussc.\` (those are C++ namespaces that do not exist in Lua).
- Call METHODS with a colon: \`fbo:begin()\`, \`mesh:draw()\`, \`v:length()\`. Access FIELDS, static functions, enum values and constants with a dot: \`v.x\`, \`Vec2.fromAngle(a)\`, \`BlendMode.Add\`, \`colors.red\`, \`TAU\`.
- Trailing optional arguments really are optional (defaults apply): \`setColor(1, 0, 0)\` (alpha defaults to 1), \`fbo:allocate(600, 600)\`, \`clear()\`. You never need to pad out argument lists.
- Constructors work BOTH ways: \`Vec2(10, 20)\` and \`Vec2.new(10, 20)\` are equivalent — use whichever reads better.
- Reserved-word renames — Lua keyword \`end\` cannot be a method name, so the begin/end pairs are renamed. NEVER call \`:end()\`. Use:
    - Fbo:     \`fbo:begin()\` … \`fbo:end_fbo()\`
    - Shader:  \`shader:begin()\` … \`shader:end_shader()\`
    - Camera:  \`cam:begin()\` … \`cam:end_cam()\`
- Matrices: \`Mat3\` / \`Mat4\` use accessor methods, not index/operator sugar — read and write elements with \`m:at(row, col)\` and \`m:set(...)\`.
- Tweens are per-type globals: \`TweenFloat\`, \`TweenVec2\`, \`TweenVec3\`, \`TweenColor\`. There is NO plain \`Tween\` — pick the one matching the value you animate.
- Filesystem paths are plain Lua strings (e.g. \`"data/img.png"\`) — there is no path object.
- NOT bound in Lua (do not use in a sketch): \`Thread\`, \`SoundSource\`, \`Environment\`, \`VideoPlayerBase\`, \`Event<T>\`, \`ThreadChannel<T>\`. These are native-only.
- Cooperative tasks: \`spawn(fn)\` starts a task, \`wait(seconds)\` pauses the current task, \`forever(fn)\` loops fn forever (with an implicit \`wait(0)\` each iteration so it yields). Use these for animation/sequencing instead of blocking loops.
- Sketch lifecycle functions are OPTIONAL global functions: \`function setup() end\`, \`function update() end\`, \`function draw() end\`. If you don't define one, the host provides a no-op — define only what you need.
- Same core conventions as C++: colors are 0.0–1.0 floats (not 0–255); angles are in radians — use \`TAU\` (a full turn) instead of PI.

Lua syntax reminders: blocks close with \`end\`; comments start with \`--\`; no \`#include\`, no \`::\`, no type declarations, no semicolons.`;
    return {
        id: 'lua:gotchas', source: 'sketch-lua', lang: 'lua',
        title: 'TrussSketch Lua gotchas',
        text,
        meta: { kind: 'gotchas', keywords: ['lua', 'syntax', 'colon', 'dot', 'end_fbo', 'end_shader', 'end_cam', 'Type.new', 'constructor', 'tween', 'spawn', 'wait', 'forever', 'setup', 'update', 'draw', 'gotcha'] },
    };
}

// --- Assemble ---------------------------------------------------------------
const api = require(TRUSSC_API);
const luaApi = require(SKETCH_LUA_REF);
// --- Source: GitHub release notes (releases.json, cached by fetch-releases.mjs) ----
// Release notes are the only source that records WHAT changed and WHY — rationale
// that never reaches the reference or docs. Two hazards, both handled here:
//   1. Old notes mention APIs that were since renamed/removed → every chunk opens
//      with a historical-context header so the model treats it as history, not as
//      proof an API currently exists.
//   2. "What's new lately?" is a RECENCY question, and no ranking stage (dense /
//      BM25 / cross-encoder) knows dates — all releases look equally "release-ish".
//      So recency is baked in at build time: a digest chunk (release:latest) lists
//      the newest releases in order and carries the latest/recent/changelog keywords.
function chunkReleases(path) {
    if (!existsSync(path)) { console.warn(`  (releases: ${path} not found — run fetch-releases.mjs; skipping)`); return []; }
    const rel = JSON.parse(readFileSync(path, 'utf8'));   // newest-first (GitHub order)
    if (!rel.length) return [];
    const RELEASE_BODY_CAP = 6000;
    const chunks = rel.map((r, i) => {
        const latest = i === 0;
        const head = latest
            ? `[Release note for the CURRENT latest TrussC release: ${r.tag} (${r.date}).]`
            : `[Historical release note: ${r.tag}, published ${r.date}. It describes TrussC as of that version — APIs mentioned may have been renamed or removed since; for current signatures trust the reference. Use this note for what changed and why.]`;
        let body = r.body;
        if (body.length > RELEASE_BODY_CAP) body = body.slice(0, RELEASE_BODY_CAP) + '\n\n… (truncated)';
        return {
            id: 'release:' + r.tag, source: 'release', lang: 'common',
            title: `Release ${r.tag}${latest ? ' (latest)' : ''} — ${r.date}`,
            text: `${head}\n\n# ${r.name}\n\n${body}`,
            meta: { tag: r.tag, date: r.date, url: r.url, keywords: [r.tag, 'release', 'release notes', 'changelog'] },
        };
    });
    // Digest: the deterministic answer to recency queries, rebuilt every corpus update.
    // Excerpts cut on markdown line boundaries (never mid-bullet): whole lines are
    // taken top-down until the budget, and a heading left dangling with no content
    // below it is dropped. Feature bullets lead every note, so the budget naturally
    // captures the headline items and sheds the fixes/chores tail.
    const DIGEST_BUDGET = 1000;
    const excerpt = (body) => {
        const kept = [];
        let used = 0;
        for (const line of body.split('\n')) {
            if (used + line.length + 1 > DIGEST_BUDGET && kept.length) { kept.push('…'); break; }
            kept.push(line);
            used += line.length + 1;
        }
        while (kept.length && /^(#|\s*$|…$)/.test(kept[kept.length - 1])) {
            if (kept[kept.length - 1] === '…') break;
            kept.pop();                       // drop a trailing heading/blank with nothing under it
        }
        return kept.join('\n').trim();
    };
    const digest = rel.slice(0, 5).map((r) => `## ${r.tag} — ${r.name} (${r.date})\n${excerpt(r.body)}`).join('\n\n');
    chunks.unshift({
        id: 'release:latest', source: 'release', lang: 'common',
        title: 'Latest TrussC releases (newest first)',
        text: `The current latest TrussC release is ${rel[0].tag} (${rel[0].date}). Recent releases, newest first:\n\n${digest}\n\nFull history: https://github.com/TrussC-org/TrussC/releases`,
        meta: { url: 'https://github.com/TrussC-org/TrussC/releases', keywords: ['release notes', 'releases', 'latest release', 'newest', 'recent releases', 'changelog', 'version', 'update history', "what's new", 'リリースノート', '最新リリース', '更新履歴'] },
    });
    return chunks;
}

// --- Source: open bug issues (issues.json, cached by fetch-issues.mjs) -------
// "Known issues" are not written up in the docs; the open `bug` issues ARE the list.
// One chunk per issue: title + Summary + Workaround (the full body is repro and
// root-cause detail that would only dilute retrieval). The header states the issue
// is still open as of the fetch date, so the model reports it as a current bug in
// one line, not as an API fact. When the issue is closed, it drops out on the next
// rebuild — there is nothing to retire by hand.
function chunkIssues(path) {
    if (!existsSync(path)) { console.warn(`  (issues: ${path} not found — run fetch-issues.mjs; skipping)`); return []; }
    const { fetched, issues } = JSON.parse(readFileSync(path, 'utf8'));
    return issues.map((i) => ({
        id: 'issue:' + i.number, source: 'issue', lang: 'common',
        title: `Known issue #${i.number}: ${i.title}`,
        text: [
            `[Known bug in the current TrussC: GitHub issue #${i.number}, still open as of ${fetched}. Until it is fixed, TrussC behaves as described here. Mention it only when the question touches this behavior.]`,
            `# Known issue #${i.number}: ${i.title}`,
            `## Summary\n${i.summary}`,
            i.workaround ? `## Workaround\n${i.workaround}` : '(No workaround is written in the issue yet.)',
        ].join('\n\n'),
        meta: { number: i.number, url: i.url, keywords: ['known issue', 'bug', `#${i.number}`] },
    }));
}

const ofIdx = loadOfIndex(OF_MAPPING);

// names for example API-usage detection: functions + type/method/static + enums
const nameSet = new Set();
for (const c of api.categories || []) for (const f of c.functions || []) nameSet.add(f.name);
for (const t of api.types || []) { nameSet.add(t.name); for (const m of [...(t.methods || []), ...(t.static_methods || [])]) nameSet.add(m.name); }
for (const e of api.enums || []) nameSet.add(e.name);

const concept = chunkForAi(FOR_AI);
const docs = chunkDocs(DOCS_DIR);
const apiStats = { truncatedNotes: 0 };
const symbols = chunkApi(api, ofIdx, apiStats);
const examples = chunkExamples(EXAMPLES_JSON, EXAMPLES_SRC, nameSet);
// Bound (security): the shared cache lock spans registry loading, admission and
// every README/example read. Waiters see a complete old or new publication.
const { addonExamples, addons } = await withCacheLock({}, () => {
    const registry = existsSync(ADDON_REGISTRY) ? validateRegistry(JSON.parse(readFileSync(ADDON_REGISTRY, 'utf8'))).addons : [];
    const addonDirs = addonDirectories(registry, ADDONS_DIR);
    return { addonExamples: chunkAddonExamples(registry, addonDirs, nameSet), addons: chunkAddons(registry, addonDirs) };
});
const releases = chunkReleases(RELEASES_JSON);
const issues = chunkIssues(ISSUES_JSON);
const sketchLua = chunkSketchLua(luaApi);
const luaGotchas = chunkLuaGotchas();
const chunks = [...concept, ...docs, ...symbols, ...examples, ...addonExamples, ...addons, ...releases, ...issues, luaGotchas, ...sketchLua];

// Compact English-only repr for the cross-encoder reranker. The full chunk text is
// multilingual (en/ja/ko desc) + code + of-mapping, which dilutes cross-encoder
// scores; a clean "title + English desc + signatures" restores sharp rr. NOT embedded
// (vectors unchanged) — only fed to the reranker at query time (rag.rerankCandidates).
const CJK = /[぀-ヿ㐀-鿿가-힯]/;
// Bound (realtime): reranker input per symbol/doc/example/issue card, in characters. No line
// limit, so notes and pitfalls past the signatures reach the reranker. Every batch pads to its
// longest text, so rerank time grows with this cap (2026-10-27, 815 improvement questions,
// Jev judge: 500 → 1418/1630 at 0.83 s median, 800 → 1452 at 1.65 s, 2000 → 1472 at 2.63 s);
// 800 keeps the overload fallback's rerank short. The reranker itself stops at 512 tokens. Overflow is
// cut at build time and is not reported.
const RERANK_CHARS = 800;
function rerankRepr(c) {
    // Addons: the substance for reranking is the one-line pitch + the curated
    // keywords, NOT the README boilerplate (author / install command / WIP badge /
    // screenshots) that the generic line-scan below would otherwise grab. Build the
    // repr from the description line and meta.keywords so terms like "collision"
    // actually reach the cross-encoder.
    if (c.source === 'addon') {
        const lines = (c.text || '').split('\n').map((s) => s.trim());
        const desc = lines.find((t) =>
            t && !t.startsWith('#') && !/^(Author|Add to a project|keywords):/i.test(t) &&
            !t.startsWith('![') && !t.startsWith('>') && !CJK.test(t)) || '';
        const kw = ((c.meta && c.meta.keywords) || []).join(', ');
        return `${c.title}\n${desc}\n${kw}`.slice(0, 500);
    }
    // Releases: skip the historical-context header (pure boilerplate to a reranker)
    // and feed title + the first real content lines, so version/history queries score
    // on substance while ordinary API queries don't get hijacked by note bodies.
    if (c.source === 'release') {
        const keep = [];
        for (const raw of (c.text || '').split('\n')) {
            const t = raw.trim();
            if (!t || t.startsWith('[') || t.startsWith('```') || CJK.test(t)) continue;
            // keep headings (minus the marks): the release NAME line ("# v0.5.3 —
            // miniaudio unification, …") is often the best one-line summary there is
            keep.push(t.replace(/^#+\s+/, '').replace(/^[-*]\s+/, ''));
            if (keep.length >= 5) break;
        }
        // Keywords carry the query-facing vocabulary ("release notes", "latest",
        // 最新リリース…) — without them the digest loses to any old note whose body
        // happens to open with the literal phrase "Release Notes".
        const kw = ((c.meta && c.meta.keywords) || []).join(', ');
        return `${c.title}\n${kw}\n${keep.join('\n')}`.slice(0, 500);
    }
    // Issues: the title already names the symptom; add the start of the Summary
    // (skipping the open-as-of header and the section marks).
    if (c.source === 'issue') {
        const body = (c.text || '').split('\n').map((s) => s.trim())
            .filter((t) => t && !t.startsWith('[') && !t.startsWith('#') && !t.startsWith('('));
        return `${c.title}\n${body.join(' ')}`.slice(0, RERANK_CHARS);
    }
    const keep = [];
    let length = c.title.length;
    for (const raw of (c.text || '').split('\n')) {
        const t = raw.trim();
        if (!t || t.startsWith('```') || t.startsWith('# ') || t.startsWith('// =====')) continue;
        if (/^openFrameworks:/.test(t) || /^keywords:/i.test(t)) continue;
        if (CJK.test(t)) continue;                          // drop ja/ko desc lines
        keep.push(t);
        length += 1 + t.length;
        if (length >= RERANK_CHARS) break;                  // the rest is cut below anyway
    }
    return `${c.title}\n${keep.join('\n')}`.slice(0, RERANK_CHARS);
}
for (const c of chunks) c.rerankText = rerankRepr(c);

// Bound (output): briefs fit 160 UTF-8 bytes including an ellipsis; overflow cuts at a character boundary.
const BRIEF_BYTES = 160;
function briefText(value) {
    return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')
        .replace(/\[#/g, '[ #').replace(/\s+/g, ' ').trim();
}
function cutBrief(value) {
    const text = briefText(value);
    if (Buffer.byteLength(text) <= BRIEF_BYTES) return text;
    let out = '', used = 0;
    for (const ch of text) {
        const bytes = Buffer.byteLength(ch);
        if (used + bytes > BRIEF_BYTES - Buffer.byteLength('…')) break;
        out += ch; used += bytes;
    }
    return out.trimEnd() + '…';
}
function extractBrief(c) {
    let fence = null;
    for (const raw of (c.text || '').split('\n')) {
        const t = raw.trim();
        const mark = /^(`{3,}|~{3,})/.exec(t)?.[1];
        if (mark) {
            if (!fence) fence = mark;
            else if (mark[0] === fence[0] && mark.length >= fence.length && new RegExp('^' + mark[0] + '+\\s*$').test(t)) fence = null;
            continue;
        }
        if (fence || !t || t === c.title || t === c.meta?.addon || /^#|^\[|^!\[|^\(|^\||^>|^\/\//.test(t)) continue;
        if (/^(?:keywords|openFrameworks|Related|Author|Add to a project|APIs used|Methods|Properties|Static methods|Nested types|Examples|Values|Value|Category|Source|Files|Platform):/i.test(t)) continue;
        if (/^[\w /()-]+:$/.test(t) || /^[-=]{3,}$/.test(t)) continue;
        // Generated signatures are unfenced, indented C++, after a section label.
        if (/^\s{2,}\S/.test(raw) || /^(?:[\w:*&<>]+\s+)+[\w:~]+\(.*\)[; const]*$/.test(t)) continue;
        const prose = briefText(t.replace(/^[-*]\s+/, ''));
        if (prose) return cutBrief(prose);
    }
    return cutBrief(c.title) || cutBrief(c.id) || 'Documentation card';
}
function addBriefs(cards) {
    const byId = new Map(cards.map(c => [c.id, c]));
    const done = new WeakSet();
    function fill(c, visiting = new Set()) {
        if (done.has(c)) return c.meta.brief;
        if (visiting.has(c.id)) return extractBrief(c);
        visiting.add(c.id);
        const base = byId.get('symbol:' + c.meta?.base);
        const brief = base ? fill(base, visiting) :
            (c.source === 'example' && cutBrief(c.meta?.brief)) || extractBrief(c);
        c.meta = { ...c.meta, brief };
        done.add(c); visiting.delete(c.id);
        return brief;
    }
    for (const c of cards) fill(c);
}
addBriefs(chunks);

// Ids are how trussc_get, pinning and [[links]] find a chunk; a duplicate makes all
// but the first unreachable. Say so loudly rather than ship it silently.
const seenIds = new Map();
for (const c of chunks) seenIds.set(c.id, (seenIds.get(c.id) || 0) + 1);
const dupIds = [...seenIds].filter(([, n]) => n > 1);
if (dupIds.length) console.warn(`  ⚠ ${dupIds.length} duplicate chunk id(s): ${dupIds.map(([id, n]) => `${id} ×${n}`).join(', ')}`);

writeFileSync(CHUNKS, chunks.map((c) => JSON.stringify(c)).join('\n') + '\n');
console.log(`wrote ${chunks.length} chunks → ${CHUNKS}`);
console.log(`  concept (for-ai):     ${concept.length}`);
console.log(`  doc     (docs):       ${docs.length}`);
console.log(`  symbol  (trussc-api): ${symbols.length}  (of-mapping entries: ${ofIdx.size})`);
console.log(`  API notes truncated: ${apiStats.truncatedNotes} card(s)`);
console.log(`  example (examples):   ${examples.length}`);
console.log(`  addon   (registry):   ${addons.length}`);
console.log(`  release (github):     ${releases.length}`);
console.log(`  issue   (open bugs):  ${issues.length}`);
console.log(`  sketch-lua (lua ref): ${sketchLua.length + 1}  (gotchas + fn/type/enum/tasks/constants)`);
