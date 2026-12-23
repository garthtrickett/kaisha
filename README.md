# Kaisha

An all-in-one app for running a company: chat, issues and (soon) email in one place.

Early days. We're building it for our own team first.

## Run it locally

Needs Node 22.13 or newer.

```sh
npm install
npm run dev     # then open http://localhost:5173
npm run check   # typecheck, tests and build
```

`npm run dev` lets you sign in with just a name.

## Run it for a team

```sh
npm run build
KAISHA_URL=https://kaisha.example.com \
KAISHA_ALLOWED_EMAILS=@example.com,friend@example.org \
KAISHA_SMTP_URL=smtps://user:password@smtp.example.com \
KAISHA_MAIL_FROM="Kaisha <kaisha@example.com>" \
npm start
```

Put a proxy that handles HTTPS (such as Caddy) in front of port 8787.

| Variable | What it does |
|---|---|
| `KAISHA_URL` | Public address of the app. Sign-in links point here. |
| `KAISHA_ALLOWED_EMAILS` | Who can sign in: addresses, or `@domain` for everyone at a domain. |
| `KAISHA_SMTP_URL` | Mail server for sign-in links. Without it, links are printed to the console. |
| `KAISHA_MAIL_FROM` | Sender of those emails. |
| `KAISHA_DB` | Database file. Defaults to `data/kaisha.db`. |
| `PORT`, `HOST` | Where the server listens. Defaults to `127.0.0.1:8787`. |
| `KAISHA_DEV_LOGIN` | `1` lets anyone sign in as any name. Never set this in production. |
