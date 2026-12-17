# BulletWall

Standalone offerwall for publishers (separate from BulletCash).
Cloudflare Pages (`_worker.js` advanced mode) + D1 (`DB` binding).

- Publishers apply at `/apply`, admin approves in `/admin`
- Wall link: `/wall?pub=<code>&subid={subid}` — prices show after publisher cut %
- Offers from AdBlue feed; owner enters User ID + Offers API key in `/admin`
- One postback link (admin panel) into AdBlue: lead -> publisher postback + Telegram
- Keys/tokens entered by owner in admin, server-side only, masked in UI
