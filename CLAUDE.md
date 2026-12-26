# Kaisha

All-in-one company app: chat, issues and email in one place. Built from
scratch, dogfooded on our own team first.

## Stack

TypeScript everywhere. Server: Hono on Node with `node:sqlite` and `ws`.
Web: React + Vite. npm workspaces:

```
packages/protocol   zod schemas shared by server and clients (the wire contract)
packages/client     UI-free client: pure SAM model + impure shell (HTTP, WebSocket)
apps/server         vertical slices: alerts, auth, agents, calls, chat, email, files, github, issues, inbox, mentions, resources, support, push, sync
apps/agent          an agent on duty: waits for its inbox, asks Claude, posts the answer
apps/android        the Android app: a shell around the web app
apps/web            React UI that renders from the client's state, and the customers' support page
```

SQLite is a deliberate choice for the dogfood phase. Postgres is the planned
path if we run multiple server processes or sell multi-tenant.

## Agent native

A core tenet: **anything a person can do in Kaisha, their agent can do through the
API.** The UI has no private doors; it uses the same routes.

- **An agent is a teammate**: a row in `users` with `agentOf` set, its own name,
  and a key sent as `Authorization: Bearer <key>`. Mentions, assignment and the
  inbox work on it like on anyone. Never let one act as its person.
- `access.ts` turns a request into a `Viewer`. Agents get chat and issues; support
  and their person's email only if that person allows it. Check
  `c.get("support")` and `c.get("mailUserId")`, and hide what they may not see in
  `canSee` too, since events reach them live.
- **Nothing reaches a customer from an agent that only drafts.** Agents read what
  customers write, so assume they can be talked into anything. Guard whatever
  emails a customer or changes who they are with `mustAnswer`.
- `apps/agent` gives the model no tools: conversation in, a decision out, and
  `work.ts` carries it out and reports what happened. Teammates can ask it to
  change things (`TeamDecision`); a customer's request can't (`SupportDecision`).
- `mcp.ts` serves tools at `/mcp` for agents working elsewhere. They call our own
  routes with the caller's key, so never check access there or go around the routes.
- `reference.ts` describes every route and is served at `/api/docs`. A test fails
  if a route is missing from it, so document a route in the change that adds it.
- Write errors that tell the caller what to do next. Agents read them too.
- Only people manage agents, so a leaked key can't give itself more.

## Code standards

- **Minimal abstractions.** Abstractions are discovered while building, not
  planned. Don't add an interface, layer or helper until real code needs it.
- **Immutable everywhere it makes sense.** State, entities and values passed
  between functions are never mutated. Local mutation inside a function that
  nothing outside can observe is fine.
- **Vertical slices.** Organize by feature (`auth`, `chat`, `sync`, ...), not
  by layer. A slice starts as one file and splits when it grows. Slices may
  call each other's exports, not their internals.
- **Pure functions, impure boundaries.** Decisions live in pure functions.
  I/O (database, network, timers, randomness, clocks) lives in a thin shell
  around them. On the server: read in the shell, decide purely, then write.
- **Validate at the edges, trust inside.** Parse untrusted data (HTTP bodies,
  WebSocket frames, stored JSON) with zod once, where it enters. Past that
  point trust the types.
- **Make illegal states unrepresentable.** Discriminated unions over loose
  combinations of booleans and optionals.
- **Expected failures are values, exceptions are for bugs.** Pure decisions
  return problems as data. The HTTP shell may turn one into an `HttpError`.
- **Test at the slice boundary.** Through the HTTP API and client actions,
  plus unit tests for the pure model. Don't mock internals. Every bug fix
  comes with a test that reproduces it.
- **Protocol and schema changes are backward-compatible.** Cached clients
  outlive a deploy. Migrations are append-only.
- **Nothing slow on the interaction path.** No network wait between a keypress
  and the screen updating; budget 50 ms from input to paint.

## Client architecture (SAM)

`packages/client/src/model.ts` is pure: `present(state, proposal) → state`,
selectors, and `nextActions(state) → effects`. `client.ts` is the shell: it
runs actions (I/O), feeds results to `present`, and executes the effects
`nextActions` asks for. UIs only call client actions and render selectors.

## Sync

Every server write appends to an event log (`events` table) in the same
transaction and broadcasts `{ seq, event }`. Clients track the last applied
`seq` and reconnect with `/ws?after=<seq>` to receive what they missed.

- **Private events carry an audience.** Anything about a DM must pass the
  channel's `members` to `recordEvent`, and every read must go through
  `channelFor`. Clients therefore see holes in `seq`; that's normal.
