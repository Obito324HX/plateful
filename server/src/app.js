const express = require('express');
const path = require('path');
const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const cfg = require('./config');
const { query } = require('./db');
const { HttpError } = require('./errors');
const { loadUser } = require('./middleware/auth');
const authRoutes = require('./routes/auth');
const publicRoutes = require('./routes/public');
const adminRoutes = require('./routes/admin');
const orderRoutes = require('./routes/orders');
const webhookRoutes = require('./routes/webhooks');
const suggestionRoutes = require('./routes/suggestions');

function createApp() {
  const app = express();
  if (cfg.isProd) app.set('trust proxy', 1); // behind Render's proxy: real client IPs and HTTPS
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'img-src': ["'self'", 'data:', 'https:'],
      },
    },
  }));
  app.use(cors({ origin: cfg.corsOrigin.split(',').map((s) => s.trim()), credentials: true }));
  app.use(express.json({
    limit: '100kb',
    // Stripe's signature is checked against the exact bytes it sent, so keep them for the webhook route.
    verify: (req, res, buf) => { if (req.originalUrl.startsWith('/api/webhooks/')) req.rawBody = buf; },
  }));
  app.use(cookieParser());
  app.use(loadUser);

  app.get('/api/ping', (req, res) => {
    res.type('text').send('ok');
  });

  app.get('/api/health', async (req, res) => {
    try {
      await query('SELECT 1');
      res.json({ status: 'ok', database: 'up' });
    } catch (e) {
      res.status(503).json({ status: 'error', database: 'down' });
    }
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api', webhookRoutes);
  app.use('/api', orderRoutes);
  app.use('/api', publicRoutes);
  app.use('/api', suggestionRoutes);
  app.use(express.static(path.join(__dirname, '..', '..', 'client')));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // Last line of defence: never leak internal details to the client.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON in request body.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
  });

  return app;
}

module.exports = { createApp };
