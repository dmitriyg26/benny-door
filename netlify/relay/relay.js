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
 *   image, for "read" and "draft" only: { type: "image/jpeg" | "image/png" | "image/webp" | "image/gif", data: base64 }.
 *   With "draft" it is the photo of a problem that rests on a figure: the lesson is written by Opus,
 *   which looks at the figure itself.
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
 *   BENNY_ADMIN_CODE         the code that opens the usage summary (optional; 10+ characters; unset means no summary)
 *
 * Usage log. Every answered request is noted, and so is a small "still here" signal the app
 * sends every couple of minutes while someone is using it (POST { kind: "seen", lesson? }, never
 * sent on to Claude; header x-benny-seen: 1; `lesson` is the title of the lesson on screen, for
 * the summary's lesson lists; `profile` is what the student said about herself at the app's
 * front door: first name, age, grade, math class, calculator, each optional).
 *
 * Feedback. POST { kind: "note", note } from the app's feedback window (same sign-in rule as
 * the signal: a code, or a sign-in email with x-benny-seen: 1) is kept whole in the same store
 * under fb/<time>: the words, who sent them, and the lesson and question they were about. The
 * summary returns the period's notes with everything else. The signal is the one request that may come without an
 * access code, and then only with a sign-in email. A note holds when, who, which access code (its short hash), which model, the kind
 * of request and the tokens in and out. Never the prompt, the photo or the answer. Who is the
 * email the app reports from the web copy's sign-in (header x-benny-who), or the code's hash
 * when there is none. GET /api/mind?usage=<days> with header x-benny-admin: the summary.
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
    // A problem that rests on a figure comes with its photo, and needs the careful model's eyes.
    model: ({ careful, image }) => (careful || image ? OPUS : HAIKU),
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

/** Dollars per million tokens, in and out, for the estimate in the summary. */
export const PRICES = { [OPUS]: [4, 20], [HAIKU]: [0.1, 0.5] };
/** How often the app says it is still in use, in minutes, and the gap that starts a new session. */
export const SEEN_EVERY = 2;
const NEW_SESSION_AFTER = 20;
/** "Still here" signals one person may send in a day: a day and a half of use at one every two minutes. */
const MOST_SEEN = 1100;
/** Feedback notes one person may send in a day, and everyone together. */
const MOST_NOTES = 40;
const MOST_NOTES_ALL = 300;
/** And everyone together: a cap on what the log can be made to hold in a day. */
const MOST_SEEN_ALL = 15000;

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
    headers["access-control-allow-headers"] = "content-type, x-benny-code, x-benny-who, x-benny-seen, x-benny-admin";
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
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
    if (body.kind !== "read" && body.kind !== "draft") return { error: "bad_image" };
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

/** The email the app reports for the person signed in, tidied, or null when there is none worth keeping. */
export function whoFrom(header) {
  const email = String(header ?? "").trim().toLowerCase();
  return email.length <= 120 && /^[^\s@~/]+@[^\s@~/]+\.[^\s@~/]+$/.test(email) ? email : null;
}

const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (text) => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

/**
 * The name of the lesson on screen, as a "still here" signal carries it: a lesson's title from
 * the app's own list, or "A lesson Claude wrote". Never a problem or an answer. Anything else
 * (too long, control characters, not text) is dropped and the signal counts without a lesson.
 */
export function lessonFrom(value) {
  if (typeof value !== "string") return null;
  const title = value.trim();
  return title.length >= 1 && title.length <= 80 && !/[\u0000-\u001f\u007f~]/.test(title) ? title : null;
}

/**
 * One note of the usage log, written as a storage key so that listing a day's keys reads the
 * whole day without opening a single entry: ev/<day>/<time>.<random>~<type>~<who>~<code>~<model>~<kind>~<in>~<out>
 */
export function noteKey({ at, type, who, code, model = "-", kind = "-", input = 0, output = 0 }) {
  const day = new Date(at).toISOString().slice(0, 10);
  const random = Math.floor(Math.random() * 1e6).toString(36);
  return `ev/${day}/${at}.${random}~${type}~${b64(who)}~${code}~${model}~${kind}~${input}~${output}`;
}

