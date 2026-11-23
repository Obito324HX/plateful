const cfg = require('./config');
const db = require('./db');
const { createApp } = require('./app');
const { expireStalePayments } = require('./services/orders');

const app = createApp();
const server = app.listen(cfg.port, () => {
  console.log(`Nice Foods API listening on port ${cfg.port} (${cfg.env})`);
});

// Every minute: cancel orders whose payment time ran out and put their portions back.
const timer = setInterval(() => {
  expireStalePayments().catch((e) => console.error('expireStalePayments failed:', e.message));
}, 60 * 1000);
timer.unref();

function shutdown() {
  clearInterval(timer);
  server.close(() => db.pool.end().then(() => process.exit(0)));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
