# TNA relay

Lets your phone reach TNA on your computer from any network. It forwards ciphertext between the two and stores nothing.

```bash
npx tna-cli relay deploy
```

This puts the relay in your own Cloudflare account (the free plan is enough) and connects your computer to it. Add `--domain relay.example.com` to use your own domain. To run it on your own server instead, use `tna relay serve`.

If you deploy this folder by hand with `wrangler deploy`, set a `RELAY_KEY` secret so that strangers can't register computers on your relay, then run:

```bash
tna remote relay https://your-relay.example.com --key <RELAY_KEY>
```

Files in `public/tna` are copied from `web/tna` by `scripts/sync-relay.ts`. Don't edit them here.

How it works, and what a relay can and can't see: [docs/tna/relay.md](../docs/tna/relay.md) (in Chinese).
