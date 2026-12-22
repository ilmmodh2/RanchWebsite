// Vercel Cron function: posts approved Instagram Reels at their scheduled time.
//
// The Mac uploads each approved reel (video + caption + time) to Vercel Blob
// under reels/. Every 10 minutes Vercel calls this function, which:
//   1. finds reels whose time has come and asks Instagram to fetch the video,
//   2. on a later run, once Instagram has processed it, publishes it,
//   3. deletes the uploaded video once it is live (the record is kept),
//   4. collects each posted reel's stats every 6 hours for 30 days, keeping
//      snapshots at 1 day and 7 days so reels can be compared fairly.
//
// GET /api/reels-cron            run the queue (Vercel Cron calls this)
// GET /api/reels-cron?check=1    show which Instagram account the token reaches
// Both need "Authorization: Bearer <CRON_SECRET>"; Vercel Cron sends it itself.
// The check can also be opened in a browser as /api/reels-cron?check=1&key=<CRON_SECRET>.
//
// Settings (Vercel -> Settings -> Environment Variables):
//   CRON_SECRET             any long random string; protects this endpoint
//   BLOB_READ_WRITE_TOKEN   added automatically when a Blob store is connected
//   INSTAGRAM_ACCESS_TOKEN  the system-user token from the Meta app
//   INSTAGRAM_USER_ID       the Instagram account's id (see ?check=1)
//   REELS_POSTING           must be "on" to really publish; anything else is a dry run
//   INSTAGRAM_API_BASE      optional, default https://graph.facebook.com/v23.0

const API_BASE = (process.env.INSTAGRAM_API_BASE || 'https://graph.facebook.com/v23.0').replace(/\/$/, '');
const QUEUE_PREFIX = 'reels/queue/';
const MAX_ATTEMPTS = 3;
const PROCESSING_TIMEOUT_MS = 2 * 60 * 60 * 1000; // give up on a video Instagram hasn't processed in 2 hours
const HOUR = 60 * 60 * 1000;
const STATS_EVERY_MS = 6 * HOUR;
const STATS_FOR_MS = 30 * 24 * HOUR;
const INSIGHT_METRICS = ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'ig_reels_avg_watch_time'];

