import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import { registerCriticalRoutes } from './critical-routes.js';
import { lockSchedule } from './scheduling.js';
import cors from 'cors';
import helmet from 'helmet';
import { z } from 'zod';
import { pool, provisionTenant, schemaNameFor, withTenant } from './database.js';
import { hashPassword, requireAuth, signToken, verifyPassword } from './auth.js';

if (!process.env.DATABASE_URL || !process.env.JWT_SECRET) throw new Error('DATABASE_URL and JWT_SECRET are required');

const app = express();
app.use(helmet());
app.use(cors({ origin: process.env.CLIENT_ORIGIN?.split(',') ?? true }));
app.use(express.json({ limit: '100kb' }));

const credentials = z.object({ email: z.string().email().transform(value => value.toLowerCase()), password: z.string().min(8).max(128) });
const businessInput = z.object({ name: z.string().trim().min(2).max(100), businessType: z.string().trim().min(2).max(100) });
const appointmentInput = z.object({ customerName: z.string().trim().min(2).max(100), phone: z.string().trim().max(40).optional(), serviceId: z.string().uuid().optional(), serviceName: z.string().trim().min(1).max(100).optional(), resourceId: z.string().uuid().optional(), price: z.coerce.number().min(0).optional(), startsAt: z.string().datetime(), notes: z.string().max(2000).optional(), status: z.enum(['ממתין', 'מאושר', 'הושלם', 'בוטל', 'לא הגיע']).optional() });
const leadInput = z.object({ fullName: z.string().trim().min(2).max(100), phone: z.string().trim().min(4).max(40), serviceName: z.string().trim().max(100).optional(), message: z.string().trim().max(2000).optional() });
const resourceInput = z.object({ name: z.string().trim().min(2).max(100), resourceType: z.string().trim().min(2).max(60).default('איש צוות'), capacity: z.coerce.number().int().min(1).max(20).default(1) });
const serviceInput = z.object({ name: z.string().trim().min(2).max(100), price: z.coerce.number().min(0), durationMinutes: z.coerce.number().int().min(15).max(480), preparationMinutes: z.coerce.number().int().min(0).max(180).default(0), bufferMinutes: z.coerce.number().int().min(0).max(180).default(0), resourceIds: z.array(z.string().uuid()).default([]) });
const timeBlockInput = z.object({ resourceId: z.string().uuid().optional(), startsAt: z.string().datetime(), endsAt: z.string().datetime(), reason: z.string().trim().max(300).optional() }).refine(value => new Date(value.endsAt) > new Date(value.startsAt), { message: 'זמן הסיום חייב להיות אחרי זמן ההתחלה' });
const businessHoursInput = z.array(z.object({ dayOfWeek: z.coerce.number().int().min(0).max(6), opensAt: z.string().regex(/^\d{2}:\d{2}$/).optional(), closesAt: z.string().regex(/^\d{2}:\d{2}$/).optional(), isClosed: z.boolean() })).length(7).superRefine((rows, context) => {
  if (new Set(rows.map(row => row.dayOfWeek)).size !== 7) context.addIssue({ code: z.ZodIssueCode.custom, message: 'יש להגדיר כל יום בשבוע פעם אחת' });
  rows.filter(row => !row.isClosed && (!row.opensAt || !row.closesAt || row.opensAt >= row.closesAt)).forEach((_, index) => context.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: 'שעות הפעילות אינן תקינות' }));
});
const publicAppointmentInput = z.object({ customerName: z.string().trim().min(2).max(100), phone: z.string().trim().min(4).max(40), serviceId: z.string().uuid(), resourceId: z.string().uuid(), startsAt: z.string().datetime() });

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const platformAdminEmail = process.env.PLATFORM_ADMIN_EMAIL?.trim().toLowerCase();
const isPlatformAdminEmail = email => Boolean(platformAdminEmail && email.toLowerCase() === platformAdminEmail);
const assertFutureAppointment = startsAt => {
  if (new Date(startsAt).getTime() <= Date.now()) throw Object.assign(new Error('לא ניתן לקבוע תור לזמן שכבר עבר'), { statusCode: 400 });
};
async function ownedBusiness(userId, businessId) {
  const { rows } = await pool.query('select id, name, business_type, schema_name, public_id from public.businesses where id = $1 and owner_id = $2', [businessId, userId]);
  return rows[0];
}

