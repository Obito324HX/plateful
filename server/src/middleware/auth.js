const jwt = require('jsonwebtoken');
const cfg = require('../config');
const { query } = require('../db');

const COOKIE = 'pf_token';

function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role }, cfg.jwtSecret, { algorithm: 'HS256', expiresIn: '8h' });
}

function cookieOptions() {
  return { httpOnly: true, sameSite: 'lax', secure: cfg.isProd, maxAge: 8 * 60 * 60 * 1000, path: '/' };
}

// Runs on every request: if a valid login token is present, attach the user to req.user.
// The user is re-read from the database each time, so deactivated accounts lose access at once.
async function loadUser(req, res, next) {
  try {
    let token = req.cookies && req.cookies[COOKIE];
    const header = req.headers.authorization;
    if (!token && header && header.startsWith('Bearer ')) token = header.slice(7);
    if (!token) return next();

    let payload;
    try {
      payload = jwt.verify(token, cfg.jwtSecret, { algorithms: ['HS256'] });
    } catch (e) {
      return next();
    }
    const { rows } = await query(
      'SELECT id, restaurant_id, full_name, email, phone, role, is_active FROM users WHERE id = $1',
      [payload.sub]
    );
    if (rows[0] && rows[0].is_active) req.user = rows[0];
    next();
  } catch (e) {
    next(e);
  }
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in to continue.' });
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Please log in to continue.' });
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'You do not have permission to do that.' });
    }
    next();
  };
}

module.exports = { COOKIE, signToken, cookieOptions, loadUser, requireAuth, requireRole };
