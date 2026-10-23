// Small helpers shared by the pages.
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const money = (n) => 'K' + (Number.isInteger(Number(n)) ? Number(n).toLocaleString('en-US') : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export const pad = (n) => String(n).padStart(2, '0');
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;

const TZ = 'Africa/Lusaka'; // UTC+2, no daylight saving
const fmt = (opts, locale = 'en-GB') => new Intl.DateTimeFormat(locale, { timeZone: TZ, ...opts });

export const todayLusaka = () => fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA').format(new Date());
export const fmtTime = (iso) => fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
export const fmtDayOf = (iso) => fmt({ weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(iso)).replace(',', '');
export const fmtDate = (date) => fmtDayOf(date + 'T12:00:00+02:00'); // 'YYYY-MM-DD' to 'Fri 23 Oct'
export const fmtDateTime = (iso) => `${fmtDayOf(iso)}, ${fmtTime(iso)}`;
export const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
export const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':'); return Number(h) * 60 + Number(m); };
export const hhmm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

// Browser storage can be blocked or empty, so every use is wrapped.
export const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
  },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ } },
  remove(key) { try { localStorage.removeItem(key); } catch (e) { /* ignore */ } },
};

export const uuid = () =>
  (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
