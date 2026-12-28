
    (()=>{
      const api=window.BEAUTYFLOW_API_BASE||location.origin,id=new URLSearchParams(location.search).get('business');
      const $=selector=>document.querySelector(selector),notice=(text,success=false)=>{const el=$('#notice');el.textContent=text;el.className='notice show'+(success?' success':'')};
      const json=async(path,options={})=>{const response=await fetch(api+path,{headers:{'Content-Type':'application/json'},...options});const body=await response.json().catch(()=>({}));if(!response.ok)throw new Error(body.error||'אירעה תקלה. נסה/י שוב.');return body};
      const localDate=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jerusalem',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value));
      const localTime=value=>new Intl.DateTimeFormat('he-IL',{timeZone:'Asia/Jerusalem',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(value));
      if(!id){notice('הקישור אינו תקין. יש לבקש קישור חדש מהעסק.');return}
      const service=$('#service'),resource=$('#resource'),date=$('#date'),time=$('#time'),form=$('#bookingForm'),submit=$('#submit');
      const loadSlots=async()=>{if(!date.value||!service.value||!resource.value)return;time.disabled=true;time.innerHTML='<option>טוען שעות פנויות…</option>';try{const result=await json(`/api/public/businesses/${encodeURIComponent(id)}/availability?serviceId=${encodeURIComponent(service.value)}&resourceId=${encodeURIComponent(resource.value)}&date=${date.value}`);time.innerHTML=result.slots.length?result.slots.map(slot=>`<option value="${slot}">${localTime(slot)}</option>`).join(''):'<option value="">אין שעות פנויות בתאריך זה</option>';time.disabled=!result.slots.length}catch(error){notice(error.message)}};
      json(`/api/public/businesses/${encodeURIComponent(id)}`).then(business=>{
        $('#businessName').textContent=business.name;$('#businessType').textContent=business.businessType;
        service.innerHTML=business.services.map(row=>`<option value="${row.id}">${row.name} · ₪${Number(row.price).toLocaleString('he-IL')}</option>`).join('');
        resource.innerHTML=business.resources.map(row=>`<option value="${row.id}">${row.name} · ${row.resourceType}</option>`).join('')||'<option value="">אין משאב זמין</option>';
        date.min=localDate(new Date());form.hidden=false;
      }).catch(error=>notice(error.message));
      service.onchange=loadSlots;resource.onchange=loadSlots;date.onchange=loadSlots;
      form.onsubmit=async event=>{event.preventDefault();if(!time.value)return;submit.disabled=true;try{await json(`/api/public/businesses/${encodeURIComponent(id)}/appointments`,{method:'POST',body:JSON.stringify({customerName:$('#name').value.trim(),phone:$('#phone').value.trim(),serviceId:service.value,resourceId:resource.value,startsAt:time.value})});form.hidden=true;notice('התור נקבע בהצלחה. נתראה בקרוב!',true)}catch(error){notice(error.message);loadSlots()}finally{submit.disabled=false}};
    })();
  
