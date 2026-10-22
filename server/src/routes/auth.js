const express = require('express');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const rateLimit = require('express-rate-limit');
const cfg = require('../config');
const { query } = require('../db');
const { parse, getRestaurant } = require('../util');
const { fullName, email, password, phone } = require('../schemas');
const { COOKIE, signToken, cookieOptions, requireAuth } = require('../middleware/auth');

const router = express.Router();

// Slows down password guessing: 20 attempts per 15 minutes per address.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: cfg.env === 'test' ? 1000 : 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' },
});

const registerSchema = z.object({ full_name: fullName, email, phone, password });
const loginSchema = z.object({
  email: z.string({ message: 'Email is required' }).trim().toLowerCase(),
  password: z.string({ message: 'Password is required' }).min(1, 'Password is required').max(100),
});

const publicUser = (u) => ({ id: u.id, fullName: u.full_name, email: u.email, phone: u.phone, role: u.role });

// Used so a wrong email takes as long to reject as a wrong password (no account guessing by timing).
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

router.post('/register', limiter, async (req, res) => {
  const d = parse(registerSchema, req.body, res);
  if (!d) return;
  const hash = await bcrypt.hash(d.password, 12);
  const restaurant = await getRestaurant();
  try {
    // The role is always 'customer'. Staff accounts can only be made by an admin.
    const { rows } = await query(
      `INSERT INTO users (restaurant_id, full_name, email, phone, password_hash, role)
       VALUES ($1,$2,$3,$4,$5,'customer') RETURNING id, full_name, email, phone, role`,
      [restaurant ? restaurant.id : null, d.full_name, d.email, d.phone || null, hash]
    );
    res.cookie(COOKIE, signToken(rows[0]), cookieOptions());
    res.status(201).json({ user: publicUser(rows[0]) });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'An account with that email already exists.' });
    throw e;
  }
});

router.post('/login', limiter, async (req, res) => {
  const d = parse(loginSchema, req.body, res);
  if (!d) return;
  const { rows } = await query('SELECT * FROM users WHERE lower(email) = $1', [d.email]);
  const user = rows[0];
  const ok = await bcrypt.compare(d.password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok || !user.is_active) {
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }
  await query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  res.cookie(COOKIE, signToken(user), cookieOptions());
  res.json({ user: publicUser(user) });
});

router.post('/logout', (req, res) => {
  res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'lax', secure: cfg.isProd, path: '/' });
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

module.exports = router;
