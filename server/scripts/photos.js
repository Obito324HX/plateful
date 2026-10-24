// Gives each demo menu item a real food photo (from Unsplash) when it has none yet.
// Safe to run any time: it never replaces a picture someone has already set.
// Run it by hand with:  npm run photos
const U = (id) => `https://images.unsplash.com/${id}?w=800&q=70&auto=format&fit=crop`;

const PHOTOS = {
  'Nshima with Beef Stew': U('photo-1608500218861-01091cdc501e'),
  'Nshima with Village Chicken': U('photo-1603496987351-f84a3ba5ec85'),
  'Nshima with Kapenta': U('photo-1578428153977-6b309954a1e2'),
  'Beef Stew with Rice': U('photo-1708782344490-9026aaa5eec7'),
  'Quarter Chicken and Chips': U('photo-1555939594-58d7cb561ad1'),
  'Half Chicken and Chips': U('photo-1712579733874-c3a79f0f9d12'),
  'Beef Burger and Chips': U('photo-1568901346375-23c9450c58cd'),
  'Chicken Burger and Chips': U('photo-1586190848861-99aa4a171e90'),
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

async function applyPhotos(run) {
  let n = 0;
  for (const [name, url] of Object.entries(PHOTOS)) {
    const r = await run('UPDATE menu_items SET image_url = $1 WHERE name = $2 AND (image_url IS NULL OR image_url = \'\')', [url, name]);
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
