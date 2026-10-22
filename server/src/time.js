// All restaurant times are Lusaka time (UTC+2, no daylight saving).
const TZ = 'Africa/Lusaka';

function lusakaParts(date = new Date()) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

const lusakaToday = (now = new Date()) => lusakaParts(now).date;

function toMinutes(t) {
  const [h, m] = String(t).split(':');
  return Number(h) * 60 + Number(m);
}

function isOpenNow(open, close, now = new Date()) {
  const { minutes } = lusakaParts(now);
  const o = toMinutes(open);
  const c = toMinutes(close);
  return o <= c ? minutes >= o && minutes < c : minutes >= o || minutes < c; // handles past-midnight hours
}

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(dateStr, n) {
  return new Date(Date.parse(dateStr + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

module.exports = { toMinutes, TZ, lusakaParts, lusakaToday, isOpenNow, isValidDate, addDays, daysBetween };
