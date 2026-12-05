# TripVote

https://tripvote-project.vercel.app/

A web app that helps small groups choose a trip destination by ranked-choice
vote, then plan the trip in a shared itinerary. MSCS 2101, Group 3.

| Part     | Stack                     | Folder    |
| -------- | ------------------------- | --------- |
| Frontend | React (Vite)              | `client/` |
| Backend  | Node.js, Express          | `server/` |
| Database | Supabase PostgreSQL       | accessed only by `server/` |

## Run it locally

You need:

- **Node.js 20 or newer** (check with `node --version`) and Git.
- **A free Supabase account** (https://supabase.com). The app stores its data
  in Supabase PostgreSQL, so you need your own empty project to run it.

### 1. Clone and install

```bash
git clone https://github.com/Abhishek-Sai/tripvote.git
cd tripvote
npm install
```

### 2. Create a Supabase project

1. In the Supabase dashboard, click **New project**. Choose any name and
   region, and set a database password you will remember.
2. When it is ready, click **Connect** at the top of the project page. Under
   **Transaction pooler** (port 6543), copy the connection string.
3. Note the **project ref**: the part of the dashboard URL after
   `/project/`.

### 3. Create the tables

From the `tripvote` folder, log in to Supabase, link the project and apply
the migrations in `supabase/migrations/`:

```bash
npx supabase login
npx supabase link --project-ref YOUR_PROJECT_REF
npx supabase db push
```

`link` asks for the database password from step 2. `db push` lists the
migrations and asks you to confirm.

If you prefer not to use the CLI, open **SQL Editor** in the dashboard and
run each file in `supabase/migrations/` in name order instead.

### 4. Configure the server

```bash
cp server/.env.example server/.env
```

Open `server/.env` and set `DATABASE_URL` to the connection string from
step 2, with `[YOUR-PASSWORD]` replaced by your database password. Leave
off any `?sslmode=...` suffix.

The other values are optional. Without `SUPABASE_URL`, `SUPABASE_ANON_KEY`
and `SUPABASE_JWT_SECRET`, the itinerary checks for changes every 2
seconds instead of using Supabase Realtime; everything else works the same.
To turn on Realtime, copy them from **Project Settings > API** and
**Project Settings > JWT Keys** (Legacy JWT secret).

### 5. Start the app

Run the API and the website in two terminals, both from the `tripvote`
folder:

```bash
npm run dev:server
```

```bash
npm run dev:client
```

Open http://localhost:5173. The website forwards `/api` requests to the
API on port 3001.

To try it as a group, create a trip, copy its invite link, and open it in a
private window (or another browser) to join as a second member.

### Tests and checks

The tests use an in-memory database, so they need no Supabase project or
`.env` file:

```bash
npm test
```

```bash
npm run lint
```

### Troubleshooting

- **`password authentication failed` or `Tenant or user not found`:**
  check the password and that `DATABASE_URL` is the Transaction pooler
  string (port 6543).
- **`relation "trips" does not exist`:** the migrations have not been
  applied; repeat step 3.
- **Port 3001 or 5173 in use:** stop the other program, or set `PORT` in
  `server/.env` (and update the proxy in `client/vite.config.js` to match).

## Deployment

The app and the API deploy together to Vercel. See
[docs/deployment.md](docs/deployment.md).

## Security rule

The browser never talks to the database directly. `SUPABASE_SERVICE_ROLE_KEY`
stays in `server/.env`, must never be committed, and must never be used in
`client/` (SRS SEC-07).
