# Benny's front door

A link to Benny, the math tutor, that looks like Benny when it is shared.

A link straight to the app (on claude.ai) always shows the same card, "Claude Artifact", in
iMessage and other chat apps. This one page shows Benny and Ms. Pepper and says "Benny — math,
until it clicks" instead, then sends whoever opens it straight on to the app.

Share this address: **https://dmitriyg26.github.io/benny-door/**

The app, its lessons and anyone's progress live elsewhere. The page has
no scripts from anyone else and records nothing.

## The relay (`netlify/`)

Benny can also ask Claude without the person using it having a Claude account. The request goes
to a small relay here, `/api/mind` on benny-door.netlify.app, which holds the key and answers
only Benny's own four requests: read a problem, write a lesson, write more practice problems,
answer a student's question. It picks the model and the length itself, needs an access code,
and has a daily allowance per code and in all. It keeps nothing but those daily counts.

- The rules: `netlify/relay/relay.js` (tests: `npm test`, no key needed).
- The connection to Claude and the counter: `netlify/edge-functions/mind.js`.
- Settings, in Netlify's environment variables (never in this repository): `ANTHROPIC_API_KEY`,
  `BENNY_ACCESS_CODES` (comma-separated, each at least 10 characters), and optionally
  `BENNY_ORIGINS` and the daily allowances listed at the top of `relay.js`.

