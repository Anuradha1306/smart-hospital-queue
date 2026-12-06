import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {LinkedList, queueSnapshot} from './structures.js';

const doctors = [
  [1, 'Dr. Ananya Rao', 'General Medicine', 1, 8],
  [2, 'Dr. Vikram Shetty', 'General Medicine', 1, 10],
  [3, 'Dr. Meera Hegde', 'Dermatology', 1, 12],
  [4, 'Dr. Arjun Kumar', 'Orthopedics', 1, 14],
  [5, 'Dr. Nisha Gowda', 'Pediatrics', 1, 9],
  [6, 'Dr. Kavya Prasad', 'Dermatology', 0, 12],
];

export function fail(status, message) {
  throw Object.assign(new Error(message), {status});
}

export class Hospital {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS doctors (
        id INTEGER PRIMARY KEY, name TEXT, specialty TEXT, available INTEGER, typical INTEGER
      );
      CREATE TABLE IF NOT EXISTS patients (
        id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
        salt TEXT NOT NULL, password_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        id INTEGER PRIMARY KEY, code TEXT UNIQUE, tracking TEXT UNIQUE, request TEXT UNIQUE,
        doctor INTEGER REFERENCES doctors(id), name TEXT, reason TEXT, status TEXT,
        priority INTEGER DEFAULT 0, position INTEGER, started INTEGER, ended INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active ON tokens(doctor)
        WHERE status IN ('Called', 'In consultation');
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY, token INTEGER REFERENCES tokens(id),
        event TEXT, actor TEXT, note TEXT, time INTEGER
      );
    `);
    this.transaction(() => {
      const columns = this.db.prepare('PRAGMA table_info(tokens)').all();
      if (!columns.some(column => column.name === 'patient')) {
        this.db.exec('ALTER TABLE tokens ADD COLUMN patient INTEGER REFERENCES patients(id)');
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS tokens_by_patient ON tokens(patient, id)');
      const insert = this.db.prepare('INSERT OR IGNORE INTO doctors VALUES (?,?,?,?,?)');
      for (const doctor of doctors) insert.run(...doctor);
    });
  }

  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  doctor(id) {
    const doctor = this.db.prepare('SELECT * FROM doctors WHERE id = ?').get(id);
    if (!doctor) fail(404, 'Doctor not found.');
    return doctor;
  }

  waiting(id) {
    return queueSnapshot(this.db.prepare(
      "SELECT * FROM tokens WHERE doctor = ? AND status = 'Waiting' ORDER BY position"
    ).all(id));
  }

  active(id) {
    return this.db.prepare(
      "SELECT * FROM tokens WHERE doctor = ? AND status IN ('Called', 'In consultation')"
    ).get(id);
  }

  position() {
    return this.db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM tokens').get().next;
  }

  history(id, privateView = false) {
    const history = new LinkedList();
    for (const event of this.db.prepare(
      'SELECT event, actor, note, time FROM history WHERE token = ? ORDER BY id'
    ).all(id)) {
      history.append(privateView ? event : {event: event.event, time: event.time});
    }
    return [...history];
  }

  log(id, event, actor, note = '') {
    this.db.prepare('INSERT INTO history(token,event,actor,note,time) VALUES (?,?,?,?,?)')
      .run(id, event, actor, note, Date.now());
  }

  issue({doctor, patient, name, reason, request}) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM tokens WHERE request = ?').get(request);
      if (existing) {
        if (existing.patient !== patient) fail(409, 'Start a new booking and try again.');
        return existing.tracking;
      }
      if (!this.doctor(doctor).available) fail(409, 'This doctor is currently unavailable.');
      const id = this.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM tokens').get().next;
      const tracking = randomUUID();
      const code = 'D' + doctor + '-' + String(id).padStart(3, '0');
      this.db.prepare(`INSERT INTO tokens(id,code,tracking,request,doctor,name,reason,status,position,patient)
        VALUES (?,?,?,?,?,?,?,'Waiting',?,?)`).run(id, code, tracking, request, doctor, name, reason, this.position(), patient);
      this.log(id, 'Token created', 'Patient');
      return tracking;
    });
  }

  waitRange(doctor, active, ahead) {
    if (!doctor.available) return null;
    const recent = this.db.prepare(`SELECT (ended-started)/60000.0 AS minutes FROM tokens
      WHERE doctor = ? AND status = 'Completed' AND ended-started >= 60000
      ORDER BY ended DESC LIMIT 5`).all(doctor.id);
    const typical = recent.length ? recent.reduce((sum, row) => sum + row.minutes, 0) / recent.length : doctor.typical;
    const elapsed = active?.started ? (Date.now() - active.started) / 60000 : 0;
    const minutes = ahead * typical + (active ? Math.max(0, typical - elapsed) : 0);
    return [Math.floor(minutes * 0.8), Math.ceil(minutes * 1.2)];
  }

  doctors() {
    return this.db.prepare('SELECT * FROM doctors ORDER BY id').all().map(doctor => {
      const waiting = this.waiting(doctor.id).order.length;
      const active = this.active(doctor.id);
      return {...doctor, waiting, current: active?.code || null, estimate: this.waitRange(doctor, active, waiting)};
    });
  }

  patientTokens(patient) {
    return this.db.prepare(`SELECT tokens.code, tokens.tracking AS key, tokens.status, doctors.name AS doctor
      FROM tokens JOIN doctors ON doctors.id = tokens.doctor
      WHERE patient = ? ORDER BY tokens.id DESC`).all(patient);
  }

  patientNotifications(patient) {
    return this.db.prepare(`SELECT history.event, history.time, tokens.code, tokens.tracking AS key
      FROM history JOIN tokens ON tokens.id = history.token
      WHERE tokens.patient = ? AND history.event IN ('Called', 'Missed')
      ORDER BY history.id DESC LIMIT 20`).all(patient);
  }

  tracked(key, patient) {
    const token = this.db.prepare('SELECT * FROM tokens WHERE tracking = ? AND patient = ?').get(key, patient);
    if (!token) fail(404, 'Tracking link not found.');
    return token;
  }

  track(key, patient) {
    const token = this.tracked(key, patient);
    const doctor = this.doctor(token.doctor);
    const active = this.active(doctor.id);
    const ahead = token.status === 'Waiting' ? this.waiting(doctor.id).order.findIndex(row => row.id === token.id) : null;
    return {
      code: token.code, status: token.status, reason: token.reason, doctor: doctor.name, available: !!doctor.available,
      current: active?.code || null, ahead, history: this.history(token.id),
      estimate: ahead === null ? null : this.waitRange(doctor, active, ahead),
    };
  }

  callNext(id) {
    return this.transaction(() => {
      if (!this.doctor(id).available) fail(409, 'Resume this queue before calling the next token.');
      if (this.active(id)) fail(409, 'Resolve the active token first.');
      const next = this.waiting(id).order[0];
      if (!next) fail(409, 'The waiting queue is empty.');
      this.db.prepare("UPDATE tokens SET status = 'Called' WHERE id = ?").run(next.id);
      this.log(next.id, 'Called', 'Reception');
      return next.code;
    });
  }

  setAvailability(id, available) {
    this.doctor(id);
    this.db.prepare('UPDATE doctors SET available = ? WHERE id = ?').run(Number(available), id);
  }

  staffQueue(id, query) {
    this.doctor(id);
    const all = this.db.prepare('SELECT * FROM tokens WHERE doctor = ? ORDER BY id DESC').all(id);
    const byCode = new Map(all.map(token => [token.code, token]));
    const selected = query ? [byCode.get(query.toUpperCase())].filter(Boolean) : all;
    const order = new Map(this.waiting(id).order.map((token, index) => [token.id, index]));
    selected.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || b.id - a.id);
    const counts = {};
    for (const token of all) counts[token.status] = (counts[token.status] || 0) + 1;
    return {counts, tokens: selected.map(({tracking, request, ...token}) => ({
      ...token, ahead: order.get(token.id), history: this.history(token.id, true),
    }))};
  }

  change(identifier, action, options = {}) {
    return this.transaction(() => {
      const patient = typeof identifier === 'string';
      const token = patient ? this.tracked(identifier, options.patient) :
        this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(identifier);
      if (!token) fail(404, 'Token not found.');
      const actor = patient ? 'Patient' : 'Reception';
      const {status, id} = token;
      if (action === 'priority' && !patient && status === 'Waiting') {
        this.db.prepare('UPDATE tokens SET priority = ? WHERE id = ?').run(options.priority, id);
        this.log(id, options.priority ? 'Priority updated' : 'Priority removed', actor, options.note);
        return;
      }
      const allowed = {
        start: ['Called', 'In consultation'],
        complete: ['In consultation', 'Completed'],
        missed: ['Called', 'Missed'],
        requeue: ['Missed', 'Waiting'],
      };
      if (action === 'cancel' && (status === 'Waiting' || (!patient && status === 'Called'))) {
        this.db.prepare("UPDATE tokens SET status = 'Cancelled' WHERE id = ?").run(id);
        this.log(id, 'Cancelled', actor);
        return;
      }
      const rule = Object.hasOwn(allowed, action) ? allowed[action] : null;
      if (patient || !rule || status !== rule[0]) fail(409, 'This action is unavailable for the current token status.');
      this.db.prepare('UPDATE tokens SET status = ?, priority = ?, position = ?, started = ?, ended = ? WHERE id = ?')
        .run(rule[1], action === 'requeue' ? 0 : token.priority,
          action === 'requeue' ? this.position() : token.position,
          action === 'start' ? Date.now() : token.started,
          action === 'complete' ? Date.now() : token.ended, id);
      this.log(id, action === 'requeue' ? 'Requeued' : rule[1], actor);
    });
  }
}
