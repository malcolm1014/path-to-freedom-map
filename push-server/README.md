# Bus buzz server (closed-app alerts)

Live at https://ptf-bus-push.path-to-freedom.workers.dev (free Cloudflare
Worker + D1). To set it up again from scratch:

1. Create a free Cloudflare account, then in this folder: `npx wrangler login`
2. `npx wrangler d1 create ptf-bus-push` and paste the id into `wrangler.toml`
3. `npx wrangler d1 execute ptf-bus-push --remote --file schema.sql`
4. `node make-keys.js`; put the public key in `wrangler.toml`, then
   `npx wrangler secret put VAPID_PRIVATE`
5. `npx wrangler deploy`
6. In `../index.html` set `PUSH_SERVER` (the deployed URL) and `PUSH_KEY` (the public key).

Test: `node test.js`

## Limits
- At most 20 messages a minute in total; extras go late, and are dropped once
  their bus has gone. Enough for a small pilot, not a county.
- Delivery is best effort: phones and push services can delay or drop messages.
- A phone's list covers 12 hours and refreshes while the map is open.
- Stored per rider: push address and keys, and upcoming message text (which
  names the stop). No name, account or location coordinates.
