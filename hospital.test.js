import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {mergeSort} from './structures.js';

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
  assert.equal((await request('/api/staff/doctor/1')).status, 401);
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
  patient = await patientSession("login", "patient-one");
  assert.equal((await staffToken(initial[1].id, 'missed')).status, 200);
  assert.equal((await staffToken(initial[1].id, 'requeue')).status, 200);
  assert.equal((await track(second)).data.ahead, 1);

  await staffDoctor(1, {action: 'availability', available: false});
  assert.equal((await issue(1, 'Unavailable')).status, 409);
  assert.equal((await staffDoctor(1, {action: 'next'})).status, 409);
  assert.equal((await track(second)).data.estimate, null);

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
});
