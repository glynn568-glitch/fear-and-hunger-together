# fh-coop Room-Code Relay

A tiny stateless WebSocket relay that lets players host and join with 6-character room codes (`K7M-2P9`) without `cloudflared` or port forwarding.

The Windows and Linux builds share the public endpoint in `relay/default.txt`. Leaving `relay` blank in `settings.json` selects it. If the host cannot get a code, the mod tries a Cloudflare Quick Tunnel. Hosts can also select **Cloudflare link** directly.

For a private server, set the same `relay` URL in each player's `settings.json` or supply it via `FH_RELAY_URL`. A custom server disables automatic fallback.

## Deploy on Cloudflare Workers

```bash
cd relay
npx wrangler deploy
```

Use the HTTPS URL of your deployed Worker.

## Self-host on a Node server

```bash
PORT=8787 node relay/server.js
```
