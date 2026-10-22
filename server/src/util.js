const { query } = require('./db');

// Validate request data. On failure, sends a 400 and returns null.
function parse(schema, data, res) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const issues = r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    res.status(400).json({ error: issues[0].message, fields: issues });
    return null;
  }
  return r.data;
}

// Record an important action (who, what, when, from where).
async function audit(req, action, entity, entityId, details = {}) {
  await query(
    'INSERT INTO audit_log (user_id, action, entity, entity_id, details, ip) VALUES ($1,$2,$3,$4,$5,$6)',
    [req.user ? req.user.id : null, action, entity, entityId == null ? null : String(entityId), JSON.stringify(details), req.ip]
  );
}

async function getRestaurant() {
  const { rows } = await query('SELECT * FROM restaurants ORDER BY id LIMIT 1');
  return rows[0] || null;
}

module.exports = { parse, audit, getRestaurant };
