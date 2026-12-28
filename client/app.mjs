import { localDate, localTime, toUtc } from '../shared/time-zone.mjs';

const params = new URLSearchParams(location.search);
if (params.get('public') === '1' || params.get('booking') === '1') {
  const target = new URL('booking.html', location.href); target.search = params.toString(); location.replace(target);
} else if (!params.has('demo')) {
  const base = window.BEAUTYFLOW_API_BASE || location.origin;
  const tokenKey = 'beautyflow-api-token-v1';
  const q = selector => document.querySelector(selector);
  const uuid = value => /^[a-f0-9-]{36}$/i.test(value || '');
  let bookingSaving = false;
  async function api(path, { method = 'GET', body, auth = true } = {}) {
    const headers = { 'Content-Type': 'application/json' }, token = localStorage.getItem(tokenKey);
    if (auth && token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error || 'הפעולה לא נשמרה. נסו שוב.'), { status: response.status });
    return result;
  }
  function mapWorkspace(workspace) {
    return {
      settings: { ...workspace.settings, businessName: workspace.business.name, businessType: workspace.business.businessType, treatments: workspace.services.map(x => x.name), blockSaturdays: false, blockedDates: [] },
      services: workspace.services, resources: workspace.resources, businessHours: workspace.businessHours, timeBlocks: workspace.timeBlocks,
      customers: workspace.customers.map(x => ({ id: x.id, name: x.full_name, phone: x.phone, notes: x.notes || '' })),
      appointments: workspace.appointments.map(x => ({ id: x.id, customerId: x.customer_id, name: x.customer_name, phone: x.phone || '', treatment: x.service_name, serviceId: x.service_id, resourceId: x.resource_id, price: x.price, date: localDate(x.starts_at), time: localTime(x.starts_at), note: x.notes || '', status: x.status })),
      leads: workspace.leads.map(x => ({ id: x.id, name: x.full_name, phone: x.phone, service: x.service_name, note: x.message, source: x.source, status: x.status })),
      waitlist: workspace.waitlist.map(x => ({ id: x.id, name: x.full_name, phone: x.phone, treatment: x.service_name, preference: x.preference })),
      packages: workspace.packages.map(x => ({ id: x.id, client: x.customer_name, name: x.name, total: x.total_sessions, used: x.used_sessions, price: x.price }))
    };
  }
  async function loadWorkspace(id = activeBusinessId) {
    const workspace = await api(`/api/businesses/${id}/workspace`);
    activeBusinessId = id; data = mapWorkspace(workspace);
    const b = businesses.find(x => x.id === id); if (b) b.publicId = workspace.business.publicId;
    localStorage.setItem('beautyflow-active-business-v1', id);
    q('#accountName').textContent = workspace.business.name;
    q('#authGate').classList.add('hide'); render();
  }
  const cell = (row, text) => { const td = document.createElement('td'); td.textContent = text; row.append(td); return td; };
  const button = (parent, label, attribute, id) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn secondary'; b.textContent = label; b.dataset[attribute] = id; parent.append(b); return b; };
  window.clients = () => data.customers.map(c => {
    const appointments = data.appointments.filter(x => x.customerId === c.id && x.status !== 'בוטל');
    return { ...c, visits: appointments.length, total: appointments.reduce((sum, x) => sum + Number(x.price), 0), last: appointments.map(x => x.date).sort().at(-1) || '' };
  });
  window.renderClients = () => {
    const body = q('#clientRows'); body.replaceChildren();
    const search = q('#clientSearch').value.trim();
    for (const c of clients().filter(x => (x.name + x.phone).includes(search))) {
      const row = document.createElement('tr'); row.dataset.customerId = c.id;
      [c.name, c.phone, c.visits, c.last, money(c.total)].forEach(value => cell(row, value));
      const actions = cell(row, ''); button(actions, 'קביעת תור', 'bookCustomer', c.id); button(actions, 'עריכה', 'editCustomer', c.id); body.append(row);
    }
  };
  window.renderCalendar = () => {
    if (typeof renderMonthCalendar === 'function') renderMonthCalendar();
    const body = q('#calendarRows'); body.replaceChildren();
    for (const a of sortAppointments().filter(x => !q('#calendarFilter').value || x.date === q('#calendarFilter').value)) {
      const row = document.createElement('tr'); row.dataset.appointmentId = a.id;
      [a.date + ' ' + a.time, a.name + ' ' + a.phone, a.treatment, money(a.price), a.status].forEach(value => cell(row, value));
      const actions = cell(row, '');
      button(actions, 'הזזה / עריכה', 'moveAppointment', a.id).disabled = a.status === 'בוטל';
      button(actions, 'ביטול', 'cancelAppointment', a.id).disabled = a.status === 'בוטל'; body.append(row);
    }
  };
  window.renderRecurring = () => {
    const target = q('#recurringRows'); target.replaceChildren();
    for (const customer of clients().filter(x => x.last)) {
      const next = new Date(customer.last + 'T12:00:00Z'); next.setUTCDate(next.getUTCDate() + 28);
      const row = document.createElement('div'); row.className = 'stat-row';
      const label = document.createElement('span'); label.textContent = `${customer.name} · ${next.toISOString().slice(0, 10)}`; row.append(label);
      const reminder = button(row, 'תזכורת WhatsApp', 'remindCustomer', customer.id);
      reminder.onclick = () => whatsapp(customer.phone, `שלום ${customer.name}, אפשר לתאם את הטיפול הבא.`);
      target.append(row);
    }
  };
  const originalRender = window.render;
  window.render = () => { originalRender(); fillBookingOptions(); if (data.businessHours) renderSettingsControls(); };
  q('#clientSearch').oninput = renderClients;
  const editor = document.createElement('form'); editor.id = 'clientEditForm'; editor.className = 'card form-grid hide';
  editor.innerHTML = '<h2 class="field full">פרטי לקוח</h2><div class="field"><label>שם מלא</label><input id="clientEditName" required minlength="2"></div><div class="field"><label>טלפון</label><input id="clientEditPhone" required minlength="4"></div><div class="field full"><label>הערות</label><textarea id="clientEditNotes"></textarea></div><div class="field full"><button class="btn primary" id="saveClientEdit" type="submit">שמירת לקוח</button><button class="btn secondary" id="cancelClientEdit" type="button">סגירה</button></div><p class="field full" id="clientEditStatus" role="status"></p>';
  const previousEditor = q('#clientEditForm');
  if (previousEditor) previousEditor.replaceWith(editor); else q('#clients').append(editor);
  const add = document.createElement('button'); add.type = 'button'; add.id = 'addCustomer'; add.className = 'btn primary'; add.textContent = 'לקוח חדש'; editor.before(add);
  function editCustomer(id) {
    const customer = data.customers.find(x => x.id === id); editor.dataset.customerId = customer?.id || '';
    q('#clientEditName').value = customer?.name || ''; q('#clientEditPhone').value = customer?.phone || ''; q('#clientEditNotes').value = customer?.notes || '';
    q('#clientEditStatus').textContent = ''; editor.classList.remove('hide');
  }
  add.onclick = () => editCustomer(); q('#cancelClientEdit').onclick = () => editor.classList.add('hide');
  editor.onsubmit = async event => {
    event.preventDefault(); const save = q('#saveClientEdit'); if (save.disabled) return; save.disabled = true;
    q('#clientEditStatus').textContent = 'שומר/ת…';
    try {
      const id = editor.dataset.customerId;
      const saved = await api(`/api/businesses/${activeBusinessId}/customers${id ? '/' + id : ''}`, { method: id ? 'PATCH' : 'POST', body: { fullName: q('#clientEditName').value.trim(), phone: q('#clientEditPhone').value.trim(), notes: q('#clientEditNotes').value } });
      await loadWorkspace(); editor.dataset.customerId = saved.id; q('#clientEditStatus').textContent = 'הלקוח נשמר בשרת.';
    } catch (error) { q('#clientEditStatus').textContent = error.message; }
    finally { save.disabled = false; }
  };
  const oldForm = q('#appointmentForm'), form = oldForm.cloneNode(true); oldForm.replaceWith(form);
  if (!q('#bookResource')) {
    const resourceField = document.createElement('div'); resourceField.className = 'field'; resourceField.innerHTML = '<label>משאב / איש צוות</label><select id="bookResource" required></select>'; q('#bookTreatment').closest('.field').after(resourceField);
  }
  const bookingStatus = document.createElement('p'); bookingStatus.id = 'bookingStatus'; bookingStatus.className = 'field full'; bookingStatus.setAttribute('role', 'status'); form.append(bookingStatus);
  const submit = form.querySelector('button.primary'); submit.id = 'saveAppointment';
  function fillSelect(select, rows, label) {
    const previous = select.value; select.replaceChildren(...rows.map(row => new Option(label(row), row.id)));
    if (rows.some(x => x.id === previous)) select.value = previous;
  }
  function fillBookingOptions() {
    fillSelect(q('#bookTreatment'), data.services || [], x => x.name);
    fillSelect(q('#bookResource'), data.resources || [], x => x.name);
  }
  q('#bookTreatment').onchange = () => { q('#bookPrice').value = data.services.find(x => x.id === q('#bookTreatment').value)?.price || 0; };
  for (const input of [q('#bookName'), q('#bookPhone')]) input.oninput = () => { delete form.dataset.customerId; };
  function beginBooking({ customer, appointment } = {}) {
    show('book'); form.reset(); fillBookingOptions(); bookingStatus.textContent = '';
    form.dataset.appointmentId = appointment?.id || ''; form.dataset.customerId = appointment?.customerId || customer?.id || '';
    q('#bookName').value = appointment?.name || customer?.name || ''; q('#bookPhone').value = appointment?.phone || customer?.phone || '';
    q('#bookDate').value = appointment?.date || localDate(new Date()); q('#bookTime').value = appointment?.time || '09:00';
    if (appointment) { q('#bookTreatment').value = appointment.serviceId; q('#bookResource').value = appointment.resourceId; }
    q('#bookPrice').value = appointment?.price ?? data.services?.find(x => x.id === q('#bookTreatment').value)?.price ?? 0;
    q('#bookNote').value = appointment?.note || ''; submit.textContent = appointment ? 'שמירת שינוי בתור' : 'שמירת תור';
  }
  form.onsubmit = async event => {
    event.preventDefault(); if (bookingSaving) return; bookingSaving = true; submit.disabled = true; bookingStatus.textContent = 'שומר/ת…';
    try {
      const id = form.dataset.appointmentId;
      const body = { customerName: q('#bookName').value.trim(), phone: q('#bookPhone').value.trim(), serviceId: q('#bookTreatment').value, resourceId: q('#bookResource').value, startsAt: toUtc(q('#bookDate').value, q('#bookTime').value), price: Number(q('#bookPrice').value), notes: q('#bookNote').value };
      if (uuid(form.dataset.customerId)) body.customerId = form.dataset.customerId;
      if (!id) body.status = 'מאושר';
      await api(`/api/businesses/${activeBusinessId}/appointments${id ? '/' + id : ''}`, { method: id ? 'PATCH' : 'POST', body });
      await loadWorkspace(); show('calendar'); form.dataset.appointmentId = ''; bookingStatus.textContent = 'התור נשמר בשרת.';
    } catch (error) { bookingStatus.textContent = error.message; }
    finally { bookingSaving = false; submit.disabled = false; }
  };
  const pendingCancel = new Set();
  document.addEventListener('click', async event => {
    const target = event.target.closest('button'); if (!target) return;
    if (target.dataset.editCustomer) { show('clients'); editCustomer(target.dataset.editCustomer); }
    if (target.dataset.bookCustomer) beginBooking({ customer: data.customers.find(x => x.id === target.dataset.bookCustomer) });
    if (target.dataset.moveAppointment) beginBooking({ appointment: data.appointments.find(x => x.id === target.dataset.moveAppointment) });
    if (target.matches('[data-screen="book"],[data-go="book"]')) beginBooking();
    const id = target.dataset.cancelAppointment;
    if (id && !pendingCancel.has(id) && confirm('לבטל את התור?')) {
      pendingCancel.add(id); target.disabled = true;
      try { await api(`/api/businesses/${activeBusinessId}/appointments/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status: 'בוטל' } }); await loadWorkspace(); }
      catch (error) { alert(error.message); target.disabled = false; }
      finally { pendingCancel.delete(id); }
    }
  });
  window.clientLink = () => { const b = businesses.find(x => x.id === activeBusinessId); return new URL('booking.html?business=' + encodeURIComponent(b?.publicId || activeBusinessId), location.href).href; };
  async function loadBusinesses() {
    const list = await api('/api/businesses');
    businesses = list.map(x => ({ id: x.id, name: x.name, type: x.businessType, publicId: x.publicId, ownerId: currentUser.id }));
    q('#businessSelect').replaceChildren(...businesses.map(x => new Option(x.name, x.id)));
    const saved = localStorage.getItem('beautyflow-active-business-v1'); activeBusinessId = businesses.some(x => x.id === saved) ? saved : businesses[0]?.id || '';
    q('#businessSelect').value = activeBusinessId;
    if (activeBusinessId) await loadWorkspace(); else { q('#ownerAuth').classList.add('hide'); q('#workspacePicker').classList.remove('hide'); }
  }
  q('#ownerPassword').minLength = 8;
  q('#ownerAuthSwitch').onclick = () => setAuthMode(!isRegisterMode);
  q('#ownerAuthForm').onsubmit = async event => {
    event.preventDefault(); q('#ownerAuthSubmit').disabled = true; q('#authError').textContent = '';
    try { const result = await api(isRegisterMode ? '/api/auth/register' : '/api/auth/login', { method: 'POST', auth: false, body: { email: q('#ownerEmail').value.trim(), password: q('#ownerPassword').value } }); localStorage.setItem(tokenKey, result.token); currentUser = result.user; isPlatformAdmin = Boolean(result.user.isPlatformAdmin || result.user.is_platform_admin); await loadBusinesses(); }
    catch (error) { q('#authError').textContent = error.message; }
    finally { q('#ownerAuthSubmit').disabled = false; }
  };
  q('#enterBusiness').onclick = () => loadWorkspace(q('#businessSelect').value).catch(error => { q('#authError').textContent = error.message; });
  q('#createBusiness').onclick = async () => {
    try { const b = await api('/api/businesses', { method: 'POST', body: { name: q('#newBusinessName').value.trim(), businessType: q('#newBusinessType').value } }); await api(`/api/businesses/${b.id}/resources`, { method: 'POST', body: { name: 'משאב ראשי', resourceType: 'איש צוות', capacity: 1 } }); await api(`/api/businesses/${b.id}/services`, { method: 'POST', body: { name: 'פגישת היכרות', price: 0, durationMinutes: 60 } }); localStorage.setItem('beautyflow-active-business-v1', b.id); await loadBusinesses(); }
    catch (error) { q('#authError').textContent = error.message; }
  };
  q('#logoutButton').onclick = () => { localStorage.removeItem(tokenKey); location.reload(); };
  function renderSettingsControls() {
    if (q('#schedulingControls')) { renderHours(); return; }
    const panel = document.createElement('div'); panel.id = 'schedulingControls';
    panel.innerHTML = '<form id="apiResourceForm" class="card form-grid"><h2 class="field full">הוספת משאב</h2><input id="resourceName" placeholder="שם משאב" required><button class="btn primary">הוספה</button></form><form id="apiServiceForm" class="card form-grid"><h2 class="field full">הוספת שירות</h2><input id="serviceName" placeholder="שם שירות" required><input id="servicePrice" aria-label="מחיר" type="number" min="0" value="0"><input id="serviceDuration" aria-label="משך" type="number" min="15" value="60"><input id="servicePreparation" aria-label="הכנה" type="number" min="0" value="0"><input id="serviceBuffer" aria-label="מרווח" type="number" min="0" value="0"><button class="btn primary">שמירת שירות</button></form><p id="settingsApiStatus" role="status"></p>';
    q('#settingsForm').after(panel);
    q('#apiResourceForm').onsubmit = event => settingsSave(event, 'resources', { name: q('#resourceName').value.trim(), resourceType: 'איש צוות', capacity: 1 });
    q('#apiServiceForm').onsubmit = event => settingsSave(event, 'services', { name: q('#serviceName').value.trim(), price: Number(q('#servicePrice').value), durationMinutes: Number(q('#serviceDuration').value), preparationMinutes: Number(q('#servicePreparation').value), bufferMinutes: Number(q('#serviceBuffer').value) });
    const hours = document.createElement('form'); hours.id = 'apiHoursForm'; hours.className = 'card';
    hours.innerHTML = '<h2>שעות פעילות שבועיות</h2><div id="apiHoursRows"></div><button class="btn primary">שמירת שעות</button>';
    panel.append(hours);
    hours.onsubmit = event => settingsSave(event, 'hours', [...hours.querySelectorAll('[data-day]')].map(row => ({ dayOfWeek: Number(row.dataset.day), isClosed: row.querySelector('[data-closed]').checked, opensAt: row.querySelector('[data-open]').value || undefined, closesAt: row.querySelector('[data-close]').value || undefined })), 'PUT');
    const block = document.createElement('form'); block.id = 'apiBlockForm'; block.className = 'card form-grid';
    block.innerHTML = '<h2 class="field full">חסימת זמן</h2><select id="blockResource"></select><label>התחלה בישראל<input id="blockStart" type="datetime-local" required></label><label>סיום בישראל<input id="blockEnd" type="datetime-local" required></label><input id="blockReason" placeholder="סיבה"><button class="btn primary">שמירת חסימה</button>';
    panel.append(block);
    block.onsubmit = event => {
      event.preventDefault();
      try { const [startDate, startTime] = q('#blockStart').value.split('T'), [endDate, endTime] = q('#blockEnd').value.split('T'); settingsSave(event, 'time-blocks', { resourceId: q('#blockResource').value || undefined, startsAt: toUtc(startDate, startTime), endsAt: toUtc(endDate, endTime), reason: q('#blockReason').value }); }
      catch (error) { q('#settingsApiStatus').textContent = error.message; }
    };
    renderHours();
  }
  function renderHours() {
    const container = q('#apiHoursRows'); if (!container) return; container.replaceChildren();
    const names = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
    for (let day = 0; day < 7; day++) {
      const hours = data.businessHours.find(x => x.dayOfWeek === day) || { isClosed: true };
      const row = document.createElement('div'); row.className = 'stat-row'; row.dataset.day = day;
      row.innerHTML = `<b>${names[day]}</b><label>סגור <input data-closed type="checkbox"></label><input data-open type="time"><input data-close type="time">`;
      row.querySelector('[data-closed]').checked = hours.isClosed;
      row.querySelector('[data-open]').value = (hours.opensAt || '09:00').slice(0, 5); row.querySelector('[data-close]').value = (hours.closesAt || '17:00').slice(0, 5); container.append(row);
    }
    const select = q('#blockResource'); if (select) { fillSelect(select, data.resources || [], x => x.name); select.prepend(new Option('כל העסק', '')); }
  }
  async function settingsSave(event, resource, body, method = 'POST') { event.preventDefault(); try { await api(`/api/businesses/${activeBusinessId}/${resource}`, { method, body }); await loadWorkspace(); q('#settingsApiStatus').textContent = 'נשמר בשרת.'; } catch (error) { q('#settingsApiStatus').textContent = error.message; } }
  if (localStorage.getItem(tokenKey)) {
    try { const result = JSON.parse(atob(localStorage.getItem(tokenKey).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); currentUser = { id: result.sub, email: result.email }; isPlatformAdmin = Boolean(result.isPlatformAdmin); await loadBusinesses(); }
    catch (error) { if (error.status === 401) localStorage.removeItem(tokenKey); q('#authError').textContent = error.message; }
  }
  document.documentElement.classList.remove('restoring-session');
}
