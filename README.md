# Nice Foods: Online Food Ordering System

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