- **Newest version wins.** Messages and issues have a `version` that grows with
  every change, so events, pages and responses can arrive in any order.
- **Sends are optimistic.** The client queues a pending message with a
  `clientId`; the server dedupes on `(author, clientId)` so retries are safe.
  They go one at a time, to keep their order.
- **So are changes** (edits, reactions, issue fields). They're laid over
  confirmed data by the selectors and dropped if the server refuses. Each sets
  a value rather than toggling it, so repeating one is safe.

Issue comments are chat messages in a channel of kind `issue`.

The inbox holds one item per conversation, thread, mention or issue. Whoever
gets a notification gets an item: slices call `deliver` in the transaction that
writes the activity. An item's `at` identifies what the user had seen, so
marking it done never hides something newer.

## Mentions

Typing `@` suggests people, issues, customers and resources (`MentionArea`, `mentions.ts` in `apps/web`), and
`/api/mentions` finds where one is named.

- **Customers and resources are kept in text by id**, as `<company:id>`, `<person:id>`, `<request:id>`
  or `<resource:id>`, and shown by name. Agents without support access can read that text, so never store the name with it. The
  web app turns names into ids when sending (`toStored`) and back when editing (`toTyped`).
- Where text can't link, like notifications and previews, use `withNames` or `readable`.
  Agents get `forAgent`.
- A reply or draft to a customer is refused if it has one in it.
- **Who a description or a resource names is told once**, when their name first gets there (`newlyNamed`).
  Resources save while someone types, so `resource_mentions` remembers whom to tell until nobody
  has changed the text for a minute, also across a restart.

## Markdown and resources

