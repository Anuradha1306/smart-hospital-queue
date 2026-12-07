import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {LinkedList, mergeSort, queueSnapshot} from './structures.js';

const doctors = [
  [1, 'Dr. Ananya Rao', 'General Medicine', 1, 8, 'Available'],
  [2, 'Dr. Vikram Shetty', 'General Medicine', 1, 10, 'Available'],
  [3, 'Dr. Meera Hegde', 'Dermatology', 1, 12, 'Available'],
  [4, 'Dr. Arjun Kumar', 'Orthopedics', 1, 14, 'Available'],
  [5, 'Dr. Nisha Gowda', 'Pediatrics', 1, 9, 'Available'],
  [6, 'Dr. Kavya Prasad', 'Dermatology', 0, 12, 'On break'],
];

export const DOCTOR_STATUSES = ['Available', 'Busy', 'On break', 'Unavailable'];
export const CLINIC_SLOTS = [
  '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
  '14:00', '14:30', '15:00', '15:30', '16:00', '16:30',
];

export function fail(status, message) {
  throw Object.assign(new Error(message), {status});
}

export function localDateString(timestamp = Date.now()) {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export class Hospital {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS doctors (
        id INTEGER PRIMARY KEY, name TEXT, specialty TEXT, available INTEGER, typical INTEGER,
        status TEXT DEFAULT 'Available'
      );
      CREATE TABLE IF NOT EXISTS patients (
        id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
        salt TEXT NOT NULL, password_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        id INTEGER PRIMARY KEY, code TEXT UNIQUE, tracking TEXT UNIQUE, request TEXT UNIQUE,
        doctor INTEGER REFERENCES doctors(id), name TEXT, reason TEXT, status TEXT,
        priority INTEGER DEFAULT 0, position INTEGER, started INTEGER, ended INTEGER,
        patient INTEGER REFERENCES patients(id), created_at INTEGER, called_at INTEGER,
        appointment_id INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active ON tokens(doctor)
        WHERE status IN ('Called', 'In consultation');
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY, token INTEGER REFERENCES tokens(id),
        event TEXT, actor TEXT, note TEXT, time INTEGER
      );
      CREATE TABLE IF NOT EXISTS appointments (
        id INTEGER PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        confirmation TEXT UNIQUE NOT NULL,
        request TEXT UNIQUE NOT NULL,
        patient INTEGER NOT NULL REFERENCES patients(id),
        doctor INTEGER NOT NULL REFERENCES doctors(id),
        department TEXT NOT NULL,
        slot_date TEXT NOT NULL,
        slot_time TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Scheduled',
        created_at INTEGER NOT NULL,
        arrived_at INTEGER,
        completed_at INTEGER,
        token_id INTEGER REFERENCES tokens(id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS unique_active_slot
        ON appointments(doctor, slot_date, slot_time)
        WHERE status IN ('Scheduled', 'Arrived', 'Completed');
      CREATE INDEX IF NOT EXISTS appointments_by_patient ON appointments(patient, id);
    `);
    this.transaction(() => {
      const doctorColumns = this.db.prepare('PRAGMA table_info(doctors)').all();
      if (!doctorColumns.some(column => column.name === 'status')) {
        this.db.exec("ALTER TABLE doctors ADD COLUMN status TEXT DEFAULT 'Available'");
        this.db.exec("UPDATE doctors SET status = CASE WHEN available = 0 THEN 'On break' ELSE 'Available' END");
      }
      const columns = this.db.prepare('PRAGMA table_info(tokens)').all();
      if (!columns.some(column => column.name === 'patient')) {
        this.db.exec('ALTER TABLE tokens ADD COLUMN patient INTEGER REFERENCES patients(id)');
      }
      if (!columns.some(column => column.name === 'created_at')) {
        this.db.exec('ALTER TABLE tokens ADD COLUMN created_at INTEGER');
        this.db.exec(`UPDATE tokens SET created_at = (
          SELECT MIN(time) FROM history WHERE history.token = tokens.id
        ) WHERE created_at IS NULL`);
      }
      if (!columns.some(column => column.name === 'called_at')) {
        this.db.exec('ALTER TABLE tokens ADD COLUMN called_at INTEGER');
      }
      if (!columns.some(column => column.name === 'appointment_id')) {
        this.db.exec('ALTER TABLE tokens ADD COLUMN appointment_id INTEGER');
      }
      const aptColumns = this.db.prepare('PRAGMA table_info(appointments)').all();
      if (!aptColumns.some(column => column.name === 'token_id')) {
        this.db.exec('ALTER TABLE appointments ADD COLUMN token_id INTEGER REFERENCES tokens(id)');
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS tokens_by_patient ON tokens(patient, id)');
      const insert = this.db.prepare('INSERT OR IGNORE INTO doctors(id, name, specialty, available, typical, status) VALUES (?,?,?,?,?,?)');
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
    return {
      ...doctor,
      status: doctor.status || (doctor.available ? 'Available' : 'On break'),
    };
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

  createTokenRecord({doctor, patient, name, reason, request, appointmentId = null, historyEvent = 'Token created'}) {
    const id = this.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM tokens').get().next;
    const tracking = randomUUID();
    const code = 'D' + doctor + '-' + String(id).padStart(3, '0');
    const now = Date.now();
    this.db.prepare(`INSERT INTO tokens(id,code,tracking,request,doctor,name,reason,status,position,patient,created_at,appointment_id)
      VALUES (?,?,?,?,?,?,?,'Waiting',?,?,?,?)`).run(
      id, code, tracking, request, doctor, name, reason, this.position(), patient, now, appointmentId
    );
    this.log(id, historyEvent, 'Patient');
    return {id, code, tracking};
  }

  issue({doctor, patient, name, reason, request}) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM tokens WHERE request = ?').get(request);
      if (existing) {
        if (existing.patient !== patient) fail(409, 'Start a new booking and try again.');
        return existing.tracking;
      }
      if (!this.doctor(doctor).available) fail(409, 'This doctor is currently unavailable.');
      return this.createTokenRecord({doctor, patient, name, reason, request}).tracking;
    });
  }

  averageDuration(doctor) {
    const recent = this.db.prepare(`SELECT (ended-started)/60000.0 AS minutes FROM tokens
      WHERE doctor = ? AND status = 'Completed' AND ended-started >= 60000
      ORDER BY ended DESC LIMIT 5`).all(doctor.id);
    return recent.length ? recent.reduce((sum, row) => sum + row.minutes, 0) / recent.length : doctor.typical;
  }

  waitRange(doctor, active, ahead) {
    if (!doctor.available) return null;
    const typical = this.averageDuration(doctor);
    const elapsed = active?.started ? (Date.now() - active.started) / 60000 : 0;
    const minutes = ahead * typical + (active ? Math.max(0, typical - elapsed) : 0);
    return [Math.floor(minutes * 0.8), Math.ceil(minutes * 1.2)];
  }

  doctors() {
    return this.db.prepare('SELECT * FROM doctors ORDER BY id').all().map(row => {
      const doctor = {...row, status: row.status || (row.available ? 'Available' : 'On break')};
      const waiting = this.waiting(doctor.id).order.length;
      const active = this.active(doctor.id);
      const avgDuration = Math.round(this.averageDuration(doctor) * 10) / 10;
      return {
        ...doctor,
        waiting,
        current: active?.code || null,
        avgDuration,
        estimate: this.waitRange(doctor, active, waiting),
      };
    });
  }

  patientTokens(patient) {
    const rows = this.db.prepare(`SELECT tokens.id, tokens.code, tokens.tracking AS key, tokens.status,
      tokens.doctor AS doctorId, doctors.name AS doctor, doctors.specialty, doctors.available,
      doctors.status AS doctorStatus, tokens.created_at AS createdAt,
      appointments.code AS appointmentCode, appointments.slot_date AS slotDate, appointments.slot_time AS slotTime
      FROM tokens
      JOIN doctors ON doctors.id = tokens.doctor
      LEFT JOIN appointments ON appointments.id = tokens.appointment_id
      WHERE tokens.patient = ? ORDER BY tokens.id DESC`).all(patient);
    const cache = new Map();
    return rows.map(row => {
      const aptMeta = row.appointmentCode
        ? {appointmentCode: row.appointmentCode, slotDate: row.slotDate, slotTime: row.slotTime}
        : {};
      if (row.status !== 'Waiting') {
        return {
          code: row.code, key: row.key, status: row.status, doctor: row.doctor,
          specialty: row.specialty, available: !!row.available,
          doctorStatus: row.doctorStatus || (row.available ? 'Available' : 'On break'),
          ahead: null, estimate: null, createdAt: row.createdAt, ...aptMeta,
        };
      }
      if (!cache.has(row.doctorId)) {
        const doc = this.doctor(row.doctorId);
        cache.set(row.doctorId, {
          doc,
          active: this.active(row.doctorId),
          order: this.waiting(row.doctorId).order,
        });
      }
      const {doc, active, order} = cache.get(row.doctorId);
      const ahead = order.findIndex(item => item.id === row.id);
      return {
        code: row.code, key: row.key, status: row.status, doctor: row.doctor,
        specialty: row.specialty, available: !!doc.available, doctorStatus: doc.status,
        ahead: ahead >= 0 ? ahead : null,
        estimate: ahead >= 0 ? this.waitRange(doc, active, ahead) : null,
        current: active?.code || null,
        createdAt: row.createdAt,
        ...aptMeta,
      };
    });
  }

  patientNotifications(patient) {
    return this.db.prepare(`SELECT history.event, history.note, history.time, tokens.code, tokens.tracking AS key
      FROM history JOIN tokens ON tokens.id = history.token
      WHERE tokens.patient = ? AND history.event IN ('Called', 'Missed', 'Doctor unavailable', 'Queue paused', 'Queue resumed')
      ORDER BY history.id DESC LIMIT 30`).all(patient);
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
    const avgDuration = Math.round(this.averageDuration(doctor) * 10) / 10;
    const appointment = token.appointment_id
      ? this.db.prepare('SELECT code, confirmation, slot_date AS slotDate, slot_time AS slotTime, status FROM appointments WHERE id = ?').get(token.appointment_id)
      : null;
    return {
      code: token.code, status: token.status, reason: token.reason, doctor: doctor.name,
      specialty: doctor.specialty, available: !!doctor.available, doctorStatus: doctor.status,
      current: active?.code || null, ahead, avgDuration, history: this.history(token.id),
      estimate: ahead === null ? null : this.waitRange(doctor, active, ahead),
      appointment,
    };
  }

  callNext(id) {
    return this.transaction(() => {
      if (!this.doctor(id).available) fail(409, 'Resume this queue before calling the next token.');
      if (this.active(id)) fail(409, 'Resolve the active token first.');
      const next = this.waiting(id).order[0];
      if (!next) fail(409, 'The waiting queue is empty.');
      this.db.prepare("UPDATE tokens SET status = 'Called', called_at = ? WHERE id = ?").run(Date.now(), next.id);
      this.log(next.id, 'Called', 'Reception');
      return next.code;
    });
  }

  setAvailability(id, available, status) {
    return this.transaction(() => {
      const current = this.doctor(id);
      let nextStatus = status;
      let nextAvailable = available;
      if (nextStatus !== undefined) {
        if (!DOCTOR_STATUSES.includes(nextStatus)) fail(400, 'Select a valid doctor status.');
        nextAvailable = nextStatus === 'Available' || nextStatus === 'Busy';
      } else {
        nextStatus = nextAvailable ? 'Available' : 'On break';
      }
      this.db.prepare('UPDATE doctors SET available = ?, status = ? WHERE id = ?')
        .run(Number(nextAvailable), nextStatus, id);

      if (Boolean(current.available) !== Boolean(nextAvailable)) {
        const waitingTokens = this.db.prepare("SELECT id FROM tokens WHERE doctor = ? AND status = 'Waiting'").all(id);
        const event = nextAvailable ? 'Queue resumed' : 'Doctor unavailable';
        const note = 'Status: ' + nextStatus;
        for (const token of waitingTokens) {
          this.log(token.id, event, 'Reception', note);
        }
      }
    });
  }

  staffQueue(id, query) {
    const doctor = this.doctor(id);
    const active = this.active(id);
    const all = this.db.prepare(`SELECT tokens.*,
      appointments.code AS appointmentCode, appointments.slot_date AS slotDate, appointments.slot_time AS slotTime
      FROM tokens
      LEFT JOIN appointments ON appointments.id = tokens.appointment_id
      WHERE tokens.doctor = ? ORDER BY tokens.id DESC`).all(id);
    const byCode = new Map(all.map(token => [token.code, token]));
    const selected = query ? [byCode.get(query.toUpperCase())].filter(Boolean) : all;
    const order = new Map(this.waiting(id).order.map((token, index) => [token.id, index]));
    const statusRank = status => status === 'In consultation' ? -2 : status === 'Called' ? -1 : 0;
    selected.sort((a, b) =>
      statusRank(a.status) - statusRank(b.status)
      || (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity)
      || b.id - a.id
    );
    const counts = {};
    for (const token of all) counts[token.status] = (counts[token.status] || 0) + 1;
    return {
      counts,
      active: active ? {
        id: active.id,
        code: active.code,
        name: active.name,
        status: active.status,
        reason: active.reason,
      } : null,
      avgDuration: Math.round(this.averageDuration(doctor) * 10) / 10,
      tokens: selected.map(({tracking, request, ...token}) => {
        const ahead = order.get(token.id);
        return {
          ...token,
          ahead,
          estimate: ahead === undefined ? null : this.waitRange(doctor, active, ahead),
          history: this.history(token.id, true),
        };
      }),
    };
  }

  change(identifier, action, options = {}) {
    return this.transaction(() => {
      const patient = typeof identifier === 'string';
      const token = patient ? this.tracked(identifier, options.patient) :
        this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(identifier);
      if (!token) fail(404, 'Token not found.');
      const actor = patient ? 'Patient' : 'Reception';
      const {status, id} = token;
      const now = Date.now();
      if (action === 'priority' && !patient && status === 'Waiting') {
        this.db.prepare('UPDATE tokens SET priority = ? WHERE id = ?').run(options.priority, id);
        this.log(id, options.priority ? 'Priority updated' : 'Priority removed', actor, options.note);
        return;
      }
      if (action === 'cancel' && (status === 'Waiting' || (!patient && status === 'Called'))) {
        this.db.prepare("UPDATE tokens SET status = 'Cancelled' WHERE id = ?").run(id);
        this.log(id, 'Cancelled', actor);
        if (token.appointment_id) {
          this.db.prepare("UPDATE appointments SET status = 'Cancelled' WHERE id = ? AND status IN ('Scheduled', 'Arrived')")
            .run(token.appointment_id);
        }
        return;
      }
      const allowed = {
        start: [['Called'], 'In consultation'],
        complete: [['In consultation', 'Called'], 'Completed'],
        missed: [['Called'], 'Missed'],
        requeue: [['Missed'], 'Waiting'],
      };
      const rule = Object.hasOwn(allowed, action) ? allowed[action] : null;
      if (patient || !rule || !rule[0].includes(status)) fail(409, 'This action is unavailable for the current token status.');
      const started = action === 'start'
        ? now
        : action === 'complete'
          ? (token.started ?? now)
          : token.started;
      this.db.prepare('UPDATE tokens SET status = ?, priority = ?, position = ?, started = ?, ended = ?, called_at = ? WHERE id = ?')
        .run(rule[1], action === 'requeue' ? 0 : token.priority,
          action === 'requeue' ? this.position() : token.position,
          started,
          action === 'complete' ? now : token.ended,
          action === 'requeue' ? null : token.called_at,
          id);
      this.log(id, action === 'requeue' ? 'Requeued' : rule[1], actor);

      if (token.appointment_id) {
        if (action === 'start') {
          this.db.prepare("UPDATE appointments SET status = 'Arrived', arrived_at = COALESCE(arrived_at, ?) WHERE id = ? AND status = 'Scheduled'")
            .run(now, token.appointment_id);
        } else if (action === 'complete') {
          this.db.prepare("UPDATE appointments SET status = 'Completed', arrived_at = COALESCE(arrived_at, ?), completed_at = ? WHERE id = ?")
            .run(now, now, token.appointment_id);
        } else if (action === 'missed') {
          this.db.prepare("UPDATE appointments SET status = 'No-show' WHERE id = ? AND status = 'Scheduled'")
            .run(token.appointment_id);
        } else if (action === 'requeue') {
          this.db.prepare("UPDATE appointments SET status = 'Scheduled' WHERE id = ? AND status IN ('No-show', 'Arrived')")
            .run(token.appointment_id);
        }
      }
    });
  }

  appointmentSlots(doctorId, slotDate) {
    const doctor = this.doctor(doctorId);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(slotDate || '')) fail(400, 'Select a valid date (YYYY-MM-DD).');
    if (slotDate < localDateString()) fail(400, 'Select today or a future date.');
    const booked = new Set(this.db.prepare(`SELECT slot_time FROM appointments
      WHERE doctor = ? AND slot_date = ? AND status IN ('Scheduled', 'Arrived', 'Completed')`).all(doctor.id, slotDate)
      .map(row => row.slot_time));
    return {
      doctor,
      date: slotDate,
      slots: CLINIC_SLOTS.map(time => ({time, available: !booked.has(time)})),
    };
  }

  appointmentRecord(id) {
    return this.db.prepare(`SELECT appointments.*, doctors.name AS doctorName,
      tokens.code AS tokenCode, tokens.tracking AS trackingKey, tokens.status AS tokenStatus
      FROM appointments
      JOIN doctors ON doctors.id = appointments.doctor
      LEFT JOIN tokens ON tokens.id = appointments.token_id
      WHERE appointments.id = ?`).get(id);
  }

  bookAppointment({doctor, patient, patientName, slotDate, slotTime, reason, request}) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM appointments WHERE request = ?').get(request);
      if (existing) {
        if (existing.patient !== patient) fail(409, 'Start a new appointment booking and try again.');
        return this.appointmentRecord(existing.id);
      }
      const doc = this.doctor(doctor);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(slotDate || '')) fail(400, 'Select a valid appointment date.');
      if (slotDate < localDateString()) fail(400, 'Cannot book an appointment in the past.');
      if (!CLINIC_SLOTS.includes(slotTime)) fail(400, 'Select a valid appointment time slot.');
      const resolvedName = patientName || this.db.prepare('SELECT name FROM patients WHERE id = ?').get(patient)?.name || 'Patient';
      const id = this.db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM appointments').get().next;
      const code = 'APT-' + String(id).padStart(3, '0');
      const confirmation = randomUUID().slice(0, 8).toUpperCase();
      const now = Date.now();
      try {
        this.db.prepare(`INSERT INTO appointments
          (id, code, confirmation, request, patient, doctor, department, slot_date, slot_time, reason, status, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?, 'Scheduled', ?)`).run(
          id, code, confirmation, request, patient, doc.id, doc.specialty, slotDate, slotTime, reason, now
        );
      } catch (error) {
        if (String(error.message).includes('UNIQUE')) fail(409, 'This appointment slot is already booked.');
        throw error;
      }
      const token = this.createTokenRecord({
        doctor: doc.id,
        patient,
        name: resolvedName,
        reason,
        request: 'apt-' + request,
        appointmentId: id,
        historyEvent: `Appointment booked (${code} · ${slotDate} ${slotTime})`,
      });
      this.db.prepare('UPDATE appointments SET token_id = ? WHERE id = ?').run(token.id, id);
      return this.appointmentRecord(id);
    });
  }

  patientAppointments(patient) {
    return this.db.prepare(`SELECT appointments.id, appointments.code, appointments.confirmation,
      appointments.department, appointments.slot_date AS slotDate, appointments.slot_time AS slotTime,
      appointments.reason, appointments.status, appointments.created_at AS createdAt,
      appointments.arrived_at AS arrivedAt, appointments.completed_at AS completedAt,
      doctors.id AS doctorId, doctors.name AS doctor,
      tokens.code AS tokenCode, tokens.tracking AS trackingKey, tokens.status AS tokenStatus
      FROM appointments
      JOIN doctors ON doctors.id = appointments.doctor
      LEFT JOIN tokens ON tokens.id = appointments.token_id
      WHERE appointments.patient = ?
      ORDER BY appointments.slot_date ASC, appointments.slot_time ASC, appointments.id DESC`).all(patient);
  }

  cancelAppointment(id, patient) {
    return this.transaction(() => {
      const appointment = this.db.prepare('SELECT * FROM appointments WHERE id = ? AND patient = ?').get(id, patient);
      if (!appointment) fail(404, 'Appointment not found.');
      if (appointment.status !== 'Scheduled') fail(409, 'Only scheduled appointments can be cancelled.');
      this.db.prepare("UPDATE appointments SET status = 'Cancelled' WHERE id = ?").run(id);
      if (appointment.token_id) {
        this.db.prepare("UPDATE tokens SET status = 'Cancelled' WHERE id = ? AND status IN ('Waiting', 'Called')").run(appointment.token_id);
        this.log(appointment.token_id, 'Cancelled', 'Patient');
      }
    });
  }

  staffAppointments({date, doctor, status} = {}) {
    const conditions = [];
    const params = [];
    if (date) { conditions.push('appointments.slot_date = ?'); params.push(date); }
    if (doctor) { conditions.push('appointments.doctor = ?'); params.push(Number(doctor)); }
    if (status) { conditions.push('appointments.status = ?'); params.push(status); }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    return this.db.prepare(`SELECT appointments.id, appointments.code, appointments.confirmation,
      appointments.department, appointments.slot_date AS slotDate, appointments.slot_time AS slotTime,
      appointments.reason, appointments.status, appointments.created_at AS createdAt,
      appointments.arrived_at AS arrivedAt, appointments.completed_at AS completedAt,
      patients.name AS patientName, doctors.id AS doctorId, doctors.name AS doctor,
      tokens.id AS tokenId, tokens.code AS tokenCode, tokens.status AS tokenStatus
      FROM appointments
      JOIN patients ON patients.id = appointments.patient
      JOIN doctors ON doctors.id = appointments.doctor
      LEFT JOIN tokens ON tokens.id = appointments.token_id
      ${where}
      ORDER BY appointments.slot_date ASC, appointments.slot_time ASC, appointments.id DESC`).all(...params);
  }

  changeAppointment(id, action) {
    return this.transaction(() => {
      const appointment = this.db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
      if (!appointment) fail(404, 'Appointment not found.');
      const {status, token_id: tokenId} = appointment;
      const now = Date.now();
      if (action === 'arrive' && status === 'Scheduled') {
        this.db.prepare("UPDATE appointments SET status = 'Arrived', arrived_at = ? WHERE id = ?").run(now, id);
        if (tokenId) this.log(tokenId, 'Patient arrived', 'Reception');
        return;
      }
      if (action === 'complete' && (status === 'Arrived' || status === 'Scheduled')) {
        this.db.prepare("UPDATE appointments SET status = 'Completed', arrived_at = COALESCE(arrived_at, ?), completed_at = ? WHERE id = ?")
          .run(now, now, id);
        if (tokenId) {
          this.db.prepare("UPDATE tokens SET status = 'Completed', started = COALESCE(started, ?), ended = COALESCE(ended, ?) WHERE id = ? AND status NOT IN ('Completed', 'Cancelled')")
            .run(now, now, tokenId);
          this.log(tokenId, 'Completed', 'Reception');
        }
        return;
      }
      if (action === 'noshow' && status === 'Scheduled') {
        this.db.prepare("UPDATE appointments SET status = 'No-show' WHERE id = ?").run(id);
        if (tokenId) {
          this.db.prepare("UPDATE tokens SET status = 'Missed' WHERE id = ? AND status IN ('Waiting', 'Called')").run(tokenId);
          this.log(tokenId, 'Missed', 'Reception');
        }
        return;
      }
      if (action === 'cancel' && (status === 'Scheduled' || status === 'Arrived')) {
        this.db.prepare("UPDATE appointments SET status = 'Cancelled' WHERE id = ?").run(id);
        if (tokenId) {
          this.db.prepare("UPDATE tokens SET status = 'Cancelled' WHERE id = ? AND status IN ('Waiting', 'Called', 'In consultation')").run(tokenId);
          this.log(tokenId, 'Cancelled', 'Reception');
        }
        return;
      }
      fail(409, 'This action is unavailable for the current appointment status.');
    });
  }

  analytics(now = Date.now()) {
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const todayStart = dayStart.getTime();

    const doctorsList = this.doctors();
    const tokens = this.db.prepare('SELECT * FROM tokens').all();
    const doctorStatsMap = new Map(doctorsList.map(doctor => [doctor.id, {
      id: doctor.id,
      name: doctor.name,
      specialty: doctor.specialty,
      status: doctor.status,
      available: !!doctor.available,
      total: 0,
      servedToday: 0,
      servedTotal: 0,
      waiting: 0,
      cancelled: 0,
      missed: 0,
      active: 0,
      waitSum: 0,
      waitCount: 0,
      consultSum: 0,
      consultCount: 0,
    }]));

    const hourly = Array.from({length: 24}, (_, hour) => ({
      hour,
      label: String(hour).padStart(2, '0') + ':00',
      count: 0,
    }));

    let servedToday = 0;
    let totalServed = 0;
    let currentlyWaiting = 0;
    let inConsultation = 0;
    let cancelledTokens = 0;
    let cancelledToday = 0;
    let missedTokens = 0;
    let waitSum = 0;
    let waitCount = 0;
    let consultSum = 0;
    let consultCount = 0;

    for (const token of tokens) {
      const stats = doctorStatsMap.get(token.doctor);
      if (stats) stats.total++;

      const createdAt = token.created_at;
      if (createdAt) {
        const hour = new Date(createdAt).getHours();
        if (hourly[hour]) hourly[hour].count++;
      }

      if (token.status === 'Waiting') {
        currentlyWaiting++;
        if (stats) stats.waiting++;
      } else if (token.status === 'Called' || token.status === 'In consultation') {
        inConsultation++;
        if (stats) stats.active++;
      } else if (token.status === 'Completed') {
        totalServed++;
        if (stats) stats.servedTotal++;
        const completedAt = token.ended ?? createdAt ?? 0;
        if (completedAt >= todayStart) {
          servedToday++;
          if (stats) stats.servedToday++;
        }
      } else if (token.status === 'Cancelled') {
        cancelledTokens++;
        if (stats) stats.cancelled++;
        if ((createdAt ?? 0) >= todayStart) cancelledToday++;
      } else if (token.status === 'Missed') {
        missedTokens++;
        if (stats) stats.missed++;
      }

      const waitEnd = token.started ?? token.called_at;
      if (createdAt && waitEnd && waitEnd >= createdAt) {
        const waitMinutes = (waitEnd - createdAt) / 60000;
        waitSum += waitMinutes;
        waitCount++;
        if (stats) {
          stats.waitSum += waitMinutes;
          stats.waitCount++;
        }
      }

      if (token.status === 'Completed' && token.started && token.ended && token.ended >= token.started) {
        const consultMinutes = (token.ended - token.started) / 60000;
        consultSum += consultMinutes;
        consultCount++;
        if (stats) {
          stats.consultSum += consultMinutes;
          stats.consultCount++;
        }
      }
    }

    const doctorStats = mergeSort([...doctorStatsMap.values()].map(item => ({
      id: item.id,
      name: item.name,
      specialty: item.specialty,
      status: item.status,
      available: item.available,
      total: item.total,
      servedToday: item.servedToday,
      servedTotal: item.servedTotal,
      waiting: item.waiting,
      cancelled: item.cancelled,
      missed: item.missed,
      active: item.active,
      avgWaitMinutes: item.waitCount ? Math.round((item.waitSum / item.waitCount) * 10) / 10 : null,
      avgConsultationMinutes: item.consultCount ? Math.round((item.consultSum / item.consultCount) * 10) / 10 : null,
    })), (a, b) => b.total - a.total || a.name.localeCompare(b.name));

    const maxHourCount = hourly.reduce((max, bucket) => Math.max(max, bucket.count), 0);
    const peakHours = maxHourCount > 0 ? hourly.filter(bucket => bucket.count === maxHourCount) : [];

    const appointments = this.db.prepare('SELECT status, COUNT(*) AS count FROM appointments GROUP BY status').all();
    const appointmentCounts = {Scheduled: 0, Arrived: 0, Completed: 0, Cancelled: 0, 'No-show': 0};
    for (const row of appointments) appointmentCounts[row.status] = row.count;

    return {
      summary: {
        servedToday,
        totalServed,
        currentlyWaiting,
        inConsultation,
        cancelledTokens,
        cancelledToday,
        missedTokens,
        totalTokens: tokens.length,
        averageWaitMinutes: waitCount ? Math.round((waitSum / waitCount) * 10) / 10 : null,
        averageConsultationMinutes: consultCount ? Math.round((consultSum / consultCount) * 10) / 10 : null,
      },
      doctorStats,
      hourly,
      peakHours,
      appointments: appointmentCounts,
    };
  }
}
