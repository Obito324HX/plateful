const { Pool, types } = require('pg');
const cfg = require('./config');

types.setTypeParser(1700, (v) => parseFloat(v)); // NUMERIC -> number
types.setTypeParser(20, (v) => parseInt(v, 10)); // BIGINT  -> number
types.setTypeParser(1082, (v) => v); // DATE -> plain 'YYYY-MM-DD' text

const pool = new Pool({
  connectionString: cfg.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

const query = (text, params) => pool.query(text, params);

// Run several statements as one all-or-nothing transaction.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, tx };
