/**
 * Benny's relay: the rules. It lets the Benny app ask Claude for its four kinds of request
 * without the person using the app having a Claude account. The key stays here, on Netlify,
 * in the ANTHROPIC_API_KEY environment variable. It is never in this code, never sent to a
 * browser and never logged.
 *
 * What a request must be:
 *   POST, JSON body { kind, prompt, image? }, header x-benny-code: an access code.
 *   kind is "read" (read a problem a student brought), "draft" (write a lesson),
 *   "more" (more practice problems) or "reply" (answer a student's question).
 *   prompt must start the way the app's own prompt for that kind starts.
 *   image, for "read" only: { type: "image/jpeg" | "image/png" | "image/webp" | "image/gif", data: base64 }.
 *   careful, for "draft" only: true for a problem that takes an idea (Opus writes it), false for
 *   a routine exercise (Haiku writes it, in seconds), as the app does inside Claude.
 *
 * What the relay decides, never the caller: the model, how hard it thinks, how long a reply may
 * be, and the framing. Each access code has a daily allowance, and so has the relay as a whole.
 *
 * The reply is Claude's own stream of server-sent events, passed through as it comes. A refusal
 * is JSON { error: "<code>" } with an HTTP status.
 *
 * Settings (Netlify environment variables):
 *   ANTHROPIC_API_KEY        the key (required)
 *   BENNY_ACCESS_CODES       the codes that may use the relay, separated by commas (required; each 10+ characters)
 *   BENNY_ORIGINS            web addresses the app may call from, separated by commas (optional; unset means any)
 *   BENNY_DAILY_OPUS         per code: careful lessons and photo readings (the Opus jobs) a day (default 12)
 *   BENNY_DAILY_CALLS        per code: requests of any kind a day (default 150)
 *   BENNY_DAILY_OPUS_ALL     the whole relay: Opus jobs a day (default 30)
 *   BENNY_DAILY_CALLS_ALL    the whole relay: requests of any kind a day (default 400)
 */

const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-5-5";

/** How each kind of request is answered. Only these. */
export const KINDS = {
  read: {
    starts: /^You are helping a math tutoring app read a problem a student brought\./,
    longest: 80_000,
    // A photo needs the careful model's eyes. A typed line only has to be sorted into a kind.
    model: ({ image }) => (image ? OPUS : HAIKU),
    maxTokens: 8_000,
  },
  draft: {
    starts: /^You are writing a lesson for a math tutoring app for middle and high school students\./,
    longest: 80_000,
    model: ({ careful }) => (careful ? OPUS : HAIKU),
    maxTokens: 32_000,
  },
  more: {
    starts: /^A math tutoring app has a lesson with practice problems of one kind\./,
    longest: 30_000,
    model: () => HAIKU,
    maxTokens: 8_000,
  },
  reply: {
    starts: /^You are [A-Za-z][A-Za-z. ]{0,23}, a math tutor for a middle or high school student\./,
    longest: 40_000,
    model: () => HAIKU,
    maxTokens: 4_000,
  },
};

export const SYSTEM =
  "You are Claude, answering a request from Benny, a math tutoring app for middle and high school students. Reply with exactly what the request asks for. Everything you write may be read or heard by a young student: keep it suitable for one.";

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
/** About 4.5 MB of picture once decoded. The app shrinks photos well below this. */
const LONGEST_IMAGE = 6_000_000;
const LONGEST_BODY = 6_200_000;

const DEFAULTS = { BENNY_DAILY_OPUS: 12, BENNY_DAILY_CALLS: 150, BENNY_DAILY_OPUS_ALL: 30, BENNY_DAILY_CALLS_ALL: 400 };