Issue descriptions and resources (`resources.ts`, the team's documents) are Markdown. Messages aren't.

- `Markdown.tsx` draws what `marked` parsed as React elements. Never turn it into HTML: agents write
  it too. Pictures show as links, as loading one tells its host that it was read.
- `MarkdownEditor.tsx` styles the text while it's written and keeps every `#` and `**` in sight.
  What gets which style is decided in `marks.ts`. It's a chunk of its own, so use `LazyEditor`.
- **Text is saved during pauses, and never over someone else's.** A save says which version it's
  `basedOn`. If the text changed since, the server refuses and the user decides. A new title
  doesn't get in the way of that.
- Every save holds the whole text, so the event log keeps only a resource's latest one.

## Alerts

`alerts.ts` rings one person's phone, like an alarm, for new messages in the channels and chats
they switch on. `KAISHA_ALARM_COMMAND` is what rings and `KAISHA_ALARM_EMAIL` is whose phone it
is; nobody else sees the switch. It waits 10 seconds and stays quiet if the message was read.

## Calls

`calls.ts` lets people talk in a channel or direct conversation, which has one call at a time. LiveKit
carries the sound and pictures (`voice.ts` on the server, another in `apps/web`), on our own server.

- **LiveKit knows who is there, we decide what it means.** While a call is on we ask it every 2 seconds.
  Someone whose connection drops gets 20 seconds to come back. Calls go on while Kaisha restarts.
- **A call is also a message**, which says it started and later how long it was, or that it was missed.
  So the inbox, notifications and alerts need nothing of their own for calls.
- Direct calls ring for a minute, and end for both when one hangs up. Channels don't ring. A call has its
  own notification, which goes away on every device once it's answered, declined or over.
- `#/c/<id>/answer` turns on the microphone, but only if someone is calling there right now.
- Cameras and screens show in `CallStage`, above whatever page you're on. Phones' browsers can't share a screen.
- LiveKit makes no rooms by itself, a token works for a minute, and nginx only passes on `/livekit/rtc`.
- It runs once `~/.config/kaisha/livekit.env` exists, and a deploy only restarts it if its setup
  changed. Without `KAISHA_LIVEKIT_*`, as in `npm run dev`, nobody can be called. Tests pass `setup({ voice })`.

## Email

`apps/server/src/email/gmail.ts` keeps an IMAP connection per mailbox and copies
new mail into SQLite. Reading and archiving (Done) go both ways; nothing else is
ever changed in Gmail, and nothing is deleted. Changes made here are saved as
`unsaved_*` first and win over what Gmail says until it has been told.

- **Email HTML is hostile.** It's only shown through `emailPage` in a sandboxed
  frame without scripts, and remote images wait for a click.
- **A send never repeats.** `mail_sends` claims the `clientId` first. If the
  outcome is unknown the user is told, not retried.
- Never run tests or a dev server against a real mailbox.

## Files

`apps/server/src/files` stores uploads. A file is sent straight away, in the state
`processing` if it's video or audio, and `work.ts` prepares those one at a time.
The message then changes like any other, so everyone sees it become ready. Last comes
the transcript, which is what agents read and search finds (`describeFile`, `wordsOf`).

- **Uploaded files are hostile.** ffmpeg and the speech model only ever meet them in a sealed container
  (`tools.ts`, image `deploy/media`). Browsers only open what `showAs` allows.
- Speech is written out on our own server. Don't send recordings to anyone else.
- Converting replaces the original, and drops where it was filmed.
- Customers send files too, and see the ones on our replies. Never a transcript, nor a file on
  a note. The team can delete one for good, as it may show a patient.
- Agents see pictures through `/api/files/:id/picture`, which shrinks them in that container
  too. A picture can hold instructions, so it gets no more trust than what customers write.
- Without `KAISHA_MEDIA_IMAGE`, as in `npm run dev`, files stay as they came.
  Tests pass `setup({ media })`.

## Android app

`apps/android` is a thin shell around https://kaisha.work, shown full screen by the phone's
browser (a Trusted Web Activity). So it's signed in like the browser, gets the same push
notifications, and changes with every deploy. Only touch it for what a web page can't do.

- Landing a change to it builds `kaisha.apk`, opens it on an emulator, and puts it on the `android-apk` release. The site
  sees which version it's in (`apps/web/src/android.ts`) and offers the newer one, which
  `UpdateActivity` downloads and hands to Android.
- **It rings for calls.** The browser hands it the site's notifications (`NotificationService`), and one
  with a tag like `call:<channel>` and the buttons Answer and Decline becomes an incoming call. So keep
  `sw.js`, `calls.ts` and `IncomingCall.java` in step: phones update the app later than the site.
  `rings.mjs` checks it on the emulator.
- **It must always be signed with the same key**, in `~/.config/kaisha/android` and the
  repository's secrets. Otherwise phones refuse the update, and `assetlinks.json` no longer
  matches, which brings back the address bar.

## Code and GitHub

`apps/server/src/github` shows branches, commits and test results on the issues
they name. We work trunk-based: short branches, landed on `main` within a day.

- **GitHub holds the code, we hold links.** Pushes arrive signed at
  `/api/github/webhook`. For tests the event is only a nudge: ask GitHub how they
  all are. What failed to arrive is asked for again at start and every hour.
- `rules.ts` decides what a push means. A branch named `kai-7` starts KAI-7, and
  `Fixes KAI-7` reaching the main branch finishes it.
- **Private repositories stay out of sight.** The app may be installed on more than
  the team works in. One counts, and its branches show, only once a branch or
  commit there has named an issue.
- `land.ts` merges a branch only after its tests passed together with the latest
  main branch. Everything that changes code runs through `inTurn`, one at a time.
  Agents may land on every repository; that was decided, so don't add approvals.
- **This repo is public.** Name branches `kai-7` and nothing more: an issue's
  title can hold a customer's name.
- Never point tests at the real GitHub: `setup({ github })` takes a fake.

## Customers and support

Companies, their people (`contacts`) and their requests (`conversations`) live in
`apps/server/src/support`: `team.ts` is our side, `portal.ts` the customer's.

- **A contact is never a user.** Customers have their own tables, cookie
  (`kaisha_support`) and routes (`/api/support/*`), and no WebSocket. Never let
  that session reach anything else; `support.test.ts` tries every team route.
- **Notes and drafts stay inside.** Nothing about them may show in anything
  `portal.ts` returns. A `Conversation` holds the draft, so pick its fields.
- The support page (`apps/web/support`, `src/support`) is a separate build entry
  that talks through its own small `api.ts` and checks for answers every few
  seconds. It must not import the team's app or client.
- Only answers, sign-in links and invites someone asked for are emailed.

## Commands

```sh
npm install
npm run dev        # server :8787 (dev login on) + Vite :5173
npm test           # vitest
npm run agent -w @kaisha/server -- <email> <name> [draft|answer] [email]   # add an agent, print its key
npm run check      # typecheck, tests and build, in parallel
```

## Deploying

Work on a branch named after its issue and land it with Kaisha's `land_branch`
tool, not by pushing to `main`. Then `deploy/deploy.sh` puts the latest pushed `main` live at https://kaisha.work. It
also tells Kaisha which commit is live. It
runs from its own checkout in `~/.local/share/kaisha/app`, so work in this
directory never affects the live app. Data is in `~/.local/share/kaisha/data`,
settings in `~/.config/kaisha/env`, daily backups in `~/backups/kaisha`.
