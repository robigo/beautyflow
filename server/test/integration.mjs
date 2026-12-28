import EmbeddedPostgres from 'embedded-postgres';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { toUtc } from '../../shared/time-zone.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const artifacts = path.join(root, 'server/test-artifacts'); await mkdir(artifacts, { recursive: true });
const dir = await mkdtemp(path.join(artifacts, 'integration-'));
assert.ok(dir.startsWith(artifacts + path.sep));
const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const logs = [], results = [];
const database = new EmbeddedPostgres({ databaseDir: path.join(dir, 'db'), user: 'fixture', password: 'local-fixture-only', port, persistent: true, createPostgresUser: false, autoRehydrateSymlinks: true, initdbFlags: ['--encoding=UTF8', '--no-locale'], postgresFlags: ['-h', '127.0.0.1'], onLog: line => logs.push(String(line)), onError: line => logs.push(String(line)) });
let pool, http, browser, base, browserPage, postgresStopped = false;
const step = async (name, fn) => { await fn(); results.push({ name, status: 'passed' }); console.log('PASS ' + name); };
async function call(method, route, body, token, expected = 200) {
  const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(result)}`); return result;
}
const futureMonday = month => { const d = new Date(Date.UTC(new Date().getUTCFullYear() + 2, month, 1)); while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
const date = futureMonday(0), at = time => toUtc(date, time);
let a, b, ra, rb, r2, sa, sb, prep, ca, cb, appointment, moved;
let withTenant, provisionTenant;
try {
  await database.initialise(); await database.start();
  process.env.DATABASE_URL = `postgresql://fixture:local-fixture-only@127.0.0.1:${port}/postgres`;
  process.env.JWT_SECRET = 'local-dummy-jwt-key-for-disposable-tests-only';
  process.env.NODE_ENV = 'test'; process.env.VERCEL = '1'; delete process.env.PLATFORM_ADMIN_EMAIL;
  assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
  ({ pool, withTenant, provisionTenant } = await import('../src/database.js'));
  await pool.query(await readFile(path.join(root, 'server/sql/001_platform.sql'), 'utf8'));
  const { default: app } = await import('../src/index.js');
  const { default: express } = await import('express');
  // Static serving exists only inside this test harness.
  app.use('/client', express.static(path.join(root, 'client')));
  app.use('/shared', express.static(path.join(root, 'shared')));
  app.get(['/', '/index.html'], (_req, res) => res.sendFile(path.join(root, 'index.html')));
  app.get('/booking.html', (_req, res) => res.sendFile(path.join(root, 'booking.html')));
  http = app.listen(0, '127.0.0.1'); await new Promise(resolve => http.once('listening', resolve));
  base = 'http://127.0.0.1:' + http.address().port;
  await step('two isolated business owners and tenant schemas', async () => {
    a = await call('POST', '/api/auth/register', { email: 'fixture-a@example.invalid', password: 'fixture-password-only' }, null, 201);
    b = await call('POST', '/api/auth/register', { email: 'fixture-b@example.invalid', password: 'fixture-password-only' }, null, 201);
    a.business = await call('POST', '/api/businesses', { name: 'Fixture Business A', businessType: 'Test only' }, a.token, 201);
    b.business = await call('POST', '/api/businesses', { name: 'Fixture Business B', businessType: 'Test only' }, b.token, 201);
    ra = await call('POST', `/api/businesses/${a.business.id}/resources`, { name: 'Fixture Resource A' }, a.token, 201);
    r2 = await call('POST', `/api/businesses/${a.business.id}/resources`, { name: 'Fixture Resource A2' }, a.token, 201);
    rb = await call('POST', `/api/businesses/${b.business.id}/resources`, { name: 'Fixture Resource B' }, b.token, 201);
    sa = await call('POST', `/api/businesses/${a.business.id}/services`, { name: 'Fixture Service A', price: 100, durationMinutes: 60 }, a.token, 201);
    sb = await call('POST', `/api/businesses/${b.business.id}/services`, { name: 'Fixture Service B', price: 100, durationMinutes: 60 }, b.token, 201);
    prep = await call('POST', `/api/businesses/${a.business.id}/services`, { name: 'Fixture Preparation', price: 150, durationMinutes: 60, preparationMinutes: 15, bufferMinutes: 15 }, a.token, 201);
  });
  await step('every tenant has its own exclusion constraint', async () => {
    const { rows } = await pool.query("select n.nspname from pg_constraint c join pg_class t on c.conrelid=t.oid join pg_namespace n on n.oid=t.relnamespace where c.conname='appointments_resource_time_exclusion'");
    assert.equal(rows.length, 2); assert.notEqual(rows[0].nspname, rows[1].nspname);
  });
  const customers = `/api/businesses/${a.business.id}/customers`, appointments = `/api/businesses/${a.business.id}/appointments`;
  const book = (time, extra = {}) => ({ customerName: 'Fixture Walk In', phone: '0000000000', serviceId: sa.id, resourceId: ra.id, startsAt: at(time), ...extra });
  await step('create independent customers with shared phone numbers', async () => {
    ca = await call('POST', customers, { fullName: 'Fixture Alice', phone: '0000111100', notes: 'Dummy notes' }, a.token, 201);
    cb = await call('POST', customers, { fullName: 'Fixture Bob', phone: '0000111100' }, a.token, 201);
    assert.notEqual(ca.id, cb.id); assert.equal((await call('GET', customers, undefined, a.token)).length, 2);
  });
  await step('customer ownership and tenant isolation', async () => {
    await call('GET', customers, undefined, b.token, 404);
    await call('PATCH', customers + '/' + ca.id, { fullName: 'Wrong Owner' }, b.token, 404);
    await call('GET', `/api/businesses/${b.business.id}/customers/${ca.id}`, undefined, b.token, 404);
    await call('GET', customers, undefined, null, 401);
  });
  await step('create appointments linked to stable customer IDs', async () => {
    appointment = await call('POST', appointments, book('09:00', { customerId: ca.id }), a.token, 201);
    moved = await call('POST', appointments, book('10:00', { customerId: cb.id }), a.token, 201);
    assert.equal(appointment.customer_id, ca.id); assert.equal(moved.customer_id, cb.id);
  });
  await step('customer edit persists and does not change family member', async () => {
    await call('PATCH', customers + '/' + ca.id, { fullName: 'Fixture Alice Updated', phone: '0000111199', notes: 'Updated fixture' }, a.token);
    const alice = await call('GET', customers + '/' + ca.id, undefined, a.token);
    const bob = await call('GET', customers + '/' + cb.id, undefined, a.token);
    assert.equal(alice.customer.full_name, 'Fixture Alice Updated'); assert.equal(alice.appointments[0].phone, '0000111199');
    assert.equal(bob.customer.phone, '0000111100'); assert.equal(bob.appointments[0].customer_name, 'Fixture Bob');
    const workspace = await call('GET', `/api/businesses/${a.business.id}/workspace`, undefined, a.token);
    assert.equal(workspace.customers.find(x => x.id === ca.id).notes, 'Updated fixture');
  });
  await step('cancel UUID appointment and release its slot', async () => {
    const cancelled = await call('PATCH', appointments + '/' + appointment.id, { status: 'בוטל' }, a.token);
    assert.equal(cancelled.status, 'בוטל');
    const slots = await call('GET', `/api/public/businesses/${a.business.publicId}/availability?serviceId=${sa.id}&resourceId=${ra.id}&date=${date}`);
    assert.ok(slots.slots.includes(at('09:00')));
  });
  await step('reschedule keeps ID and releases the previous interval', async () => {
    const update = await call('PATCH', appointments + '/' + moved.id, { startsAt: at('09:00') }, a.token);
    assert.equal(update.id, moved.id); assert.equal(new Date(update.starts_at).toISOString(), at('09:00'));
    const slots = await call('GET', `/api/public/businesses/${a.business.publicId}/availability?serviceId=${sa.id}&resourceId=${ra.id}&date=${date}`);
    assert.ok(slots.slots.includes(at('10:00'))); assert.ok(!slots.slots.includes(at('09:00')));
  });
  await step('overlap rejected and parallel HTTP bookings accept one only', async () => {
    await call('POST', appointments, book('09:00'), a.token, 409);
    const responses = await Promise.all([1, 2].map(() => fetch(base + appointments, { method: 'POST', headers: { Authorization: 'Bearer ' + a.token, 'Content-Type': 'application/json' }, body: JSON.stringify(book('11:00')) })));
    assert.deepEqual(responses.map(x => x.status).sort(), [201, 409]);
  });
  await step('failed conflicting move rolls back the original appointment', async () => {
    await call('PATCH', appointments + '/' + moved.id, { startsAt: at('11:00') }, a.token, 409);
    const workspace = await call('GET', `/api/businesses/${a.business.id}/workspace`, undefined, a.token);
    assert.equal(new Date(workspace.appointments.find(x => x.id === moved.id).starts_at).toISOString(), at('09:00'));
  });
  await step('public booking rejects closed days and outside business hours', async () => {
    const url = `/api/public/businesses/${a.business.publicId}/appointments`;
    await call('POST', url, book('05:00'), null, 400);
    const saturday = new Date(date + 'T12:00:00Z'); saturday.setUTCDate(saturday.getUTCDate() + 5);
    await call('POST', url, book('09:00', { startsAt: toUtc(saturday.toISOString().slice(0, 10), '09:00') }), null, 400);
    await call('POST', url, book('09:15'), null, 400);
  });
  await step('preparation and buffer reserve the full interval', async () => {
    const row = await call('POST', appointments, book('14:00', { serviceId: prep.id, resourceId: r2.id }), a.token, 201);
    assert.equal((Date.parse(row.ends_at) - Date.parse(row.starts_at)) / 60000, 90);
    await call('POST', appointments, book('15:00', { resourceId: r2.id }), a.token, 409);
  });
  await step('manual block checked at save time and cannot cover existing booking', async () => {
    await call('POST', `/api/businesses/${a.business.id}/time-blocks`, { resourceId: ra.id, startsAt: at('09:00'), endsAt: at('10:00') }, a.token, 409);
    await call('POST', `/api/businesses/${a.business.id}/time-blocks`, { resourceId: ra.id, startsAt: at('15:00'), endsAt: at('16:00') }, a.token, 201);
    await call('POST', `/api/public/businesses/${a.business.publicId}/appointments`, book('15:00'), null, 409);
  });
  await step('public booking checks a changed opening-hours policy again', async () => {
    const hours = Array.from({ length: 7 }, (_, dayOfWeek) => ({ dayOfWeek, opensAt: '10:00', closesAt: '12:00', isClosed: false }));
    await call('PUT', `/api/businesses/${a.business.id}/hours`, hours, a.token, 204);
    await call('POST', `/api/public/businesses/${a.business.publicId}/appointments`, book('14:00'), null, 400);
    for (const row of hours) { row.opensAt = '09:00'; row.closesAt = '17:00'; }
    await call('PUT', `/api/businesses/${a.business.id}/hours`, hours, a.token, 204);
  });
  await step('native PostgreSQL exclusion survives concurrent direct transactions in both tenants', async () => {
    for (const [owner, resource, service] of [[a, ra, sa], [b, rb, sb]]) {
      const schema = (await pool.query('select schema_name from public.businesses where id=$1', [owner.business.id])).rows[0].schema_name;
      const one = await pool.connect(), two = await pool.connect();
      try {
        for (const client of [one, two]) { await client.query('begin'); await client.query(`set local search_path to ${schema},public`); }
        const sql = "insert into appointments(customer_name,service_name,resource_id,starts_at,ends_at) values('Fixture Race','Dummy',$1,$2,$3)";
        const args = [resource.id, at('13:00'), at('14:00')];
        await one.query(sql, args);
        const competing = two.query(sql, args).then(() => null, error => error);
        await one.query('commit'); const error = await competing;
        assert.equal(error?.code, '23P01'); await two.query('rollback');
      } finally { one.release(); two.release(); }
    }
  });
  await step('valid public booking persists as a new customer and appointment', async () => {
    const row = await call('POST', `/api/public/businesses/${a.business.publicId}/appointments`, book('12:00', { customerName: 'Public API Fixture', phone: '0000333300' }), null, 201);
    const workspace = await call('GET', `/api/businesses/${a.business.id}/workspace`, undefined, a.token);
    const saved = workspace.appointments.find(x => x.id === row.id);
    assert.equal(saved.customer_name, 'Public API Fixture'); assert.ok(saved.customer_id); assert.equal(new Date(saved.starts_at).toISOString(), at('12:00'));
  });
  await step('browser saves and reloads customers, moves and cancels a real UUID using Israel time', async () => {
    const require = createRequire(import.meta.url);
    const modulePath = process.env.PLAYWRIGHT_MODULE || path.resolve(path.dirname(process.execPath), '../node_modules/playwright');
    const { chromium } = require(modulePath);
    browser = await chromium.launch({ executablePath: process.env.BEAUTYFLOW_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, args: ['--disable-background-networking', '--no-first-run'] });
    const context = await browser.newContext({ timezoneId: 'America/New_York' });
    const page = await context.newPage(); browserPage = page; const errors = [], remote = [];
    page.on('pageerror', error => {errors.push(error.message);console.error('BROWSER_ERROR '+error.message);}); page.setDefaultTimeout(8000); page.on('dialog', dialog => dialog.accept());
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1') return route.continue();
      if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.includes('chart.js')) return route.fulfill({ contentType: 'application/javascript', body: 'window.Chart=class{constructor(){}destroy(){}};' });
      remote.push(url.hostname); return route.abort();
    });
    await context.addInitScript(token => { localStorage.setItem('beautyflow-api-token-v1', token); }, a.token);
    await page.goto(base); await page.waitForSelector('#authGate.hide', {state:'attached'}).catch(async error=>{console.error('AUTH_STATE '+await page.locator('#authError').textContent());throw error});
    await page.locator('[data-screen="clients"]').first().click();
    await page.locator('#addCustomer').click(); await page.locator('#clientEditName').fill('UI Fixture'); await page.locator('#clientEditPhone').fill('0000999900'); await page.locator('#saveClientEdit').click();
    await page.waitForFunction(() => document.querySelector('#clientEditStatus').textContent.includes('נשמר בשרת'));
    await page.reload(); await page.waitForSelector('#authGate.hide', {state:'attached'}); await page.locator('[data-screen="clients"]').first().click();
    let row = page.locator('#clientRows tr').filter({ hasText: 'UI Fixture' }); await row.locator('[data-edit-customer]').click();
    await page.locator('#clientEditName').fill('UI Updated'); await page.locator('#saveClientEdit').click();
    await page.waitForFunction(() => document.querySelector('#clientEditStatus').textContent.includes('נשמר בשרת'));
    await page.reload(); await page.waitForSelector('#authGate.hide', {state:'attached'}); await page.locator('[data-screen="clients"]').first().click();
    row = page.locator('#clientRows tr').filter({ hasText: 'UI Updated' }); await row.locator('[data-edit-customer]').click();
    await page.route('**/customers/*', route => route.request().method() === 'PATCH' ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Fixture save failed' }) }) : route.continue());
    await page.locator('#clientEditName').fill('Must Not Persist'); await page.locator('#saveClientEdit').click();
    await page.waitForFunction(() => document.querySelector('#clientEditStatus').textContent.includes('Fixture save failed'));
    await page.unroute('**/customers/*'); await page.reload(); await page.waitForSelector('#authGate.hide', {state:'attached'}); await page.locator('[data-screen="clients"]').first().click();
    row = page.locator('#clientRows tr').filter({ hasText: 'UI Updated' }); await row.locator('[data-book-customer]').click();
    await page.locator('#bookTreatment').selectOption(sa.id); await page.locator('#bookResource').selectOption(r2.id); await page.locator('#bookDate').fill(date); await page.locator('#bookTime').fill('16:00');
    await page.locator('#saveAppointment').click(); await page.waitForSelector('#calendar.screen.active');
    let appointmentRow = page.locator('#calendarRows tr').filter({ hasText: 'UI Updated' });
    assert.match(await appointmentRow.innerText(), /16:00/); const id = await appointmentRow.getAttribute('data-appointment-id');
    await appointmentRow.locator('[data-move-appointment]').click(); await page.locator('#bookTime').fill('10:00'); await page.locator('#saveAppointment').click(); await page.waitForSelector('#calendar.screen.active');
    await page.reload(); await page.waitForSelector('#authGate.hide', {state:'attached'}); await page.locator('[data-screen="calendar"]').first().click();
    appointmentRow = page.locator(`#calendarRows tr[data-appointment-id="${id}"]`); assert.match(await appointmentRow.innerText(), /10:00/);
    await appointmentRow.locator('[data-cancel-appointment]').click(); await page.waitForFunction(id => document.querySelector(`[data-appointment-id="${id}"]`).textContent.includes('בוטל'), id);
    await page.reload(); await page.waitForSelector('#authGate.hide', {state:'attached'}); await page.locator('[data-screen="calendar"]').first().click();
    assert.match(await page.locator(`#calendarRows tr[data-appointment-id="${id}"]`).innerText(), /בוטל/);
    await page.screenshot({ path: path.join(artifacts, 'dummy-calendar.png'), fullPage: true });
    assert.deepEqual(errors, []); assert.deepEqual(remote, []);
    const workspace = await call('GET', `/api/businesses/${a.business.id}/workspace`, undefined, a.token);
    assert.equal(workspace.appointments.filter(x => x.id === id).length, 1);
    assert.equal(new Date(workspace.appointments.find(x => x.id === id).starts_at).toISOString(), at('10:00'));
    await page.goto(base + '/booking.html?business=' + a.business.publicId);
    await page.waitForSelector('#bookingForm');
    await page.locator('#name').fill('Public UI Fixture'); await page.locator('#phone').fill('0000333399');
    await page.locator('#service').selectOption(sa.id); await page.locator('#resource').selectOption(r2.id); await page.locator('#date').fill(date);
    await page.locator('#time').selectOption(at('12:00')); await page.locator('#submit').click(); await page.waitForSelector('#notice.success');
    const publicWorkspace = await call('GET', `/api/businesses/${a.business.id}/workspace`, undefined, a.token);
    assert.equal(new Date(publicWorkspace.appointments.find(x => x.customer_name === 'Public UI Fixture').starts_at).toISOString(), at('12:00'));
    assert.deepEqual(errors, []); assert.deepEqual(remote, []);
    await browser.close(); browser = null;
  });
  await step('tenant provisioning is idempotent and repairs a missing tenant constraint', async () => {
    const schema = (await pool.query('select schema_name from public.businesses where id=$1', [b.business.id])).rows[0].schema_name;
    await withTenant(schema, client => client.query('alter table appointments drop constraint appointments_resource_time_exclusion'));
    await withTenant(schema, client => provisionTenant(client, schema)); await withTenant(schema, client => provisionTenant(client, schema));
    const count = await pool.query("select count(*)::int n from pg_constraint where conname='appointments_resource_time_exclusion'"); assert.equal(count.rows[0].n, 2);
  });
  await step('migration fails safely on legacy overlaps without deleting data', async () => {
    const business = await call('POST', '/api/businesses', { name: 'Legacy Fixture', businessType: 'Test only' }, a.token, 201);
    const resource = await call('POST', `/api/businesses/${business.id}/resources`, { name: 'Legacy Resource' }, a.token, 201);
    const schema = (await pool.query('select schema_name from public.businesses where id=$1', [business.id])).rows[0].schema_name;
    await withTenant(schema, async client => {
      await client.query('alter table appointments drop constraint appointments_resource_time_exclusion');
      for (let i=0;i<2;i++) await client.query("insert into appointments(customer_name,service_name,resource_id,starts_at,ends_at) values('Legacy Dummy','Dummy',$1,$2,$3)", [resource.id, at('09:00'), at('10:00')]);
    });
    await assert.rejects(withTenant(schema, client => provisionTenant(client,schema)), error => error.code === '23P01');
    const count = await withTenant(schema, client => client.query('select count(*)::int n from appointments'));
    assert.equal(count.rows[0].n,2);
  });
} catch (error) {
  if (browserPage) {
    console.error('UI_STATUS ' + await browserPage.locator('#clientEditStatus').textContent().catch(() => 'not available'));
    await browserPage.screenshot({path:path.join(artifacts,'failure.png'),fullPage:true}).catch(()=>{});
  }
  results.push({ name: 'failure', status: 'failed', error: error.stack }); console.error(error.stack); process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (http) await new Promise(resolve => http.close(resolve));
  if (pool) await pool.end();
  try { await database.stop(); postgresStopped = true; } catch (error) { results.push({ name: 'postgres cleanup', status: 'failed', error: error.message }); process.exitCode = 1; }
  const report = { status: results.every(x => x.status === 'passed') ? 'PASSED' : 'FAILED', at: new Date().toISOString(), postgres: '17.12 project-local native instance', businessData: 'synthetic fixtures only', network: 'loopback only during tests; Chart CDN request intercepted with a local stub', productionServicesAccessed: false, systemUserOrServiceCreated: false, testPostgresStopped: postgresStopped, results };
  await writeFile(path.join(artifacts, 'integration-results.json'), JSON.stringify(report, null, 2));
}


