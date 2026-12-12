"use strict";

const { createServer } = require("node:http");
const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");

const presenterKey = process.env.PRESENTER_KEY;
const vercelDomain = process.env.VERCEL_ENV === "production"
  ? process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL : process.env.VERCEL_URL;
const publicAddress = process.env.PUBLIC_ORIGIN || (vercelDomain ? "https://" + vercelDomain : "");
const origin = publicAddress ? new URL(publicAddress) : new URL("http://127.0.0.1");
if (origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password ||
    (origin.protocol !== "https:" && !(origin.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(origin.hostname)))) {
  throw new Error("PUBLIC_ORIGIN must be an HTTPS site origin. HTTP is available for local testing.");
}

const idPattern = /^[A-Za-z0-9_-]{1,48}$/;
const redisUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const redisEnabled = Boolean(redisUrl && redisToken);
const roomKey = "uhv:room:" + createHash("sha256").update(origin.origin).digest("hex").slice(0, 24);
const ttl = 86400;
let room = newRoom();

function newRoom() {
  return { key: randomBytes(12).toString("base64url"), guests: new Map(), polls: new Map(), active: null, revision: 0 };
}
function authorized(key) {
  if (!key || !presenterKey || presenterKey.length < 32) return false;
  const value = Buffer.from(key);
  const expected = Buffer.from(presenterKey);
  return value.length === expected.length && timingSafeEqual(value, expected);
}
async function redis(...command) {
  const response = await fetch(redisUrl, {
    method:"POST", headers:{ Authorization:"Bearer " + redisToken, "Content-Type":"application/json" },
    body:JSON.stringify(command), signal:AbortSignal.timeout(4500)
  });
  if (!response.ok) throw new Error("Redis request failed.");
  const { result, error } = await response.json();
  if (error) throw new Error("Redis command failed.");
  return result;
}
function encodeRoom(session) {
  return JSON.stringify(session, (_, value) => value instanceof Map ? [...value] : value);
}
function decodeRoom(raw) {
  const session = JSON.parse(raw);
  session.guests = new Map(session.guests);
  session.polls = new Map(session.polls);
  for (const poll of session.polls.values()) poll.votes = new Map(poll.votes);
  session.active = session.active ? session.polls.get(session.active.id) : null;
  return session;
}
async function loadRoom() {
  let raw = await redis("GET", roomKey);
  if (!raw) {
    const fresh = encodeRoom(newRoom());
    const created = await redis("SET", roomKey, fresh, "NX", "EX", ttl);
    raw = created ? fresh : await redis("GET", roomKey);
  }
  return { raw, session:decodeRoom(raw) };
}
const compareAndSet = "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end " +
  "redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]); return 1";
async function withRoom(operation) {
  if (!redisEnabled) return operation(room, next => { room = next; }).value;
  for (let attempt = 0; attempt < 8; attempt++) {
    const { raw, session } = await loadRoom();
    let next = session;
    const result = operation(session, replacement => { next = replacement; });
    if (!result.changed || await redis("EVAL", compareAndSet, 1, roomKey, raw, encodeRoom(next), ttl)) {
      return result.value;
    }
    await new Promise(resolve => setTimeout(resolve, Math.random() * 35));
  }
  throw new Error("Concurrent poll updates could not be saved.");
}
function result(value, changed = false) {
  return { value, changed };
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
  if (name === "/qr.js") return send(res, 200, await readFile(join(__dirname,"qr.js")), "text/javascript");
  if (name === "audience") return send(res, 200, await readFile(join(__dirname,"audience.html")), "text/html");
  return send(res, 200, await readFile(join(__dirname,"index.html")), "text/html");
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
  if (Date.now() - (session.guests.get(id) || 0) < 15000) return false;
  if (session.guests.size >= 750 && !session.guests.has(id)) countGuests(session);
  if (session.guests.size >= 750 && !session.guests.has(id)) return false;
  session.guests.set(id, Date.now());
  return true;
}
function presenterState(room) {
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
function updatePoll(room, update) {
  if (!update || !Number.isSafeInteger(update.Revision) || update.Revision < 1) return result(false);
  if (update.Revision <= room.revision) return result(true);
  if (update.Id === null) room.active = null;
  else {
    if (!validQuestion(update) || (!room.polls.has(update.Id) && room.polls.size >= 100)) return result(false);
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
  return result(true,true);
}
function audienceState(room, id) {
  const changed = markGuest(room, id);
  const poll = room.active;
  if (!poll) return result({ poll:null },changed);
  const { votes, ...visible } = poll;
  return result({ poll:{ ...visible, vote:votes.get(id) ?? null } },changed);
}
async function route(req, res) {
  const url = new URL(req.url, origin);
  const path = url.pathname;
  const method = req.method;
  const params = url.searchParams;
  const host = authorized(params.get("key"));

  if (method === "GET" && (["/", "/index.html", "/qr.js"].includes(path) || path === "/host" && host)) {
    return file(res, path);
  }
  if (["/api/host", "/api/host/reset", "/api/state", "/api/vote"].includes(path) || path.startsWith("/join/")) {
    if (!publicAddress || process.env.VERCEL && !redisEnabled) {
      return reject(res, 503, "Live polling needs a public site URL and shared storage.");
    }
  }
  if (method === "GET" && path.startsWith("/join/") &&
      await withRoom(room => result(path === "/join/" + room.key))) return file(res, "audience");
  if (path === "/api/host" && host) {
    if (method === "GET") return send(res, 200, await withRoom(room => result(presenterState(room))));
    if (method === "POST") {
      const update = await json(req);
      return await withRoom(room => updatePoll(room, update)) ? send(res, 200, { ok:true }) : reject(res, 400, "Invalid question.");
    }
  }
  if (path === "/api/host/reset" && host && method === "POST") {
    const state = await withRoom((room, replace) => {
      const next = newRoom();
      next.revision = room.revision;
      replace(next);
      return result(presenterState(next),true);
    });
    return send(res, 200, state);
  }
  if (path === "/api/state" && method === "GET") {
    const id = params.get("client");
    if (!guestId(id)) return reject(res, 400, "Invalid participant.");
    const state = await withRoom(room => params.get("room") === room.key ? audienceState(room,id) : result(null));
    return state ? send(res, 200, state) : reject(res, 404, "This session link is unavailable.");
  }
  if (path === "/api/vote" && method === "POST") {
    const vote = await json(req);
    if (!vote || !guestId(vote.Client)) return reject(res, 400, "Invalid vote.");
    const [status,message] = await withRoom(room => {
      if (params.get("room") !== room.key) return result([404,"This session link is unavailable."]);
      const poll = room.active;
      if (!poll?.open || poll.id !== vote.Id) return result([409,"Voting has closed."]);
      if (!Number.isInteger(vote.Choice) || vote.Choice < 0 || vote.Choice >= poll.choices.length) {
        return result([400,"Invalid choice."]);
      }
      if (!poll.votes.has(vote.Client) && poll.votes.size >= 500) return result([409,"The poll is full."]);
      markGuest(room, vote.Client);
      poll.votes.set(vote.Client,vote.Choice);
      return result([200],true);
    });
    return status === 200 ? send(res, 200, { ok:true }) : reject(res,status,message);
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
