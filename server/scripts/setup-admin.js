// Runs on every start. Two small jobs, both safe to repeat and neither can stop the site from starting:
// 1. ADMIN_EMAIL + ADMIN_PASSWORD (set on Render): create that admin account, or turn an existing account into an admin.
//    An account that is already an admin is left alone, so a password changed later is never overwritten.
// 2. If the restaurant still has the old name "Plateful Kitchen", rename it to RESTAURANT_NAME (default "Nice Foods").
const bcrypt = require('bcryptjs');
require('../src/config');
const { pool } = require('../src/db');

async function main() {
  const rest = await pool.query('SELECT id, name FROM restaurants ORDER BY id LIMIT 1');
  if (!rest.rowCount) { console.log('setup-admin: no restaurant yet, nothing to do.'); return; }
  const rid = rest.rows[0].id;

  if (['Plateful Kitchen', 'Nice Foods'].includes(rest.rows[0].name)) {
    const next = process.env.RESTAURANT_NAME || 'E-Foods';
    await pool.query('UPDATE restaurants SET name = $1 WHERE id = $2', [next, rid]);
    console.log('setup-admin: restaurant renamed to ' + next);
  }

  const email = (process.env.ADMIN_EMAIL || '').trim();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!email || !password) { console.log('setup-admin: ADMIN_EMAIL / ADMIN_PASSWORD not set, skipped.'); return; }
  if (password.length < 8) { console.log('setup-admin: ADMIN_PASSWORD must be at least 8 characters, skipped.'); return; }

  const found = await pool.query('SELECT id, role FROM users WHERE lower(email) = lower($1)', [email]);
  if (found.rowCount && found.rows[0].role === 'admin') { console.log('setup-admin: ' + email + ' is already an admin.'); return; }
  const hash = await bcrypt.hash(password, 12);
  if (found.rowCount) {
    await pool.query("UPDATE users SET role = 'admin', password_hash = $1, is_active = TRUE WHERE id = $2", [hash, found.rows[0].id]);
    console.log('setup-admin: ' + email + ' is now an admin.');
  } else {
    await pool.query(
      "INSERT INTO users (restaurant_id, full_name, email, password_hash, role) VALUES ($1, 'Restaurant Admin', $2, $3, 'admin')",
      [rid, email, hash]
    );
    console.log('setup-admin: admin account created for ' + email);
  }
}

main()
  .catch((e) => console.error('setup-admin failed (site will still start):', e.message))
  .finally(() => pool.end());
