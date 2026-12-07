import {createServer} from 'node:http';
import {createHash, randomBytes, randomUUID, scrypt, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {mkdirSync, readFileSync} from 'node:fs';
import {Hospital, fail} from './store.js';
import {mergeSort, specialtyTree} from './structures.js';

mkdirSync('data', {recursive: true});
const hospital = new Hospital(process.env.HOSPITAL_DB || 'data/hospital.sqlite');
const sessions = new Map();
const patientSessions = new Map();
const deriveKey = promisify(scrypt);
const sessionAge = 8 * 3600000;
const patientCookie = 'carequeue_patient';
const clients = new Set();
const staffPassword = process.env.STAFF_PASSWORD || 'queue-demo-2026';
const hash = value => createHash('sha256').update(value).digest();
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/notifications.js', ['notifications.js', 'text/javascript']],
  ['/qr.js', ['qr.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/structures.js', ['../structures.js', 'text/javascript']],
]);

function json(res, data, status = 200) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(data));
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, 'Send JSON.');
  let content = '';
  for await (const chunk of req) {
    content += chunk;
    if (content.length > 8192) fail(413, 'Request is too large.');
  }
  try {
    const value = JSON.parse(content);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    fail(400, 'Invalid request.');
  }
}

function field(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    fail(400, label + ' must be between 1 and ' + max + ' characters.');
  }
  return value.trim();
}

function sessionId(req, name = 'hospital_session') {
  return req.headers.cookie?.split(';').map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith(name + '='))?.slice(name.length + 1);
}

function patientAccount(req) {
  const session = patientSessions.get(sessionId(req, patientCookie));
  if (!(session?.expiry > Date.now())) fail(401, 'Sign in to your patient account.');
  return hospital.db.prepare('SELECT id, name FROM patients WHERE id = ?').get(session.patient);
}

