import {queueSnapshot} from '/structures.js';
import {queueNotification, desktopAlert} from '/notifications.js';

const app = document.querySelector('#app');
const notice = document.querySelector('#notice');
const dialog = document.querySelector('#dialog');
const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
const time = value => new Date(value).toLocaleString();
const estimate = value => value ? value.join('–') + ' min' : 'Queue paused';
let routeVersion = 0;
let refresh = async () => {};
let doctorId;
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

function modal(html, handler) {
  dialog.innerHTML = '<form class="form">' + html +
    '<div class="actions"><button type="submit">Confirm</button><button type="button" class="secondary">Close</button></div></form>';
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

function doctorsPage() {
  app.innerHTML = `
    <section class="hero"><h1>Find a doctor. Track your turn.</h1>
      <p>Get a hospital token before visiting reception and follow your place in the queue.</p>
      <a class="tag" href="#track">Already have a token? Track it</a></section>
    <details class="panel"><summary>Find a specialty by symptom</summary>
      <form id="symptoms" class="form narrow"><label>Describe your symptoms
      <input required name="symptom" maxlength="180" placeholder="e.g. skin rash"></label>
      <p class="muted small">Uses keyword matching for department suggestions. A clinician assesses symptoms and urgency.</p>
      <div><button type="submit">Suggest a specialty</button></div><div id="suggestion" role="status"></div></form></details>
    <section class="panel"><h2>Find a doctor</h2><div class="row">
      <label>Search<input id="search" placeholder="Doctor or specialty"></label>
      <label>Specialty<select id="specialty"><option value="">All specialties</option></select></label>
      <label>Sort by<select id="sort"><option value="wait">Estimated wait</option><option value="name">Doctor name</option></select></label>
    </div></section><div id="doctor-list" class="grid">Loading doctors…</div>`;
  const search = app.querySelector('#search');
  const specialty = app.querySelector('#specialty');
  const sort = app.querySelector('#sort');
  const list = app.querySelector('#doctor-list');
  let lastRequest = 0;
  refresh = async () => {
    const request = ++lastRequest;
    const params = new URLSearchParams({q: search.value, specialty: specialty.value, sort: sort.value});
    const {doctors, specialties} = await api('/doctors?' + params);
    if (request !== lastRequest || !list.isConnected) return;
    if (specialty.options.length === 1) {
      for (const name of specialties) specialty.add(new Option(name, name));
    }
    const shortest = new Map();
    for (const doctor of doctors) if (doctor.available) {
      const previous = shortest.get(doctor.specialty);
      if (!previous || previous.estimate[1] > doctor.estimate[1]) shortest.set(doctor.specialty, doctor);
    }
    list.innerHTML = doctors.map(doctor => `
      <article class="panel"><span class="tag ${doctor.available ? '' : 'paused'}">${doctor.available ? 'Available' : 'Unavailable'}</span>
      <h3>${escape(doctor.name)}</h3><p class="muted">${escape(doctor.specialty)}</p>
      <p><strong>${doctor.waiting}</strong> waiting · <strong>${estimate(doctor.estimate)}</strong></p>
      ${shortest.get(doctor.specialty) === doctor && doctors.filter(item => item.available && item.specialty === doctor.specialty).length > 1
        ? '<p class="small">Shortest estimated wait in this specialty</p>' : ''}
      <button data-id="${doctor.id}" ${doctor.available ? '' : 'disabled'}>Get token</button></article>`).join('') || '<p>No doctors match your search.</p>';
    list.querySelectorAll('button').forEach(button => {
      button.onclick = safe(() => book(doctors.find(doctor => doctor.id === Number(button.dataset.id))));
    });
  };
  search.oninput = specialty.onchange = sort.onchange = safe(refresh);
  bindForm(app.querySelector('#symptoms'), async ({symptom}) => {
    const text = symptom.toLowerCase();
    const suggested = [
      ['Dermatology', /\b(rash|itching|acne|eczema)\b/],
      ['Orthopedics', /\b(knee pain|back pain|joint pain|sprain)\b/],
      ['Pediatrics', /\b(child|baby|infant|toddler)\b/],
    ].filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
    if (!suggested.length) suggested.push('General Medicine');
    app.querySelector('#suggestion').textContent = 'Suggested departments · ' + suggested.join(', ');
    if ([...specialty.options].some(option => option.value === suggested[0])) specialty.value = suggested[0];
    await refresh();
  });
}

function patientSignIn(destination = 'track') {
  let registering = false;
  function render() {
    app.innerHTML = `<section class="panel narrow"><h1>${registering ? 'Create patient account' : 'Patient sign-in'}</h1>
      <p class="muted">Sign in to book a token and view your own queue updates.</p>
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
    view.innerHTML = `<div class="row space"><h1>My account</h1>
      <button id="patient-logout" class="secondary">Sign out</button></div>
      <p>Signed in as <strong>${escape(account.name)}</strong>. <a href="#doctors">Find a doctor</a></p>
      <h2>Notifications</h2>
      ${account.notifications.length ? '<ul>' + account.notifications.map(item =>
        `<li><a href="#track/${escape(item.key)}">${escape(item.code)}</a> · ${escape(item.event)} · ${escape(time(item.time))}</li>`
      ).join('') + '</ul>' : '<p class="muted">Called and missed tokens will appear here.</p>'}
      <h2>My tokens</h2>
      ${account.tokens.map(token => `<article class="token-row row space"><div>
        <a href="#track/${escape(token.key)}"><strong>${escape(token.code)}</strong></a> · ${escape(token.doctor)}</div>
        <span class="tag">${escape(token.status)}</span></article>`).join('') || '<p class="muted">No tokens yet.</p>'}`;
    view.querySelector('#patient-logout').onclick = safe(async () => {
      await api('/patient/logout', {});
      await route();
    });
  };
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
    view.innerHTML = `<div class="row space"><span class="tag">${escape(token.status)}</span>
      <span class="muted small">${connected ? 'Live updates' : 'Reconnecting · polling every 8 seconds'}</span></div>
      <div class="token">${escape(token.code)}</div><p>${escape(token.doctor)}</p><p>Reason for consultation · ${escape(token.reason)}</p>
      <div class="grid metrics">
        <div><strong>Now serving</strong><p>${escape(token.current || '—')}</p></div>
        <div><strong>Waiting ahead</strong><p>${token.ahead ?? '—'}</p></div>
        <div><strong>Estimated wait</strong><p>${token.ahead === null ? '—' : estimate(token.estimate)}</p></div>
      </div>
      ${token.ahead !== null && token.available && token.ahead < 2 ? '<p><strong>Your turn is approaching.</strong></p>' : ''}
      ${token.status === 'Called' ? '<p><strong>Your token has been called. Please report to reception.</strong></p>' : ''}
      ${token.ahead !== null && token.available ? '<p class="small muted">Estimates use recent consultation durations and the current queue order.</p>' : ''}
      <div class="actions"><a href="#track">Back to my account</a>
      ${token.status === 'Waiting' ? '<button id="cancel" class="secondary">Cancel token</button>' : ''}</div>
      <h2>Token journey</h2><ul>${token.history.map(event =>
        '<li>' + escape(event.event) + ' · ' + escape(time(event.time)) + '</li>').join('')}</ul>`;
    const cancel = view.querySelector('#cancel');
    if (cancel) cancel.onclick = () => modal('<h2>Cancel this token?</h2><p>Your place in the queue will be released.</p>', async () => {
      await api('/track/' + key, {});
      await refresh();
    });
  };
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
  app.innerHTML = `<section class="panel"><div class="row space"><h1>Reception dashboard</h1>
    <button id="logout" class="secondary">Sign out</button></div><div class="row">
    <label>Doctor<select id="staff-doctor"></select></label>
    <label>Find token<input id="token-search" placeholder="Exact token number"></label></div>
    </section><section id="staff-queue" class="panel">Loading queue…</section>`;
  const select = app.querySelector('#staff-doctor');
  const find = app.querySelector('#token-search');
  const view = app.querySelector('#staff-queue');
  for (const doctor of doctors) select.add(new Option(doctor.name + ' · ' + doctor.specialty, doctor.id));
  select.value = doctorId;
  let lastRequest = 0;
  refresh = async () => {
    const request = ++lastRequest;
    const id = doctorId;
    const [directory, queue] = await Promise.all([
      api('/doctors'), api('/staff/doctor/' + id + '?' + new URLSearchParams({q: find.value})),
    ]);
    if (!view.isConnected || request !== lastRequest) return;
    const doctor = directory.doctors.find(item => item.id === id);
    const expanded = [...view.querySelectorAll('details[open]')].map(item => item.dataset.token);
    view.innerHTML = `<div class="row space"><h2>${escape(doctor.name)}</h2><span class="tag">${doctor.available ? 'Available' : 'Paused'}</span></div>
      <p>Now serving <strong>${escape(doctor.current || '—')}</strong></p>
      <div class="chips">${['Waiting', 'Completed', 'Missed', 'Cancelled'].map(status =>
        '<span class="tag">' + status + ' ' + (queue.counts[status] || 0) + '</span>').join('')}</div>
      <div class="actions"><button id="next" ${!doctor.available || doctor.current || !doctor.waiting ? 'disabled' : ''}>Call next</button>
      <button id="availability" class="secondary">${doctor.available ? 'Pause queue' : 'Resume queue'}</button></div>
      ${queue.tokens.map(token => staffToken(token, expanded.includes(String(token.id)))).join('') || '<p>No matching tokens.</p>'}`;
    view.querySelector('#next').onclick = safe(async event => {
      event.target.disabled = true;
      try {
        const result = await api('/staff/doctor/' + id, {action: 'next'});
        message('Called ' + result.code + '.');
      } finally { await refresh(); }
    });
    view.querySelector('#availability').onclick = safe(async () => {
      await api('/staff/doctor/' + id, {action: 'availability', available: !doctor.available});
      await refresh();
    });
    view.querySelectorAll('[data-action]').forEach(button => {
      button.onclick = () => staffAction(button.dataset.action, Number(button.dataset.id));
    });
  };
  select.onchange = safe(async () => { doctorId = Number(select.value); find.value = ''; await refresh(); });
  find.oninput = safe(refresh);
  app.querySelector('#logout').onclick = safe(async () => { await api('/staff/logout', {}); await route(); });
}

function staffToken(token, expanded) {
  const actions = {
    Waiting: [['priority', 'Set priority'], ['cancel', 'Cancel']],
    Called: [['start', 'Start consultation'], ['missed', 'Mark missed'], ['cancel', 'Cancel']],
    'In consultation': [['complete', 'Complete']],
    Missed: [['requeue', 'Requeue']],
  }[token.status] || [];
  return `<article class="token-row"><div class="row space"><strong>${escape(token.code)} · ${escape(token.name)}</strong>
    <span class="tag">${escape(token.status)}${token.priority ? ' · Priority ' + token.priority : ''}</span></div>
    <p class="muted">${escape(token.reason)}${token.ahead === undefined ? '' : ' · ' + token.ahead + ' ahead'}</p>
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
        <button class="secondary" data-demo="cancel" data-position="${token.position}">Cancel</button></div></div>`).join('') || '<p>No tokens waiting.</p>'}</section>`;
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
