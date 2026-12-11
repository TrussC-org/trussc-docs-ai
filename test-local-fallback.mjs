// Local fallback: a failed Haiku answer is redone with the local Ollama model.
// Synthetic corpus and in-memory providers only (no network, no keys).
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

const frame = value => `data: ${JSON.stringify(value)}\n\n`;
const text = value => frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: value } });
const stop = frame({ type: 'message_stop' });
const corpus = [
    { id: 'symbol:drawCircle', title: 'drawCircle', source: 'reference', lang: 'cpp', meta: { kind: 'function' }, text: 'CIRCLE_BODY', vector: [1, 0] },
];
const TOOL_NOTE = 'Use trussc_search or trussc_get only when';

async function fixture(env, run) {
    const dir = mkdtempSync(join(tmpdir(), 'docsai-local-fallback-'));
    const saved = { ...process.env }, savedFetch = globalThis.fetch;
    const haiku = [], local = [];
    try {
        Object.assign(process.env, { EMBEDDED: join(dir, 'corpus.json'), STATS: '1', STATS_DIR: dir,
            RATE_MAX: '10000', TYPESAFE_API_KEY: 'synthetic-selector', ANTHROPIC_API_KEY: 'synthetic-generator',
            GEN_BACKEND: 'anthropic', RETRIEVAL: 'jev', RERANK: '0', HYBRID: '1', MAX_SEARCH_ROUNDS: '1',
            ANTHROPIC_MODEL: 'claude-haiku-4-5-20251001', HAIKU_EFFORT: '', HAIKU_THINKING: '',
            JEV_PICK: 'fixed', JEV_PICK_K: '1', JEV_RATE_MAX: '10000', JEV_DAILY_TOKENS: '1000000000', ...env });
        writeFileSync(process.env.EMBEDDED, JSON.stringify(corpus));
        for (const name of ['rag.mjs', 'config.mjs', 'jev.mjs', 'mcp-core.mjs', 'server.mjs', 'stats.mjs', 'debug.mjs'])
            writeFileSync(join(dir, name), readFileSync(new URL(name, import.meta.url)));
        let generate = () => new Response(text('Use [[drawCircle]] to draw a circle.') + stop), localDelay = 0;
        globalThis.fetch = async (url, opts) => {
            const body = JSON.parse(opts.body);
            if (url.endsWith('/api/embed')) return Response.json({ embeddings: [[1, 0]] });
            if (url.endsWith('/systemone'))
                return Response.json({ answers: { ...Object.fromEntries(body.state.cards.map(c => [c.card, { noul: .9 }])), exists: { noul: .9 } } });
            if (url.endsWith('/api/chat')) {
                local.push(body);
                if (localDelay) await new Promise(r => setTimeout(r, localDelay));
                return new Response(['LOCAL answer: use ', '[[drawCircle]].'].map(c => JSON.stringify({ message: { content: c } }) + '\n').join('') + JSON.stringify({ done: true }) + '\n');
            }
            assert.equal(url, 'https://api.anthropic.com/v1/messages');
            haiku.push(body);
            return generate();
        };
        const { server } = await import(join(dir, 'server.mjs'));
        const chat = (history = []) => new Promise(resolve => {
            const req = new PassThrough(); Object.assign(req, { method: 'POST', url: '/chat', headers: {}, socket: { remoteAddress: 'synthetic' } });
            const res = new EventEmitter(); Object.assign(res, { status: 200, data: '', setHeader() {}, writeHead(s) { this.status = s; }, write(s) { this.data += s; },
                end(s = '') { this.data += s; resolve(this.data.split('\n\n').filter(Boolean).map(b => [/event: (.+)/.exec(b)[1], JSON.parse(/data: ([\s\S]+)/.exec(b)[1])])); } });
            server.emit('request', req, res); req.end(JSON.stringify({ question: 'How do I draw a circle?', history }));
        });
        const rows = () => readFileSync(join(dir, new Date().toISOString().slice(0, 10) + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        await run({ chat, rows, haiku, local, generate: fn => { generate = fn; }, slowLocal: ms => { localDelay = ms; } });
    } finally {
        globalThis.fetch = savedFetch;
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved); rmSync(dir, { recursive: true, force: true });
    }
}
const answerOf = events => events.reduce((s, [e, d]) => e === 'token' ? s + d : e === 'replace' ? d : s, '');
const names = events => events.map(([e]) => e);

// Haiku answers: the local model is never called.
await fixture({}, async ({ chat, rows, haiku, local }) => {
    const events = await chat();
    assert.match(answerOf(events), /^Use \[drawCircle\]/);
    assert.equal(haiku.length, 1); assert.equal(local.length, 0);
    assert.equal(rows().at(-1).localFallback, null);
});

// HTTP failure before any text: the local answer streams instead, with the original prompt.
await fixture({}, async ({ chat, rows, haiku, local, generate }) => {
    generate(() => Response.json({ type: 'error', error: { type: 'overloaded_error' } }, { status: 529 }));
    const events = await chat();
    // The only replace is the usual link resolution, not a reset.
    assert(!names(events).includes('error') && !events.some(([e, d]) => e === 'replace' && d === ''), names(events).join());
    assert.match(answerOf(events), /^LOCAL answer: use \[drawCircle\]/);
    assert.equal(names(events).at(-1), 'done');
    assert.equal(haiku.length, 1); assert.equal(local.length, 1);
    assert(!local[0].messages[0].content.includes(TOOL_NOTE));
    // Short prompt sized for the GPU, with the reply language spelled out.
    assert.equal(local[0].options.num_ctx, 12000);
    assert(local[0].messages[0].content.endsWith('Reply in English.') && local[0].messages.at(-1).content.endsWith('Reply in English.'));
    assert(JSON.stringify(haiku[0]).includes(TOOL_NOTE));
    const row = rows().at(-1);
    assert.equal(row.localFallback, 'http'); assert.equal(row.errorReason, null);
    assert.match(row.a, /^LOCAL answer/);
});

// Failure after text was shown: the shown text is cleared, then the local answer streams.
await fixture({}, async ({ chat, rows, local, generate }) => {
    generate(() => new Response(text('Partial Haiku text that is long enough to show. ')));
    const events = await chat();
    const n = names(events);
    assert(n.indexOf('token') < n.indexOf('replace'), n.join());
    assert.equal(events[n.indexOf('replace')][1], '');
    assert.match(answerOf(events), /^LOCAL answer: use \[drawCircle\]/);
    assert.equal(local.length, 1);
    assert.equal(rows().at(-1).localFallback, 'incomplete');
});

// Repeated failures rest Haiku for a while, then it is tried again.
await fixture({ LOCAL_FALLBACK_AFTER: '2', LOCAL_FALLBACK_REST_MS: '300' }, async ({ chat, rows, haiku, local, generate }) => {
    generate(() => new Response('', { status: 500 }));
    await chat(); await chat();
    assert.equal(haiku.length, 2);
    await chat();
    assert.equal(haiku.length, 2, 'resting: no Haiku call');
    assert.equal(local.length, 3);
    assert.equal(rows().at(-1).localFallback, 'resting');
    await new Promise(r => setTimeout(r, 350));
    generate(() => new Response(text('Use [[drawCircle]] to draw a circle.') + stop));
    const events = await chat();
    assert.equal(haiku.length, 3); assert.equal(local.length, 3);
    assert.match(answerOf(events), /^Use \[drawCircle\]/);
    assert.equal(rows().at(-1).localFallback, null);
});

// The conversation stays whole: cards shrink first, then the context grows, then old exchanges go.
await fixture({}, async ({ chat, local, generate }) => {
    generate(() => new Response('', { status: 500 }));
    const turns = (n, size) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ` + 'あ'.repeat(size) }));
    const kept = body => body.messages.slice(1, -1).map(m => m.content);
    const short = turns(6, 200);
    await chat(short);
    assert.deepEqual(kept(local[0]), short.map(m => m.content));
    assert.equal(local[0].options.num_ctx, 12000);
    const medium = turns(6, 2500);
    await chat(medium);
    assert.deepEqual(kept(local[1]), medium.map(m => m.content));
    assert(local[1].options.num_ctx > 12000 && local[1].options.num_ctx <= 24000, String(local[1].options.num_ctx));
    assert.match(local[1].messages.at(-1).content, /\[#symbol:drawCircle\]/);
    const long = turns(6, 7900);
    await chat(long);
    assert.deepEqual(kept(local[2]), long.slice(-2).map(m => m.content));
    assert(local[2].options.num_ctx > 12000 && local[2].options.num_ctx <= 24000, String(local[2].options.num_ctx));
});

// Older exchanges ride along while they fit: Haiku up to 20 entries within its length budget.
await fixture({}, async ({ chat, haiku, local, generate }) => {
    const turns = (n, size, from = 0) => Array.from({ length: n }, (_, i) => ({ role: (from + i) % 2 ? 'assistant' : 'user', content: `turn ${from + i} ` + 'x'.repeat(size) }));
    const kept = body => body.messages.slice(1, -1).map(m => m.content);
    const twenty = turns(20, 300);
    await chat(twenty);
    assert.equal(haiku.at(-1).messages.length, 21, 'Haiku: twenty short history entries + question');
    await chat(turns(30, 300));
    assert.equal(haiku.at(-1).messages.length, 21, 'Haiku: at most twenty entries');
    // ~570 tokens each: the 6000-token budget stops after ten entries.
    await chat(turns(20, 2000));
    assert.equal(haiku.at(-1).messages.length, 11);
    // Long entries: still the last three exchanges.
    await chat(turns(20, 7000));
    assert.equal(haiku.at(-1).messages.length, 7);
    generate(() => new Response('', { status: 500 }));
    await chat(twenty);
    assert.deepEqual(kept(local[0]), twenty.map(m => m.content));
    // Past the length budget only the newest entries stay (at least six).
    const many = turns(40, 2000);
    await chat(many);
    const got = kept(local[1]);
    assert(got.length >= 6 && got.length < 40, String(got.length));
    assert.deepEqual(got, many.slice(-got.length).map(m => m.content));
    // An overlong older entry ends the older run instead of rejecting the request.
    const withLong = [...turns(4, 100), { role: 'assistant', content: 'y'.repeat(8001) }, ...turns(7, 100, 5)];
    const events = await chat(withLong);
    assert.equal(events.at(-1)[0], 'done');
    assert.deepEqual(kept(local[2]), withLong.slice(-7).map(m => m.content));
});

// Failures a question can force stay errors: no local answer, no resting.
await fixture({ LOCAL_FALLBACK_AFTER: '2' }, async ({ chat, rows, haiku, local, generate }) => {
    const maxTokens = text('Very long answer ') + frame({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }) + stop;
    generate(() => new Response(maxTokens));
    for (let i = 0; i < 3; i++) assert.equal((await chat()).at(-1)[0], 'error');
    assert.equal(local.length, 0);
    assert.equal(rows().at(-1).errorReason, 'max_tokens');
    generate(() => new Response(text('Use [[drawCircle]] to draw a circle.') + stop));
    await chat();
    assert.equal(haiku.length, 4, 'not resting');
    assert.equal(rows().at(-1).localFallback, null);
});

// A timeout falls back only when no answer text was shown (a long answer can force it).
await fixture({ HAIKU_TIMEOUT_MS: '200' }, async ({ chat, rows, local, generate }) => {
    const hang = prefix => new Response(new ReadableStream({ start(c) { if (prefix) c.enqueue(new TextEncoder().encode(prefix)); } }));
    generate(() => hang(text('A long answer that is already on the screen. ')));
    assert.equal((await chat()).at(-1)[0], 'error');
    assert.equal(local.length, 0);
    generate(() => hang(''));
    const events = await chat();
    assert.equal(events.at(-1)[0], 'done');
    assert.equal(local.length, 1);
    assert.equal(rows().at(-1).localFallback, 'timeout');
});

// At most two local answers at once; the third gets the error, counted as busy.
await fixture({}, async ({ chat, rows, local, generate, slowLocal }) => {
    generate(() => new Response('', { status: 500 }));
    slowLocal(300);
    const results = await Promise.all([chat(), chat(), chat()]);
    assert.deepEqual(results.map(e => e.at(-1)[0]).sort(), ['done', 'done', 'error']);
    assert.equal(local.length, 2);
    const busy = rows().filter(r => r.localFallback === 'busy');
    assert.equal(busy.length, 1); assert.equal(busy[0].errorReason, 'http');
    // Slots come back after use.
    slowLocal(0);
    assert.equal((await chat()).at(-1)[0], 'done');
    assert.equal(local.length, 3);
    // Three failures in a row: resting, where the same cap applies.
    assert.equal(rows().at(-1).localFallback, 'resting');
    slowLocal(300);
    const resting = await Promise.all([chat(), chat(), chat()]);
    assert.deepEqual(resting.map(e => e.at(-1)[0]).sort(), ['done', 'done', 'error']);
    const restBusy = rows().filter(r => r.errorReason === 'local-busy');
    assert.equal(restBusy.length, 1); assert.equal(restBusy[0].localFallback, 'busy');
});

// LOCAL_FALLBACK=0 keeps the old behavior: the error reaches the client.
await fixture({ LOCAL_FALLBACK: '0' }, async ({ chat, rows, local, generate }) => {
    generate(() => new Response('', { status: 500 }));
    const events = await chat();
    assert.equal(names(events).at(-1), 'error');
    assert.equal(local.length, 0);
    assert.equal(rows().at(-1).errorReason, 'http');
});

// The local model failing too still ends in an error event.
await fixture({}, async ({ chat, rows, local, generate }) => {
    generate(() => new Response('', { status: 500 }));
    const savedFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => url.endsWith('/api/chat') ? (local.push(1), new Response('down', { status: 500 })) : savedFetch(url, opts);
    const events = await chat();
    assert.equal(names(events).at(-1), 'error');
    assert.equal(local.length, 1);
    assert.equal(rows().at(-1).localFallback, 'http');
});
console.log('local fallback tests passed');