app.get(['/health', '/api/health'], asyncRoute(async (_req, res) => { await pool.query('select 1'); res.json({ ok: true }); }));

app.post('/api/auth/register', asyncRoute(async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const passwordHash = await hashPassword(password);
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query('insert into public.app_users (email, password_hash, is_platform_admin) values ($1, $2, $3) returning id, email, is_platform_admin', [email, passwordHash, isPlatformAdminEmail(email)]);
    await client.query('commit');
    res.status(201).json({ token: signToken(rows[0]), user: rows[0] });
  } catch (error) {
    await client.query('rollback');
    if (error.code === '23505') return res.status(409).json({ error: 'כתובת האימייל כבר רשומה' });
    throw error;
  } finally { client.release(); }
}));

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const { rows } = await pool.query('select id, email, password_hash, is_platform_admin from public.app_users where email = $1', [email]);
  const user = rows[0];
  if (!user || !(await verifyPassword(password, user.password_hash))) return res.status(401).json({ error: 'אימייל או סיסמה שגויים' });
  const isPlatformAdmin = user.is_platform_admin || isPlatformAdminEmail(user.email);
  if (isPlatformAdmin && !user.is_platform_admin) await pool.query('update public.app_users set is_platform_admin = true where id = $1', [user.id]);
  const sessionUser = { ...user, is_platform_admin: isPlatformAdmin };
  res.json({ token: signToken(sessionUser), user: { id: user.id, email: user.email, isPlatformAdmin } });
}));

app.get('/api/admin/overview', requireAuth, asyncRoute(async (req, res) => {
  const { rows: admins } = await pool.query('select is_platform_admin from public.app_users where id = $1', [req.user.sub]);
  if (!admins[0]?.is_platform_admin) return res.status(403).json({ error: 'נדרשת הרשאת אדמין ראשי' });
  const { rows: businesses } = await pool.query('select id, name, business_type as "businessType", public_id as "publicId", created_at as "createdAt" from public.businesses order by created_at desc');
  const { rows: users } = await pool.query('select count(*)::int as count from public.app_users');
  res.json({ counts: { users: users[0].count, businesses: businesses.length }, businesses });
}));

app.get('/api/businesses', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query('select id, name, business_type as "businessType", public_id as "publicId", created_at as "createdAt" from public.businesses where owner_id = $1 order by created_at', [req.user.sub]);
  res.json(rows);
}));

app.post('/api/businesses/recover-goshen-workspace', requireAuth, asyncRoute(async (req, res) => {
  const { rows: admins } = await pool.query('select is_platform_admin from public.app_users where id = $1', [req.user.sub]);
  if (!admins[0]?.is_platform_admin) return res.status(403).json({ error: 'נדרשת הרשאת אדמין ראשי לשחזור עסק' });
  const { rows } = await pool.query("update public.businesses set owner_id = $1 where id = 'c65be2c0-af7d-4565-99ec-c8376adaf85a' and name = 'גושן בע\"מ' returning id, name, business_type as \"businessType\", public_id as \"publicId\"", [req.user.sub]);
  if (!rows[0]) return res.status(404).json({ error: 'העסק לא נמצא' });
  res.json(rows[0]);
}));

app.post('/api/businesses', requireAuth, asyncRoute(async (req, res) => {
  const input = businessInput.parse(req.body);
  const client = await pool.connect();
  try {
    await client.query('begin');
    const provisionalId = crypto.randomUUID();
    const schemaName = schemaNameFor(provisionalId);
    const { rows } = await client.query('insert into public.businesses (id, owner_id, name, business_type, schema_name) values ($1, $2, $3, $4, $5) returning id, name, business_type as "businessType", public_id as "publicId"', [provisionalId, req.user.sub, input.name, input.businessType, schemaName]);
    await provisionTenant(client, schemaName);
    await client.query('commit');
    res.status(201).json(rows[0]);
  } catch (error) { await client.query('rollback'); throw error; } finally { client.release(); }
}));

