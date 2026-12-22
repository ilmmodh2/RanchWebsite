// Vercel serverless function: receives the booking form and emails it to the owners.
//
// GET  /api/booking -> { siteKey }  (public Turnstile site key, so the page can show the check)
// POST /api/booking  (JSON body of the form fields) -> { ok: true } or { ok: false, error }
//
// Settings (Vercel -> Settings -> Environment Variables):
//   RESEND_API_KEY        Resend API key (re_...)
//   BOOKING_FROM          Sender on your verified domain, e.g. "Ranch 105 Bookings <bookings@yourdomain.com>"
//   BOOKING_TO            Where requests go; several addresses separated by commas
//   TURNSTILE_SITE_KEY    Cloudflare Turnstile site key (public)
//   TURNSTILE_SECRET_KEY  Cloudflare Turnstile secret key
// Without the Turnstile keys the bot check is skipped (useful for local testing only).

const RATE_WEEKDAY = 1800;
const RATE_WEEKEND = 2000;
const CLEANING_FEE = 500;
const TAX_RATE = 0.0825;

const GUESTS = ['1-5', '6-10', '11-15', '16-20', '21-25', '26-30'];
const EVENT_TYPES = {
    vacation: 'Vacation / Getaway',
    'family-reunion': 'Family Reunion',
    corporate: 'Corporate Retreat',
    wedding: 'Wedding',
    birthday: 'Birthday / Celebration',
    other: 'Other Event',
};
const REFERRALS = {
    'google-search': 'Google search',
    'google-maps': 'Google Maps',
    instagram: 'Instagram',
    facebook: 'Facebook',
    tiktok: 'TikTok',
    'airbnb-vrbo': 'Airbnb or Vrbo',
    vendor: 'Wedding or event vendor',
    friend: 'Friend or family',
    returning: 'Stayed here before',
    other: 'Other',
};
const EMAIL_RE = /^[A-Za-z0-9._%+'-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function readBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
    let raw = '';
    for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 50000) throw new Error('Body too large');
    }
    return JSON.parse(raw || '{}');
}

const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function parseDate(s) {
    if (!DATE_RE.test(s)) return null;
    const [y, m, d] = s.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCMonth() === m - 1 ? date : null;
}

