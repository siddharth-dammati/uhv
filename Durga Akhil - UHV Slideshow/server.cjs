"use strict";

const { createServer } = require("node:http");
const { randomBytes, timingSafeEqual } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");

const presenterKey = process.env.PRESENTER_KEY;
const publicAddress = process.env.PUBLIC_ORIGIN;
if (!presenterKey || presenterKey.length < 32 || !publicAddress) {
  console.error("Set PUBLIC_ORIGIN and a private PRESENTER_KEY of at least 32 characters.");
  process.exit(1);
}
const origin = new URL(publicAddress);
if (origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password ||
    (origin.protocol !== "https:" && !(origin.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(origin.hostname)))) {
  throw new Error("PUBLIC_ORIGIN must be an HTTPS site origin. HTTP is available for local testing.");
}

const files = {
  "/": ["index.html", "text/html"],
  "/index.html": ["index.html", "text/html"],
  "/host": ["index.html", "text/html"],
  "/qr.js": ["qr.js", "text/javascript"],
  audience: ["audience.html", "text/html"]
};
const idPattern = /^[A-Za-z0-9_-]{1,48}$/;
let room = newRoom();

function newRoom() {
  return { key: randomBytes(12).toString("base64url"), guests: new Map(), polls: new Map(), active: null, revision: 0 };
}
function authorized(key) {
  if (!key) return false;
  const value = Buffer.from(key);
  const expected = Buffer.from(presenterKey);
  return value.length === expected.length && timingSafeEqual(value, expected);
}
function send(res, status, content, type = "application/json") {
  res.writeHead(status, {
    "Content-Type": type + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(type === "application/json" ? JSON.stringify(content) : content);
}
function reject(res, status, message) {
  send(res, status, message, "text/plain");
}
async function file(res, name) {
  const [filename, type] = files[name];
  send(res, 200, await readFile(join(__dirname, filename)), type);
}
async function json(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new RangeError("Request is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function guestId(id) {
  return typeof id === "string" && id.length >= 16 && idPattern.test(id);
}
function countGuests(session) {
  const expiry = Date.now() - 45000;
  for (const [id, time] of session.guests) if (time < expiry) session.guests.delete(id);
  return session.guests.size;
}
function markGuest(session, id) {
  if (session.guests.size >= 750 && !session.guests.has(id)) countGuests(session);
  if (session.guests.size < 750 || session.guests.has(id)) session.guests.set(id, Date.now());
}
function presenterState() {
  const poll = room.active;
  const counts = poll ? poll.choices.map(() => 0) : [];
  if (poll) for (const choice of poll.votes.values()) counts[choice]++;
  return { urls: [origin.origin + "/join/" + room.key], joined: countGuests(room),
    id: poll?.id ?? null, open: poll?.open ?? null, counts, canReset: true };
}
function validQuestion(update) {
  return typeof update.Id === "string" && idPattern.test(update.Id) &&
    Array.isArray(update.Choices) && update.Choices.length >= 2 && update.Choices.length <= 6 &&
    update.Choices.every(choice => typeof choice === "string" && choice.trim() && choice.length <= 240) &&
    typeof update.Title === "string" && update.Title.length <= 180 &&
    typeof update.Context === "string" && update.Context.length <= 500 &&
    typeof update.Prompt === "string" && update.Prompt.trim() && update.Prompt.length <= 300 &&
    typeof update.Open === "boolean" &&
    (update.Correct === null || Number.isInteger(update.Correct) &&
      update.Correct >= 0 && update.Correct < update.Choices.length);
}
function updatePoll(update) {
  if (!update || !Number.isSafeInteger(update.Revision) || update.Revision < 1) return false;
  if (update.Revision <= room.revision) return true;
  if (update.Id === null) room.active = null;
  else {
    if (!validQuestion(update) || (!room.polls.has(update.Id) && room.polls.size >= 100)) return false;
    const previous = room.polls.get(update.Id);
    const sameChoices = previous && previous.choices.length === update.Choices.length &&
      previous.choices.every((choice, index) => choice === update.Choices[index]);
    const poll = { id:update.Id, title:update.Title, context:update.Context, prompt:update.Prompt,
      choices:update.Choices, open:update.Open, correct:update.Open ? null : update.Correct,
      votes:sameChoices ? previous.votes : new Map() };
    room.polls.set(poll.id, poll);
    room.active = poll;
  }
  room.revision = update.Revision;
  return true;
}
function audienceState(id) {
  markGuest(room, id);
  const poll = room.active;
  if (!poll) return { poll:null };
  const { votes, ...visible } = poll;
  return { poll:{ ...visible, vote:votes.get(id) ?? null } };
}
async function route(req, res) {
  const url = new URL(req.url, origin);
  const path = url.pathname;
  const method = req.method;
  const params = url.searchParams;
  const host = authorized(params.get("key"));
  const sameRoom = params.get("room") === room.key;

  if (method === "GET" && (["/", "/index.html", "/qr.js"].includes(path) || path === "/host" && host)) {
    return file(res, path);
  }
  if (method === "GET" && path === "/join/" + room.key) return file(res, "audience");
  if (path === "/api/host" && host) {
    if (method === "GET") return send(res, 200, presenterState());
    if (method === "POST") {
      return updatePoll(await json(req)) ? send(res, 200, { ok:true }) : reject(res, 400, "Invalid question.");
    }
  }
  if (path === "/api/host/reset" && host && method === "POST") {
    const previousRevision = room.revision;
    room = newRoom();
    room.revision = previousRevision;
    return send(res, 200, presenterState());
  }
  if (path === "/api/state" && sameRoom && method === "GET") {
    const id = params.get("client");
    return guestId(id) ? send(res, 200, audienceState(id)) : reject(res, 400, "Invalid participant.");
  }
  if (path === "/api/vote" && sameRoom && method === "POST") {
    const session = room;
    const vote = await json(req);
    if (!vote || !guestId(vote.Client)) return reject(res, 400, "Invalid vote.");
    const poll = room.active;
    if (room !== session || !poll?.open || poll.id !== vote.Id) return reject(res, 409, "Voting has closed.");
    if (!Number.isInteger(vote.Choice) || vote.Choice < 0 || vote.Choice >= poll.choices.length) {
      return reject(res, 400, "Invalid choice.");
    }
    if (!poll.votes.has(vote.Client) && poll.votes.size >= 500) return reject(res, 409, "The poll is full.");
    markGuest(session, vote.Client);
    poll.votes.set(vote.Client, vote.Choice);
    return send(res, 200, { ok:true });
  }
  reject(res, 404, "This session link is unavailable.");
}

const server = createServer((req, res) => {
  route(req, res).catch(error => {
    if (res.destroyed || res.headersSent) return;
    if (error instanceof SyntaxError || error instanceof RangeError || error.code === "ERR_INVALID_URL") {
      reject(res, 400, "Invalid request.");
    } else {
      console.error(error.message);
      reject(res, 500, "The polling service could not finish the request.");
    }
  });
});
server.listen(Number(process.env.PORT || 8787), "0.0.0.0", () => console.log("Presentation and live polling are ready."));
