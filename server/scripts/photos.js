// Gives each demo menu item a real food photo (from Unsplash) when it has none yet.
// Safe to run any time: it keeps any picture an admin has set by hand.
// Run it by hand with:  npm run photos
const U = (id) => `https://images.unsplash.com/${id}?w=800&q=70&auto=format&fit=crop`;

const PHOTOS = {
  'Nshima with Beef Stew': U('photo-1608500218861-01091cdc501e'),
  'Nshima with Village Chicken': U('photo-1603496987351-f84a3ba5ec85'),
  'Nshima with Kapenta': '/img/nshima-kapenta.jpg',
  'Beef Stew with Rice': '/img/beef-stew-rice.jpg',
  'Quarter Chicken and Chips': U('photo-1578874557108-9fc2cfb1121e'),
  'Half Chicken and Chips': U('photo-1712579733874-c3a79f0f9d12'),
  'Beef Burger and Chips': U('photo-1551782450-a2132b4ba21d'),
  'Chicken Burger and Chips': U('photo-1716235598066-27877bd4215d'),
  'Margherita Pizza': U('photo-1513104890138-7c749659a591'),
  'Chicken and Mushroom Pizza': U('photo-1604382354936-07c5d9983bd3'),
  'Meat Feast Pizza': U('photo-1628840042765-356cda07504e'),
  'Chips': U('photo-1605262157780-8910063b2bf9'),
  'Coleslaw': U('photo-1537784969314-05a37106f68e'),
  'Chicken Wings (6)': U('photo-1567620832903-9fc6debc209f'),
  'Coca-Cola 300ml': U('photo-1624552184280-9e9631bbeee9'),
  'Fanta Orange 300ml': U('photo-1624517452488-04869289c4ca'),
  'Bottled Water 500ml': U('photo-1616118132534-381148898bb4'),
  'Fresh Orange Juice': U('photo-1600271886742-f049cd451bba'),
  'Ice Cream Cup': U('photo-1534706936160-d5ee67737249'),
  'Chocolate Cake Slice': U('photo-1588195538326-c5b1e9f80a1b'),
};

// Earlier photos that were swapped out. Rows still holding one of these get the new photo.
const REPLACED = {
  'Nshima with Kapenta': U('photo-1578428153977-6b309954a1e2'),
  'Quarter Chicken and Chips': U('photo-1555939594-58d7cb561ad1'),
  'Beef Burger and Chips': U('photo-1568901346375-23c9450c58cd'),
  'Chicken Burger and Chips': U('photo-1586190848861-99aa4a171e90'),
};

async function applyPhotos(run) {
  let n = 0;
  for (const [name, url] of Object.entries(PHOTOS)) {
    const own = url.startsWith('/img/'); // a photo that ships with the site replaces an older Unsplash link
    const r = await run(
      "UPDATE menu_items SET image_url = $1 WHERE name = $2 AND (image_url IS NULL OR image_url = '' OR image_url = $3 OR (image_url LIKE 'https://images.unsplash.com/%' AND $4::boolean))",
      [url, name, REPLACED[name] || null, own]
    );
    n += r.rowCount;
  }
  return n;
}

module.exports = { PHOTOS, applyPhotos };

if (require.main === module) {
  require('../src/config');
  const { pool } = require('../src/db');
  applyPhotos((t, p) => pool.query(t, p))
    .then((n) => console.log(n ? `Added photos to ${n} menu item(s).` : 'No menu items needed a photo.'))
    .catch((e) => { console.error(e.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
