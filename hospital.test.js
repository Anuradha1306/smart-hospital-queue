import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {mergeSort} from './structures.js';
import {localDateString} from './store.js';

test('merge sort preserves the order of ties', () => {
  const words = ['a1', 'b1', 'a2'];
  assert.deepEqual(mergeSort(words, (a, b) => a[0].localeCompare(b[0])), ['a1', 'a2', 'b1']);
});

test('HTTP patient and staff workflows persist through restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'carequeue-'));
  let child;
  let url;
  let cookie;
  let patient;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => { await stop(); await rm(dir, {recursive: true, force: true}); });
  async function start() {
    child = spawn(process.execPath, ['server.js'], {
      env: {...process.env, HOST: '127.0.0.1', PORT: '0', STAFF_PASSWORD: 'test-password', HOSPITAL_DB: join(dir, 'test.db')},
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const listening = await Promise.race([
      once(child.stdout, 'data').then(([data]) => data.toString()),
      once(child, 'exit').then(([code]) => { throw new Error('Server exited ' + code); }),
    ]);
    url = listening.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  }
  async function request(path, data, staff = false) {
    const headers = {};
    if (staff && cookie) headers.cookie = cookie;
    else if (patient) headers.cookie = patient;
    if (data !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(url + path, {method: data === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(data)});
    return {status: response.status, headers: response.headers, data: await response.json()};
  }
  async function signIn() {
    const login = await request('/api/staff/login', {username: 'reception', password: 'test-password'});
    assert.equal(login.status, 200);
    cookie = login.headers.get('set-cookie').split(';')[0];
  }
  async function patientSession(action, username) {
    const response = await request('/api/patient/' + action, {name: 'Demo Patient', username, password: 'test-password'});
    assert.equal(response.status, action === 'register' ? 201 : 200);
    return response.headers.get('set-cookie').split(';')[0];
  }
  const staffDoctor = (id, data) => request('/api/staff/doctor/' + id, data, true);
  const staffToken = (id, action, options) => request('/api/staff/token/' + id, {action, ...options}, true);
  const issue = (doctor, name, key = randomUUID()) => request('/api/token', {doctor, name, reason: 'Demo', request: key});
  const track = key => request('/api/track/' + key);

  await start();
  assert.equal((await fetch(url + '/')).status, 200);
  assert.equal((await fetch(url + '/qr.js')).status, 200);
  assert.equal((await request('/api/staff/doctor/1')).status, 401);
  assert.equal((await request('/api/staff/analytics')).status, 401);
  await signIn();

  assert.equal((await issue(1, 'No account')).status, 401);
  patient = await patientSession('register', 'patient-one');

  const stream = await fetch(url + '/api/events');
  const reader = stream.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /connected/);
  const requestKey = randomUUID();
  const [first, duplicate] = await Promise.all([issue(1, 'Patient A', requestKey), issue(1, 'Patient A', requestKey)]);
  assert.equal(first.status, 201);
  assert.equal(first.data.key, duplicate.data.key);
  assert.match(Buffer.from((await reader.read()).value).toString(), /event: queue/);
  await reader.cancel();

  const second = (await issue(1, 'Patient B')).data.key;
  const third = (await issue(1, 'Patient C')).data.key;
  const other = (await issue(2, 'Patient D')).data.key;
  assert.equal((await track(second)).data.ahead, 1);
  assert.equal((await track(other)).data.ahead, 0);

  // Patient dashboard includes estimated wait and position for waiting tokens
  const accountBefore = (await request('/api/patient/account')).data;
  const secondSummary = accountBefore.tokens.find(t => t.key === second);
  assert.equal(secondSummary.ahead, 1);
  assert.ok(Array.isArray(secondSummary.estimate) && secondSummary.estimate.length === 2);

  const initial = (await staffDoctor(1)).data.tokens;
  assert.equal(initial.length, 3);
  for (const token of initial.slice(1).reverse()) {
    assert.equal((await staffToken(token.id, 'priority', {priority: 2, note: 'Demo reason'})).status, 200);
  }
  assert.equal((await track(second)).data.ahead, 0);
  assert.equal((await track(third)).data.ahead, 1);
  assert.equal((await track(first.data.key)).data.ahead, 2);
  assert.equal((await request('/api/track/' + third, {})).status, 200);
  assert.equal((await track(first.data.key)).data.ahead, 1);

  const calls = await Promise.all([staffDoctor(1, {action: 'next'}), staffDoctor(1, {action: 'next'})]);
  assert.deepEqual(calls.map(call => call.status).sort(), [200, 409]);
  assert.equal((await track(second)).data.status, 'Called');
  assert.equal((await request('/api/patient/account')).data.notifications[0].event, 'Called');

  patient = await patientSession('register', 'patient-two');
  assert.equal((await track(second)).status, 404);
  assert.equal((await request('/api/track/' + first.data.key, {})).status, 404);
  const privateAccount = (await request('/api/patient/account')).data;
  assert.deepEqual(privateAccount.tokens, []);
  assert.deepEqual(privateAccount.notifications, []);
  assert.equal((await request('/api/patient/logout', {})).status, 200);
  assert.equal((await request('/api/patient/account')).status, 401);

  patient = await patientSession('login', 'patient-one');
  assert.equal((await staffToken(initial[1].id, 'missed')).status, 200);
  assert.equal((await staffToken(initial[1].id, 'requeue')).status, 200);
  assert.equal((await track(second)).data.ahead, 1);

  // Doctor availability dashboard statuses: Busy still allows tokens, On break pauses
  await staffDoctor(1, {action: 'status', status: 'Busy'});
  let doc1 = (await request('/api/doctors')).data.doctors.find(d => d.id === 1);
  assert.equal(doc1.status, 'Busy');
  assert.equal(doc1.available, 1);

  await staffDoctor(1, {action: 'availability', available: false});
  doc1 = (await request('/api/doctors')).data.doctors.find(d => d.id === 1);
  assert.equal(doc1.status, 'On break');
  assert.equal((await issue(1, 'Unavailable')).status, 409);
  assert.equal((await staffDoctor(1, {action: 'next'})).status, 409);
  assert.equal((await track(second)).data.estimate, null);
  assert.ok((await request('/api/patient/account')).data.notifications.some(n => n.event === 'Doctor unavailable'));

  // Appointment booking produces a tracking link & linked queue token
  const today = localDateString();
  const slotsBefore = (await request(`/api/appointments/slots?doctor=1&date=${today}`)).data;
  assert.ok(slotsBefore.slots.some(s => s.time === '10:00' && s.available));
  const aptReq = randomUUID();
  const booked = await request('/api/appointments', {
    doctor: 1, slotDate: today, slotTime: '10:00', reason: 'Follow-up checkup', request: aptReq,
  });
  assert.equal(booked.status, 201);
  assert.equal(booked.data.appointment.code, 'APT-001');
  assert.equal(booked.data.appointment.status, 'Scheduled');
  assert.ok(booked.data.appointment.trackingKey);
  assert.ok(booked.data.appointment.tokenCode);
  assert.equal((await track(booked.data.appointment.trackingKey)).data.ahead, 2);
  // Idempotent booking returns same appointment & tracking key
  const bookedDup = await request('/api/appointments', {
    doctor: 1, slotDate: today, slotTime: '10:00', reason: 'Follow-up checkup', request: aptReq,
  });
  assert.equal(bookedDup.data.appointment.id, booked.data.appointment.id);
  assert.equal(bookedDup.data.appointment.trackingKey, booked.data.appointment.trackingKey);
  // Different request for same slot fails with 409
  const conflict = await request('/api/appointments', {
    doctor: 1, slotDate: today, slotTime: '10:00', reason: 'Another patient', request: randomUUID(),
  });
  assert.equal(conflict.status, 409);
  // Existing walk-in positions ahead of the new appointment are preserved
  assert.equal((await track(second)).data.ahead, 1);

  // Reception manages appointment arrivals and syncs token state
  const staffApts = (await request('/api/staff/appointments?date=' + today, undefined, true)).data.appointments;
  assert.equal(staffApts.length, 1);
  assert.equal((await request('/api/staff/appointment/' + booked.data.appointment.id, {action: 'arrive'}, true)).status, 200);
  assert.equal((await request('/api/staff/appointment/' + booked.data.appointment.id, {action: 'complete'}, true)).status, 200);
  const myApts = (await request('/api/patient/appointments')).data.appointments;
  assert.equal(myApts[0].status, 'Completed');
  assert.equal((await track(booked.data.appointment.trackingKey)).data.status, 'Completed');

  await stop();
  await start();
  await signIn();
  assert.equal((await track(second)).status, 401);
  patient = await patientSession('login', 'patient-one');
  assert.equal((await track(second)).data.ahead, 1);
  assert.equal((await track(third)).data.status, 'Cancelled');
  await staffDoctor(1, {action: 'availability', available: true});
  assert.equal((await staffDoctor(1, {action: 'next'})).status, 200);
  assert.equal((await staffToken(initial[0].id, 'start')).status, 200);
  assert.equal((await staffToken(initial[0].id, 'complete')).status, 200);
  assert.equal((await track(first.data.key)).data.status, 'Completed');

  // Book two consecutive appointments on doctor 3, verify waiting count, call next, complete, and call next again
  const apt2 = (await request('/api/appointments', {
    doctor: 3, slotDate: today, slotTime: '11:00', reason: 'Skin check 1', request: randomUUID(),
  })).data.appointment;
  const apt3 = (await request('/api/appointments', {
    doctor: 3, slotDate: today, slotTime: '11:30', reason: 'Skin check 2', request: randomUUID(),
  })).data.appointment;
  const doc3Queue = (await staffDoctor(3)).data;
  assert.equal(doc3Queue.counts.Waiting, 2);
  const next3 = await staffDoctor(3, {action: 'next'});
  assert.equal(next3.status, 200);
  assert.equal(next3.data.code, apt2.tokenCode);
  assert.equal((await staffDoctor(3)).data.active.code, apt2.tokenCode);
  assert.equal((await staffToken(doc3Queue.tokens.find(tok => tok.code === apt2.tokenCode).id, 'complete')).status, 200);
  // After completing first appointment's token, Call next works immediately for the second
  const next3b = await staffDoctor(3, {action: 'next'});
  assert.equal(next3b.status, 200);
  assert.equal(next3b.data.code, apt3.tokenCode);

  // Hospital analytics dashboard reflects real data
  const analytics = (await request('/api/staff/analytics', undefined, true)).data;
  assert.equal(analytics.summary.servedToday, 3); // APT-001, first (D1-001), apt2
  assert.equal(analytics.summary.currentlyWaiting, 2); // second (D1-002) and other (D2-004)
  assert.equal(analytics.summary.cancelledTokens, 1);
  assert.equal(analytics.appointments.Completed, 2);
  assert.ok(analytics.peakHours.length >= 1);
  assert.ok(analytics.doctorStats.some(d => d.id === 1 && d.servedToday === 2 && d.cancelled === 1));
});
