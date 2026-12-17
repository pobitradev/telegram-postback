# Postback Worker → Telegram

Lead postback receive করে Telegram bot chat আর/বা channel-এ notification পাঠায়।

- Cloudflare Pages (`_worker.js` advanced mode) + D1 (`DB` binding)
- Live: https://postback-worker.pages.dev
- প্রথমবার password setup, তারপর login
- Bot token + Chat ID + Channel ID (optional) বসালে postback link তৈরি হয়
- Chat / channel আলাদা on-off করা যায়; test button দুটোতেই পাঠায়
- Channel-এর জন্য bot-কে channel admin করতে হবে
- Secret যাচাই, lead_id duplicate ঠেকানো, rate limit, token masked

Postback variables: `{source}` `{offer_id}` `{offer_name}` `{payout}` `{payout_cents}`
`{ip}` `{status}` `{unix}` `{s1}` `{s2}` `{lead_id}` `{click_id}` `{country_code}`
