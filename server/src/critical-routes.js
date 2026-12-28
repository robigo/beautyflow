import { z } from 'zod';
import { availableSlots, fail, lockSchedule, prepareSlot } from './scheduling.js';

const status = z.enum(['ממתין', 'מאושר', 'הושלם', 'בוטל', 'לא הגיע']);
const customerFields = z.object({ fullName: z.string().trim().min(2).max(100), phone: z.string().trim().min(4).max(40), notes: z.string().max(2000).nullable().optional() }).strict();
const booking = z.object({ customerId: z.string().uuid().optional(), customerName: z.string().trim().min(2).max(100).optional(), phone: z.string().trim().max(40).optional(), serviceId: z.string().uuid(), resourceId: z.string().uuid().optional(), startsAt: z.string().datetime(), price: z.coerce.number().min(0).optional(), notes: z.string().max(2000).nullable().optional(), status: status.optional(), serviceName: z.string().max(100).optional() }).strict();
const patch = booking.partial().refine(item => Object.keys(item).length > 0, 'אין שינוי לשמירה');
const publicBooking = booking.pick({ customerName: true, phone: true, serviceId: true, resourceId: true, startsAt: true }).extend({ customerName: z.string().trim().min(2).max(100), phone: z.string().trim().min(4).max(40), resourceId: z.string().uuid() }).strict();
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

async function customerFor(client, item) {
  if (item.customerId) {
    const row = (await client.query('select * from customers where id = $1 for update', [item.customerId])).rows[0];
    if (!row) throw fail('הלקוח לא נמצא', 404);
    return row;
  }
  if (!item.customerName) throw fail('יש להזין שם לקוח');
  if (!item.phone) return { id: null, full_name: item.customerName, phone: null };
  return (await client.query('insert into customers (full_name, phone) values ($1,$2) on conflict (full_name, phone) do update set full_name = customers.full_name returning *', [item.customerName, item.phone])).rows[0];
}

async function create(client, item, isPublic = false) {
  await lockSchedule(client);
  const slot = await prepareSlot(client, item);
  const customer = await customerFor(client, item);
  return (await client.query('insert into appointments (customer_id, customer_name, phone, service_id, service_name, resource_id, price, starts_at, ends_at, notes, status) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *', [customer.id, customer.full_name, customer.phone, slot.service.id, slot.service.name, slot.resource.id, isPublic ? slot.service.price : item.price ?? slot.service.price, slot.startsAt, slot.endsAt, item.notes ?? null, isPublic ? 'ממתין' : item.status ?? 'מאושר'])).rows[0];
}

