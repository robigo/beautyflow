import { localDate, toUtc, validateDate } from '../../shared/time-zone.mjs';

export const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
// Covers booking, moves, business-hours changes and manual blocks. The database
// exclusion constraint remains the final guarantee for every tenant table.
export const lockSchedule = client => client.query('select pg_advisory_xact_lock(hashtext(current_schema()))');

async function context(client, serviceId, resourceId, date) {
  validateDate(date);
  const service = (await client.query('select * from services where id = $1 and is_active = true', [serviceId])).rows[0];
  if (!resourceId) {
    const resources = (await client.query('select id from resources where is_active = true order by created_at')).rows;
    if (resources.length === 1) resourceId = resources[0].id;
  }
  const resource = resourceId && (await client.query('select * from resources where id = $1 and is_active = true', [resourceId])).rows[0];
  if (!service || !resource) throw fail('יש לבחור שירות ומשאב פעילים');
  const mapping = await client.query('select resource_id from service_resources where service_id = $1', [service.id]);
  if (mapping.rows.length && !mapping.rows.some(row => row.resource_id === resource.id)) throw fail('המשאב אינו מבצע שירות זה');
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  const hours = (await client.query('select * from business_hours where day_of_week = $1', [day])).rows[0];
  const step = (await client.query('select slot_length from business_settings where id = true')).rows[0]?.slot_length ?? 30;
  if (!hours || hours.is_closed) throw fail('העסק סגור ביום שנבחר');
  const open = Date.parse(toUtc(date, hours.opens_at)), close = Date.parse(toUtc(date, hours.closes_at));
  const duration = (service.duration_minutes + service.preparation_minutes + service.buffer_minutes) * 60000;
  return { service, resource, step, open, close, duration };
}

export async function availableSlots(client, { serviceId, resourceId, date }, now = Date.now()) {
  let c;
  try { c = await context(client, serviceId, resourceId, date); }
  catch (error) { if (error.statusCode === 400) return { slots: [] }; throw error; }
  const start = new Date(c.open).toISOString(), end = new Date(c.close).toISOString();
  const appointments = (await client.query("select starts_at, ends_at from appointments where resource_id = $1 and status <> 'בוטל' and starts_at < $3 and ends_at > $2", [c.resource.id, start, end])).rows;
  const blocks = (await client.query('select starts_at, ends_at from time_blocks where (resource_id = $1 or resource_id is null) and starts_at < $3 and ends_at > $2', [c.resource.id, start, end])).rows;
  const busy = [...appointments, ...blocks], slots = [];
  for (let cursor = c.open; cursor + c.duration <= c.close; cursor += c.step * 60000) {
    if (cursor > now && !busy.some(row => Date.parse(row.starts_at) < cursor + c.duration && Date.parse(row.ends_at) > cursor)) slots.push(new Date(cursor).toISOString());
  }
  return { slots };
}

export async function prepareSlot(client, item, excludeId = null, now = Date.now()) {
  const start = Date.parse(item.startsAt);
  if (!Number.isFinite(start) || start <= now) throw fail('לא ניתן לקבוע תור לזמן שכבר עבר');
  const c = await context(client, item.serviceId, item.resourceId, localDate(start));
  const end = start + c.duration;
  if (start < c.open || end > c.close || (start - c.open) % (c.step * 60000) !== 0) throw fail('התור אינו בתוך שעות הפעילות או בחלון הזמנה תקין');
  const startIso = new Date(start).toISOString(), endIso = new Date(end).toISOString();
  const block = await client.query('select 1 from time_blocks where (resource_id = $1 or resource_id is null) and starts_at < $3 and ends_at > $2 limit 1', [c.resource.id, startIso, endIso]);
  const overlap = await client.query("select 1 from appointments where resource_id = $1 and status <> 'בוטל' and starts_at < $3 and ends_at > $2 and ($4::uuid is null or id <> $4) limit 1", [c.resource.id, startIso, endIso, excludeId]);
  if (block.rows.length || overlap.rows.length) throw fail('הזמן שנבחר כבר אינו זמין', 409);
  return { ...c, startsAt: startIso, endsAt: endIso };
}
