// Telegram Postback Relay
// Receives a CPA network postback (GET query params or POST body),
// checks the shared secret, then forwards a nicely formatted message
// to Telegram (a channel, group or DM — whatever TELEGRAM_CHAT_ID points to).
//
// Environment variables (set in Vercel, never in code):
//   TELEGRAM_BOT_TOKEN  - bot token from BotFather
//   TELEGRAM_CHAT_ID    - channel/group/chat id the bot posts to
//   POSTBACK_SECRET     - shared secret; the postback URL must carry ?key=<secret>

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// "US" -> 🇺🇸 (regional indicator flag), anything else -> 🌍
function flag(code) {
  const c = String(code || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(c)) {
    return String.fromCodePoint(...[...c].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
  }
  return '🌍';
}

function money(v) {
  const s = String(v).trim();
  return /^-?\d+(\.\d+)?$/.test(s) ? `$${s}` : s;
}

function timeLine(unix) {
  const n = Number(unix);
  if (!Number.isFinite(n) || n <= 0) return null;
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Dhaka',
      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true,
    }).format(new Date(n * 1000)) + ' (Dhaka)';
  } catch {
    return null;
  }
}

function buildMessage(p) {
  const lines = ['🎉 <b>New Lead!</b>', '━━━━━━━━━━━━━━'];
  const used = new Set();
  const take = (key) => {
    if (p[key] === undefined || p[key] === '' || p[key] == null) return null;
    used.add(key);
    return String(p[key]);
  };

  const payout = take('payout') ?? take('amount');
  if (payout !== null) lines.push(`💰 <b>Payout:</b> ${esc(money(payout))}`);

  const offerName = take('offer_name') ?? take('offer');
  if (offerName !== null) lines.push(`🎯 <b>Offer:</b> ${esc(offerName)}`);

  const offerId = take('offer_id');
  if (offerId !== null) lines.push(`🏷️ <b>Offer ID:</b> <code>${esc(offerId)}</code>`);

  const country = take('country') ?? take('country_code');
  if (country !== null) lines.push(`${flag(country)} <b>Country:</b> ${esc(country.toUpperCase())}`);

  const status = take('status');
  if (status !== null) {
    lines.push(status === '1' ? '✅ <b>Status:</b> Conversion' : `📌 <b>Status:</b> ${esc(status)}`);
  }

  const leadId = take('lead_id');
  if (leadId !== null) lines.push(`🧾 <b>Lead ID:</b> <code>${esc(leadId)}</code>`);

  const clickId = take('click_id') ?? take('clickid');
  if (clickId !== null) lines.push(`🆔 <b>Click ID:</b> <code>${esc(clickId)}</code>`);

  const sub = take('subid') ?? take('sub_id') ?? take('s1');
  if (sub !== null) lines.push(`👤 <b>Sub ID:</b> ${esc(sub)}`);
  const s2 = take('s2');
  if (s2 !== null) lines.push(`👥 <b>Sub ID 2:</b> ${esc(s2)}`);

  const ip = take('ip');
  if (ip !== null) lines.push(`📍 <b>IP:</b> <code>${esc(ip)}</code>`);

  const network = take('network');
  if (network !== null) lines.push(`📡 <b>Network:</b> ${esc(network)}`);

  const currency = take('currency');
  if (currency !== null) lines.push(`💱 <b>Currency:</b> ${esc(currency)}`);

  const when = timeLine(take('unix'));
  if (when) lines.push(`🕐 <b>Time:</b> ${esc(when)}`);

  // Anything else the network sent — never drop data.
  for (const [k, v] of Object.entries(p)) {
    if (used.has(k) || v === '' || v == null) continue;
    lines.push(`▫️ <b>${esc(k)}:</b> ${esc(v)}`);
  }

  return lines.join('\n').slice(0, 4000);
}

export default async function handler(req, res) {
  const params = {};

  for (const [k, v] of Object.entries(req.query || {})) {
    params[k] = Array.isArray(v) ? v[0] : v;
  }

  if (req.method === 'POST' && req.body != null) {
    if (typeof req.body === 'object') {
      Object.assign(params, req.body);
    } else if (typeof req.body === 'string' && req.body.trim() !== '') {
      try {
        Object.assign(params, JSON.parse(req.body));
      } catch {
        for (const [k, v] of new URLSearchParams(req.body)) params[k] = v;
      }
    }
  }

  const secret = process.env.POSTBACK_SECRET;
  if (secret && params.key !== secret) {
    return res.status(403).json({ ok: false, error: 'bad key' });
  }
  delete params.key;

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return res.status(500).json({ ok: false, error: 'telegram not configured' });
  }

  const text = buildMessage(params);

  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
    });
    const data = await r.json().catch(() => ({}));
    if (!data.ok) {
      return res.status(502).json({ ok: false, error: 'telegram rejected', detail: data.description || '' });
    }
    return res.status(200).json({ ok: true });
  } catch {
    return res.status(502).json({ ok: false, error: 'telegram unreachable' });
  }
}
