// A value set by whoever starts the program (for example the tests) must win over the .env file.
const forcedEnv = process.env.NODE_ENV;
require('dotenv').config({ override: forcedEnv !== 'production', quiet: true });
if (forcedEnv) process.env.NODE_ENV = forcedEnv;

const env = process.env.NODE_ENV || 'development';
const isProd = env === 'production';

const cfg = {
  env,
  isProd,
  port: Number(process.env.PORT) || 4000,
  paymentWindowMinutes: Number(process.env.PAYMENT_WINDOW_MINUTES) || 10,
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: process.env.JWT_SECRET,
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',
  // Card payments (Stripe test mode). Leave the key empty to keep card payments switched off.
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
};

if (!cfg.databaseUrl) throw new Error('DATABASE_URL is not set. Check your .env file.');
if (!cfg.jwtSecret || cfg.jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set and at least 32 characters long.');
}
if (isProd && cfg.jwtSecret.startsWith('change-this')) {
  throw new Error('JWT_SECRET is still the example value. Set a real random secret.');
}
// Safety net: in development, refuse to touch a remote database by accident.
const isLocalDb = /@(localhost|127\.0\.0\.1)(:|\/)/.test(cfg.databaseUrl);
if (!isProd && !isLocalDb && process.env.ALLOW_REMOTE_DB !== 'true') {
  throw new Error('DATABASE_URL points to a remote database. Set ALLOW_REMOTE_DB=true in .env if you really want that.');
}

module.exports = cfg;
