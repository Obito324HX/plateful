// The live delivery map. Used by the customer's order page and the admin screen.
// Leaflet is loaded only when a map is needed, from this site's own /vendor folder. Map pictures come from OpenStreetMap.
import { api } from './api.js';
import { esc } from './util.js';

const LUSAKA = [-15.4167, 28.2833];
let leafletReady = null;

function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (!leafletReady) {
    leafletReady = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet'; css.href = '/vendor/leaflet/leaflet.css';
      document.head.appendChild(css);
      const js = document.createElement('script');
      js.src = '/vendor/leaflet/leaflet.js';
      js.onload = () => resolve(window.L);
      js.onerror = () => { leafletReady = null; reject(new Error('The map could not load.')); };
      document.head.appendChild(js);
    });
  }
  return leafletReady;
}

// Draws the map inside `box` and keeps it up to date every 5 seconds until the box leaves the page
// or the delivery is no longer on the way.
export async function startTracking(box, orderId) {
  box.innerHTML = `<p class="hint" data-tm="line" style="margin:0 0 8px">Looking for the rider…</p>
    <div data-tm="map" style="height:260px;border-radius:14px;overflow:hidden;isolation:isolate;background:#e8e8e8"></div>
    <p class="hint" data-tm="note" style="margin:8px 0 0"></p>`;
  let L;
  try { L = await loadLeaflet(); } catch (e) { box.textContent = 'The map could not load. Check your internet and refresh the page.'; return; }
  const q = (k) => box.querySelector(`[data-tm="${k}"]`);
  const mapEl = q('map');
  if (!mapEl) return;
  const map = L.map(mapEl).setView(LUSAKA, 12);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  }).addTo(map);
  const icon = L.divIcon({
    className: '',
    html: '<div style="width:34px;height:34px;border-radius:50%;background:#f23b2a;border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:18px">🛵</div>',
    iconSize: [34, 34], iconAnchor: [17, 17],
  });
  setTimeout(() => { try { map.invalidateSize(); } catch (e) { /* map already gone */ } }, 250);

  let marker = null, timer = null, first = true;
  const stop = () => { clearTimeout(timer); timer = null; };
  const gone = () => { stop(); try { map.remove(); } catch (e) { /* already removed */ } };

  async function tick() {
    if (!box.isConnected) return gone();
    const line = q('line'), note = q('note');
    if (!line || !note) return gone();
    try {
      const t = await api.get(`/orders/${orderId}/tracking`);
      if (!box.isConnected) return gone();
      if (t.courier) { line.textContent = 'Your order is with a courier. Live location is not available for courier deliveries.'; return stop(); }
      if (!t.live) { line.textContent = 'This delivery is no longer on the way.'; note.textContent = ''; return stop(); }
      const who = t.rider ? esc(t.rider.name) : 'Your rider';
      const call = t.rider && t.rider.phone ? ` · <a href="tel:${esc(t.rider.phone)}">Call</a>` : '';
      if (t.location) {
        const ll = [t.location.lat, t.location.lng];
        if (!marker) marker = L.marker(ll, { icon }).addTo(map); else marker.setLatLng(ll);
        if (first) { map.setView(ll, 15); first = false; }
        else if (!map.getBounds().pad(-0.2).contains(ll)) map.panTo(ll);
        const age = t.location.ageSeconds;
        line.innerHTML = `<b>${who}</b> is on the way${call}`;
        note.textContent = age > 90 ? `Last seen ${Math.round(age / 60)} min ago. The rider may have lost signal.` : age < 10 ? 'Updated just now.' : `Updated ${age} seconds ago.`;
      } else {
        line.innerHTML = `<b>${who}</b> is on the way${call}`;
        note.textContent = "Waiting for the rider's phone to share its location…";
      }
    } catch (e) {
      const n = q('note'); if (n) n.textContent = 'Could not refresh. Trying again…';
    }
    if (box.isConnected) timer = setTimeout(tick, 5000); else gone();
  }
  tick();
}
