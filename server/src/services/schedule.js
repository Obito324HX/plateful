const { HttpError } = require('../errors');
const { lusakaParts, lusakaToday, toMinutes, daysBetween } = require('../time');

const LEAD_MINUTES = 30; // a scheduled order must be at least this far in the future
const MAX_DAYS_AHEAD = 7;

const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');

// Checks that a requested time is a real slot: in the future, within a week, inside opening hours,
// and on the slot grid (for example every 30 minutes from opening time).
function checkSlot(r, iso, now = new Date()) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) throw new HttpError(400, 'That time slot is not valid.', 'bad_slot');
  if (t.getTime() - now.getTime() < LEAD_MINUTES * 60000) {
    throw new HttpError(400, `Choose a time at least ${LEAD_MINUTES} minutes from now.`, 'slot_too_soon');
  }
  const { date, minutes } = lusakaParts(t);
  if (daysBetween(lusakaToday(now), date) > MAX_DAYS_AHEAD) {
    throw new HttpError(400, `You can only schedule up to ${MAX_DAYS_AHEAD} days ahead.`, 'slot_too_far');
  }
  const open = toMinutes(r.opening_time);
  const close = toMinutes(r.closing_time);
  if (open >= close) throw new HttpError(400, 'Scheduling is not available right now.', 'slot_unavailable');
  const onGrid =
    t.getUTCSeconds() === 0 && t.getUTCMilliseconds() === 0 &&
    minutes >= open && minutes + r.slot_minutes <= close && (minutes - open) % r.slot_minutes === 0;
  if (!onGrid) {
    throw new HttpError(400, `Choose one of the available time slots (every ${r.slot_minutes} minutes between ${hhmm(open)} and ${hhmm(close)}).`, 'bad_slot');
  }
  return { time: t, date };
}

module.exports = { LEAD_MINUTES, MAX_DAYS_AHEAD, hhmm, checkSlot };
