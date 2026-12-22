// Lets the Mac that edits the reels schedule them, without the Mac holding any
// storage password. The Mac signs each request with its own private key (kept in
// its Keychain); this function checks the signature against the Mac's PUBLIC key,
// set in Vercel as REELS_MAC_KEY. A public key is safe to show anyone: it can only
// check signatures, not make them.
//
// POST /api/reels-queue   body: JSON { action, ts, ... }   header: x-signature (base64 Ed25519)
//
// Video uploads use Blob's presigned flow (the store is linked by OIDC, so there is
// no read-write token): the Mac's SDK posts a "generate presigned url" event here
// with header x-reels-auth = base64url({ts, pathname}).signature, and gets back a
// one-hour URL that can only write that one file.
//   add { id, item }       put a reel in the queue (status "queued")
//   list                   the queue, newest revision of each reel
//   cancel { id }          cancel a reel that hasn't started posting
//   selftest               write, read, presign and fetch a tiny private file, then delete it
// Read-only data for the content agency on the Mac (the Instagram token never leaves Vercel):
//   media { limit, after }  our own posts with their public counts and Reel insights
//   account { since, until }  account insights per day (reach, profile views, website clicks, follower growth)
//   discover { username }   a public Business/Creator account via Instagram's Business Discovery API
//   leads { since }         anonymous booking-inquiry records written by api/booking.js
const crypto = require('crypto');
const cron = require('./reels-cron.js');

const MAX_SKEW_MS = 5 * 60 * 1000;
const ID = /^[\w-]{6,64}$/;

function publicKey() {
    const raw = (process.env.REELS_MAC_KEY || '').trim();
    if (!raw) return null;
    // the Mac prints the key as base64 of the 32 raw Ed25519 bytes
    const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(raw, 'base64')]);
    return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

async function readBody(req) {
    if (typeof req.body === 'string') return req.body;
    if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
}