export function registerCriticalRoutes(app, { pool, withTenant, requireAuth, ownedBusiness }) {
  const owned = async req => {
    const business = await ownedBusiness(req.user.sub, req.params.businessId);
    if (!business) throw fail('העסק לא נמצא', 404);
    return business;
  };
  app.get('/api/businesses/:businessId/customers', requireAuth, wrap(async (req, res) => {
    const b = await owned(req);
    res.json(await withTenant(b.schema_name, async client => (await client.query('select * from customers order by full_name, id')).rows));
  }));
  app.post('/api/businesses/:businessId/customers', requireAuth, wrap(async (req, res) => {
    const b = await owned(req), input = customerFields.parse(req.body);
    const row = await withTenant(b.schema_name, async client => (await client.query('insert into customers (full_name,phone,notes) values ($1,$2,$3) returning *', [input.fullName, input.phone, input.notes ?? null])).rows[0]);
    res.status(201).json(row);
  }));
  app.get('/api/businesses/:businessId/customers/:customerId', requireAuth, wrap(async (req, res) => {
    const b = await owned(req);
    res.json(await withTenant(b.schema_name, async client => {
      const customer = (await client.query('select * from customers where id = $1', [req.params.customerId])).rows[0];
      if (!customer) throw fail('הלקוח לא נמצא', 404);
      const appointments = (await client.query('select * from appointments where customer_id = $1 order by starts_at desc', [customer.id])).rows;
      return { customer, appointments };
    }));
  }));
  app.patch('/api/businesses/:businessId/customers/:customerId', requireAuth, wrap(async (req, res) => {
    const b = await owned(req), input = customerFields.partial().refine(x => Object.keys(x).length > 0).parse(req.body);
    const row = await withTenant(b.schema_name, async client => {
      await lockSchedule(client);
      const current = (await client.query('select * from customers where id = $1 for update', [req.params.customerId])).rows[0];
      if (!current) throw fail('הלקוח לא נמצא', 404);
      const name = input.fullName ?? current.full_name, phone = input.phone ?? current.phone;
      const result = (await client.query('update customers set full_name=$1,phone=$2,notes=$3 where id=$4 returning *', [name, phone, input.notes === undefined ? current.notes : input.notes, current.id])).rows[0];
      // Profiles and linked appointment labels follow the stable customer ID.
      // Customers who happen to share a phone number are never edited together.
      await client.query('update appointments set customer_name=$1,phone=$2 where customer_id=$3', [name, phone, current.id]);
      return result;
    });
    res.json(row);
  }));
  app.post('/api/businesses/:businessId/appointments', requireAuth, wrap(async (req, res) => {
    const b = await owned(req), item = booking.parse(req.body);
    res.status(201).json(await withTenant(b.schema_name, client => create(client, item)));
  }));
  app.patch('/api/businesses/:businessId/appointments/:appointmentId', requireAuth, wrap(async (req, res) => {
    const b = await owned(req), item = patch.parse(req.body);
    const row = await withTenant(b.schema_name, async client => {
      await lockSchedule(client);
      const current = (await client.query('select * from appointments where id = $1 for update', [req.params.appointmentId])).rows[0];
      if (!current) throw fail('התור לא נמצא', 404);
      const next = { customerId: current.customer_id || undefined, customerName: current.customer_name, phone: current.phone || '', serviceId: current.service_id, resourceId: current.resource_id, startsAt: new Date(current.starts_at).toISOString(), price: current.price, notes: current.notes, status: current.status, ...item };
      const scheduleChanged = ['startsAt', 'serviceId', 'resourceId'].some(key => key in item) || (current.status === 'בוטל' && next.status !== 'בוטל');
      let slot = null;
      if (scheduleChanged && next.status !== 'בוטל') slot = await prepareSlot(client, next, current.id);
      if (scheduleChanged && next.status === 'בוטל') throw fail('יש להחזיר תור מבוטל לפעילות לפני שינוי המועד');
      let customer = { id: current.customer_id, full_name: current.customer_name, phone: current.phone };
      if (['customerId', 'customerName', 'phone'].some(key => key in item)) {
        if (!('customerId' in item) && ('customerName' in item || 'phone' in item)) delete next.customerId;
        customer = await customerFor(client, next);
      }
      return (await client.query('update appointments set customer_id=$1,customer_name=$2,phone=$3,service_id=$4,service_name=$5,resource_id=$6,price=$7,starts_at=$8,ends_at=$9,notes=$10,status=$11 where id=$12 returning *', [customer.id, customer.full_name, customer.phone, slot?.service.id ?? current.service_id, slot?.service.name ?? current.service_name, slot?.resource.id ?? current.resource_id, item.price ?? current.price, slot?.startsAt ?? current.starts_at, slot?.endsAt ?? current.ends_at, next.notes, next.status, current.id])).rows[0];
    });
    res.json(row);
  }));
  app.get('/api/public/businesses/:publicId/availability', wrap(async (req, res) => {
    const query = z.object({ serviceId: z.string().uuid(), resourceId: z.string().uuid(), date: z.string() }).parse(req.query);
    const business = (await pool.query('select schema_name from public.businesses where public_id=$1 or id=$1', [req.params.publicId])).rows[0];
    if (!business) throw fail('העסק לא נמצא', 404);
    res.json(await withTenant(business.schema_name, client => availableSlots(client, query)));
  }));
  app.post('/api/public/businesses/:publicId/appointments', wrap(async (req, res) => {
    const item = publicBooking.parse(req.body);
    const business = (await pool.query('select schema_name from public.businesses where public_id=$1 or id=$1', [req.params.publicId])).rows[0];
    if (!business) throw fail('העסק לא נמצא', 404);
    const row = await withTenant(business.schema_name, client => create(client, item, true));
    res.status(201).json({ id: row.id, startsAt: row.starts_at, status: row.status });
  }));
}
