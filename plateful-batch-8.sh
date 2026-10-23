#!/usr/bin/env bash
# Plateful batch 8: files needed to put the project online and to share it. Run from ~/plateful.
set -e
[ -d server ] && [ -d client ] || { echo "Run this from inside ~/plateful (the folder that has server/ and client/ in it)."; exit 1; }
cat > .gitignore <<'PLATEFUL_EOF'
node_modules/
.env
.env.*
!.env.example
*.log
.DS_Store
PLATEFUL_EOF
cat > render.yaml <<'PLATEFUL_EOF'
# Render blueprint: describes the Plateful web service so Render can create it from the repository.
# One service runs both the API and the website (the server also serves the client/ folder).
services:
  - type: web
    name: plateful
    runtime: node
    plan: free
    rootDir: server
    buildCommand: npm install --omit=dev
    # Creates the tables, adds the demo data the first time only, then starts the server.
    startCommand: npm run start:prod
    healthCheckPath: /api/health
    envVars:
      - key: NODE_ENV
        value: production
      - key: NODE_VERSION
        value: 22
      - key: JWT_SECRET
        generateValue: true
      - key: DATABASE_URL
        sync: false
      - key: SEED_PASSWORD
        sync: false
      - key: APP_URL
        sync: false
      - key: STRIPE_SECRET_KEY
        sync: false
      - key: STRIPE_WEBHOOK_SECRET
        sync: false
PLATEFUL_EOF
cat > client/vercel.json <<'PLATEFUL_EOF'
{
  "rewrites": [
    { "source": "/api/:path*", "destination": "https://YOUR-RENDER-NAME.onrender.com/api/:path*" }
  ]
}
PLATEFUL_EOF
cat > server/.env.example <<'PLATEFUL_EOF'
# Copy this file to .env and fill it in. Never commit .env.

# Local database (Postgres on your own computer)
DATABASE_URL=postgres://plateful:CHANGE_ME@localhost:5432/plateful

# A long random string that signs login cookies. Make one with:  openssl rand -hex 32
JWT_SECRET=change-this-to-a-long-random-string-of-at-least-32-characters

PORT=4000
PAYMENT_WINDOW_MINUTES=10

# Password given to the demo staff accounts when the database is seeded
SEED_PASSWORD=ChooseADemoPassword1

# Card payments (Stripe test mode). Leave empty to keep card payments off.
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=
STRIPE_CURRENCY=usd
STRIPE_ZMW_PER_UNIT=25

# The public address of the site (used for the return link after paying by card)
APP_URL=http://localhost:4000
PLATEFUL_EOF
cat > README.md <<'PLATEFUL_EOF'
# Plateful: Online Food Ordering System

A web-based food ordering system for a restaurant in Lusaka. Customers browse the menu, order for delivery or
pickup (now or for a later time), pay by mobile money, card or cash on pickup, and follow their order live.
The kitchen, the riders and the admin each have their own screen.

**Stack:** Node.js 22, Express 5, PostgreSQL, plain HTML, CSS and JavaScript (no build step).

## Run it on your own computer

You need Node.js 22 and PostgreSQL.

```bash
# 1. Create a database and user
sudo -u postgres psql -c "CREATE USER plateful WITH PASSWORD 'CHANGE_ME';"
sudo -u postgres psql -c "CREATE DATABASE plateful OWNER plateful;"

# 2. Install and configure
cd server
npm install
cp .env.example .env        # then edit .env: DATABASE_URL, JWT_SECRET, SEED_PASSWORD

# 3. Create the tables and the demo data, then start
npm run migrate
npm run seed
npm run dev                 # http://localhost:4000
```

| Screen   | Address                          | Demo login                  |
|----------|----------------------------------|-----------------------------|
| Customer | http://localhost:4000            | customer@plateful.test      |
| Kitchen  | http://localhost:4000/kitchen.html | kitchen@plateful.test     |
| Rider    | http://localhost:4000/rider.html | rider@plateful.test         |
| Admin    | http://localhost:4000/admin.html | admin@plateful.test         |

The password is the `SEED_PASSWORD` you set in `.env`.

Run the automated tests with `npm test` (69 tests).

## Demo payment numbers

Mobile money is simulated: any number on the right network succeeds. A number ending in `0000` fails with
"insufficient funds", `1111` with "wrong PIN" and `9999` with a timeout. Card payments use Stripe test mode
(card `4242 4242 4242 4242`, any future date, any 3 digits) once `STRIPE_SECRET_KEY` is set.

## Put it online (Neon + Render)

1. **Database:** create a new project on [Neon](https://neon.tech) and copy its connection string.
2. **Code:** push this folder to a GitHub repository.
3. **Server:** on [Render](https://render.com) choose New, Blueprint, pick the repository. Fill in `DATABASE_URL`
   (the Neon string), `SEED_PASSWORD` and, later, `APP_URL` (the address Render gives you).
4. Open the address Render gives you. The tables and demo data are created on the first start.

## Folders

- `server/src` the API: routes, services (orders, stock, payments, refunds), middleware
- `server/migrations` the database tables, applied in order by `npm run migrate`
- `server/test` automated tests
- `client` the website: customer app, `kitchen.html`, `rider.html`, `admin.html`
PLATEFUL_EOF

python3 - <<'PLATEFUL_EOF'
import json
p = 'server/package.json'
d = json.load(open(p))
d['scripts']['start:prod'] = 'node scripts/migrate.js && node scripts/seed.js && node src/index.js'
json.dump(d, open(p, 'w'), indent=2)
open(p, 'a').write('\n')
print('package.json: start:prod added')

p = 'server/scripts/seed.js'
s = open(p).read()
guard = "  if (process.env.NODE_ENV === 'production' && !process.env.SEED_PASSWORD) {\n    console.error('Set SEED_PASSWORD before the first start in production: it becomes the password of the demo accounts.');\n    process.exit(1);\n  }\n"
if 'Set SEED_PASSWORD before' not in s:
    anchor = "  const hash = await bcrypt.hash(PASSWORD, 12);"
    assert anchor in s, 'seed.js changed: tell Claude'
    s = s.replace(anchor, guard + anchor, 1)
    open(p, 'w').write(s)
    print('seed.js: production password guard added')
else:
    print('seed.js: already guarded')
PLATEFUL_EOF
node --check server/scripts/seed.js && echo OK
