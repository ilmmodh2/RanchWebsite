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
        return res.status(400).json({ ok: false, error: 'unknown action' });
    } catch (e) {
        return res.status(400).json({ ok: false, error: e.message });
    }
};
