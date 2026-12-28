import {queueSnapshot} from '/structures.js';
import {queueNotification, desktopAlert} from '/notifications.js';
import {qrSvg} from '/qr.js';

const app = document.querySelector('#app');
const notice = document.querySelector('#notice');
const dialog = document.querySelector('#dialog');
const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
const time = value => new Date(value).toLocaleString();
const estimate = value => value ? value.join('–') + ' min' : 'Unavailable';
const estimateSentence = value => value
  ? `Your estimated waiting time: ${value[0]}–${value[1]} minutes.`
  : 'Doctor is temporarily unavailable.';
const statusClass = status => 'status-' + String(status || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const todayDate = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};
const DOCTOR_STATUSES = ['Available', 'Busy', 'On break', 'Unavailable'];

let routeVersion = 0;
let refresh = async () => {};
let doctorId;
let staffTab = 'queue';
let connected = false;

async function api(path, data) {
  const response = await fetch('/api' + path, data === undefined ? {} : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), {status: response.status});
  return result;
}

function message(text = '', error = false) {
  notice.hidden = !text;
  notice.textContent = text;
  notice.classList.toggle('error', error);
}

function safe(action) {
  return async event => {
    try { await action(event); } catch (error) { message(error.message, true); }
  };
}

function bindForm(form, handler) {
  form.onsubmit = safe(async event => {
    event.preventDefault();
    const button = form.querySelector('button[type=submit]');
    if (button) button.disabled = true;
    try { await handler(Object.fromEntries(new FormData(form))); }
    finally { if (button) button.disabled = false; }
  });
}

function modal(html, handler, confirmLabel = 'Confirm') {
  dialog.innerHTML = '<form class="form">' + html +
    `<div class="actions"><button type="submit">${escape(confirmLabel)}</button><button type="button" class="secondary">Close</button></div></form>`;
  dialog.querySelector('button[type=button]').onclick = () => dialog.close();
  bindForm(dialog.querySelector('form'), async data => {
    try { await handler(data); dialog.close(); }
    catch (error) {
      let feedback = dialog.querySelector('[role=alert]');
      if (!feedback) {
        feedback = document.createElement('p');
        feedback.setAttribute('role', 'alert');
        dialog.querySelector('form').prepend(feedback);
      }
      feedback.textContent = error.message;
    }
  });
  dialog.showModal();
}

function showQrModal(code, key, doctorName) {
  const trackingUrl = location.origin + '/#track/' + key;
  const svg = qrSvg(trackingUrl, {size: 210, label: 'QR code for token ' + code});
  dialog.innerHTML = `<div class="form">
    <h2>QR Pass · ${escape(code)}</h2>
    <p class="muted">${escape(doctorName)}</p>
    <div class="qr-box">${svg}
      <span class="small muted">Scan to view token, queue position &amp; wait time</span>
    </div>
    <div class="actions">
      <button type="button" id="dl-qr">Download QR</button>
      <a class="tag" href="#track/${escape(key)}">Open live tracker</a>
      <button type="button" class="secondary" id="close-qr">Close</button>
    </div>
  </div>`;
  dialog.querySelector('#dl-qr').onclick = () => downloadSvg(svg, `carequeue-${code}.svg`);
  dialog.querySelector('#close-qr').onclick = () => dialog.close();
  dialog.showModal();
}

