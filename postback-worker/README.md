# GiftCash — landing + Postback Worker → Telegram

Lead postback receive করে Telegram bot chat আর/বা channel-এ notification পাঠায়।

- Cloudflare Pages (`_worker.js` advanced mode) + D1 (`DB` binding)
- Live: https://giftcash.fun (landing) · https://giftcash.fun/admin (admin) · https://postback-worker.pages.dev (same backend)
- Landing: public GiftCash page, NO admin option on it; user link `https://giftcash.fun/?s1=username` (admin Users card → Copy link)
- Offer list: admin-এ AdBlue User ID + Offers API key বসালে landing-এ live offer list (feed server-side, s1/ip/user_agent সহ); offer-এ click দিলে popup-এ requirement + reward (user-এর cut অনুযায়ী) + Start Offer। Keys না থাকলে optional Offer link button (`{s1}` placeholder), তাও না থাকলে “Offers are being set up”
- প্রথমবার password setup, তারপর login
- Bot token + Chat ID + Channel ID (optional) বসালে postback link তৈরি হয়
- Chat / channel আলাদা on-off করা যায়; test button দুটোতেই পাঠায়
- Cut % setting: 50 দিলে $1.00 lead Telegram-এ $0.50 দেখায়; 0 = পুরো payout। আসল payout Recent leads-এই থাকে
- User system: admin-এ username + নিজের cut % add করা যায়; locker link-এর শেষে `?s1=username` থাকলে lead-এ Telegram-এ user নাম + তার cut অনুযায়ী amount show করে। List-এ না থাকা s1 general Cut % ব্যবহার করে
- Channel-এর জন্য bot-কে channel admin করতে হবে
- Secret যাচাই, lead_id duplicate ঠেকানো, rate limit, token masked

Postback variables: `{source}` `{offer_id}` `{offer_name}` `{payout}` `{payout_cents}`
`{ip}` `{status}` `{unix}` `{s1}` `{s2}` `{lead_id}` `{click_id}` `{country_code}`
- Progress: user link-এর উপরে progress card (`0/1 offers completed`, goal admin থেকে বদলানো যায়); lead complete হলে live update + উপরে floating celebration toast (`/api/progress?s1=` poll)
- Admin Users table: প্রত্যেক user-এর leads সংখ্যা + earned (cut অনুযায়ী) দেখায়
- Promoter model: admin-এ promoter username + cut % দিলে link generate (`giftcash.fun/?s1=username`), landing-এ offer list + progress, lead Telegram-এ promoter নাম + cut amount; admin dashboard-এ stats (promoters/leads/payout/goal), promoter leads/earned, recent leads-এ promoter নাম
- Deploy note: Pages advanced mode — deployment-এ `_worker.bundle` part লাগে এবং bundle-টা নিজেই multipart (metadata main_module=_worker.js + module part, outer part-এর content-type inner boundary সহ); manifest `{}` + branch main
