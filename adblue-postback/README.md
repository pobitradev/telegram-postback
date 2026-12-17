# AdBlue Postback → Telegram

AdBlue Media conversion postback receive করে Telegram bot-এ notification পাঠায়।

- Cloudflare Pages (`_worker.js` advanced mode) + D1 database (`DB` binding)
- Code GitHub-এ থাকে, Cloudflare সেখান থেকে deploy করে
- প্রথমবার page খুললে password setup, তারপর ওই password দিয়ে login
- ভেতরে bot token + chat ID বসালে postback link তৈরি হয় — ওই link AdBlue dashboard-এ বসাতে হয়
- Postback secret যাচাই, lead_id দিয়ে duplicate ঠেকানো, rate limit

## Postback variables (AdBlue)

`{offer_id}` (text), `{offer_name}`, `{payout}`, `{payout_cents}`, `{ip}` (এখন empty),
`{status}` (সবসময় 1), `{unix}`, `{s1}`, `{s2}`, `{lead_id}` (numeric, unique),
`{click_id}` (text), `{country_code}`

## Deploy

Cloudflare Pages project এই repo-র সাথে connected; `main`-এ push হলেই deploy।
D1 binding: `DB` → `adblue-postback-db` (Pages project settings-এ বসানো)।
