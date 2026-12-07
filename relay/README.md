# fh-coop Room-Code Relay

A tiny stateless WebSocket relay that lets players host and join with 6-character room codes (`K7M-2P9`) without `cloudflared` or port forwarding.

## Option A: Deploy free on Cloudflare Workers (recommended)

```bash
cd relay
npx wrangler deploy
```

Once deployed, set `"relay": "https://fh-coop-relay.<your-subdomain>.workers.dev"` in `settings.json` (or `FH_RELAY_URL` env var) and bake that default URL into `server.js` when you are ready to release.

## Option B: Self-host on any Node server / VPS

```bash
PORT=8787 node relay/server.js
```
