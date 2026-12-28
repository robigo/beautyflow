// Demo fixtures only. The authenticated API adapter owns production bookings.
if (new URLSearchParams(location.search).get('demo') === '1') {
  (() => {
    // The trial selector must use available demo fixtures, not a removed template map.
    const demoBusinessTypes = [...document.querySelectorAll('[data-demo-type]')].map(button => button.dataset.demoType);
    populateDemoTrialTypes = function () {
      const select = document.querySelector('#demoTrialType');
      if (!select || select.dataset.fullTypes) return;
      const previous = select.value;
      select.replaceChildren(...demoBusinessTypes.map(type => new Option(type, type)));
      if (demoBusinessTypes.includes(previous)) select.value = previous;
      select.dataset.fullTypes = 'true';
    };
    demoTrialTypesObserver.disconnect();
    new MutationObserver(populateDemoTrialTypes).observe(document.body, { childList: true, subtree: true });
    function populateDemoResources() {
      if (!Array.isArray(data.resources) || !data.resources.length) {
        data.resources = [{ id: 'demo-resource', name: 'איש צוות / חדר לדוגמה' }];
      }
      const select = document.querySelector('#bookResource');
      const previous = select.value;
      select.replaceChildren(...data.resources.map(resource => new Option(resource.name, resource.id)));
      if (data.resources.some(resource => resource.id === previous)) select.value = previous;
    }
    const renderWorkspace = render;
    render = function () {
      populateDemoResources();
      return renderWorkspace();
    };
    const form = document.querySelector('#appointmentForm');
    form.onsubmit = event => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const resourceId = document.querySelector('#bookResource').value;
      if (!data.resources.some(resource => resource.id === resourceId)) {
        alert('יש לבחור משאב מתוך סביבת הדמו.');
        return;
      }
      const blocked = blockedDateReason(document.querySelector('#bookDate').value);
      if (blocked) { alert(blocked); return; }
      data.appointments.push({
        id: Date.now(), resourceId,
        name: document.querySelector('#bookName').value.trim(),
        phone: document.querySelector('#bookPhone').value.trim(),
        treatment: document.querySelector('#bookTreatment').value,
        price: Number(document.querySelector('#bookPrice').value),
        date: document.querySelector('#bookDate').value,
        time: document.querySelector('#bookTime').value,
        note: document.querySelector('#bookNote').value.trim(), status: 'מאושר'
      });
      save();
      form.reset();
      render();
      show('calendar');
    };
    const notice = document.createElement('p');
    notice.id = 'demoBookingNotice'; notice.className = 'notice';
    notice.textContent = 'סביבת דמו בלבד — התור נשמר מקומית בדפדפן. פתיחה מחדש מאפסת את נתוני הדמו.';
    form.before(notice);
    populateDemoResources();
  })();
}
