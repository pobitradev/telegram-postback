# Santa's Gift Rewards — Promo Landing

Standalone incentivized offer landing (separate from BulletCash).
Visitors see offers for their country/device from the AdBlue offer feed,
complete an offer, and the reward is confirmed via postback.

- Cloudflare Pages (`_worker.js` advanced mode) + D1 database (`DB` binding)
- Code lives in GitHub; Cloudflare deploys from there
- `/admin` — first visit creates the admin password; then enter the AdBlue
  User ID + Offers API key (stored server-side only, never sent to browsers,
  shown masked after saving)
- Feed URL is built automatically:
  `https://d3r33tlb373kwk.cloudfront.net/public/offers/feed.php?user_id=…&api_key=…&s1=<visitor id>&s2=&ip=<visitor ip>&user_agent=<visitor ua>`
  → 10 offers JSON (`offer.url`, `offer.anchor`, `offer.conversion`), so
  offers match each visitor's country and device
- Clicks go through `/go/<token>`; visitor tracking id is sent as `s1`
  (replaces `SUBID1HERE` when present in the offer link)
- Postback link (shown in admin) goes into AdBlue dashboard API → Postback;
  secret is verified server-side, duplicate `lead_id` is ignored
- No feed configured = honest setup state, never fake offers
- Reward shown = offer payout × reward share % (set in admin)
- Visitor flow: enter name/e-mail (no password) → activity page with
  verification progress 0/1 → postback completion flips it to 1/1 and
  shows the credited reward (auto-checks every 15s)
- One postback URL for everything: bot token + chat ID live in this same
  admin, so the single AdBlue postback link completes the visitor's promo
  progress AND sends the lead to Telegram (duplicate lead_id sends nothing twice)
