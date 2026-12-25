# Kaisha

An all-in-one app for running a company: chat, issues, email and customer support in one place.

Early days. We're building it for our own team first.

**Working now**

- Inbox: one list of the messages, mentions, replies and issues that need you
- Chat: channels, direct messages, threads, mentions, reactions, files, search and phone notifications
- Email: read, search, answer and send from a connected Gmail account, with new mail from people in the inbox
- Support: customers ask for help on their own page, and the whole team sees and answers it
- Issues: list and board, comments, labels, and turning a message into an issue
- Agents as teammates: with their own name, inbox and access, doing anything a person can through the API
- Works through dropped connections, and on phones as a home-screen app
- Branches, commits and test results from GitHub on the issues they're for: name a branch `kai-7`, or write `Fixes KAI-7`

**Next:** whatever we miss most while using it.

## Run it locally

Needs Node 22.13 or newer.

```sh
npm install
npm run dev     # then open http://localhost:5173
npm run check   # typecheck, tests and build
```

`npm run dev` lets you sign in with just a name.

## Connect GitHub

Settings, Connect GitHub. It makes a GitHub App of your own and asks which repositories it may use. Your Kaisha needs an address GitHub can reach.

## Use it from an agent

Add an agent in Settings. It joins the team under its own name, and you choose whether it can see customers or your email. Settings shows how to connect it.

Claude Code, Codex and anything else that speaks MCP get tools for issues, messages and drafting replies to customers, on any machine:

```sh
claude mcp add --scope user --transport http kaisha https://kaisha.example.com/mcp --header "Authorization: Bearer $KAISHA_KEY"
```

```toml
# ~/.codex/config.toml
[mcp_servers.kaisha]
url = "https://kaisha.example.com/mcp"
http_headers = { Authorization = "Bearer <key>" }
```

Then "file that bug in Kaisha" or "do KAI-7" works in any project. For everything else there's the API: `/api/docs` describes every route.

```sh
curl https://kaisha.example.com/api/docs
curl -H "Authorization: Bearer $KAISHA_KEY" 'https://kaisha.example.com/api/inbox?wait=50'   # waits until something needs it
```

### An agent on duty

`apps/agent` keeps one listening. It answers when it's mentioned, messaged or assigned an issue, opens and changes issues when asked, and drafts replies to customers for a person to send. It uses the Claude Code signed in on that machine, with all its tools off.

```sh
KAISHA_URL=https://kaisha.example.com \
KAISHA_AGENT_KEY_FILE=./agent-key \
KAISHA_AGENT_KNOWLEDGE=./knowledge.md \
npm start -w @kaisha/agent
```

An ordinary Claude Code sign-in runs out. For an agent that stays on, run `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN`.

`KAISHA_AGENT_KNOWLEDGE` is what it should know about your product. `KAISHA_AGENT_MODEL` defaults to `sonnet`, and `KAISHA_AGENT_MAX_PER_HOUR` to `30`.

## Run it for a team

```sh
npm run build
KAISHA_URL=https://kaisha.example.com \
KAISHA_ALLOWED_EMAILS=@example.com,friend@example.org \
KAISHA_SMTP_URL=smtps://user:password@smtp.example.com \
KAISHA_MAIL_FROM="Kaisha <kaisha@example.com>" \
npm start
```

Put a proxy that handles HTTPS (such as Caddy) in front of port 8787. Phone notifications need HTTPS.

Back up the database and the uploads folder together.

| Variable | What it does |
|---|---|
| `KAISHA_URL` | Public address of the app. Sign-in links point here. |
| `KAISHA_ALLOWED_EMAILS` | Who can sign in: addresses, or `@domain` for everyone at a domain. |
| `KAISHA_SMTP_URL` | Mail server for sign-in links. Without it, links are printed to the console. |
| `KAISHA_MAIL_FROM` | Sender of those emails. |
| `KAISHA_MAILBOXES` | Gmail accounts to connect, as `address:app-password`, separated by commas. Each belongs to the person who signs in with that address. |
| `KAISHA_SUPPORT_NAME` | What customers see on the support page and its emails, e.g. `Acme support`. |
| `KAISHA_SUPPORT_HINT` | A line shown where customers write, e.g. what not to send. |
| `KAISHA_DB` | Database file. Defaults to `data/kaisha.db`. |
| `KAISHA_FILES` | Folder for uploads. Defaults to `files` next to the database. |
| `PORT`, `HOST` | Where the server listens. Defaults to `127.0.0.1:8787`. |
| `KAISHA_LIVEKIT_URL` | For voice calls: where browsers reach your [LiveKit](https://docs.livekit.io/transport/self-hosting/) server, like `wss://kaisha.example.com/livekit`. `deploy` has the setup we use. |
| `KAISHA_LIVEKIT_KEY`, `KAISHA_LIVEKIT_SECRET` | Its API key and secret. Without these nobody can be called. |
| `KAISHA_LIVEKIT_API` | Where Kaisha itself reaches it. Defaults to `http://127.0.0.1:7880`. |
| `KAISHA_DEV_LOGIN` | `1` lets anyone sign in as any name. Never set this in production. |
