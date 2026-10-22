const { HttpError } = require('../errors');

// Takes portions off the stock for one calendar date. Runs inside the order's transaction, so if
// anything is short the whole order is rolled back. The UPDATE only succeeds while enough portions
// remain, so two customers can never both get the last portion.
async function reserveStock(client, lines, date, orderId) {
  const need = new Map();
  for (const l of lines) {
    const prev = need.get(l.item_id);
    need.set(l.item_id, { ...l, quantity: (prev ? prev.quantity : 0) + l.quantity });
  }
  // Always lock items in the same order, so simultaneous orders cannot deadlock.
  const tracked = [...need.values()].filter((l) => l.daily_portions !== null).sort((a, b) => a.item_id - b.item_id);

  for (const l of tracked) {
    await client.query(
      `INSERT INTO item_daily_stock (item_id, stock_date, portions_total, portions_left)
       VALUES ($1,$2,$3,$3) ON CONFLICT (item_id, stock_date) DO NOTHING`,
      [l.item_id, date, l.daily_portions]
    );
    const r = await client.query(
      `UPDATE item_daily_stock SET portions_left = portions_left - $3
       WHERE item_id = $1 AND stock_date = $2 AND portions_left >= $3 RETURNING portions_left`,
      [l.item_id, date, l.quantity]
    );
    if (!r.rowCount) {
      const cur = await client.query('SELECT portions_left FROM item_daily_stock WHERE item_id = $1 AND stock_date = $2', [l.item_id, date]);
      const left = cur.rows[0].portions_left;
      throw new HttpError(
        409,
        left > 0 ? `Sorry, only ${left} of "${l.name}" left for that day.` : `Sorry, "${l.name}" is sold out for that day.`,
        'out_of_stock'
      );
    }
    await client.query(
      "INSERT INTO stock_log (item_id, stock_date, change, reason, order_id) VALUES ($1,$2,$3,'order',$4)",
      [l.item_id, date, -l.quantity, orderId]
    );
  }
}

// Puts an order's portions back. Safe to call twice: it only returns what is still held.
async function releaseStock(client, orderId) {
  const r = await client.query(
    `SELECT item_id, stock_date, -SUM(change) AS qty FROM stock_log
     WHERE order_id = $1 GROUP BY item_id, stock_date HAVING SUM(change) < 0`,
    [orderId]
  );
  for (const row of r.rows) {
    await client.query(
      'UPDATE item_daily_stock SET portions_left = LEAST(portions_total, portions_left + $3) WHERE item_id = $1 AND stock_date = $2',
      [row.item_id, row.stock_date, row.qty]
    );
    await client.query(
      "INSERT INTO stock_log (item_id, stock_date, change, reason, order_id) VALUES ($1,$2,$3,'release',$4)",
      [row.item_id, row.stock_date, row.qty, orderId]
    );
  }
}

module.exports = { reserveStock, releaseStock };