export function readNoteKey(key) {
  const parts = key.split("~");
  if (parts.length !== 8) return null;
  const at = Number.parseInt(parts[0].split("/").pop() ?? "", 10);
  if (!Number.isFinite(at)) return null;
  let who;
  try {
    who = unb64(parts[2]);
  } catch {
    return null;
  }
  return { at, type: parts[1], who, code: parts[3], model: parts[4], kind: parts[5], input: Number(parts[6]) || 0, output: Number(parts[7]) || 0 };
}

const plain = (value, most) => {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= most && !/[\u0000-\u001f\u007f~]/.test(text) ? text : "";
};

/**
 * A student's profile, as the app sends it with a "still here" signal: what she chose to say
 * about herself at the front door (every answer is optional). First name, age, grade, math
 * class, calculator. Anything that is not a short plain text or a sensible age is left out.
 */
export function profileFrom(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const name = plain(value.name, 24);
  if (!name) return null;
  const out = { name };
  if (Number.isInteger(value.age) && value.age >= 3 && value.age <= 99) out.age = value.age;
  for (const [field, most] of [["grade", 16], ["course", 32], ["calc", 32]]) {
    const text = plain(value[field], most);
    if (text) out[field] = text;
  }
  return out;
}

const text = (value, most) => (typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, most) : "");
const whole = (value, most) => (Number.isInteger(value) && value >= 0 && value <= most ? value : 0);
const PICTURE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

/**
 * A feedback note as it is kept: what the person wrote, the labels they tapped, and what it was
 * about (the lesson's title, the question on screen, the board, the last things said). Small
 * pictures come along as data. A note with nothing to say is refused.
 */
export function feedbackFrom(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const tags = Array.isArray(value.tags) ? value.tags.map((t) => text(t, 20)).filter(Boolean).slice(0, 8) : [];
  const pictures = Array.isArray(value.pictures) ? value.pictures.filter((p) => typeof p === "string" && p.length <= 400_000 && PICTURE.test(p)).slice(0, 3) : [];
  const said = text(value.text, 4000);
  if (!said && tags.length === 0 && pictures.length === 0) return null;
  const lines = (list, most, each) => (Array.isArray(list) ? list.map((l) => text(l, each)).filter(Boolean).slice(-most) : []);
  return {
    text: said,
    tags,
    pictures,
    where: text(value.where, 12),
    student: text(value.student, 24),
    tutor: text(value.tutor, 12),
    build: text(value.build, 40),
    device: text(value.device, 240),
    lesson: text(value.lesson, 80),
    skill: text(value.skill, 60),
    stage: text(value.stage, 16),
    step: whole(value.step, 999),
    steps: whole(value.steps, 999),
    question: text(value.question, 600),
    expects: text(value.expects, 200),
    board: lines(value.board, 14, 240),
    trail: lines(value.trail, 10, 420),
  };
}

