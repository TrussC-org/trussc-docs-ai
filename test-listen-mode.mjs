// LISTEN_HOST and STATS_FILE_MODE: the server binds only the given address, and daily stats
// files get the configured mode. Both reject anything outside their allowed values at startup.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, statSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';

const here = p => fileURLToPath(new URL(p, import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'docsai-listen-'));
const corpus = join(dir, 'corpus.json');
writeFileSync(corpus, '[]');

function statsChild(mode) {
    const stats = join(dir, 'stats-' + (mode ?? 'default'));
    const env = { ...process.env, STATS: '1', STATS_DIR: stats, STATS_SALT: 'synthetic-test-salt' };
    if (mode === undefined) delete env.STATS_FILE_MODE; else env.STATS_FILE_MODE = mode;
    const code = `import { mkdirSync } from 'node:fs'; mkdirSync(${JSON.stringify(stats)}); process.umask(0);
        const { logStat } = await import(${JSON.stringify(new URL('./stats.mjs', import.meta.url).href)});
        logStat({ ep: 'search', q: 'mode' });`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
    return { r, stats };
}

function serverChild(host, port) {
    const env = { ...process.env, STATS: '0', EMBEDDED: corpus, PORT: String(port), LISTEN_HOST: host };
    return spawn(process.execPath, [here('./server.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
}

function waitLine(child) {
    return new Promise((resolve, reject) => {
        let out = '';
        child.stdout.on('data', d => { out += d; if (out.includes('\n')) resolve(out); });
        child.on('exit', code => reject(new Error(`server exited ${code}`)));
        setTimeout(() => reject(new Error('server did not start')), 10000);
    });
}

try {
    for (const [mode, want] of [[undefined, 0o600], ['600', 0o600], ['640', 0o640]]) {
        const { r, stats } = statsChild(mode);
        assert.equal(r.status, 0, r.stderr);
        const files = readdirSync(stats);
        assert.equal(files.length, 1);
        assert.equal(statSync(join(stats, files[0])).mode & 0o777, want, `STATS_FILE_MODE=${mode}`);
    }
    for (const bad of ['644', '0640', '666', '', 'rw-r-----']) {
        const { r } = statsChild(bad);
        assert.notEqual(r.status, 0, `STATS_FILE_MODE=${JSON.stringify(bad)} must fail startup`);
        assert.match(r.stderr, /STATS_FILE_MODE must be 600 or 640/);
    }

    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = serverChild('127.0.0.1', port);
    try {
        const line = await waitLine(child);
        assert.match(line, new RegExp(`http://127\\.0\\.0\\.1:${port}`));
        const listening = execFileSync('ss', ['-Hltn', `sport = :${port}`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
        assert.equal(listening.length, 1, listening.join('\n'));
        assert.match(listening[0], new RegExp(`127\\.0\\.0\\.1:${port}\\s`));
        const health = await fetch(`http://127.0.0.1:${port}/health`).then(r => r.json());
        assert.equal(health.ok, true);
    } finally { child.kill(); }

    for (const bad of ['localhost', 'example.com', '127.0.0.1:80']) {
        const r = spawnSync(process.execPath, [here('./server.mjs')],
            { env: { ...process.env, STATS: '0', EMBEDDED: corpus, PORT: '0', LISTEN_HOST: bad }, encoding: 'utf8', timeout: 10000 });
        assert.notEqual(r.status, 0, `LISTEN_HOST=${bad} must fail startup`);
        assert.match(r.stderr, /LISTEN_HOST must be an IP address/);
    }
    console.log('PASS STATS_FILE_MODE 600 default, 640, invalid values fail; LISTEN_HOST binds only 127.0.0.1, hostnames fail');
} finally {
    rmSync(dir, { recursive: true, force: true });
}