app.get('/api/businesses/:businessId/workspace', requireAuth, asyncRoute(async (req, res) => {
  const business = await ownedBusiness(req.user.sub, req.params.businessId);
  if (!business) return res.status(404).json({ error: 'העסק לא נמצא' });
  const data = await withTenant(business.schema_name, async client => {
    const [settings, services, resources, businessHours, timeBlocks, customers, appointments, leads, waitlist, packages] = await Promise.all([
      client.query('select brand_color as "brandColor", slot_length as "slotLength", treatments from business_settings where id = true'),
      client.query('select id, name, price, duration_minutes as "durationMinutes", preparation_minutes as "preparationMinutes", buffer_minutes as "bufferMinutes", is_active as "isActive" from services order by name'),
      client.query('select id, name, resource_type as "resourceType", capacity, is_active as "isActive" from resources order by name'),
      client.query('select day_of_week as "dayOfWeek", opens_at as "opensAt", closes_at as "closesAt", is_closed as "isClosed" from business_hours order by day_of_week'),
      client.query('select id, resource_id as "resourceId", starts_at as "startsAt", ends_at as "endsAt", reason from time_blocks order by starts_at'),
      client.query('select * from customers order by full_name'),
      client.query('select * from appointments order by starts_at desc'), client.query('select * from leads order by created_at desc'),
      client.query('select * from waitlist_entries order by created_at desc'), client.query('select * from packages order by created_at desc')
    ]);
    return { settings: settings.rows[0], services: services.rows, resources: resources.rows, businessHours: businessHours.rows, timeBlocks: timeBlocks.rows, customers: customers.rows, appointments: appointments.rows, leads: leads.rows, waitlist: waitlist.rows, packages: packages.rows };
  });
  res.json({ business: { id: business.id, name: business.name, businessType: business.business_type, publicId: business.public_id }, ...data });
}));

registerCriticalRoutes(app, { pool, withTenant, requireAuth, ownedBusiness });

app.get('/api/businesses/:businessId/resources', requireAuth, asyncRoute(async (req, res) => {
  const business = await ownedBusiness(req.user.sub, req.params.businessId);
  if (!business) return res.status(404).json({ error: 'העסק לא נמצא' });
  const rows = await withTenant(business.schema_name, client => client.query('select id, name, resource_type as "resourceType", capacity, is_active as "isActive" from resources order by name'));
  res.json(rows.rows);
}));

app.post('/api/businesses/:businessId/resources', requireAuth, asyncRoute(async (req, res) => {
  const business = await ownedBusiness(req.user.sub, req.params.businessId);
  if (!business) return res.status(404).json({ error: 'העסק לא נמצא' });
  const item = resourceInput.parse(req.body);
  const row = await withTenant(business.schema_name, async client => (await client.query('insert into resources (name, resource_type, capacity) values ($1,$2,$3) returning id, name, resource_type as "resourceType", capacity, is_active as "isActive"', [item.name, item.resourceType, item.capacity])).rows[0]);
  res.status(201).json(row);
}));

app.post('/api/businesses/:businessId/services', requireAuth, asyncRoute(async (req, res) => {
  const business = await ownedBusiness(req.user.sub, req.params.businessId);
  if (!business) return res.status(404).json({ error: 'העסק לא נמצא' });
  const item = serviceInput.parse(req.body);
  const row = await withTenant(business.schema_name, async client => {
    const created = (await client.query('insert into services (name, price, duration_minutes, preparation_minutes, buffer_minutes) values ($1,$2,$3,$4,$5) returning id, name, price, duration_minutes as "durationMinutes", preparation_minutes as "preparationMinutes", buffer_minutes as "bufferMinutes"', [item.name, item.price, item.durationMinutes, item.preparationMinutes, item.bufferMinutes])).rows[0];
    for (const resourceId of item.resourceIds) await client.query('insert into service_resources (service_id, resource_id) values ($1,$2)', [created.id, resourceId]);
    return created;
  });
  res.status(201).json(row);
}));