/** Each person's use, from the notes: days, sessions, minutes, requests, tokens and an estimated cost. */
export function summarize(notes) {
  const people = new Map();
  const popular = new Map();
  for (const n of [...notes].sort((a, b) => a.at - b.at)) {
    let p = people.get(n.who);
    if (!p) {
      p = { who: n.who, days: new Set(), sessions: 0, minutes: 0, lessons: 0, photos: 0, questions: 0, other: 0, input: 0, output: 0, cost: 0, first: n.at, last: n.at, start: null, end: null, on: new Map(), students: new Map() };
      people.set(n.who, p);
    }
    if (n.type === "pro") {
      // What a student said about herself. It is not use: it starts no session and adds no minutes.
      try {
        const student = profileFrom(JSON.parse(unb64(n.kind)));
        if (student) p.students.set(student.name.toLowerCase(), student);
      } catch {
        // an unreadable profile is skipped
      }
      continue;
    }
    p.days.add(new Date(n.at).toISOString().slice(0, 10));
    if (p.end === null || n.at - p.end > NEW_SESSION_AFTER * 60_000) {
      if (p.end !== null) p.minutes += (p.end - p.start) / 60_000 + SEEN_EVERY;
      p.sessions += 1;
      p.start = n.at;
    }
    p.end = n.at;
    p.last = n.at;
    if (n.type === "seen" && n.kind !== "-") {
      let title = null;
      try {
        title = lessonFrom(unb64(n.kind));
      } catch {
        title = null;
      }
      if (title) {
        p.on.set(title, (p.on.get(title) ?? 0) + SEEN_EVERY);
        let l = popular.get(title);
        if (!l) popular.set(title, (l = { title, people: new Set(), minutes: 0 }));
        l.people.add(n.who);
        l.minutes += SEEN_EVERY;
      }
    }
    if (n.type === "call") {
      if (n.kind === "draft") p.lessons += 1;
      else if (n.kind === "read" && n.model === OPUS) p.photos += 1;
      else if (n.kind === "reply") p.questions += 1;
      else p.other += 1;
      p.input += n.input;
      p.output += n.output;
      const [pin, pout] = PRICES[n.model] ?? [0, 0];
      p.cost += (n.input * pin + n.output * pout) / 1e6;
    }
  }
  const rows = [...people.values()].map((p) => {
    const minutes = p.end === null ? 0 : p.minutes + (p.end - p.start) / 60_000 + SEEN_EVERY;
    return { who: p.who, days: p.days.size, sessions: p.sessions, minutes: Math.round(minutes), lessons: p.lessons, photos: p.photos, questions: p.questions, other: p.other, input: p.input, output: p.output, cost: Math.round(p.cost * 10000) / 10000, first: p.first, last: p.last, students: [...p.students.values()], on: [...p.on].map(([title, mins]) => ({ title, minutes: mins })).sort((a, b) => b.minutes - a.minutes) };
  });
  rows.sort((a, b) => b.last - a.last);
  const total = rows.reduce((t, r) => ({ minutes: t.minutes + r.minutes, input: t.input + r.input, output: t.output + r.output, cost: Math.round((t.cost + r.cost) * 10000) / 10000 }), { minutes: 0, input: 0, output: 0, cost: 0 });
  const lessons = [...popular.values()].map((l) => ({ title: l.title, people: l.people.size, minutes: l.minutes })).sort((a, b) => b.people - a.people || b.minutes - a.minutes);
  return { people: rows, total, lessons };
}

/**
 * Claude's stream, passed on unchanged, read on the way for its token counts. `done` is called
 * once with { input, output } when the message ends (or the stream does).
 */
export function counting(body, done) {
  const decoder = new TextDecoder();
  let pending = "";
  let input = 0;
  let output = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    return done({ input, output });
  };
  const look = (block) => {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!data) return;
    let v;
    try {
      v = JSON.parse(data);
    } catch {
      return;
    }
    const u = v.type === "message_start" ? v.message?.usage : v.type === "message_delta" ? v.usage : null;
    if (u) {
      const inThis = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      if (inThis > input) input = inThis;
      if ((u.output_tokens ?? 0) > output) output = u.output_tokens;
    }
    if (v.type === "message_stop") return finish();
  };
  return body.pipeThrough(
    new TransformStream({
      async transform(chunk, controller) {
        controller.enqueue(chunk);
        pending += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
        let cut = pending.indexOf("\n\n");
        while (cut >= 0) {
          await look(pending.slice(0, cut));
          pending = pending.slice(cut + 2);
          cut = pending.indexOf("\n\n");
        }
      },
      async flush() {
        if (pending.trim()) await look(pending);
        await finish();
      },
    }),
  );
}

async function usage(request, url, deps, headers) {
  const { env, notes, now } = deps;
  const code = env("BENNY_ADMIN_CODE") ?? "";
  if (code.length < 10 || !notes) return refuse(404, "no_summary", headers);
  if (!(await codeId(request.headers.get("x-benny-admin") ?? "", [code]))) return refuse(401, "admin_code", headers);
  const days = Math.min(92, Math.max(1, Number.parseInt(url.searchParams.get("usage") ?? "", 10) || 30));
  const list = [];
  for (let i = 0; i < days; i++) list.push(new Date(now - i * 86_400_000).toISOString().slice(0, 10));
  let found;
  try {
    found = (await notes(list)).map(readNoteKey).filter(Boolean);
  } catch {
    return refuse(503, "log", headers);
  }
  // Feedback notes sent in the period, newest first. A store that cannot be read costs the summary nothing.
  let feedback = [];
  try {
    if (deps.kept) feedback = (await deps.kept(now - days * 86_400_000)).filter((f) => f && typeof f === "object").sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  } catch {
    feedback = [];
  }
  const body = { from: list[list.length - 1], to: list[0], days, prices: PRICES, ...summarize(found), feedback };
  return new Response(JSON.stringify(body), { status: 200, headers: { ...headers, "content-type": "application/json", "cache-control": "no-store" } });
}

