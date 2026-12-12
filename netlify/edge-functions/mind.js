/**
 * Benny's relay on Netlify: POST /api/mind. The rules are in ../relay/relay.js; this file only
 * connects them to Claude (the official SDK, with the key from ANTHROPIC_API_KEY) and to a
 * daily counter and the usage log (Netlify Blobs). It runs as an edge function because a lesson can take Claude
 * a minute or more to write, and an edge function may keep streaming that long.
 */
import Anthropic from "@anthropic-ai/sdk";
import { getStore } from "@netlify/blobs";
import { handle } from "../relay/relay.js";

const env = (name) => Netlify.env.get(name);

function failure(e) {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return { status: 503, error: "relay_key" };
  if (e instanceof Anthropic.RateLimitError) return { status: 429, error: "busy" };
  if (e instanceof Anthropic.BadRequestError) return { status: 502, error: "claude_refused_request" };
  if (e instanceof Anthropic.APIUserAbortError) return { status: 499, error: "cancelled" };
  if (e instanceof Anthropic.APIError && (e.status === 529 || e.status === 503)) return { status: 503, error: "overloaded" };
  return { status: 502, error: "claude_unreachable" };
}

export default async (request) => {
  const store = getStore({ name: "benny-relay-counts", consistency: "strong" });
  const log = getStore({ name: "benny-relay-usage" });
  return handle(request, {
    env,
    async count(key) {
      const now = ((await store.get(key, { type: "json" })) ?? 0) + 1;
      await store.setJSON(key, now);
      return now;
    },
    async call(params, signal) {
      const client = new Anthropic({ apiKey: env("ANTHROPIC_API_KEY"), maxRetries: 1 });
      // The raw response: its body is Claude's stream of events, passed on as it arrives.
      return client.messages.create(params, { signal }).asResponse();
    },
    failure,
    async note(key) {
      await log.set(key, "");
    },
    async keep(key, value) {
      await log.setJSON(key, value);
    },
    async kept(since) {
      const { blobs } = await log.list({ prefix: "fb/" });
      const recent = blobs.map((b) => b.key).filter((key) => Number.parseInt(key.slice(3), 10) >= since).sort().slice(-150);
      return Promise.all(recent.map((key) => log.get(key, { type: "json" })));
    },
    async notes(days) {
      const keys = [];
      for (const day of days) {
        const { blobs } = await log.list({ prefix: `ev/${day}/` });
        for (const b of blobs) keys.push(b.key);
      }
      return keys;
    },
  });
};

export const config = { path: "/api/mind" };