function prettyDate(date) {
    return date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

const money = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function validate(b) {
    const f = {
        checkIn: clean(b.checkIn, 10),
        checkOut: clean(b.checkOut, 10),
        guests: clean(b.guests, 10),
        eventType: clean(b.eventType, 30),
        firstName: clean(b.firstName, 60),
        lastName: clean(b.lastName, 60),
        email: clean(b.email, 254),
        phone: clean(b.phone, 30),
        message: clean(b.message, 5000),
        weddingInterest: b.weddingInterest === 'Yes' ? 'Yes' : 'No',
        referral: REFERRALS[clean(b.referral, 30)] || 'Not given',
    };
    const errors = [];
    const inDate = parseDate(f.checkIn);
    const outDate = parseDate(f.checkOut);
    const nights = inDate && outDate ? Math.round((outDate - inDate) / 86400000) : 0;
    if (!inDate || !outDate) errors.push('dates');
    else if (nights < 2 || nights > 60) errors.push('dates');
    if (!GUESTS.includes(f.guests)) errors.push('guests');
    if (!EVENT_TYPES[f.eventType]) errors.push('booking type');
    if (!f.firstName) errors.push('first name');
    if (!f.lastName) errors.push('last name');
    if (!EMAIL_RE.test(f.email) || f.email.includes('..')) errors.push('email');
    if (f.phone.replace(/\D/g, '').length < 10) errors.push('phone');
    if (f.message.length < 10) errors.push('message');
    return { f, errors, inDate, outDate, nights };
}

function price(inDate, outDate) {
    let room = 0;
    for (let d = new Date(inDate); d < outDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const dow = d.getUTCDay();
        room += dow === 5 || dow === 6 ? RATE_WEEKEND : RATE_WEEKDAY;
    }
    const subtotal = room + CLEANING_FEE;
    const tax = subtotal * TAX_RATE;
    return { room, subtotal, tax, total: subtotal + tax };
}

async function verifyTurnstile(token, ip) {
    const secret = process.env.TURNSTILE_SECRET_KEY;
    if (!secret) return true;
    if (!token) return false;
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const data = await r.json().catch(() => ({}));
    return data.success === true;
}

function buildEmail({ f, inDate, outDate, nights }) {
    const p = price(inDate, outDate);
    const name = `${f.firstName} ${f.lastName}`;
    const shortDate = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const subject = `New booking request: ${name}, ${shortDate(inDate)} – ${shortDate(outDate)}`;
    const rows = [
        ['Check-in', prettyDate(inDate)],
        ['Check-out', prettyDate(outDate)],
        ['Nights', String(nights)],
        ['Guests', f.guests],
        ['Booking type', EVENT_TYPES[f.eventType]],
        ['Wedding / event interest', f.weddingInterest],
        ['Name', name],
        ['Email', f.email],
        ['Phone', f.phone],
        ['Heard about us', f.referral],
        ['Room subtotal', money(p.room)],
        ['Cleaning fee', money(CLEANING_FEE)],
        ['Tax (8.25%)', money(p.tax)],
        ['Estimated total', money(p.total)],
    ];
    const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n') + `\n\nMessage:\n${f.message}\n\nReply to this email to answer ${f.firstName} directly.`;
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#222;max-width:560px">
<h2 style="margin:0 0 12px">New booking request</h2>
<table style="border-collapse:collapse;width:100%">${rows
        .map(([k, v]) => `<tr><td style="padding:6px 12px 6px 0;color:#666;white-space:nowrap;vertical-align:top">${escapeHtml(k)}</td><td style="padding:6px 0"><strong>${escapeHtml(v)}</strong></td></tr>`)
        .join('')}</table>
<h3 style="margin:20px 0 6px">Message</h3>
<p style="white-space:pre-wrap;margin:0">${escapeHtml(f.message)}</p>
<p style="color:#888;font-size:13px;margin-top:24px">Reply to this email to answer ${escapeHtml(f.firstName)} directly.</p>
</div>`;
    return { subject, text, html };
}

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'GET') {
        return res.status(200).json({ siteKey: process.env.TURNSTILE_SITE_KEY || '' });
    }
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }

    let body;
    try {
        body = await readBody(req);
    } catch {
        return res.status(400).json({ ok: false, error: 'Invalid request' });
    }

    // Hidden field only bots fill in: pretend it worked and send nothing.
    if (clean(body.website, 200)) return res.status(200).json({ ok: true });

    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (!(await verifyTurnstile(body['cf-turnstile-response'], ip))) {
        return res.status(400).json({ ok: false, error: 'verification', message: 'Please complete the "verify you are human" check and try again.' });
    }

    const v = validate(body);
    if (v.errors.length) {
        return res.status(400).json({ ok: false, error: 'invalid', message: 'Please check: ' + v.errors.join(', ') + '.' });
    }

    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.BOOKING_FROM;
    const to = String(process.env.BOOKING_TO || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!apiKey || !from || !to.length) {
        console.error('Booking email is not configured (RESEND_API_KEY, BOOKING_FROM, BOOKING_TO).');
        return res.status(500).json({ ok: false, error: 'not-configured' });
    }

    const email = buildEmail(v);
    try {
        const r = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from, to, reply_to: v.f.email, subject: email.subject, text: email.text, html: email.html }),
        });
        if (!r.ok) throw new Error('Resend HTTP ' + r.status + ': ' + (await r.text()).slice(0, 300));
    } catch (err) {
        console.error('Booking email failed:', err);
        return res.status(502).json({ ok: false, error: 'send-failed' });
    }
    await recordLead(v, body).catch((e) => console.error('lead record failed:', e.message));
    return res.status(200).json({ ok: true });
};

// An anonymous record of each inquiry, so the reels agency can measure what
// Instagram brings in. No name, email, phone, message or IP is stored.
async function recordLead(v, body) {
    if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.VERCEL) return;
    const store = require('./reels-cron.js')._store();
    const utm = {};
    if (body.utm && typeof body.utm === 'object') {
        for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content']) if (body.utm[k]) utm[k] = clean(body.utm[k], 60);
    }
    const referral = Object.keys(REFERRALS).find((k) => REFERRALS[k] === v.f.referral) || 'not-given';
    const at = new Date().toISOString();
    const id = at.slice(0, 10) + '-' + require('crypto').randomBytes(4).toString('hex');
    const est = v.inDate && v.outDate ? Math.round(price(v.inDate, v.outDate).total) : null;
    await store.writeJson(`leads/${id}.json`, { id, at, referral, utm, eventType: v.f.eventType, guests: v.f.guests, nights: v.nights, estimate: est });
}