function downloadSvg(svgText, filename) {
  const blob = new Blob([svgText], {type: 'image/svg+xml;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function doctorsPage() {
  app.innerHTML = `
    <section class="hero"><h1>Find a doctor. Track your turn.</h1>
      <p>Get a walk-in token with live waiting-time estimates and QR tracking, or book an advance appointment without disrupting queues.</p>
      <div class="actions">
        <a class="tag" href="#appointments">Book an appointment</a>
        <a class="tag" href="#track">Track my token / QR</a>
      </div></section>
    <details class="panel"><summary>Find a specialty by symptom</summary>
      <form id="symptoms" class="form narrow"><label>Describe your symptoms
      <input required name="symptom" maxlength="180" placeholder="e.g. skin rash"></label>
      <p class="muted small">Uses keyword matching for department suggestions. A clinician assesses symptoms and urgency.</p>
      <div><button type="submit">Suggest a specialty</button></div><div id="suggestion" role="status"></div></form></details>
    <section class="panel">
      <div class="row space"><h2>Doctor availability &amp; queues</h2>
        <div class="actions">
          <span id="availability-summary" class="small muted"></span>
          <button type="button" id="toggle-doc-view" class="secondary">Table view</button>
        </div>
      </div>
      <div class="row">
        <label>Search<input id="search" placeholder="Doctor or specialty"></label>
        <label>Specialty<select id="specialty"><option value="">All specialties</option></select></label>
        <label>Status<select id="status-filter"><option value="">All statuses</option>
          ${DOCTOR_STATUSES.map(s => `<option value="${s}">${s}</option>`).join('')}</select></label>
        <label>Sort by<select id="sort"><option value="wait">Estimated wait</option>
          <option value="waiting">Waiting patients</option><option value="name">Doctor name</option></select></label>
      </div>
    </section>
    <div id="doctor-list">Loading doctors…</div>`;

  const search = app.querySelector('#search');
  const specialty = app.querySelector('#specialty');
  const statusFilter = app.querySelector('#status-filter');
  const sort = app.querySelector('#sort');
  const summary = app.querySelector('#availability-summary');
  const list = app.querySelector('#doctor-list');
  const toggleBtn = app.querySelector('#toggle-doc-view');
  let viewMode = 'cards';
  let lastRequest = 0;

  toggleBtn.onclick = safe(async () => {
    viewMode = viewMode === 'cards' ? 'table' : 'cards';
    toggleBtn.textContent = viewMode === 'cards' ? 'Table view' : 'Card view';
    await refresh();
  });

  refresh = async () => {
    const request = ++lastRequest;
    const params = new URLSearchParams({
      q: search.value,
      specialty: specialty.value,
      status: statusFilter.value,
      sort: sort.value,
    });
    const {doctors, specialties} = await api('/doctors?' + params);
    if (request !== lastRequest || !list.isConnected) return;
    if (specialty.options.length === 1) {
      for (const name of specialties) specialty.add(new Option(name, name));
    }
    const availableCount = doctors.filter(d => d.available).length;
    const unavailableCount = doctors.length - availableCount;
    summary.textContent = `${availableCount} available · ${unavailableCount} temporarily unavailable`;

    const shortest = new Map();
    for (const doctor of doctors) if (doctor.available && doctor.estimate) {
      const previous = shortest.get(doctor.specialty);
      if (!previous || previous.estimate[1] > doctor.estimate[1]) shortest.set(doctor.specialty, doctor);
    }

    if (viewMode === 'table') {
      list.className = 'panel';
      list.innerHTML = `<div class="table-wrap"><table><thead><tr>
        <th>Doctor</th><th>Specialty</th><th>Status</th><th>Waiting patients</th><th>Est. wait</th><th>Now serving</th><th>Action</th>
      </tr></thead><tbody>${doctors.map(doctor => `<tr>
        <td><strong>${escape(doctor.name)}</strong></td>
        <td>${escape(doctor.specialty)}</td>
        <td><span class="tag ${statusClass(doctor.status)}">${escape(doctor.status)}</span></td>
        <td>${doctor.waiting}</td>
        <td>${escape(estimate(doctor.estimate))}</td>
        <td>${escape(doctor.current || '—')}</td>
        <td><div class="actions">
          <button data-id="${doctor.id}" ${doctor.available ? '' : 'disabled'}>Get token</button>
          <a class="small" href="#appointments">Book slot</a>
        </div></td>
      </tr>`).join('') || '<tr><td colspan="7">No doctors match your search.</td></tr>'}</tbody></table></div>`;
    } else {
      list.className = 'grid';
      list.innerHTML = doctors.map(doctor => `
        <article class="panel"><span class="tag ${statusClass(doctor.status)}">${escape(doctor.status)}</span>
        <h3>${escape(doctor.name)}</h3><p class="muted">${escape(doctor.specialty)}</p>
        <p><strong>${doctor.waiting}</strong> waiting · <strong>${escape(estimate(doctor.estimate))}</strong></p>
        <p class="small muted">Now serving: <strong>${escape(doctor.current || '—')}</strong> · Avg consultation · ${doctor.avgDuration} min</p>
        ${shortest.get(doctor.specialty) === doctor && doctors.filter(item => item.available && item.specialty === doctor.specialty).length > 1
          ? '<p class="small">Shortest estimated wait in this specialty</p>' : ''}
        <div class="actions">
          <button data-id="${doctor.id}" ${doctor.available ? '' : 'disabled'}>Get token</button>
          <a class="small" href="#appointments">Book slot</a>
        </div></article>`).join('') || '<p>No doctors match your search.</p>';
    }

    list.querySelectorAll('button[data-id]').forEach(button => {
      button.onclick = safe(() => book(doctors.find(doctor => doctor.id === Number(button.dataset.id))));
    });
  };
  search.oninput = specialty.onchange = statusFilter.onchange = sort.onchange = safe(refresh);
  bindForm(app.querySelector('#symptoms'), async ({symptom}) => {
    const text = symptom.toLowerCase();

    const rules = [
    ['Pediatrics', /\b(child|children|baby|infant|toddler|kid|kids)\b/],

    ['Dermatology', /\b(rash|itching|acne|eczema|skin problem|skin allergy)\b/],

    ['Cardiology', /\b(heart|cardiac|palpitation|heartbeat|chest pain)\b/],

    ['Orthopedics', /\b(bone|bones|fracture|joint|knee|back pain|sprain|bone weak|weak bones|weakness|weak|feet|foot|leg|legs|ankle|muscle pain|limping)\b/]
];
    const suggested = rules
        .filter(([, pattern]) => pattern.test(text))
        .map(([name]) => name);

    if (!suggested.length) {
        suggested.push('General Medicine');
    }

    app.querySelector('#suggestion').textContent =
        'Suggested departments · ' + suggested.join(', ');

    if ([...specialty.options].some(option => option.value === suggested[0])) {
        specialty.value = suggested[0];
    }

    await refresh();
});
}
function patientSignIn(destination = 'track') {
  let registering = false;
  function render() {
    app.innerHTML = `<section class="panel narrow"><h1>${registering ? 'Create patient account' : 'Patient sign-in'}</h1>
      <p class="muted">Sign in to book a token or appointment and view your live queue updates.</p>
      <form class="form">
      ${registering ? '<label>Name<input name="name" autocomplete="name" maxlength="100" required></label>' : ''}
      <label>Username<input name="username" autocomplete="username" minlength="3" maxlength="32" required></label>
      <label>Password<input name="password" type="password" autocomplete="${registering ? 'new-password' : 'current-password'}"
        minlength="8" maxlength="128" required></label>
      <button type="submit">${registering ? 'Create account' : 'Sign in'}</button>
      <button type="button" class="secondary">${registering ? 'Back to sign-in' : 'Create an account'}</button>
      </form></section>`;
    const form = app.querySelector('form');
    form.querySelector('button[type=button]').onclick = () => {
      registering = !registering;
      message();
      render();
    };
    bindForm(form, async data => {
      await api('/patient/' + (registering ? 'register' : 'login'), data);
      if (location.hash === '#' + destination) await route();
      else location.hash = destination;
    });
  }
  refresh = async () => {};
  render();
}

function openScannerDialog() {
  let stream = null;
  let scanning = true;
  dialog.innerHTML = `<div class="form">
    <h2>Scan token QR code</h2>
    <p class="small muted">Point your camera at a CareQueue QR code, or paste the tracking link/code below.</p>
    <video id="qr-video" autoplay playsinline muted style="width:100%;border-radius:10px;background:#10363d"></video>
    <p id="scan-status" class="small muted">Starting camera…</p>
    <div class="actions"><button type="button" class="secondary" id="close-scan">Close</button></div>
  </div>`;
  const stopCamera = () => {
    scanning = false;
    if (stream) for (const track of stream.getTracks()) track.stop();
  };
  dialog.querySelector('#close-scan').onclick = () => { stopCamera(); dialog.close(); };
  dialog.onclose = stopCamera;
  dialog.showModal();

  (async () => {
    try {
      const detector = new BarcodeDetector({formats: ['qr_code']});
      stream = await navigator.mediaDevices.getUserMedia({video: {facingMode: 'environment'}});
      const video = dialog.querySelector('#qr-video');
      video.srcObject = stream;
      dialog.querySelector('#scan-status').textContent = 'Scanning…';
      const tick = async () => {
        if (!scanning || !dialog.open) return;
        try {
          const codes = await detector.detect(video);
          if (codes.length) {
            const match = codes[0].rawValue.match(/[a-f0-9-]{36}/i);
            if (match) {
              stopCamera();
              dialog.close();
              location.hash = 'track/' + match[0];
              return;
            }
          }
        } catch { /* ignore transient frame read errors */ }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    } catch {
      const status = dialog.querySelector('#scan-status');
      if (status) status.textContent = 'Camera unavailable. Paste your tracking link or key instead.';
    }
  })();
}

async function patientAccountPage(version) {
  app.innerHTML = '<section class="panel" id="account">Loading your account…</section>';
  const view = app.querySelector('#account');
  let request = 0;
  refresh = async () => {
    const current = ++request;
    let account;
    try { account = await api('/patient/account'); }
    catch (error) {
      if (version !== routeVersion || current !== request) return;
      if (error.status === 401) return patientSignIn();
      throw error;
    }
    if (!view.isConnected || current !== request) return;
    const canScan = typeof window.BarcodeDetector === 'function' && navigator.mediaDevices?.getUserMedia;
    view.innerHTML = `<div class="row space"><h1>My account</h1>
      <div class="actions"><a class="tag" href="#appointments">Book appointment</a>
      <button id="patient-logout" class="secondary">Sign out</button></div></div>
      <p>Signed in as <strong>${escape(account.name)}</strong>. <a href="#doctors">Find a doctor</a></p>
      <section class="panel" style="background:#f8fbfc">
        <h3>Track by QR or tracking link</h3>
        <form id="qr-open-form" class="row">
          <input name="target" placeholder="Paste QR tracking URL or tracking key" aria-label="Tracking URL or key" required>
          <button type="submit">Open token</button>
          ${canScan ? '<button type="button" id="scan-qr" class="secondary">Scan QR</button>' : ''}
        </form>
      </section>
      <h2>My tokens &amp; estimated waits</h2>
      ${account.tokens.map(token => `<article class="token-row row space">
        <div>
          <a href="#track/${escape(token.key)}"><strong>${escape(token.code)}</strong></a> · ${escape(token.doctor)}
          <span class="small muted">(${escape(token.specialty || '')})${token.appointmentCode ? ' · ' + escape(token.appointmentCode + ' (' + token.slotDate + ' ' + token.slotTime + ')') : ''}</span>
          ${token.status === 'Waiting'
            ? `<p class="small">Position: <strong>${token.ahead === 0 ? 'Next in queue' : token.ahead + ' ahead'}</strong> ·
               <strong>${escape(estimateSentence(token.estimate))}</strong>
               ${token.current ? ' · Now serving ' + escape(token.current) : ''}</p>`
            : ''}
        </div>
        <div class="actions">
          <span class="tag ${statusClass(token.status)}">${escape(token.status)}</span>
          <a class="tag" href="#track/${escape(token.key)}">Track</a>
          <button class="secondary" data-qr="${escape(token.key)}" data-code="${escape(token.code)}" data-doctor="${escape(token.doctor)}">QR code</button>
        </div></article>`).join('') || '<p class="muted">No tokens yet.</p>'}
      <h2>My appointments</h2>
      ${account.appointments?.length ? account.appointments.map(apt => `<article class="token-row row space">
        <div>
          <strong>${escape(apt.code)}</strong> · Confirmation <code>${escape(apt.confirmation)}</code> · ${escape(apt.doctor)} (${escape(apt.department)})
          <p class="small muted">${escape(apt.slotDate)} at ${escape(apt.slotTime)} · ${escape(apt.reason)}${apt.tokenCode ? ' · Token ' + escape(apt.tokenCode) : ''}</p>
        </div>
        <div class="actions">
          <span class="tag ${statusClass(apt.status)}">${escape(apt.status)}</span>
          ${apt.trackingKey ? `<a class="tag" href="#track/${escape(apt.trackingKey)}">Track token</a>` : ''}
          ${apt.trackingKey && apt.tokenCode ? `<button class="secondary" data-qr="${escape(apt.trackingKey)}" data-code="${escape(apt.tokenCode)}" data-doctor="${escape(apt.doctor)}">QR code</button>` : ''}
          ${apt.status === 'Scheduled' ? `<button class="secondary" data-cancel-apt="${apt.id}">Cancel</button>` : ''}
        </div></article>`).join('') : '<p class="muted">No scheduled appointments yet. <a href="#appointments">Book one</a>.</p>'}
      <h2>Notifications</h2>
      ${account.notifications.length ? '<ul>' + account.notifications.map(item =>
        `<li><a href="#track/${escape(item.key)}">${escape(item.code)}</a> · ${escape(item.event)}${item.note ? ' (' + escape(item.note) + ')' : ''} · ${escape(time(item.time))}</li>`
      ).join('') + '</ul>' : '<p class="muted">Queue alerts (called, missed, paused, doctor unavailable) will appear here.</p>'}`;

    view.querySelector('#patient-logout').onclick = safe(async () => {
      await api('/patient/logout', {});
      await route();
    });
    bindForm(view.querySelector('#qr-open-form'), async ({target}) => {
      const match = String(target).match(/[a-f0-9-]{36}/i);
      if (!match) throw new Error('Enter a valid CareQueue tracking URL or 36-character key.');
      location.hash = 'track/' + match[0];
    });
    const scanBtn = view.querySelector('#scan-qr');
    if (scanBtn) scanBtn.onclick = openScannerDialog;
    view.querySelectorAll('[data-qr]').forEach(btn => {
      btn.onclick = () => showQrModal(btn.dataset.code, btn.dataset.qr, btn.dataset.doctor);
    });
    view.querySelectorAll('[data-cancel-apt]').forEach(btn => {
      btn.onclick = () => modal('<h2>Cancel appointment?</h2><p>This slot will be released for other patients.</p>', async () => {
        await api('/appointments/' + btn.dataset.cancelApt + '/cancel', {});
        message('Appointment cancelled.');
        await refresh();
      });
    });
  };
}

async function appointmentsPage(version) {
  app.innerHTML = '<section class="panel" id="apt-view">Loading appointment scheduler…</section>';
  const view = app.querySelector('#apt-view');
  const {tree} = await api('/doctors');
  if (version !== routeVersion || !view.isConnected) return;

  const departments = tree?.children || [];
  let selectedDept = departments[0]?.name || '';
  let selectedDoctor = departments[0]?.children[0]?.id || '';
  let selectedDate = todayDate();
  let selectedSlot = '';
  let lastConfirmed = null;

  view.innerHTML = `
    <div class="row space">
      <div><h1>Appointment booking</h1>
      <p class="muted">Book an advance clinic slot. Scheduled appointments are kept separate from walk-in queues.</p></div>
      <a class="tag" href="#doctors">Walk-in tokens</a>
    </div>
    <div id="apt-confirm"></div>
    <form id="apt-form" class="form">
      <div class="row">
        <label>1. Department<select id="apt-dept" name="department"></select></label>
        <label>2. Doctor<select id="apt-doctor" name="doctor"></select></label>
        <label>3. Date<input id="apt-date" name="slotDate" type="date" min="${todayDate()}" value="${selectedDate}" required></label>
      </div>
      <div>
        <p style="font-weight:600;margin-bottom:8px">Available time slots</p>
        <div id="apt-slots" class="slots-grid">Loading slots…</div>
      </div>
      <label>4. Reason for visit<textarea name="reason" maxlength="250" required placeholder="Brief reason for your appointment"></textarea></label>
      <div class="actions">
        <button type="submit" id="apt-submit" disabled>Confirm appointment</button>
        <span id="apt-selected-info" class="small muted">Select a time slot to continue.</span>
      </div>
    </form>
    <hr style="border:none;border-top:1px solid var(--line);margin:24px 0">
    <h2>Your upcoming appointments</h2>
    <div id="apt-mine">Checking sign-in status…</div>`;

  const deptSelect = view.querySelector('#apt-dept');
  const docSelect = view.querySelector('#apt-doctor');
  const dateInput = view.querySelector('#apt-date');
  const slotsBox = view.querySelector('#apt-slots');
  const submitBtn = view.querySelector('#apt-submit');
  const infoText = view.querySelector('#apt-selected-info');
  const confirmBox = view.querySelector('#apt-confirm');
  const mineBox = view.querySelector('#apt-mine');

  for (const branch of departments) deptSelect.add(new Option(branch.name, branch.name));
  deptSelect.value = selectedDept;

  function populateDoctors() {
    const branch = departments.find(b => b.name === deptSelect.value);
    const docs = branch?.children || [];
    docSelect.innerHTML = '';
    for (const d of docs) docSelect.add(new Option(`${d.name} (${d.status})`, d.id));
    if (!docs.some(d => String(d.id) === String(selectedDoctor))) {
      selectedDoctor = docs[0]?.id || '';
    }
    if (selectedDoctor) docSelect.value = String(selectedDoctor);
  }
  populateDoctors();

  async function loadSlots() {
    selectedSlot = '';
    submitBtn.disabled = true;
    infoText.textContent = 'Select an available time slot.';
    if (!docSelect.value || !dateInput.value) {
      slotsBox.innerHTML = '<p class="muted">Select a doctor and date.</p>';
      return;
    }
    const data = await api(`/appointments/slots?doctor=${encodeURIComponent(docSelect.value)}&date=${encodeURIComponent(dateInput.value)}`);
    if (!slotsBox.isConnected) return;
    slotsBox.innerHTML = data.slots.map(slot => `
      <button type="button" class="slot-btn" data-slot="${slot.time}" ${slot.available ? '' : 'disabled'}>
        ${slot.time}${slot.available ? '' : ' · Full'}
      </button>`).join('');
    slotsBox.querySelectorAll('[data-slot]').forEach(btn => {
      btn.onclick = () => {
        slotsBox.querySelectorAll('.slot-btn').forEach(item => item.classList.remove('selected'));
        btn.classList.add('selected');
        selectedSlot = btn.dataset.slot;
        submitBtn.disabled = false;
        infoText.textContent = `Selected ${dateInput.value} at ${selectedSlot}`;
      };
    });
  }

  async function loadMine() {
    try {
      const {appointments} = await api('/patient/appointments');
      if (!mineBox.isConnected) return;
      mineBox.innerHTML = appointments.length ? appointments.map(apt => `<article class="token-row row space">
        <div>
          <strong>${escape(apt.code)}</strong> · Confirmation <code>${escape(apt.confirmation)}</code> · ${escape(apt.doctor)} (${escape(apt.department)})
          <p class="small muted">${escape(apt.slotDate)} at ${escape(apt.slotTime)} · ${escape(apt.reason)}${apt.tokenCode ? ' · Token ' + escape(apt.tokenCode) : ''}</p>
        </div>
        <div class="actions">
          <span class="tag ${statusClass(apt.status)}">${escape(apt.status)}</span>
          ${apt.trackingKey ? `<a class="tag" href="#track/${escape(apt.trackingKey)}">Track token</a>` : ''}
          ${apt.trackingKey && apt.tokenCode ? `<button type="button" class="secondary" data-qr="${escape(apt.trackingKey)}" data-code="${escape(apt.tokenCode)}" data-doctor="${escape(apt.doctor)}">QR code</button>` : ''}
          ${apt.status === 'Scheduled' ? `<button type="button" class="secondary" data-cancel="${apt.id}">Cancel</button>` : ''}
        </div>
      </article>`).join('') : '<p class="muted">No appointments booked yet.</p>';
      mineBox.querySelectorAll('[data-qr]').forEach(btn => {
        btn.onclick = () => showQrModal(btn.dataset.code, btn.dataset.qr, btn.dataset.doctor);
      });
      mineBox.querySelectorAll('[data-cancel]').forEach(btn => {
        btn.onclick = () => modal('<h2>Cancel appointment?</h2><p>This slot will be released.</p>', async () => {
          await api('/appointments/' + btn.dataset.cancel + '/cancel', {});
          await refresh();
        });
      });
    } catch (error) {
      if (error.status === 401) {
        mineBox.innerHTML = '<p class="muted"><a href="#signin">Sign in</a> to book and view your appointments.</p>';
      } else {
        throw error;
      }
    }
  }

  refresh = async () => {
    await Promise.all([loadSlots(), loadMine()]);
    if (lastConfirmed) {
      const trackUrl = lastConfirmed.trackingKey ? location.origin + '/#track/' + lastConfirmed.trackingKey : '';
      const qr = trackUrl ? qrSvg(trackUrl, {size: 130, label: 'QR code for token ' + lastConfirmed.tokenCode}) : '';
      confirmBox.innerHTML = `<div class="banner-confirm row space">
        <div>
          <h3>5. Appointment confirmed · ${escape(lastConfirmed.code)}</h3>
          <p>Confirmation code: <strong>${escape(lastConfirmed.confirmation)}</strong> · Token: <strong>${escape(lastConfirmed.tokenCode || '—')}</strong></p>
          <p>${escape(lastConfirmed.doctorName)} (${escape(lastConfirmed.department)}) · <strong>${escape(lastConfirmed.slot_date)} at ${escape(lastConfirmed.slot_time)}</strong></p>
          ${lastConfirmed.trackingKey ? `<div class="actions">
            <a href="#track/${escape(lastConfirmed.trackingKey)}"><strong>Track token &amp; live queue</strong></a>
          </div>` : ''}
        </div>
        ${qr ? `<div class="qr-box">${qr}<span class="small muted">Scan to track</span></div>` : ''}
      </div>`;
    }
  };

  deptSelect.onchange = safe(async () => {
    selectedDept = deptSelect.value;
    populateDoctors();
    await loadSlots();
  });
  docSelect.onchange = dateInput.onchange = safe(loadSlots);

  let reqId = crypto.randomUUID();
  bindForm(view.querySelector('#apt-form'), async formData => {
    if (!selectedSlot) throw new Error('Select an available time slot.');
    try {
      await api('/patient/account');
    } catch (error) {
      if (error.status === 401) {
        location.hash = 'signin';
        return;
      }
      throw error;
    }
    const {appointment} = await api('/appointments', {
      doctor: Number(docSelect.value),
      slotDate: formData.slotDate,
      slotTime: selectedSlot,
      reason: formData.reason,
      request: reqId,
    });
    reqId = crypto.randomUUID();
    lastConfirmed = appointment;
    view.querySelector('textarea[name=reason]').value = '';
    message(`Appointment ${appointment.code} confirmed (${appointment.confirmation}).`);
    await refresh();
  });
}

async function book(doctor) {
  const version = routeVersion;
  let account;
  try { account = await api('/patient/account'); }
  catch (error) {
    if (version !== routeVersion) return;
    if (error.status !== 401) throw error;
    location.hash = 'signin';
    return;
  }
  if (version !== routeVersion) return;
  const request = crypto.randomUUID();
  modal(`<h2>Get a token</h2><p>${escape(doctor.name)} · ${escape(doctor.specialty)}</p>
    <p>Booking for <strong>${escape(account.name)}</strong></p>
    <p class="small muted">Current estimate: ${escape(estimate(doctor.estimate))}</p>
    <label>Reason for consultation<textarea name="reason" maxlength="250" required></textarea></label>`, async data => {
    const {key} = await api('/token', {...data, doctor: doctor.id, request});
    location.hash = 'track/' + key;
  });
}

function trackPage(key) {
  app.innerHTML = `
    <section class="panel" aria-label="Queue notifications">
      <div class="row space"><div><h2>Queue notifications</h2>
        <p id="notification-settings" class="small muted"></p></div>
        <button id="enable-notifications" class="secondary">Enable desktop alerts</button>
      </div>
      <p id="queue-alert" role="status" aria-atomic="true"></p>
    </section>
    <section class="panel" id="tracking">Loading token…</section>`;
  const view = app.querySelector('#tracking');
  const settings = app.querySelector('#notification-settings');
  const enable = app.querySelector('#enable-notifications');
  const alertText = app.querySelector('#queue-alert');
  let previous;
  let request = 0;

  function showPermission() {
    const permission = 'Notification' in window ? Notification.permission : 'unavailable';
    enable.hidden = permission !== 'default';
    settings.textContent = {
      granted: 'Desktop and in-page alerts are enabled while this page is open.',
      denied: 'In-page alerts are active. Allow notifications in your browser’s site settings for desktop alerts.',
      default: 'In-page alerts are active. Enable desktop alerts to see them while this tab is in the background.',
      unavailable: 'In-page alerts are active. Desktop alerts require a supported browser on localhost or HTTPS.',
    }[permission];
  }

  enable.onclick = safe(async () => {
    await Notification.requestPermission();
    showPermission();
  });
  showPermission();

  refresh = async () => {
    const currentRequest = ++request;
    let token;
    try { token = await api('/track/' + encodeURIComponent(key)); }
    catch (error) {
      if (!view.isConnected || currentRequest !== request) return;
      if (error.status === 401) return patientSignIn('track/' + key);
      if (error.status === 404) {
        app.innerHTML = '<section class="panel"><h1>Token unavailable</h1><p>Open an assigned token from <a href="#track">My account</a>.</p></section>';
        refresh = async () => {};
        return;
      }
      throw error;
    }
    if (!view.isConnected || currentRequest !== request) return;
    const alert = queueNotification(previous, token);
    if (alert) {
      alertText.textContent = alert.title + '. ' + alert.body;
      if (previous || token.status === 'Called') desktopAlert(alert, token.code);
    } else if (!previous || previous.status !== token.status) {
      alertText.textContent = '';
    } else if (previous.available && token.available && previous.ahead <= 1 && token.ahead > 1) {
      alertText.textContent = '';
    }
    previous = token;

    const trackingUrl = location.origin + '/#track/' + key;
    const qrMarkup = qrSvg(trackingUrl, {size: 168, label: 'QR code for token ' + token.code});
    view.innerHTML = `<div class="row space">
      <div class="actions"><span class="tag ${statusClass(token.status)}">${escape(token.status)}</span>
      <span class="tag ${statusClass(token.doctorStatus)}">${escape(token.doctorStatus)}</span></div>
      <span class="muted small">${connected ? 'Live updates' : 'Reconnecting · polling every 8 seconds'}</span></div>
      <div class="track-layout">
        <div>
          <div class="token">${escape(token.code)}</div>
          <p><strong>${escape(token.doctor)}</strong> · ${escape(token.specialty || '')}</p>
          <p>Reason for consultation · ${escape(token.reason)}</p>
          <div class="grid metrics">
            <div><strong>Now serving</strong><p>${escape(token.current || '—')}</p></div>
            <div><strong>Waiting ahead</strong><p>${token.ahead ?? '—'}</p></div>
            <div><strong>Estimated wait</strong><p>${token.ahead === null ? '—' : escape(estimate(token.estimate))}</p></div>
          </div>
          ${token.ahead !== null && token.available ? `<p><strong>${escape(estimateSentence(token.estimate))}</strong></p>` : ''}
          ${token.ahead !== null && token.available && token.ahead < 2 ? '<p><strong>Your turn is approaching.</strong></p>' : ''}
          ${token.status === 'Called' ? '<p><strong>Your token has been called. Please report to reception.</strong></p>' : ''}
          ${!token.available && token.status === 'Waiting' ? `<p><strong>Queue paused: doctor is ${escape(token.doctorStatus.toLowerCase())}.</strong></p>` : ''}
          ${token.ahead !== null && token.available ? `<p class="small muted">Uses doctor's recent consultation average (${token.avgDuration} min), ongoing consultation progress, and current queue order.</p>` : ''}
          <div class="actions"><a href="#track">Back to my account</a>
          ${token.status === 'Waiting' ? '<button id="cancel" class="secondary">Cancel token</button>' : ''}</div>
        </div>
        <aside class="qr-box" aria-label="Token QR code">
          ${qrMarkup}
          <span class="small muted">Scan to track live status</span>
          <div class="actions">
            <button type="button" id="download-qr" class="secondary">Download QR</button>
            <button type="button" id="copy-qr" class="secondary">Copy link</button>
          </div>
        </aside>
      </div>
      <h2>Token journey</h2><ul>${token.history.map(event =>
        '<li>' + escape(event.event) + ' · ' + escape(time(event.time)) + '</li>').join('')}</ul>`;

    view.querySelector('#download-qr').onclick = () => downloadSvg(qrMarkup, `carequeue-${token.code}.svg`);
    view.querySelector('#copy-qr').onclick = async () => {
      try {
        await navigator.clipboard.writeText(trackingUrl);
        message('Tracking link copied to clipboard.');
      } catch {
        message('Tracking link: ' + trackingUrl);
      }
    };
    const cancel = view.querySelector('#cancel');
    if (cancel) cancel.onclick = () => modal('<h2>Cancel this token?</h2><p>Your place in the queue will be released.</p>', async () => {
      await api('/track/' + key, {});
      await refresh();
    });
  };
}

function renderHourlyChart(hourly, peakHours) {
  const peakSet = new Set(peakHours.map(h => h.hour));
  const max = Math.max(1, ...hourly.map(h => h.count));
  const width = 760;
  const height = 210;
  const barW = 24;
  const gap = 6;
  const baseY = 170;
  const maxBarH = 135;
  const bars = hourly.map((bucket, idx) => {
    const h = Math.round((bucket.count / max) * maxBarH);
    const x = 32 + idx * (barW + gap);
    const y = baseY - h;
    const fill = peakSet.has(bucket.hour) && bucket.count > 0 ? '#10363d' : '#08796e';
    return `<g>
      <rect x="${x}" y="${y}" width="${barW}" height="${Math.max(h, bucket.count ? 4 : 1)}" rx="3" fill="${bucket.count ? fill : '#d8e5e8'}">
        <title>${bucket.label}: ${bucket.count} token(s)</title>
      </rect>
      ${bucket.count ? `<text x="${x + barW / 2}" y="${y - 4}" text-anchor="middle" font-size="10" fill="#162941">${bucket.count}</text>` : ''}
      ${idx % 2 === 0 ? `<text x="${x + barW / 2}" y="${baseY + 16}" text-anchor="middle" font-size="10" fill="#526676">${String(bucket.hour).padStart(2, '0')}</text>` : ''}
    </g>`;
  }).join('');
  return `<div class="chart-wrap"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Hourly token volume chart">
    <line x1="28" y1="${baseY}" x2="${width - 10}" y2="${baseY}" stroke="#cbd8dc"/>
    ${bars}
  </svg></div>`;
}

function renderDoctorChart(doctorStats) {
  const max = Math.max(1, ...doctorStats.map(d => d.total));
  const rowH = 34;
  const height = Math.max(80, doctorStats.length * rowH + 20);
  const width = 720;
  const labelW = 190;
  const barArea = 420;
  const rows = doctorStats.map((doc, i) => {
    const y = 14 + i * rowH;
    const totalW = Math.round((doc.total / max) * barArea);
    const servedW = doc.total ? Math.round((doc.servedTotal / doc.total) * totalW) : 0;
    return `<g>
      <text x="${labelW - 10}" y="${y + 15}" text-anchor="end" font-size="12" fill="#162941">${escape(doc.name)}</text>
      <rect x="${labelW}" y="${y + 2}" width="${barArea}" height="18" rx="4" fill="#eef3f4"/>
      <rect x="${labelW}" y="${y + 2}" width="${totalW}" height="18" rx="4" fill="#7fc7bd"/>
      <rect x="${labelW}" y="${y + 2}" width="${servedW}" height="18" rx="4" fill="#08796e"/>
      <text x="${labelW + barArea + 10}" y="${y + 15}" font-size="12" fill="#354a5c">${doc.total} total (${doc.servedTotal} served, ${doc.waiting} waiting)</text>
    </g>`;
  }).join('');
  return `<div class="chart-wrap"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Doctor-wise patient volume chart">${rows}</svg></div>`;
}

async function staffPage(version) {
  try { await api('/staff/session'); }
  catch (error) {
    if (error.status !== 401) throw error;
    if (version !== routeVersion) return;
    app.innerHTML = `<section class="panel narrow"><h1>Reception sign-in</h1><form class="form">
      <label>Username<input name="username" autocomplete="username" required></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <button type="submit">Sign in</button></form></section>`;
    bindForm(app.querySelector('form'), async data => { await api('/staff/login', data); await route(); });
    return;
  }
  const {doctors} = await api('/doctors?sort=name');
  if (version !== routeVersion) return;
  doctorId ||= doctors[0].id;

  app.innerHTML = `
    <section class="panel">
      <div class="row space">
        <h1>Reception dashboard</h1>
        <button id="logout" class="secondary">Sign out</button>
      </div>
      <div class="tabs" role="tablist">
        <button type="button" class="${staffTab === 'queue' ? 'active' : 'secondary'}" data-tab="queue">Queues &amp; Doctor Availability</button>
        <button type="button" class="${staffTab === 'appointments' ? 'active' : 'secondary'}" data-tab="appointments">Appointments &amp; Arrivals</button>
        <button type="button" class="${staffTab === 'analytics' ? 'active' : 'secondary'}" data-tab="analytics">Hospital Analytics</button>
      </div>
      <div id="staff-controls"></div>
    </section>
    <div id="staff-body">Loading…</div>`;

  const controls = app.querySelector('#staff-controls');
  const body = app.querySelector('#staff-body');
  app.querySelector('#logout').onclick = safe(async () => { await api('/staff/logout', {}); await route(); });

  let findQuery = '';
  let aptDateFilter = '';
  let aptDoctorFilter = '';
  let aptStatusFilter = '';
  let lastRequest = 0;

  function renderControls() {
    if (staffTab === 'queue') {
      controls.innerHTML = `<div class="row">
        <label>Doctor queue<select id="staff-doctor"></select></label>
        <label>Find token (Hash Map O(1))<input id="token-search" value="${escape(findQuery)}" placeholder="Exact token code e.g. D1-001"></label>
      </div>`;
      const select = controls.querySelector('#staff-doctor');
      for (const doctor of doctors) select.add(new Option(doctor.name + ' · ' + doctor.specialty, doctor.id));
      select.value = doctorId;
      select.onchange = safe(async () => { doctorId = Number(select.value); findQuery = ''; controls.querySelector('#token-search').value = ''; await refresh(); });
      controls.querySelector('#token-search').oninput = safe(async event => { findQuery = event.target.value; await refresh(); });
    } else if (staffTab === 'appointments') {
      controls.innerHTML = `<div class="row">
        <label>Date<input id="apt-filter-date" type="date" value="${escape(aptDateFilter)}"></label>
        <label>Doctor<select id="apt-filter-doctor"><option value="">All doctors</option>
          ${doctors.map(d => `<option value="${d.id}">${escape(d.name)}</option>`).join('')}</select></label>
        <label>Status<select id="apt-filter-status"><option value="">All statuses</option>
          ${['Scheduled', 'Arrived', 'Completed', 'No-show', 'Cancelled'].map(s => `<option value="${s}">${s}</option>`).join('')}</select></label>
      </div>`;
      const dInput = controls.querySelector('#apt-filter-date');
      const docSel = controls.querySelector('#apt-filter-doctor');
      const stSel = controls.querySelector('#apt-filter-status');
      docSel.value = aptDoctorFilter;
      stSel.value = aptStatusFilter;
      dInput.onchange = safe(async () => { aptDateFilter = dInput.value; await refresh(); });
      docSel.onchange = safe(async () => { aptDoctorFilter = docSel.value; await refresh(); });
      stSel.onchange = safe(async () => { aptStatusFilter = stSel.value; await refresh(); });
    } else {
      controls.innerHTML = '<p class="small muted">Live operational metrics calculated from recorded queue and appointment data.</p>';
    }
  }

  app.querySelectorAll('[data-tab]').forEach(btn => {
    btn.onclick = safe(async () => {
      staffTab = btn.dataset.tab;
      app.querySelectorAll('[data-tab]').forEach(tab => {
        const active = tab.dataset.tab === staffTab;
        tab.className = active ? 'active' : 'secondary';
      });
      renderControls();
      await refresh();
    });
  });
  renderControls();

  refresh = async () => {
    const request = ++lastRequest;
    if (staffTab === 'queue') {
      const id = doctorId;
      const [directory, queue] = await Promise.all([
        api('/doctors'),
        api('/staff/doctor/' + id + '?' + new URLSearchParams({q: findQuery})),
      ]);
      if (!body.isConnected || request !== lastRequest || staffTab !== 'queue') return;
      const doctor = directory.doctors.find(item => item.id === id);
      const expanded = [...body.querySelectorAll('details[open]')].map(item => item.dataset.token);

      body.innerHTML = `
        <section class="panel">
          <h2>All Doctors Availability Dashboard</h2>
          <div class="table-wrap"><table><thead><tr>
            <th>Doctor</th><th>Specialty</th><th>Status</th><th>Waiting</th><th>Now serving</th><th>Update availability</th><th>Queue</th>
          </tr></thead><tbody>
            ${directory.doctors.map(doc => `<tr ${doc.id === id ? 'style="background:#f2faf8"' : ''}>
              <td><strong>${escape(doc.name)}</strong></td>
              <td>${escape(doc.specialty)}</td>
              <td><span class="tag ${statusClass(doc.status)}">${escape(doc.status)}</span></td>
              <td>${doc.waiting}</td>
              <td>${escape(doc.current || '—')}</td>
              <td><select class="compact-select" data-doc-status="${doc.id}" aria-label="Status for ${escape(doc.name)}">
                ${DOCTOR_STATUSES.map(st => `<option value="${st}" ${doc.status === st ? 'selected' : ''}>${st}</option>`).join('')}
              </select></td>
              <td><button type="button" class="secondary" data-select-doc="${doc.id}">${doc.id === id ? 'Selected' : 'Manage'}</button></td>
            </tr>`).join('')}
          </tbody></table></div>
        </section>
        <section id="staff-queue" class="panel">
          <div class="row space"><h2>${escape(doctor.name)} · Queue</h2>
            <span class="tag ${statusClass(doctor.status)}">${escape(doctor.status)}</span></div>
          <p>Now serving <strong>${escape(doctor.current || '—')}</strong> · Waiting <strong>${doctor.waiting}</strong> · Avg consultation <strong>${queue.avgDuration} min</strong></p>
          ${queue.active ? `<div class="banner-confirm row space">
            <div>
              <strong>Now serving: ${escape(queue.active.code)} · ${escape(queue.active.name)}</strong>
              <p class="small muted">${escape(queue.active.status)} · ${escape(queue.active.reason)}</p>
            </div>
            <div class="actions">
              ${queue.active.status === 'Called' ? `<button type="button" data-action="start" data-id="${queue.active.id}">Start consultation</button>` : ''}
              <button type="button" data-action="complete" data-id="${queue.active.id}">Complete</button>
              ${queue.active.status === 'Called' ? `<button type="button" class="secondary" data-action="missed" data-id="${queue.active.id}">Mark missed</button>` : ''}
            </div>
          </div>` : ''}
          <div class="chips">${['Waiting', 'Completed', 'Missed', 'Cancelled'].map(status =>
            '<span class="tag">' + status + ' ' + (queue.counts[status] || 0) + '</span>').join('')}</div>
          <div class="actions">
            <button id="next" ${!doctor.available || doctor.current || !doctor.waiting ? 'disabled' : ''}>Call next</button>
            <button id="availability" class="secondary">${doctor.available ? 'Pause queue' : 'Resume queue'}</button>
          </div>
          ${queue.tokens.map(token => staffToken(token, expanded.includes(String(token.id)))).join('') || '<p>No matching tokens.</p>'}
        </section>`;

      body.querySelectorAll('[data-doc-status]').forEach(sel => {
        sel.onchange = safe(async () => {
          await api('/staff/doctor/' + sel.dataset.docStatus, {action: 'status', status: sel.value});
          message('Doctor availability updated to ' + sel.value + '.');
          await refresh();
        });
      });
      body.querySelectorAll('[data-select-doc]').forEach(btn => {
        btn.onclick = safe(async () => {
          doctorId = Number(btn.dataset.selectDoc);
          const sel = controls.querySelector('#staff-doctor');
          if (sel) sel.value = doctorId;
          await refresh();
        });
      });
      body.querySelector('#next').onclick = safe(async event => {
        event.target.disabled = true;
        try {
          const result = await api('/staff/doctor/' + id, {action: 'next'});
          message('Called ' + result.code + '.');
        } finally { await refresh(); }
      });
      body.querySelector('#availability').onclick = safe(async () => {
        await api('/staff/doctor/' + id, {action: 'availability', available: !doctor.available});
        await refresh();
      });
      body.querySelectorAll('[data-action]').forEach(button => {
        button.onclick = () => staffAction(button.dataset.action, Number(button.dataset.id));
      });
    } else if (staffTab === 'appointments') {
      const params = new URLSearchParams();
      if (aptDateFilter) params.set('date', aptDateFilter);
      if (aptDoctorFilter) params.set('doctor', aptDoctorFilter);
      if (aptStatusFilter) params.set('status', aptStatusFilter);
      const {appointments} = await api('/staff/appointments?' + params);
      if (!body.isConnected || request !== lastRequest || staffTab !== 'appointments') return;

      body.innerHTML = `<section class="panel">
        <h2>Upcoming Appointments &amp; Arrivals</h2>
        <div class="table-wrap"><table><thead><tr>
          <th>Code</th><th>Patient</th><th>Doctor</th><th>Date &amp; Time</th><th>Reason</th><th>Status</th><th>Manage arrival</th>
        </tr></thead><tbody>
          ${appointments.map(apt => `<tr>
            <td><strong>${escape(apt.code)}</strong><br><span class="small muted">${escape(apt.confirmation)}${apt.tokenCode ? ' · ' + escape(apt.tokenCode) : ''}</span></td>
            <td>${escape(apt.patientName)}</td>
            <td>${escape(apt.doctor)}<br><span class="small muted">${escape(apt.department)}</span></td>
            <td>${escape(apt.slotDate)} · <strong>${escape(apt.slotTime)}</strong></td>
            <td>${escape(apt.reason)}</td>
            <td><span class="tag ${statusClass(apt.status)}">${escape(apt.status)}</span></td>
            <td><div class="actions">
              ${apt.status === 'Scheduled' ? `<button type="button" data-apt-id="${apt.id}" data-apt-action="arrive">Mark arrived</button>
                <button type="button" class="secondary" data-apt-id="${apt.id}" data-apt-action="noshow">No-show</button>
                <button type="button" class="secondary" data-apt-id="${apt.id}" data-apt-action="cancel">Cancel</button>` : ''}
              ${apt.status === 'Arrived' ? `<button type="button" data-apt-id="${apt.id}" data-apt-action="complete">Complete</button>
                <button type="button" class="secondary" data-apt-id="${apt.id}" data-apt-action="cancel">Cancel</button>` : ''}
            </div></td>
          </tr>`).join('') || '<tr><td colspan="7">No appointments match the current filters.</td></tr>'}
        </tbody></table></div>
      </section>`;

      body.querySelectorAll('[data-apt-action]').forEach(btn => {
        btn.onclick = safe(async () => {
          await api('/staff/appointment/' + btn.dataset.aptId, {action: btn.dataset.aptAction});
          message('Appointment status updated.');
          await refresh();
        });
      });
    } else if (staffTab === 'analytics') {
      const data = await api('/staff/analytics');
      if (!body.isConnected || request !== lastRequest || staffTab !== 'analytics') return;
      const s = data.summary;
      const peakText = data.peakHours.length
        ? data.peakHours.map(h => `${h.label} (${h.count})`).join(', ')
        : 'No token traffic yet';

      body.innerHTML = `
        <div class="kpi-grid">
          <article class="kpi-card"><span class="small muted">Patients served today</span><div class="kpi-value">${s.servedToday}</div><span class="small muted">All-time served: ${s.totalServed}</span></article>
          <article class="kpi-card"><span class="small muted">Currently waiting</span><div class="kpi-value">${s.currentlyWaiting}</div><span class="small muted">In consultation/called: ${s.inConsultation}</span></article>
          <article class="kpi-card"><span class="small muted">Average waiting time</span><div class="kpi-value">${s.averageWaitMinutes !== null ? s.averageWaitMinutes + ' min' : '—'}</div><span class="small muted">Token issue to call/start</span></article>
          <article class="kpi-card"><span class="small muted">Avg consultation duration</span><div class="kpi-value">${s.averageConsultationMinutes !== null ? s.averageConsultationMinutes + ' min' : '—'}</div><span class="small muted">Completed consultations</span></article>
          <article class="kpi-card"><span class="small muted">Cancelled tokens</span><div class="kpi-value">${s.cancelledTokens}</div><span class="small muted">Today: ${s.cancelledToday} · Missed: ${s.missedTokens}</span></article>
          <article class="kpi-card"><span class="small muted">Appointments</span><div class="kpi-value">${data.appointments.Scheduled + data.appointments.Arrived}</div><span class="small muted">Scheduled: ${data.appointments.Scheduled} · Arrived: ${data.appointments.Arrived}</span></article>
        </div>
        <section class="panel">
          <div class="row space"><h2>Peak hospital hours</h2><span class="tag">Peak: ${escape(peakText)}</span></div>
          ${renderHourlyChart(data.hourly, data.peakHours)}
        </section>
        <section class="panel">
          <h2>Doctor-wise patient volume</h2>
          <p class="small muted">Dark teal shows completed consultations; light teal shows total tokens.</p>
          ${renderDoctorChart(data.doctorStats)}
        </section>
        <section class="panel">
          <h2>Doctor-wise statistics</h2>
          <div class="table-wrap"><table><thead><tr>
            <th>Doctor</th><th>Specialty</th><th>Status</th><th>Served today</th><th>Total served</th><th>Waiting</th><th>Cancelled</th><th>Avg wait</th><th>Avg consult</th>
          </tr></thead><tbody>
            ${data.doctorStats.map(doc => `<tr>
              <td><strong>${escape(doc.name)}</strong></td>
              <td>${escape(doc.specialty)}</td>
              <td><span class="tag ${statusClass(doc.status)}">${escape(doc.status)}</span></td>
              <td>${doc.servedToday}</td>
              <td>${doc.servedTotal}</td>
              <td>${doc.waiting}</td>
              <td>${doc.cancelled}</td>
              <td>${doc.avgWaitMinutes !== null ? doc.avgWaitMinutes + ' min' : '—'}</td>
              <td>${doc.avgConsultationMinutes !== null ? doc.avgConsultationMinutes + ' min' : '—'}</td>
            </tr>`).join('')}
          </tbody></table></div>
        </section>`;
    }
  };
}

function staffToken(token, expanded) {
  const actions = {
    Waiting: [['priority', 'Set priority'], ['cancel', 'Cancel']],
    Called: [['start', 'Start consultation'], ['complete', 'Complete'], ['missed', 'Mark missed'], ['cancel', 'Cancel']],
    'In consultation': [['complete', 'Complete']],
    Missed: [['requeue', 'Requeue']],
  }[token.status] || [];
  const waitInfo = token.ahead === undefined
    ? ''
    : ` · ${token.ahead} ahead${token.estimate ? ' · Est. ' + estimate(token.estimate) : ''}`;
  const aptBadge = token.appointmentCode ? ` · ${token.appointmentCode} (${token.slotDate} ${token.slotTime})` : '';
  return `<article class="token-row"><div class="row space"><strong>${escape(token.code)} · ${escape(token.name)}${escape(aptBadge)}</strong>
    <span class="tag ${statusClass(token.status)}">${escape(token.status)}${token.priority ? ' · Priority ' + token.priority : ''}</span></div>
    <p class="muted">${escape(token.reason)}${waitInfo}</p>
    <div class="actions">${actions.map(([key, label]) =>
      `<button class="secondary" data-action="${key}" data-id="${token.id}">${label}</button>`).join('')}</div>
    <details data-token="${token.id}" ${expanded ? 'open' : ''}><summary>Activity</summary><ul>
      ${token.history.map(event => '<li>' + escape(event.event + ' · ' + event.actor + ' · ' + time(event.time)) +
        (event.note ? ' · ' + escape(event.note) : '') + '</li>').join('')}</ul></details></article>`;
}

function staffAction(action, id) {
  const title = {priority: 'Set token priority', cancel: 'Cancel token?', start: 'Start consultation?',
    missed: 'Mark token missed?', complete: 'Complete consultation?', requeue: 'Return token to the queue?'};
  const fields = action === 'priority' ? `<label>Priority<select name="priority"><option value="1">Priority 1</option>
    <option value="2">Priority 2 · higher</option><option value="0">Remove priority</option></select></label>
    <label>Reason<input name="note" required maxlength="250"></label>` : '';
  modal('<h2>' + title[action] + '</h2>' + fields, async data => {
    await api('/staff/token/' + id, {action, ...data, priority: Number(data.priority ?? 0)});
    await refresh();
  });
}

function demoPage() {
  let tokens;
  let next;
  let active;
  let missed;
  function reset() {
    next = 4;
    active = null;
    missed = null;
    tokens = [1, 2, 3].map(position => ({position, code: 'DEMO-' + position, priority: position === 3 ? 1 : 0}));
    render('A priority token is already waiting. Call next to see which token is served first.');
  }
  function render(explanation) {
    const {fifo, heap, order} = queueSnapshot(tokens);
    const labels = list => list.map(token => escape(token.code)).join(' → ') || 'Empty';
    app.innerHTML = `<section class="hero"><h1>Queue simulation</h1><p>Run queue operations on fictional tokens. Hospital queues are unaffected.</p></section>
      <section class="panel"><div class="actions">
      <button data-demo="add">Issue token</button><button data-demo="call" ${active || !order.length ? 'disabled' : ''}>Call next</button>
      <button data-demo="finish" ${active ? '' : 'disabled'}>Complete called token</button>
      <button data-demo="miss" ${active && !missed ? '' : 'disabled'}>Mark called token missed</button>
      <button data-demo="requeue" ${missed ? '' : 'disabled'}>Requeue missed</button>
      <button class="secondary" data-demo="reset">Reset demo</button></div>
      <p role="status">${escape(explanation)}</p><p>Now called · ${escape(active?.code || '—')} | Missed · ${escape(missed?.code || '—')}</p></section>
      <div class="grid metrics"><article class="panel"><h2>Linked FIFO queue</h2><p>${labels(fifo)}</p></article>
      <article class="panel"><h2>Binary heap array</h2><p>${labels(heap)}</p></article>
      <article class="panel"><h2>Upcoming service order</h2><p>${labels(order)}</p></article></div>
      <section class="panel"><h2>Waiting tokens</h2>${tokens.map(token =>
        `<div class="token-row row space"><strong>${escape(token.code)}</strong><div class="actions">
        <button class="secondary" data-demo="priority" data-position="${token.position}">${token.priority ? 'Remove priority' : 'Assign priority'}</button>
        <button class="secondary" data-demo="cancel" data-position="${token.position}">Cancel</button></div></div>`).join('') || '<p>No tokens waiting.</p>'}</section>
      <section class="panel"><h2>DSA concepts active in CareQueue</h2>
        <div class="table-wrap"><table><thead><tr><th>Data Structure / Algorithm</th><th>Live CareQueue Application</th></tr></thead><tbody>
          <tr><td><strong>Singly Linked List</strong></td><td>Regular FIFO patient queue and token event history</td></tr>
          <tr><td><strong>Binary Heap</strong></td><td>Priority-based queue ordering (higher priority, FIFO tie-break)</td></tr>
          <tr><td><strong>Hash Map</strong></td><td>O(1) staff exact-token lookup and booked slot checks</td></tr>
          <tr><td><strong>Specialty Tree</strong></td><td>Hospital → Department → Doctor navigation &amp; appointment selector</td></tr>
          <tr><td><strong>Merge Sort</strong></td><td>Stable sorting of doctors by wait estimate, queue length, or volume</td></tr>
          <tr><td><strong>Linear Search</strong></td><td>Partial doctor name and specialty filtering</td></tr>
        </tbody></table></div>
      </section>`;
    app.querySelectorAll('[data-demo]').forEach(button => {
      button.onclick = () => {
        const token = tokens.find(item => item.position === Number(button.dataset.position));
        switch (button.dataset.demo) {
          case 'reset': return reset();
          case 'add':
            tokens.push({position: next, code: 'DEMO-' + next, priority: 0});
            next++;
            return render('The new token joins the tail of the regular queue.');
          case 'call':
            [active] = order;
            tokens = tokens.filter(item => item !== active);
            return render(active.priority ? 'Call next takes the binary heap root.' : 'Call next takes the head of the linked queue.');
          case 'finish':
            active = null;
            return render('The active slot is available for the next token.');
          case 'miss':
            missed = active;
            active = null;
            return render('The missed token waits outside the service order until requeued.');
          case 'requeue':
            tokens.push({...missed, position: next++, priority: 0});
            missed = null;
            return render('The missed token returns to the tail of the linked queue.');
          case 'priority':
            token.priority = token.priority ? 0 : 1;
            return render(token.priority ? 'The token moves to the priority heap.' : 'The token returns to FIFO using its original queue entry.');
          case 'cancel':
            tokens = tokens.filter(item => item !== token);
            return render('Cancellation removes the token from the service order.');
        }
      };
    });
  }
  reset();
}

async function route() {
  const version = ++routeVersion;
  refresh = async () => {};
  message();
  if (dialog.open) dialog.close();
  const [page, key] = location.hash.slice(1).split('/');
  if (page === 'signin') patientSignIn('doctors');
  else if (page === 'appointments') await appointmentsPage(version);
  else if (page === 'track' && key) trackPage(key);
  else if (page === 'track') await patientAccountPage(version);
  else if (page === 'staff') await staffPage(version);
  else if (page === 'demo') demoPage();
  else doctorsPage();
  if (version === routeVersion) await refresh();
}

window.addEventListener('hashchange', safe(route));
const updates = new EventSource('/api/events');
updates.onopen = () => { connected = true; safe(refresh)(); };
updates.onerror = () => { connected = false; safe(refresh)(); };
updates.addEventListener('queue', () => safe(refresh)());
setInterval(() => {
  if (!connected || location.hash.startsWith('#track')) safe(refresh)();
}, 8000);
safe(route)();
