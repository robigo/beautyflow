export const BUSINESS_TIME_ZONE = 'Asia/Jerusalem';
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
function parts(instant) {
  return Object.fromEntries(formatter.formatToParts(new Date(instant)).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
}
export function localDate(instant) {
  const p = parts(instant); return `${p.year}-${p.month}-${p.day}`;
}
export function localTime(instant) {
  const p = parts(instant); return `${p.hour}:${p.minute}`;
}
export function validateDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new RangeError('תאריך לא תקין');
  const check = new Date(`${date}T12:00:00Z`);
  if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 10) !== date) throw new RangeError('תאריך לא תקין');
  return date;
}
// Resolve the wall clock using the IANA zone's offsets around that date, never
// the browser's own timezone. Reject DST gaps and repeated hours explicitly.
export function toUtc(date, time) {
  validateDate(date);
  if (!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time)) throw new RangeError('שעה לא תקינה');
  const wall = `${date}T${time.length === 5 ? time + ':00' : time}`;
  const wallMs = Date.parse(wall + 'Z'), offsets = new Set();
  for (let hours = -36; hours <= 36; hours += 6) {
    const sample = wallMs + hours * 3600000, p = parts(sample);
    offsets.add(Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - sample);
  }
  const matches = [...offsets].map(offset => wallMs - offset).filter(candidate => {
    const p = parts(candidate);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}` === wall;
  });
  if (matches.length !== 1) throw new RangeError('השעה אינה קיימת או כפולה ביום מעבר שעון; יש לבחור שעה אחרת');
  return new Date(matches[0]).toISOString();
}
