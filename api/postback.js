// Telegram Postback Relay
// Receives a CPA network postback (GET query params or POST body),
// checks the shared secret, then forwards a formatted message to Telegram
// (a channel, group or DM — whatever TELEGRAM_CHAT_ID points to).
//
// Environment variables (set in Vercel, never in code):
//   TELEGRAM_BOT_TOKEN  - bot token from BotFather
//   TELEGRAM_CHAT_ID    - channel/group/chat id the bot posts to
//   POSTBACK_SECRET     - shared secret; the postback URL must carry ?key=<secret>

const LABELS = {
  payout: '💰 Payout',
  amount: '💰 Payout',
  offer: '🎯 Offer',
  offer_name: '🎯 Offer',
  offer_id: '🎯 Offer ID',
  country: '🌍 Country',
  ip: '🌐 IP',
  subid: '🔖 Sub ID',
  sub_id: '🔖 Sub ID',
  click_id: '🔖 Click ID',
  clickid: '🔖 Click ID',
  status: '📌 Status',
  currency: '💱 Currency',
  network: '📡 Network',
};

const KNOWN_ORDER = [
  'payout', 'amount', 'offer', 'offer_name', 'offer_id', 'country',
  'ip', 'subid', 'sub_id', 'click_id', 'clickid', 'status', 'currency', 'network',
];

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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

  const lines = ['✅ <b>New Lead!</b>'];
  const used = new Set();
  for (const k of KNOWN_ORDER) {
    if (params[k] !== undefined && params[k] !== '') {
      lines.push(`${LABELS[k]}: <b>${esc(params[k])}</b>`);
      used.add(k);
    }
  }
  for (const [k, v] of Object.entries(params)) {
    if (used.has(k) || v === '' || v == null) continue;
    lines.push(`${esc(k)}: <b>${esc(v)}</b>`);
  }

  const text = lines.join('\n').slice(0, 4000);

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
