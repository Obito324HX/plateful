// Fills an empty database with a demo restaurant, menu, zones, refund rules and one account per role.
// Safe to run twice: it does nothing if a restaurant already exists.
const bcrypt = require('bcryptjs');
require('../src/config');
const { pool, tx } = require('../src/db');
const { PHOTOS } = require('./photos');

const PASSWORD = process.env.SEED_PASSWORD || 'Plateful#2026';

// [name, description, price (K), daily portions (null = not tracked), prep minutes, [[option, extra price], ...]]
const MENU = [
  ['Mains', [
    ['Nshima with Beef Stew', 'Soft nshima with slow-cooked beef stew and rape greens', 55, 30, 15, []],
    ['Nshima with Village Chicken', 'Traditional village chicken stew served with nshima and vegetables', 70, 20, 20, []],
    ['Nshima with Kapenta', 'Crispy kapenta in tomato and onion relish with nshima', 45, 25, 15, []],
    ['Beef Stew with Rice', 'Tender beef stew over steamed rice with a side salad', 60, 25, 15, []],
  ]],
  ['Chicken and Burgers', [
    ['Quarter Chicken and Chips', 'Flame-grilled quarter chicken with golden chips', 65, 40, 15, [['Peri-peri sauce', 0]]],
    ['Half Chicken and Chips', 'Half a grilled chicken with chips and coleslaw', 110, 25, 20, [['Peri-peri sauce', 0]]],
    ['Beef Burger and Chips', 'Beef patty, lettuce, tomato and house sauce, with chips', 75, 30, 15, [['Extra cheese', 8], ['Extra patty', 20]]],
    ['Chicken Burger and Chips', 'Crispy chicken fillet, lettuce and mayo, with chips', 70, 30, 15, [['Extra cheese', 8]]],
  ]],
  ['Pizza', [
    ['Margherita Pizza', 'Tomato, mozzarella and fresh basil', 85, 15, 20, [['Extra cheese', 15]]],
    ['Chicken and Mushroom Pizza', 'Grilled chicken, mushrooms and mozzarella', 115, 15, 20, [['Extra cheese', 15]]],
    ['Meat Feast Pizza', 'Beef, sausage, bacon and onions', 130, 12, 22, [['Extra cheese', 15]]],
  ]],
  ['Sides', [
    ['Chips', 'Large portion of golden chips', 25, null, 8, []],
    ['Coleslaw', 'Creamy homemade coleslaw', 15, null, 3, []],
    ['Chicken Wings (6)', 'Crispy wings with dipping sauce', 55, 30, 12, []],
  ]],
  ['Drinks', [
    ['Coca-Cola 300ml', 'Chilled bottle', 12, null, 1, []],
    ['Fanta Orange 300ml', 'Chilled bottle', 12, null, 1, []],
    ['Bottled Water 500ml', 'Still water', 8, null, 1, []],
    ['Fresh Orange Juice', 'Squeezed to order', 25, 40, 5, []],
  ]],
  ['Desserts', [
    ['Ice Cream Cup', 'Vanilla, chocolate or strawberry', 25, null, 3, []],
    ['Chocolate Cake Slice', 'Rich chocolate cake', 35, 10, 3, []],
  ]],
];

const ZONES = [
  ['Central Lusaka', 'Town centre, Rhodes Park, Longacres', 'own_rider', 20],
  ['Near suburbs', 'Kabulonga, Woodlands, Olympia, Northmead, Roma', 'own_rider', 30],
  ['Far suburbs', 'Chelstone, Kabwata, Chilenje, Matero, Kalingalinga', 'own_rider', 45],
  ['Outside our area (courier)', 'Delivered by courier (for example Yango). Flat fee, paid in advance.', 'courier', 80],
];

const REFUND_RULES = [
  ['placed', 'Paid, not yet accepted by the kitchen', 100],
  ['accepted', 'Accepted by the kitchen', 75],
  ['preparing', 'Being prepared', 50],
  ['ready', 'Ready for pickup or delivery', 0],
  ['out_for_delivery', 'Out for delivery', 0],
  ['failed_delivery', 'Customer unreachable or refuses the order', 0],
  ['restaurant_cancelled', 'Restaurant cancels, or an item runs out', 100],
];

const ACCOUNTS = [
  ['Demo Admin', 'admin@plateful.test', 'admin'],
  ['Demo Kitchen', 'kitchen@plateful.test', 'kitchen'],
  ['Demo Rider', 'rider@plateful.test', 'rider'],
  ['Demo Customer', 'customer@plateful.test', 'customer'],
];

async function main() {
  const exists = await pool.query('SELECT 1 FROM restaurants LIMIT 1');
  if (exists.rowCount) {
    console.log('The database already has a restaurant. Seed skipped.');
    return;
  }
  if (process.env.NODE_ENV === 'production' && !process.env.SEED_PASSWORD) {
    console.error('Set SEED_PASSWORD before the first start in production: it becomes the password of the demo accounts.');
    process.exit(1);
  }
  const hash = await bcrypt.hash(PASSWORD, 12);

  await tx(async (c) => {
    const r = await c.query(
      `INSERT INTO restaurants (name, tagline, phone, email, address)
       VALUES ('Plateful Kitchen', 'Fresh food, delivered to your door', '+260 97 000 0000', 'hello@plateful.test', 'Lusaka, Zambia')
       RETURNING id`
    );
    const rid = r.rows[0].id;

    for (const [name, label, pct] of REFUND_RULES.map((x) => [x[0], x[1], x[2]])) {
      await c.query('INSERT INTO refund_rules (restaurant_id, stage, label, refund_percent) VALUES ($1,$2,$3,$4)', [rid, name, label, pct]);
    }
    let order = 0;
    for (const [name, desc, type, fee] of ZONES) {
      await c.query(
        'INSERT INTO delivery_zones (restaurant_id, name, description, delivery_type, fee, sort_order) VALUES ($1,$2,$3,$4,$5,$6)',
        [rid, name, desc, type, fee, order++]
      );
    }
    let catOrder = 0;
    for (const [catName, items] of MENU) {
      const cat = await c.query(
        'INSERT INTO categories (restaurant_id, name, sort_order) VALUES ($1,$2,$3) RETURNING id',
        [rid, catName, catOrder++]
      );
      let itemOrder = 0;
      for (const [name, desc, price, portions, prep, options] of items) {
        const it = await c.query(
          `INSERT INTO menu_items (restaurant_id, category_id, name, description, price, daily_portions, prep_minutes, sort_order, image_url)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [rid, cat.rows[0].id, name, desc, price, portions, prep, itemOrder++, PHOTOS[name] || null]
        );
        for (const [optName, extra] of options) {
          await c.query('INSERT INTO item_options (item_id, name, extra_price) VALUES ($1,$2,$3)', [it.rows[0].id, optName, extra]);
        }
      }
    }
    for (const [fullName, email, role] of ACCOUNTS) {
      await c.query(
        'INSERT INTO users (restaurant_id, full_name, email, password_hash, role) VALUES ($1,$2,$3,$4,$5)',
        [rid, fullName, email, hash, role]
      );
    }
  });

  console.log('Seeded demo data.');
  console.log('Demo logins (password for all: ' + PASSWORD + '):');
  for (const [, email, role] of ACCOUNTS) console.log('  ' + role.padEnd(9) + email);
}

main()
  .catch((e) => { console.error('Seed failed:', e.code || '', e.message || e); process.exitCode = 1; })
  .finally(() => pool.end());
