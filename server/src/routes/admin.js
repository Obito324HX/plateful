const express = require('express');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { query } = require('../db');
const { parse, audit, getRestaurant } = require('../util');
const { fullName, email, password, phone } = require('../schemas');
const { requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(requireRole('admin')); // every route below is admin-only
router.use(require('./adminCatalog'));
router.use(require('./adminReports'));

const staffSchema = z.object({
  full_name: fullName, email, phone, password,
  role: z.enum(['kitchen', 'rider', 'admin'], { message: 'Role must be kitchen, rider or admin' }),
});

const staffRow = (u) => ({
  id: u.id, fullName: u.full_name, email: u.email, phone: u.phone, role: u.role,
  isActive: u.is_active, createdAt: u.created_at, lastLoginAt: u.last_login_at,
});

router.get('/staff', async (req, res) => {
  const { rows } = await query(
    `SELECT id, full_name, email, phone, role, is_active, created_at, last_login_at
     FROM users WHERE role <> 'customer' ORDER BY id`
  );
  res.json({ staff: rows.map(staffRow) });
});

router.post('/staff', async (req, res) => {
  const d = parse(staffSchema, req.body, res);
  if (!d) return;
  const hash = await bcrypt.hash(d.password, 12);
  const restaurant = await getRestaurant();
  try {
    const { rows } = await query(
      `INSERT INTO users (restaurant_id, full_name, email, phone, password_hash, role)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id, full_name, email, phone, role, is_active, created_at, last_login_at`,
      [restaurant ? restaurant.id : null, d.full_name, d.email, d.phone || null, hash, d.role]
    );
    await audit(req, 'staff.create', 'user', rows[0].id, { role: d.role, email: d.email });
    res.status(201).json({ staff: staffRow(rows[0]) });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'An account with that email already exists.' });
    throw e;
  }
});

router.patch('/staff/:id/active', async (req, res) => {
  const id = Number(req.params.id);
  const d = parse(z.object({ is_active: z.boolean({ message: 'is_active must be true or false' }) }), req.body, res);
  if (!d) return;
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid staff id.' });
  if (id === req.user.id) return res.status(400).json({ error: 'You cannot deactivate your own account.' });
  const { rows } = await query(
    `UPDATE users SET is_active = $1 WHERE id = $2 AND role <> 'customer'
     RETURNING id, full_name, email, phone, role, is_active, created_at, last_login_at`,
    [d.is_active, id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Staff member not found.' });
  await audit(req, d.is_active ? 'staff.activate' : 'staff.deactivate', 'user', id);
  res.json({ staff: staffRow(rows[0]) });
});

module.exports = router;
