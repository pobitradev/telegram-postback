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
- Deploy note (2026-12-18): Pages `_worker.bundle` deployment silently served 404 on every route (site down, Pobitra reported 01:37) despite deploy "success". Site now runs as a standalone Worker script `giftcash` (PUT /accounts/{id}/workers/scripts/giftcash, D1 binding DB) with zone routes `giftcash.fun/*` + `www.giftcash.fun/*`. Future deploys MUST update that Worker script, not Pages, and verify https://giftcash.fun/health fresh after deploy.
- GiftCash Shield (2026-12-17): direct protected link `/p/<token>` — real offer link stored server-side in D1 `clicks` (7-day expiry), visitor only sees token. Start Offer → shield page runs 8 honest browser checks (device compatibility, automated/webdriver, country/IP vs timezone, emulator UA/WebGL, screen signals, canvas/WebGL fingerprint, network, cookies/storage); hard fail (webdriver/headless/emulator/offline) blocks, warnings (timezone mismatch = possible VPN, software renderer, blocked cookies) allow continue with warning. Pass → Continue opens the stored offer link. Landing popup also carries the shield overlay for fallback links.
- Balance + Cash Out (2026-12-17): progress card-এর জায়গায় balance (promoter cut অনুযায়ী earned − pending/paid withdraw) + Cash Out button; same-page popup-এ যেকোনো amount + LTC address দিয়ে withdraw request → admin panel "Withdraw requests" card-এ pending আসে, Mark paid/Reject (reject-এ balance ফেরত); Telegram-এ admin notification
- Shield auto-redirect (2026-12-17): 8 check pass হলে countdown (clean 3s, warning 5s) দিয়ে নিজে নিজে offer link-এ redirect, Back চাপলে cancel, button-এ Open Offer Now
- Promoter account (2026-12-17): promoter নিজে Create account (username+password) করে নিজের link `giftcash.fun/?s1=username` পায়, Copy my link + Logout; admin-created promoter একই username দিয়ে account claim করতে পারে; নতুন account-এর cut = তখনকার general Cut % (admin panel থেকে বদলানো যায়); cashout শুধু নিজের account login থাকলেই
- Promoter margin system (2026-12-18): two-level split — admin cut % of gross is the pool (e.g. $10 offer, cut 50% → promoter sees $5); promoter sets own margin % (own page margin box / Generate promoted link) and gets an encrypted link `giftcash.fun/?p=<token>` (username + margin never in link, feed s1=`gc_<token>`). Visitor on promoted link: NO account-create option, promoter name hidden (ticker masked "A member"), reward shown = visitor share (margin 50% → $2.50), balance tied to `gc_visitor` browser cookie, Cash Out (LTC, any amount) without account → admin Withdraw requests as "Visitor (via <promoter>)" + Telegram notice; promoter keeps margin share in own balance. Shield checks still run before offer opens. Old `?s1=username` links still work (promoter keeps whole pool).
- Copy Link in offer popup (2026-12-18): small 🔗 Copy Link button above Start Offer copies the absolute protected link `https://giftcash.fun/p/<token>` so anyone can promote that single offer directly; Shield checks still run when the copied link opens. Button hides if the link is not a protected /p/ link.