// --- storage (Vercel Blob). Each update writes a new file, so reads never hit a stale CDN copy.
let store = {
    async list(prefix) {
        const { list } = require('@vercel/blob');
        const out = [];
        let cursor;
        do {
            const page = await list({ prefix, cursor, limit: 1000 });
            out.push(...page.blobs);
            cursor = page.hasMore ? page.cursor : undefined;
        } while (cursor);
        return out;
    },
    // the store is private: read with the SDK (authenticated), never a plain fetch
    async readJson(url) {
        const { get } = require('@vercel/blob');
        const r = await get(url, { access: 'private', useCache: false });
        if (!r || r.statusCode !== 200) throw new Error('Blob read failed: ' + url);
        return new Response(r.stream).json();
    },
    // a temporary link Instagram can download the private video from
    async signedGetUrl(url, hours = 3) {
        const { issueSignedToken, presignUrl } = require('@vercel/blob');
        const pathname = decodeURIComponent(new URL(url).pathname.slice(1));
        const validUntil = Date.now() + hours * HOUR;
        const token = await issueSignedToken({ pathname, operations: ['get'], validUntil });
        return (await presignUrl(token, { operation: 'get', pathname, access: 'private', validUntil })).presignedUrl;
    },
    async writeJson(pathname, data) {
        const { put } = require('@vercel/blob');
        const b = await put(pathname, JSON.stringify(data, null, 2), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json' });
        return b.url;
    },
    async del(urls) {
        if (!urls.length) return;
        const { del } = require('@vercel/blob');
        await del(urls);
    },
};

// queue files: reels/queue/<id>/<revision>.json ; the newest revision is the current state
async function loadQueue() {
    const blobs = await store.list(QUEUE_PREFIX);
    const byId = new Map();
    for (const b of blobs) {
        const m = /^reels\/queue\/([\w-]+)\/(\d+)\.json$/.exec(b.pathname);
        if (!m) continue;
        const entry = { rev: Number(m[2]), url: b.url };
        const list = byId.get(m[1]) || [];
        list.push(entry);
        byId.set(m[1], list);
    }
    const items = [];
    for (const [id, revs] of byId) {
        revs.sort((a, b) => b.rev - a.rev);
        const item = await store.readJson(revs[0].url);
        items.push({ item: { ...item, id }, rev: revs[0].rev, url: revs[0].url, old: revs.slice(1).map((r) => r.url) });
    }
    return items;
}

async function saveItem(entry, changes) {
    const next = { ...entry.item, ...changes, updatedAt: new Date().toISOString() };
    const rev = Math.max(entry.rev + 1, Date.now());
    const url = await store.writeJson(`${QUEUE_PREFIX}${next.id}/${rev}.json`, next);
    // keep only the newest revision
    const stale = entry.old.concat(entry.url ? [entry.url] : []);
    await store.del(stale).catch(() => {});
    entry.item = next;
    entry.rev = rev;
    entry.old = [];
    entry.url = url;
    return next;
}

// --- Instagram Graph API
async function ig(method, path, params = {}) {
    const token = process.env.INSTAGRAM_ACCESS_TOKEN;
    const url = new URL(API_BASE + path);
    const body = new URLSearchParams({ ...params, access_token: token });
    let r;
    if (method === 'GET') {
        for (const [k, v] of body) url.searchParams.set(k, v);
        r = await fetch(url);
    } else {
        r = await fetch(url, { method, body });
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.error) {
        const msg = (data.error && (data.error.error_user_msg || data.error.message)) || 'HTTP ' + r.status;
        const err = new Error(msg);
        err.transient = r.status >= 500 || r.status === 429 || (data.error && (data.error.is_transient || [1, 2, 4, 17, 341].includes(data.error.code)));
        throw err;
    }
    return data;
}

async function step(entry, now, live, log) {
    const it = entry.item;
    const userId = process.env.INSTAGRAM_USER_ID;

    if (it.status === 'queued') {
        if (new Date(it.postAt).getTime() > now) return;
        if (!live) { log.push(`dry run: would start ${it.id} (${it.postAt})`); return; }
        try {
            const videoUrl = await store.signedGetUrl(it.videoUrl);
            const c = await ig('POST', `/${userId}/media`, { media_type: 'REELS', video_url: videoUrl, caption: it.caption || '', share_to_feed: 'true' });
            await saveItem(entry, { status: 'processing', containerId: c.id, startedAt: new Date(now).toISOString(), error: null });
            log.push(`started ${it.id}: container ${c.id}`);
        } catch (e) {
            await fail(entry, e, log);
        }
        return;
    }

    if (it.status === 'processing') {
        try {
            const s = await ig('GET', `/${it.containerId}`, { fields: 'status_code,status' });
            if (s.status_code === 'IN_PROGRESS') {
                if (now - new Date(it.startedAt).getTime() > PROCESSING_TIMEOUT_MS) {
                    await saveItem(entry, { status: 'failed', error: 'Instagram did not finish processing the video within 2 hours.' });
                    log.push(`failed ${it.id}: processing timeout`);
                } else log.push(`waiting on ${it.id}`);
                return;
            }
            if (s.status_code !== 'FINISHED') {
                // the container is dead; try again from scratch on the next run
                const e = new Error('Instagram could not process the video: ' + (s.status || s.status_code));
                e.retryFromStart = true;
                await fail(entry, e, log);
                return;
            }
            const p = await ig('POST', `/${userId}/media_publish`, { creation_id: it.containerId });
            let permalink = null;
            try { permalink = (await ig('GET', `/${p.id}`, { fields: 'permalink' })).permalink || null; } catch {}
            await saveItem(entry, { status: 'posted', mediaId: p.id, permalink, postedAt: new Date().toISOString(), error: null });
            log.push(`posted ${it.id}: ${permalink || p.id}`);
            if (it.videoUrl) await store.del([it.videoUrl]).catch(() => {});
        } catch (e) {
            await fail(entry, e, log);
        }
    }
}

// --- stats for posted reels
async function collectStats(entry, now, log) {
    const it = entry.item;
    if (it.status !== 'posted' || !it.mediaId) return;
    const posted = new Date(it.postedAt).getTime();
    const m = it.metrics || {};
    if (now - posted > STATS_FOR_MS && m.day7) return;
    if (m.at && now - new Date(m.at).getTime() < STATS_EVERY_MS) return;

    const snap = { at: new Date(now).toISOString(), ageHours: Math.round((now - posted) / HOUR) };
    try {
        const basic = await ig('GET', `/${it.mediaId}`, { fields: 'like_count,comments_count' });
        snap.likes = basic.like_count;
        snap.comments = basic.comments_count;
    } catch (e) { snap.error = e.message; }
    let insightsError = null;
    try {
        const ins = await ig('GET', `/${it.mediaId}/insights`, { metric: INSIGHT_METRICS.join(',') });
        for (const row of ins.data || []) {
            const v = row.values && row.values[0] ? row.values[0].value : row.total_value && row.total_value.value;
            if (typeof v === 'number') snap[row.name === 'saved' ? 'saves' : row.name] = v;
        }
    } catch (e) { insightsError = e.message; }

    const next = { ...m, ...snap, insightsError };
    if (!m.day1 && snap.ageHours >= 24) next.day1 = { ...snap };
    if (!m.day7 && snap.ageHours >= 24 * 7) next.day7 = { ...snap };
    delete next.day1?.day1; delete next.day7?.day7;
    await saveItem(entry, { metrics: next });
    log.push(`stats ${it.id}: ${snap.views ?? '?'} views, ${snap.likes ?? '?'} likes`);
}

async function fail(entry, e, log) {
    const attempts = (entry.item.attempts || 0) + 1;
    const giveUp = attempts >= MAX_ATTEMPTS;
    const changes = { attempts, error: e.message };
    if (giveUp) changes.status = 'failed';
    else if (e.retryFromStart || entry.item.status === 'queued') { changes.status = 'queued'; changes.containerId = null; }
    await saveItem(entry, changes);
    log.push(`${giveUp ? 'failed' : 'will retry'} ${entry.item.id}: ${e.message}`);
}

async function check() {
    const out = {};
    try { out.me = await ig('GET', '/me', { fields: 'id,name' }); } catch (e) { out.meError = e.message; }
    try {
        const pages = await ig('GET', '/me/accounts', { fields: 'name,instagram_business_account{id,username}' });
        out.instagramAccounts = (pages.data || []).filter((p) => p.instagram_business_account).map((p) => ({ page: p.name, ...p.instagram_business_account }));
    } catch (e) { out.accountsError = e.message; }
    if (process.env.INSTAGRAM_USER_ID) {
        try { out.configuredAccount = await ig('GET', `/${process.env.INSTAGRAM_USER_ID}`, { fields: 'id,username' }); } catch (e) { out.configuredAccountError = e.message; }
        // stats permission: account-level insights need the same permission as reel stats
        try {
            await ig('GET', `/${process.env.INSTAGRAM_USER_ID}/insights`, { metric: 'reach', period: 'day' });
            out.statsPermission = 'ok';
        } catch (e) { out.statsPermission = 'missing: ' + e.message; }
    }
    return out;
}

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const secret = process.env.CRON_SECRET;
    const query = new URL(req.url, 'http://localhost').searchParams;
    const viaHeader = secret && req.headers.authorization === `Bearer ${secret}`;
    const viaKey = secret && query.get('check') && query.get('key') === secret;
    if (!viaHeader && !viaKey) {
        return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    if (!process.env.INSTAGRAM_ACCESS_TOKEN) return res.status(200).json({ ok: false, note: 'INSTAGRAM_ACCESS_TOKEN is not set yet' });

    if (query.get('check')) return res.status(200).json({ ok: true, ...(await check()) });

    if (!process.env.INSTAGRAM_USER_ID) return res.status(200).json({ ok: false, note: 'INSTAGRAM_USER_ID is not set yet' });
    const live = process.env.REELS_POSTING === 'on';
    const now = Date.now();
    const log = [];
    try {
        const entries = await loadQueue();
        entries.sort((a, b) => String(a.item.postAt).localeCompare(String(b.item.postAt)));
        for (const entry of entries) await step(entry, now, live, log);
        for (const entry of entries) await collectStats(entry, now, log).catch((e) => log.push(`stats ${entry.item.id} failed: ${e.message}`));
        const counts = {};
        for (const e of entries) counts[e.item.status] = (counts[e.item.status] || 0) + 1;
        console.log('reels-cron', live ? 'live' : 'dry-run', JSON.stringify(counts), log.join(' | '));
        return res.status(200).json({ ok: true, live, counts, log });
    } catch (e) {
        console.error('reels-cron failed:', e);
        return res.status(500).json({ ok: false, error: e.message, log });
    }
};

// for local tests only
module.exports._setStore = (s) => { store = s; };
// shared with api/reels-queue.js
module.exports._loadQueue = () => loadQueue();
module.exports._saveItem = (entry, changes) => saveItem(entry, changes);
module.exports._deleteBlobs = (urls) => store.del(urls);
module.exports._store = () => store;
module.exports._ig = (method, path, params) => ig(method, path, params);
