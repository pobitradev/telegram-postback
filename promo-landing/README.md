# Santa's Gift Rewards — Promo Landing

Standalone incentivized offer landing (separate from BulletCash).
Visitors see offers for their country/device from the AdBlue offer feed,
complete an offer, and the reward is confirmed via postback.

- Cloudflare Pages (`_worker.js` advanced mode) + D1 database (`DB` binding)
- Code lives in GitHub; Cloudflare deploys from there
- `/admin` — first visit creates the admin password; then paste the AdBlue
  offer feed URL + API key (stored server-side only, never sent to browsers)
- Feed URL placeholders: `{country}` `{device}` `{ip}` `{api_key}`
- Clicks go through `/go/<token>`; visitor tracking id is sent as `s1`
  (replaces `SUBID1HERE` when present in the offer link)
- Postback link (shown in admin) goes into AdBlue dashboard API → Postback;
  secret is verified server-side, duplicate `lead_id` is ignored
- No feed configured = honest setup state, never fake offers
- Reward shown = offer payout × reward share % (set in admin)
- Visitor flow: enter name/e-mail (no password) → activity page with
  verification progress 0/1 → postback completion flips it to 1/1 and
  shows the credited reward (auto-checks every 15s)