function cleanItem(item) {
    const postAt = new Date(item.postAt);
    if (isNaN(postAt)) throw new Error('postAt is not a valid time');
    if (typeof item.videoUrl !== 'string' || !/^https:\/\/[\w.-]+\.(?:public|private)\.blob\.vercel-storage\.com\/reels\/videos\//.test(item.videoUrl)) throw new Error('videoUrl must be an uploaded reel');
    const caption = String(item.caption || '');
    if (caption.length > 2200) throw new Error('caption is over 2,200 characters');
    return {
        status: 'queued',
        postAt: postAt.toISOString(),
        videoUrl: item.videoUrl,
        caption,
        source: String(item.source || '').slice(0, 200),
        meta: item.meta && typeof item.meta === 'object' ? item.meta : {},
        queuedAt: new Date().toISOString(),
    };
}

async function presign(req, res, key) {
    const [claimB64, sig] = String(req.headers['x-reels-auth']).split('.');
    let claim;
    try {
        if (!crypto.verify(null, Buffer.from(claimB64), key, Buffer.from(sig || '', 'base64url'))) throw 0;
        claim = JSON.parse(Buffer.from(claimB64, 'base64url').toString('utf8'));
    } catch { return res.status(401).json({ ok: false, error: 'bad signature' }); }
    if (!(Math.abs(Date.now() - Number(claim.ts)) < MAX_SKEW_MS)) return res.status(401).json({ ok: false, error: 'request too old; check the Mac clock' });
    if (!/^reels\/videos\/[\w-]{6,64}\.mp4$/.test(claim.pathname || '')) return res.status(400).json({ ok: false, error: 'bad pathname' });
    let body = req.body;
    if (typeof body === 'string' || Buffer.isBuffer(body)) body = JSON.parse(String(body));
    else if (!body) body = JSON.parse(await readBody(req));
    if (!body || body.type !== 'blob.generate-presigned-url' || !body.payload || body.payload.pathname !== claim.pathname) {
        return res.status(400).json({ ok: false, error: 'only uploads of the signed file are allowed' });
    }
    try {
        const { handleUploadPresigned } = require('@vercel/blob/client');
        const { issueSignedToken } = require('@vercel/blob');
        const limits = { allowedContentTypes: ['video/mp4'], maximumSizeInBytes: 300 * 1024 * 1024 };
        const out = await handleUploadPresigned({
            body,
            request: req,
            getSignedToken: async (pathname) => ({
                token: await issueSignedToken({ pathname, operations: ['put'], validUntil: Date.now() + 60 * 60 * 1000, ...limits }),
                urlOptions: { ...limits, addRandomSuffix: false, allowOverwrite: false },
            }),
        });
        return res.status(200).json(out);
    } catch (e) {
        return res.status(400).json({ ok: false, error: e.message });
    }
}

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST only' });
    const key = publicKey();
    if (!key) return res.status(200).json({ ok: false, note: 'REELS_MAC_KEY is not set yet' });

    if (req.headers['x-reels-auth']) return presign(req, res, key);

    const raw = await readBody(req);
    let sigOk = false;
    try { sigOk = crypto.verify(null, Buffer.from(raw), key, Buffer.from(String(req.headers['x-signature'] || ''), 'base64')); } catch {}
    if (!sigOk) return res.status(401).json({ ok: false, error: 'bad signature' });
    let body;
    try { body = JSON.parse(raw); } catch { return res.status(400).json({ ok: false, error: 'bad JSON' }); }
    if (!(Math.abs(Date.now() - Number(body.ts)) < MAX_SKEW_MS)) return res.status(401).json({ ok: false, error: 'request too old; check the Mac clock' });

    try {
        if (body.action === 'add') {
            if (!ID.test(body.id || '')) throw new Error('bad id');
            const existing = (await cron._loadQueue()).find((e) => e.item.id === body.id);
            if (existing) throw new Error('a reel with this id is already queued');
            const item = cleanItem(body.item || {});
            await cron._saveItem({ item: { ...item, id: body.id }, rev: 0, url: null, old: [] }, {});
            return res.status(200).json({ ok: true, id: body.id, postAt: item.postAt });
        }
        if (body.action === 'list') {
            const items = (await cron._loadQueue()).map((e) => e.item);
            return res.status(200).json({ ok: true, items });
        }
        if (body.action === 'cancel') {
            const entry = (await cron._loadQueue()).find((e) => e.item.id === body.id);
            if (!entry) throw new Error('no reel with id ' + body.id);
            if (entry.item.status !== 'queued') throw new Error(`can't cancel: it is already ${entry.item.status}`);
            const videoUrl = entry.item.videoUrl;
            await cron._saveItem(entry, { status: 'cancelled' });
            if (videoUrl) await cron._deleteBlobs([videoUrl]).catch(() => {});
            return res.status(200).json({ ok: true, id: body.id });
        }
        if (body.action === 'selftest') {
            const st = cron._store();
            const url = await st.writeJson('reels/selftest.json', { at: new Date().toISOString() });
            const back = await st.readJson(url);
            const signed = await st.signedGetUrl(url, 0.1);
            const r = await fetch(signed);
            const plain = await fetch(url);
            await st.del([url]).catch(() => {});
            return res.status(200).json({ ok: true, url, readBack: !!back.at, signedFetch: r.status, plainFetch: plain.status });
        }
        if (body.action === 'cleanup') {
            // delete uploaded videos that no queue item points at (e.g. a failed add)
            const used = new Set((await cron._loadQueue()).map((e) => e.item.videoUrl));
            const stray = (await cron._store().list('reels/videos/')).map((b) => b.url).filter((u) => !used.has(u));
            await cron._deleteBlobs(stray);
            return res.status(200).json({ ok: true, deleted: stray.length });
        }
        if (body.action === 'media') {
            const uid = process.env.INSTAGRAM_USER_ID;
            const params = { fields: 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count', limit: String(Math.min(Number(body.limit) || 25, 50)) };
            if (body.after) params.after = String(body.after);
            const page = await cron._ig('GET', `/${uid}/media`, params);
            const items = [];
            for (const m of page.data || []) {
                const metrics = m.media_product_type === 'REELS'
                    ? ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time']
                    : ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'profile_visits', 'follows'];
                let insights = null, insightsError = null;
                try {
                    const r = await cron._ig('GET', `/${m.id}/insights`, { metric: metrics.join(',') });
                    insights = Object.fromEntries((r.data || []).map((x) => [x.name, x.values && x.values[0] ? x.values[0].value : x.total_value && x.total_value.value]));
                } catch (e) { insightsError = e.message; }
                items.push({ ...m, insights, insightsError });
            }
            return res.status(200).json({ ok: true, items, after: page.paging && page.paging.cursors && page.paging.next ? page.paging.cursors.after : null });
        }
        if (body.action === 'account') {
            const uid = process.env.INSTAGRAM_USER_ID;
            const since = Math.floor(new Date(body.since || Date.now() - 7 * 864e5).getTime() / 1000);
            const until = Math.floor(new Date(body.until || Date.now()).getTime() / 1000);
            const out = {}, errors = {};
            for (const metric of ['reach', 'profile_views', 'website_clicks', 'follows_and_unfollows', 'accounts_engaged']) {
                try {
                    const r = await cron._ig('GET', `/${uid}/insights`, { metric, period: 'day', metric_type: 'total_value', since: String(since), until: String(until) });
                    out[metric] = (r.data && r.data[0] && r.data[0].total_value) || null;
                } catch (e) { errors[metric] = e.message; }
            }
            let profile = null;
            try { profile = await cron._ig('GET', `/${uid}`, { fields: 'username,followers_count,media_count' }); } catch (e) { errors.profile = e.message; }
            return res.status(200).json({ ok: true, since: body.since, until: body.until, totals: out, profile, errors });
        }
        if (body.action === 'discover') {
            const username = String(body.username || '').replace(/^@/, '');
            if (!/^[A-Za-z0-9._]{1,30}$/.test(username)) throw new Error('bad username');
            const uid = process.env.INSTAGRAM_USER_ID;
            const fields = `business_discovery.username(${username}){username,name,biography,website,followers_count,media_count,media.limit(${Math.min(Number(body.limit) || 12, 25)}){id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count}}`;
            const r = await cron._ig('GET', `/${uid}`, { fields });
            return res.status(200).json({ ok: true, account: r.business_discovery || null });
        }
        if (body.action === 'leads') {
            const st = cron._store();
            const since = String(body.since || '');
            const blobs = (await st.list('leads/')).filter((b) => !since || b.pathname.slice(6, 16) >= since.slice(0, 10));
            const items = [];
            for (const b of blobs.slice(-500)) { try { items.push(await st.readJson(b.url)); } catch { /* skip unreadable */ } }
            return res.status(200).json({ ok: true, items });
        }
        return res.status(400).json({ ok: false, error: 'unknown action' });
    } catch (e) {
        return res.status(400).json({ ok: false, error: e.message });
    }
};