app.post('/api/businesses/:businessId/time-blocks', requireAuth, asyncRoute(async (req, res) => {
  const business = await ownedBusiness(req.user.sub, req.params.businessId);
  if (!business) return res.status(404).json({ error: 'העסק לא נמצא' });
  const item = timeBlockInput.parse(req.body);
  const row = await withTenant(business.schema_name, async client => {
    await lockSchedule(client);
    const conflict = await client.query("select 1 from appointments where status <> 'בוטל' and ($1::uuid is null or resource_id=$1) and starts_at < $3 and ends_at > $2 limit 1", [item.resourceId ?? null, item.startsAt, item.endsAt]);
    if (conflict.rows.length) throw Object.assign(new Error('החסימה חופפת לתור קיים'), { statusCode: 409 });
    return (await client.query('insert into time_blocks (resource_id, starts_at, ends_at, reason) values ($1,$2,$3,$4) returning *', [item.resourceId ?? null, item.startsAt, item.endsAt, item.reason ?? null])).rows[0];
  });
  res.status(201).json(row);
}));

app.put('/api/businesses/:businessId/hours', requireAuth, asyncRoute(async (req, res) => {
  const business = await ownedBusiness(req.user.sub, req.params.businessId);
  if (!business) return res.status(404).json({ error: 'העסק לא נמצא' });
  const hours = businessHoursInput.parse(req.body);
  await withTenant(business.schema_name, async client => {
    await lockSchedule(client);
    for (const row of hours) {
      await client.query('insert into business_hours (day_of_week, opens_at, closes_at, is_closed) values ($1,$2,$3,$4) on conflict (day_of_week) do update set opens_at = excluded.opens_at, closes_at = excluded.closes_at, is_closed = excluded.is_closed', [row.dayOfWeek, row.isClosed ? null : row.opensAt, row.isClosed ? null : row.closesAt, row.isClosed]);
    }
  });
  res.status(204).end();
}));

app.get('/api/public/businesses/:publicId', asyncRoute(async (req, res) => {
  // מאפשר גם לקישורים ישנים שנוצרו עם מזהה העסק הפנימי להמשיך לעבוד.
  const { rows } = await pool.query('select id, name, business_type, schema_name from public.businesses where public_id = $1 or id = $1', [req.params.publicId]);
  const business = rows[0];
  if (!business) return res.status(404).json({ error: 'העסק לא נמצא' });
  const { services, resources } = await withTenant(business.schema_name, async client => ({
    services: await client.query('select id, name, price, duration_minutes as "durationMinutes" from services where is_active = true order by name'),
    resources: await client.query('select id, name, resource_type as "resourceType" from resources where is_active = true order by name')
  }));
  res.json({ name: business.name, businessType: business.business_type, services: services.rows, resources: resources.rows });
}));

app.post('/api/public/businesses/:publicId/leads', asyncRoute(async (req, res) => {
  const item = leadInput.parse(req.body);
  const { rows } = await pool.query('select schema_name from public.businesses where public_id = $1 or id = $1', [req.params.publicId]);
  if (!rows[0]) return res.status(404).json({ error: 'העסק לא נמצא' });
  const lead = await withTenant(rows[0].schema_name, async client => (await client.query('insert into leads (full_name, phone, service_name, message) values ($1,$2,$3,$4) returning id, created_at as "createdAt"', [item.fullName, item.phone, item.serviceName ?? null, item.message ?? null])).rows[0]);
  res.status(201).json(lead);
}));

app.use((error, _req, res, _next) => {
  if (process.env.NODE_ENV !== 'test') console.error(error.message);
  if (error instanceof RangeError || error.code === '22P02') return res.status(400).json({ error: 'תאריך או מזהה לא תקינים' });
  if (error.code === '23505') return res.status(409).json({ error: 'הרשומה כבר קיימת' });
  if (error instanceof z.ZodError) return res.status(400).json({ error: 'פרטים לא תקינים', details: error.flatten() });
  if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
  if (error.code === '23P01') return res.status(409).json({ error: 'הזמן שנבחר כבר נתפס' });
  res.status(500).json({ error: 'אירעה שגיאה בשרת' });
});

if (!process.env.VERCEL) {
  app.listen(process.env.PORT ?? 3000, () => console.log(`BeautyFlow API listening on port ${process.env.PORT ?? 3000}`));
}

export default app;

