# Host the slideshow and live class poll

Deploy this folder to a Node.js web-service host using Node.js 20 or newer and the start command `npm start`. Set the service root to this folder. There are no dependencies to install.

| Setting | Value |
| --- | --- |
| `PUBLIC_ORIGIN` | The public HTTPS address, such as `https://your-site.example`. |
| `PRESENTER_KEY` | A private, randomly generated secret of at least 32 characters. |
| `PORT` | Use the host-provided port. The server defaults to 8787. |

Open `https://your-site.example/host?key=YOUR_PRESENTER_KEY` on the presenter’s computer. Keep that URL private. Select **Live poll**, then share the QR code on screen. Students can scan it once and join from their own internet connections. Use the private presenter page to advance the slides.

Select **Start a new session** to rotate the QR code and clear votes before another presentation. Use a single running instance. Rooms and votes are held in memory, so restarting the service also creates a new QR code. A static file host can show the slides, but live polling needs the running Node.js service.
