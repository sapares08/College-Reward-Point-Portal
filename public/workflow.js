window.departments=['CSE','ECE','MECH','IT','AIDS','MECHATRONICS','EEE','AGRI','EIE','BIOTECH'];
const deptLabel=d=>d==='AIDS'?'AIDS · AI & Data Science':d;
const activityTime=value=>{if(!value)return 'Set the date and time above';const time=new Date(value);return Number.isNaN(time.valueOf())?'Set a valid date and time':time.toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});};

window.activitiesForMultipleDepartments=async function(){
 const [{activities:rawItems},people]=await Promise.all([
  api('/api/activities'),
  me.role==='hod'?api('/api/users'):Promise.resolve({users:[]})
 ]);
 const items=(Array.isArray(rawItems)?rawItems:[]).map(a=>({
  ...a,
  departments:Array.isArray(a.departments)?a.departments:(a.dept?[a.dept]:[]),
  verifiers:Array.isArray(a.verifiers)?a.verifiers:(a.verifier_name?[{name:a.verifier_name,dept:a.dept}]:[])
 }));
 const faculties=Array.isArray(people.users)?people.users:[];
 const box=document.querySelector('#screen');
 const canCreate=me.role==='faculty'||me.role==='hod';
 const scopeTitle=me.role==='admin'?'All institution activities':me.role==='hod'?`Activities in ${me.dept} and activities you created`:me.role==='faculty'?'Activities you created or are assigned to verify':'Activities for your department';
 const deptFields=me.role==='hod'?`<div class="wide mapping-section"><label>Map this activity to departments</label><p class="field-help">Select one or more departments. The selected date and time will appear in each mapping card.</p><div class="dept-checks">${window.departments.map(d=>`<label class="dept-check"><input type="checkbox" name="departments" value="${d}"><span>${deptLabel(d)}</span></label>`).join('')}</div><div id="verifierAssignments"></div></div>`:'';
 const intro=me.role==='hod'?'Create activities for any department, including multi-department events. Assign one faculty verifier from each selected department.':me.role==='faculty'?'This list includes activities you published and activities assigned to you for verification.':'Your department activities appear here.';
 box.innerHTML=`<h1>Activities</h1><p class="sub">${intro}</p>${canCreate?`<div class="card create-card"><h2>Create activity</h2><form id="activityForm" class="formgrid"><div class="wide schedule-panel"><label>Activity date and time</label><input name="eventAt" type="datetime-local" required><p class="field-help">Uses your local time. For HOD activities, this schedule applies to every selected department.</p></div><div><label>Activity name</label><input name="title" minlength="3" required></div><div><label>Points (1–100)</label><input name="points" type="number" min="1" max="100" value="10" required></div><div><label>Purpose</label><input name="purpose" minlength="10" placeholder="Why is this activity useful?" required></div><div><label>Completion rule</label><input name="outcome" minlength="8" placeholder="What counts as completion?" required></div>${me.role==='hod'?deptFields:''}<div class="wide"><button class="btn">Publish activity${me.role==='hod'?' for selected departments':''}</button></div></form></div>`:''}<div class="card"><h2>${scopeTitle}</h2>${items.length?items.map(a=>`<article class="activity"><div class="activity-top"><div><h3>${esc(a.title)}</h3><p class="small muted">${esc(a.departments.map(deptLabel).join(' · ')||deptLabel(a.dept||''))} · ${dateTime(a.event_at)} · ${a.points} points</p></div>${tag(a.status)}</div><div class="activity-details"><p><b>Purpose:</b> ${esc(a.purpose)}</p><p><b>Completion:</b> ${esc(a.outcome)}</p><p><b>Verifier by department:</b> ${a.verifiers.map(v=>`${esc(deptLabel(v.dept))}: ${esc(v.name)}`).join(' · ')||'Not assigned'}</p><p class="small muted">Published by ${esc(a.creator_name||'College staff')}${a.created_at?' · '+dateTime(a.created_at):''}</p></div>${me.role==='student'?`<div class="row"><input data-code-for="${a.id}" inputmode="numeric" maxlength="6" placeholder="6-digit event code"><button class="btn" data-checkin="${a.id}">Check in</button><button class="btn secondary" data-claim="${a.id}">Request review</button></div>`:''}${me.role==='faculty'&&a.can_verify?`<button class="btn secondary" data-code="${a.id}">Issue 10-minute attendance code</button><span id="code-${a.id}"></span>`:''}</article>`):'<p class="empty">No activities are available in your access scope.</p>'}</div>`;
 const form=document.querySelector('#activityForm');
 if(form&&me.role==='hod'){
  const renderVerifierFields=()=>{
   const selected=[...form.querySelectorAll('input[name="departments"]:checked')].map(x=>x.value);
   const previous=Object.fromEntries([...form.querySelectorAll('[data-verifier-dept]')].map(x=>[x.dataset.verifierDept,x.value]));
   const schedule=activityTime(form.elements.eventAt.value);
   document.querySelector('#verifierAssignments').innerHTML=selected.length?`<div class="verifier-grid">${selected.map(d=>{
    const options=faculties.filter(u=>u.dept===d&&u.active);
    return `<article class="mapping-card"><div class="mapping-head"><b>${deptLabel(d)}</b><span class="mapping-time">${esc(schedule)}</span></div><label>Faculty verifier<select data-verifier-dept="${d}" required><option value="">${options.length?'Choose faculty':'No active faculty accounts here'}</option>${options.map(u=>`<option value="${u.id}" ${String(previous[d])===String(u.id)?'selected':''}>${esc(u.name)}</option>`).join('')}</select></label></article>`;
   }).join('')}</div>`:'';
  };
  form.querySelectorAll('input[name="departments"]').forEach(c=>c.addEventListener('change',renderVerifierFields));
  form.elements.eventAt.addEventListener('input',renderVerifierFields);
 }
 form?.addEventListener('submit',async e=>{
  e.preventDefault();
  const d=Object.fromEntries(new FormData(form));
  const time=new Date(d.eventAt);
  if(Number.isNaN(time.valueOf())){say('Choose a valid activity date and time.','error');return}
  d.eventAt=time.toISOString();d.points=Number(d.points);
  if(me.role==='hod'){
   d.departments=[...form.querySelectorAll('input[name="departments"]:checked')].map(x=>x.value);
   d.verifiers=[...form.querySelectorAll('[data-verifier-dept]')].map(x=>({dept:x.dataset.verifierDept,facultyId:Number(x.value)}));
   if(!d.departments.length){say('Select at least one department.','error');return}
   if(d.verifiers.length!==d.departments.length||d.verifiers.some(x=>!x.facultyId)){say('Choose one faculty verifier for every selected department.','error');return}
  }
  try{await api('/api/activities','POST',d);say('Activity published with its department mapping and schedule.');await render()}catch(x){say(x.message,'error')}
 });
 document.querySelectorAll('[data-code]').forEach(b=>b.onclick=async()=>{try{const r=await api(`/api/activities/${b.dataset.code}/code`,'POST',{});document.querySelector(`#code-${b.dataset.code}`).innerHTML=` <span class="result">${r.code}</span> <span class="small muted">expires ${dateTime(r.expiresAt)}</span>`}catch(x){say(x.message,'error')}});
 document.querySelectorAll('[data-checkin]').forEach(b=>b.onclick=async()=>{const input=document.querySelector(`[data-code-for="${b.dataset.checkin}"]`);try{const r=await api(`/api/activities/${b.dataset.checkin}/checkin`,'POST',{code:input.value});say(`${r.points} points added to your passbook.`);await render()}catch(x){say(x.message,'error')}});
 document.querySelectorAll('[data-claim]').forEach(b=>b.onclick=async()=>{const evidence=prompt('Describe what you completed. The assigned faculty member will review this request.');if(evidence===null)return;try{await api(`/api/activities/${b.dataset.claim}/claim`,'POST',{evidence});say('Request sent to the assigned faculty verifier.');await render()}catch(x){say(x.message,'error')}});
};

window.usersWithDepartments=async function(){await users();const select=document.querySelector('#userForm select[name="dept"]');if(select){const value=select.value;select.innerHTML='<option value="">Select department</option>'+window.departments.map(d=>`<option value="${d}">${deptLabel(d)}</option>`).join('');select.value=value;}};
window.staffDirectory=async function(){await staff();const heading=document.querySelector('#screen h1');if(heading)heading.textContent='Faculty verifier directory';};
