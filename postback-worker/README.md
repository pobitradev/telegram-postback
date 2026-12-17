# GiftCash — landing + Postback Worker → Telegram

Lead postback receive করে Telegram bot chat আর/বা channel-এ notification পাঠায়।

- Cloudflare Pages (`_worker.js` advanced mode) + D1 (`DB` binding)
- Live: https://giftcash.fun (landing) · https://giftcash.fun/admin (admin) · https://postback-worker.pages.dev (same backend)
- Landing: public GiftCash page; user link `https://giftcash.fun/?s1=username` (admin Users card → Copy link); optional Offer link setting with `{s1}` placeholder — landing button carries the username onward, lead returns under that name in Telegram
- প্রথমবার password setup, তারপর login
- Bot token + Chat ID + Channel ID (optional) বসালে postback link তৈরি হয়
- Chat / channel আলাদা on-off করা যায়; test button দুটোতেই পাঠায়
- Cut % setting: 50 দিলে $1.00 lead Telegram-এ $0.50 দেখায়; 0 = পুরো payout। আসল payout Recent leads-এই থাকে
- User system: admin-এ username + নিজের cut % add করা যায়; locker link-এর শেষে `?s1=username` থাকলে lead-এ Telegram-এ user নাম + তার cut অনুযায়ী amount show করে। List-এ না থাকা s1 general Cut % ব্যবহার করে
- Channel-এর জন্য bot-কে channel admin করতে হবে
- Secret যাচাই, lead_id duplicate ঠেকানো, rate limit, token masked

Postback variables: `{source}` `{offer_id}` `{offer_name}` `{payout}` `{payout_cents}`
`{ip}` `{status}` `{unix}` `{s1}` `{s2}` `{lead_id}` `{click_id}` `{country_code}`