/**
 * One request to the relay.
 *   env(name)        reads a setting
 *   count(key)       adds one to a counter for today and returns its new value; throws if it cannot
 *   call(params, signal)  sends the request to Claude and resolves with the streaming Response; throws the SDK's error
 *   failure(error)   turns that error into { status, error }
 *   note(key)        writes one note of the usage log (optional); a failure here never stops a request
 *   notes(days)      lists the notes' keys for those days, for the summary (optional)
 */
export async function handle(request, deps) {
  const { env, count, call, failure, note, now = Date.now() } = deps;
  const today = deps.today ?? new Date(now).toISOString().slice(0, 10);
  const { headers, refused } = cors(request, env);
  if (request.method === "OPTIONS") return refused ? refuse(403, "origin", headers) : new Response(null, { status: 204, headers });
  const url = new URL(request.url);
  if (request.method === "GET" && url.searchParams.has("usage")) return refused ? refuse(403, "origin", headers) : usage(request, url, { ...deps, now }, headers);
  if (request.method !== "POST") return refuse(405, "method", headers);
  if (refused) return refuse(403, "origin", headers);
  if (!env("ANTHROPIC_API_KEY") || list(env("BENNY_ACCESS_CODES")).length === 0) return refuse(503, "not_set_up", headers);

  const who = await codeId(request.headers.get("x-benny-code") ?? "", list(env("BENNY_ACCESS_CODES")));
  const signedIn = whoFrom(request.headers.get("x-benny-who"));
  // Only a still-here signal from someone signed in to the web copy may come without a code.
  if (!who && !(signedIn && request.headers.get("x-benny-seen") === "1")) return refuse(401, "code", headers);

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
  const person = signedIn ?? `code ${who}`;
  const write = async (fields) => {
    if (!note) return;
    try {
      await note(noteKey({ at: Date.now(), who: person, code: who ?? "-", ...fields }));
    } catch {
      // The log is for the owner's curiosity; a request never fails because of it.
    }
  };
  if (body && body.kind === "seen") {
    try {
      if ((await count(`${today}/seen/${b64(person)}`)) > MOST_SEEN) return refuse(429, "daily_limit", headers);
      if ((await count(`${today}/all/seen`)) > MOST_SEEN_ALL) return refuse(429, "daily_limit_all", headers);
    } catch {
      return refuse(503, "counter", headers);
    }
    const lesson = lessonFrom(body.lesson);
    await write({ type: "seen", ...(lesson ? { kind: b64(lesson) } : {}) });
    const student = profileFrom(body.profile);
    if (student) await write({ type: "pro", kind: b64(JSON.stringify(student)) });
    return new Response(null, { status: 204, headers });
  }
  if (body && body.kind === "note") {
    // Feedback from the app's own window: kept for the owner's summary, never sent to Claude.
    const kept = feedbackFrom(body.note);
    if (!kept) return refuse(400, "bad_request", headers);
    if (!deps.keep) return refuse(503, "log", headers);
    try {
      if ((await count(`${today}/note/${b64(person)}`)) > MOST_NOTES) return refuse(429, "daily_limit", headers);
      if ((await count(`${today}/all/note`)) > MOST_NOTES_ALL) return refuse(429, "daily_limit_all", headers);
    } catch {
      return refuse(503, "counter", headers);
    }
    const at = Date.now();
    try {
      await deps.keep(`fb/${at}.${Math.floor(Math.random() * 1e6).toString(36)}`, { at, who: person, ...kept });
    } catch {
      return refuse(503, "log", headers);
    }
    return new Response(null, { status: 204, headers });
  }
  if (!who) return refuse(401, "code", headers);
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
  const passed = upstream.body ? counting(upstream.body, ({ input, output }) => write({ type: "call", model: params.model, kind: checked.kind, input, output })) : upstream.body;
  return new Response(passed, {
    status: 200,
    headers: { ...headers, "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-benny-model": params.model },
  });
}
