# Host the slideshow and live class poll

## Vercel

1. Import the GitHub repository and set **Root Directory** to `Durga Akhil - UHV Slideshow`. Vercel detects `server.cjs`.
2. Connect **Upstash Redis** to the project from the Vercel Marketplace. The server accepts `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, or their `KV_REST_API_URL` and `KV_REST_API_TOKEN` counterparts.
3. Set `PRESENTER_KEY` for Production to a private, random value of at least 32 characters. Redeploy after configuring these environment variables.

Vercel normally supplies the public domain automatically. If system environment variables are disabled, or you want to use a different public domain, set `PUBLIC_ORIGIN` to its HTTPS origin.

## Other Node.js hosts

Deploy this folder using Node.js 20 or newer and the start command `npm start`. There are no dependencies to install.

| Setting | Value |
| --- | --- |
| `PUBLIC_ORIGIN` | The public HTTPS address, such as `https://your-site.example`. |
| `PRESENTER_KEY` | A private, randomly generated secret of at least 32 characters. |
| `PORT` | Use the host-provided port. The server defaults to 8787. |

Open `https://your-site.example/host?key=YOUR_PRESENTER_KEY` on the presenter’s computer. Keep that URL private. Select **Live poll**, then share the QR code on screen. Students can scan it once and join from their own internet connections. Use the private presenter page to advance the slides.

Select **Start a new session** to rotate the QR code and clear votes before another presentation. On Vercel, rooms and votes are shared across instances through Redis. A room expires after 24 hours without a saved update. On another host, configure the same Redis variables for shared sessions or run one server instance for in-memory polling.