function setPatientSession(req, res, patient) {
  patientSessions.delete(sessionId(req, patientCookie));
  const id = randomUUID();
  patientSessions.set(id, {patient, expiry: Date.now() + sessionAge});
  res.setHeader('Set-Cookie', patientCookie + '=' + id + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800');
}

function broadcast() {
  for (const client of clients) client.write('event: queue\ndata: changed\n\n');
}

function changed(res, data = {ok: true}, status = 200) {
  broadcast();
  json(res, data, status);
}

const timer = setInterval(() => {
  for (const client of clients) client.write(': heartbeat\n\n');
  for (const [id, expiry] of sessions) if (expiry < Date.now()) sessions.delete(id);
  for (const [id, session] of patientSessions) if (session.expiry < Date.now()) patientSessions.delete(id);
}, 15000);
timer.unref();

createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const method = req.method;
  try {
    if (method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      res.writeHead(200, {'Content-Type': type + '; charset=utf-8'});
      return res.end(readFileSync(new URL('./public/' + file, import.meta.url)));
    }
    if (method === 'GET' && path === '/api/events') {
      res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache'});
      res.write(': connected\n\n');
      clients.add(res);
      res.on('close', () => clients.delete(res));
      return;
    }
    if (method === 'GET' && path === '/api/doctors') {
      const tree = specialtyTree(hospital.doctors());
      const specialty = url.searchParams.get('specialty');
      const statusFilter = url.searchParams.get('status');
      const query = (url.searchParams.get('q') || '').toLowerCase();
      const matching = tree.children.filter(branch => !specialty || branch.name === specialty)
        .flatMap(branch => branch.children)
        .filter(doctor => (!statusFilter || doctor.status === statusFilter)
          && (doctor.name + ' ' + doctor.specialty + ' ' + doctor.status).toLowerCase().includes(query));
      const sortParam = url.searchParams.get('sort');
      const compare = sortParam === 'name'
        ? (a, b) => a.name.localeCompare(b.name)
        : sortParam === 'waiting'
          ? (a, b) => b.waiting - a.waiting || a.name.localeCompare(b.name)
          : (a, b) => (a.estimate?.[1] ?? Infinity) - (b.estimate?.[1] ?? Infinity) || a.name.localeCompare(b.name);
      return json(res, {
        doctors: mergeSort(matching, compare),
        specialties: tree.children.map(branch => branch.name),
        tree,
      });
    }
    if (method === 'GET' && path === '/api/appointments/slots') {
      const doctor = Number(url.searchParams.get('doctor'));
      const date = url.searchParams.get('date') || '';
      return json(res, hospital.appointmentSlots(doctor, date));
    }
    if (method === 'POST' && ['/api/patient/register', '/api/patient/login'].includes(path)) {
      const data = await body(req);
      const username = field(data.username, 'Username', 32).toLowerCase();
      if (!/^[a-z0-9_.-]{3,32}$/.test(username)) fail(400, 'Use 3–32 letters, digits, dots, dashes or underscores.');
      if (typeof data.password !== 'string' || data.password.length < 8 || data.password.length > 128) {
        fail(400, 'Use a password of 8–128 characters.');
      }
      if (path.endsWith('/register')) {
        const name = field(data.name, 'Name', 100);
        const salt = randomBytes(16).toString('hex');
        const passwordHash = (await deriveKey(data.password, salt, 64)).toString('hex');
        const result = hospital.db.prepare(`INSERT INTO patients(name, username, salt, password_hash)
          VALUES (?,?,?,?) ON CONFLICT(username) DO NOTHING`).run(name, username, salt, passwordHash);
        if (!result.changes) fail(409, 'That username is already taken.');
        setPatientSession(req, res, Number(result.lastInsertRowid));
        return json(res, {name}, 201);
      }
      const row = hospital.db.prepare('SELECT * FROM patients WHERE username = ?').get(username);
      const supplied = await deriveKey(data.password, row?.salt || 'carequeue-invalid-login', 64);
      if (!row || !timingSafeEqual(supplied, Buffer.from(row.password_hash, 'hex'))) {
        fail(401, 'Check your username and password.');
      }
      setPatientSession(req, res, row.id);
      return json(res, {name: row.name});
    }
    if (method === 'POST' && path === '/api/patient/logout') {
      await body(req);
      patientSessions.delete(sessionId(req, patientCookie));
      res.setHeader('Set-Cookie', patientCookie + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return json(res, {ok: true});
    }
    if (method === 'GET' && path === '/api/patient/account') {
      const patient = patientAccount(req);
      return json(res, {
        name: patient.name,
        tokens: hospital.patientTokens(patient.id),
        notifications: hospital.patientNotifications(patient.id),
        appointments: hospital.patientAppointments(patient.id),
      });
    }
    if (method === 'GET' && path === '/api/patient/appointments') {
      const patient = patientAccount(req);
      return json(res, {appointments: hospital.patientAppointments(patient.id)});
    }
    if (method === 'POST' && path === '/api/appointments') {
      const patient = patientAccount(req);
      const data = await body(req);
      const request = field(data.request, 'Request ID', 64);
      if (!/^[a-f0-9-]{36}$/i.test(request)) fail(400, 'Invalid request ID.');
      const appointment = hospital.bookAppointment({
        doctor: Number(data.doctor),
        patient: patient.id,
        patientName: patient.name,
        slotDate: field(data.slotDate, 'Appointment date', 10),
        slotTime: field(data.slotTime, 'Appointment time', 5),
        reason: field(data.reason, 'Reason', 250),
        request,
      });
      return changed(res, {appointment}, 201);
    }
    const cancelApt = path.match(/^\/api\/appointments\/(\d+)\/cancel$/);
    if (cancelApt && method === 'POST') {
      const patient = patientAccount(req);
      await body(req);
      hospital.cancelAppointment(Number(cancelApt[1]), patient.id);
      return changed(res);
    }
    if (method === 'POST' && path === '/api/token') {
      const patient = patientAccount(req);
      const data = await body(req);
      const request = field(data.request, 'Request ID', 64);
      if (!/^[a-f0-9-]{36}$/i.test(request)) fail(400, 'Invalid request ID.');
      const key = hospital.issue({
        doctor: Number(data.doctor), patient: patient.id, name: patient.name,
        reason: field(data.reason, 'Reason', 250), request,
      });
      return changed(res, {key}, 201);
    }
    const tracking = path.match(/^\/api\/track\/([a-f0-9-]{36})$/i);
    if (tracking && method === 'GET') return json(res, hospital.track(tracking[1], patientAccount(req).id));
    if (tracking && method === 'POST') {
      await body(req);
      hospital.change(tracking[1], 'cancel', {patient: patientAccount(req).id});
      return changed(res);
    }
    if (method === 'POST' && path === '/api/staff/login') {
      const data = await body(req);
      if (data.username !== 'reception' || !timingSafeEqual(hash(String(data.password)), hash(staffPassword))) {
        fail(401, 'Check the staff username and password.');
      }
      sessions.delete(sessionId(req));
      const id = randomUUID();
      sessions.set(id, Date.now() + 8 * 3600000);
      res.setHeader('Set-Cookie', 'hospital_session=' + id + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800');
      return json(res, {ok: true});
    }
    if (path.startsWith('/api/staff/')) {
      const id = sessionId(req);
      if (!(sessions.get(id) > Date.now())) fail(401, 'Sign in to the staff dashboard.');
      if (method === 'POST' && path === '/api/staff/logout') {
        await body(req);
        sessions.delete(id);
        res.setHeader('Set-Cookie', 'hospital_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
        return json(res, {ok: true});
      }
      if (method === 'GET' && path === '/api/staff/session') return json(res, {ok: true});
      if (method === 'GET' && path === '/api/staff/analytics') return json(res, hospital.analytics());
      if (method === 'GET' && path === '/api/staff/appointments') {
        return json(res, {
          appointments: hospital.staffAppointments({
            date: url.searchParams.get('date') || undefined,
            doctor: url.searchParams.get('doctor') || undefined,
            status: url.searchParams.get('status') || undefined,
          }),
        });
      }
      const staffApt = path.match(/^\/api\/staff\/appointment\/(\d+)$/);
      if (staffApt && method === 'POST') {
        const data = await body(req);
        hospital.changeAppointment(Number(staffApt[1]), data.action);
        return changed(res);
      }
      const doctor = path.match(/^\/api\/staff\/doctor\/(\d+)$/);
      if (doctor && method === 'GET') {
        return json(res, hospital.staffQueue(Number(doctor[1]), url.searchParams.get('q')?.trim()));
      }
      if (doctor && method === 'POST') {
        const data = await body(req);
        const doctorId = Number(doctor[1]);
        if (data.action === 'next') return changed(res, {code: hospital.callNext(doctorId)});
        if (data.action === 'availability' && typeof data.available === 'boolean') {
          hospital.setAvailability(doctorId, data.available);
          return changed(res);
        }
        if (data.action === 'status' && typeof data.status === 'string') {
          hospital.setAvailability(doctorId, undefined, data.status);
          return changed(res);
        }
        fail(400, 'Unknown doctor action.');
      }
      const token = path.match(/^\/api\/staff\/token\/(\d+)$/);
      if (token && method === 'POST') {
        const data = await body(req);
        if (data.action === 'priority') {
          if (![0, 1, 2].includes(data.priority)) fail(400, 'Select a valid priority.');
          data.note = field(data.note, 'Priority reason', 250);
        }
        hospital.change(Number(token[1]), data.action, data);
        return changed(res);
      }
    }
    fail(404, 'Page or action not found.');
  } catch (error) {
    if (!error.status) console.error(error);
    if (!res.headersSent) json(res, {error: error.status ? error.message : 'Something went wrong.'}, error.status || 500);
  }
}).listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1', function () {
  console.log('Hospital Queue running at http://' + this.address().address + ':' + this.address().port);
});