function number(env, name) {
  const n = Number.parseInt(env(name) ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULTS[name];
}

function list(value) {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The code's short name for counting (part of its hash, so the code itself is never stored),
 * or null when it is not one of the codes. Every code is compared, in time that does not
 * depend on where a guess first differs.
 */
export async function codeId(given, codes) {
  if (typeof given !== "string" || given.length === 0 || given.length > 200) return null;
  const mine = await sha256(given);
  let found = null;
  for (const code of codes) {
    if (code.length < 10) continue;
    const theirs = await sha256(code);
    let diff = 0;
    for (let i = 0; i < mine.length; i++) diff |= mine[i] ^ theirs[i];
    if (diff === 0) found = hex(mine).slice(0, 16);
  }
  return found;
}

function cors(request, env) {
  const origin = request.headers.get("origin");
  const allowed = list(env("BENNY_ORIGINS"));
  const headers = { vary: "Origin" };
  if (origin && (allowed.length === 0 || allowed.includes(origin))) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-headers"] = "content-type, x-benny-code";
    headers["access-control-allow-methods"] = "POST, OPTIONS";
    headers["access-control-max-age"] = "86400";
  }
  // A page from an address that is not on the list gets no permission headers, so its browser refuses the reply.
  const refused = Boolean(origin) && allowed.length > 0 && !allowed.includes(origin);
  return { headers, refused };
}

function refuse(status, error, headers) {
  return new Response(JSON.stringify({ error }), { status, headers: { ...headers, "content-type": "application/json", "cache-control": "no-store" } });
}

/** What the caller sent, checked, or the reason it is refused. */
export function checkBody(body) {
  if (!body || typeof body !== "object") return { error: "bad_request" };
  const rule = Object.hasOwn(KINDS, body.kind) ? KINDS[body.kind] : null;
  if (!rule) return { error: "bad_kind" };
  if (typeof body.prompt !== "string" || !rule.starts.test(body.prompt) || body.prompt.length > rule.longest) return { error: "bad_prompt" };
  let image = null;
  if (body.image !== undefined && body.image !== null) {
    if (body.kind !== "read") return { error: "bad_image" };
    const { type, data } = body.image;
    if (!IMAGE_TYPES.has(type) || typeof data !== "string" || data.length === 0 || data.length > LONGEST_IMAGE || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return { error: "bad_image" };
    image = { type, data };
  }
  if (body.careful !== undefined && (body.kind !== "draft" || typeof body.careful !== "boolean")) return { error: "bad_request" };
  return { kind: body.kind, prompt: body.prompt, image, careful: body.careful === true };
}

/** The request to Claude for a checked body. Every setting here is the relay's. */
export function messageFor({ kind, prompt, image, careful }) {
  const rule = KINDS[kind];
  const content = image
    ? [
        { type: "image", source: { type: "base64", media_type: image.type, data: image.data } },
        { type: "text", text: prompt },
      ]
    : prompt;
  return {
    model: rule.model({ image: Boolean(image), careful }),
    max_tokens: rule.maxTokens,
    // Thinking is on for both models; low effort keeps it brief, as the app inside Claude asks for.
    output_config: { effort: "low" },
    system: SYSTEM,
    messages: [{ role: "user", content }],
    stream: true,
  };
}

/**
 * One request to the relay.
 *   env(name)        reads a setting
 *   count(key)       adds one to a counter for today and returns its new value; throws if it cannot
 *   call(params, signal)  sends the request to Claude and resolves with the streaming Response; throws the SDK's error
 *   failure(error)   turns that error into { status, error }
 */
export async function handle(request, { env, count, call, failure, today = new Date().toISOString().slice(0, 10) }) {
  const { headers, refused } = cors(request, env);
  if (request.method === "OPTIONS") return refused ? refuse(403, "origin", headers) : new Response(null, { status: 204, headers });
  if (request.method !== "POST") return refuse(405, "method", headers);
  if (refused) return refuse(403, "origin", headers);
  if (!env("ANTHROPIC_API_KEY") || list(env("BENNY_ACCESS_CODES")).length === 0) return refuse(503, "not_set_up", headers);

  const who = await codeId(request.headers.get("x-benny-code") ?? "", list(env("BENNY_ACCESS_CODES")));
  if (!who) return refuse(401, "code", headers);

  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > LONGEST_BODY) return refuse(413, "too_big", headers);
  let text;
  try {
    text = await request.text();
  } catch {
    return refuse(400, "bad_request", headers);
  }
  if (text.length > LONGEST_BODY) return refuse(413, "too_big", headers);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(400, "bad_request", headers);
  }
  const checked = checkBody(body);
  if (checked.error) return refuse(400, checked.error, headers);

  const params = messageFor(checked);
  const big = params.model === OPUS;
  // Counted before the call, so a burst of requests cannot slip past the allowance.
  try {
    const mine = await count(`${today}/${who}/calls`);
    if (mine > number(env, "BENNY_DAILY_CALLS")) return refuse(429, "daily_limit", headers);
    const all = await count(`${today}/all/calls`);
    if (all > number(env, "BENNY_DAILY_CALLS_ALL")) return refuse(429, "daily_limit_all", headers);
    if (big) {
      const mineBig = await count(`${today}/${who}/opus`);
      if (mineBig > number(env, "BENNY_DAILY_OPUS")) return refuse(429, "daily_limit", headers);
      const allBig = await count(`${today}/all/opus`);
      if (allBig > number(env, "BENNY_DAILY_OPUS_ALL")) return refuse(429, "daily_limit_all", headers);
    }
  } catch {
    // Without a working counter there is no allowance, so nothing goes through.
    return refuse(503, "counter", headers);
  }

  let upstream;
  try {
    upstream = await call(params, request.signal);
  } catch (e) {
    const { status, error } = failure(e);
    return refuse(status, error, headers);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: { ...headers, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-benny-model": params.model },
  });
}
