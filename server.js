import crypto from 'crypto';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { neon } from '@neondatabase/serverless';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.use(express.json({ limit: '1mb' }));

// Apply CORS only to public endpoints; keep /api/admin/* same-origin without wildcard CORS
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/admin')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

function isPlaceholderDbUrl(url) {
  if (!url) return true;
  try {
    const parsed = new URL(url);
    const user = decodeURIComponent(parsed.username || '').toLowerCase();
    const pass = decodeURIComponent(parsed.password || '').toLowerCase();
    const host = (parsed.hostname || '').toLowerCase();
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return true;
    if (['username', 'user', 'your_user', 'your_username', 'db_user'].includes(user)) return true;
    if (['password', 'pass', 'your_password', 'db_password'].includes(pass)) return true;
    if (['host', 'your-host', 'hostname', 'ep-xxx.us-east-2.aws.neon.tech'].includes(host)) return true;
    return false;
  } catch {
    return true;
  }
}

function getDatabaseUrl() {
  const raw = (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
    ''
  ).trim();
  if (!raw || isPlaceholderDbUrl(raw)) return '';
  return raw;
}

function sanitizeDbUrl(url) {
  if (!url) return '';
  return url.replace(/[&?]channel_binding=[^&]*/g, '');
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

function todayIsoDate() {
  // Clinic is in IST (+05:30)
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(now.getTime() + istOffsetMs);
  return istDate.toISOString().slice(0, 10);
}

// =============================================================================
// IN-MEMORY STORE (USED AUTOMATICALLY WHEN DATABASE_URL IS NOT CONFIGURED)
// =============================================================================
const memoryStore = {
  appointments: [],
  patients: [],
  visits: [],
  payments: [],
  adminConfig: {
    passwordHash: null,
    sessionSecret: crypto.randomBytes(32).toString('hex'),
  },
  nextAppointmentId: 1,
  nextPatientId: 1,
  nextVisitId: 1,
  nextPaymentId: 1,
};

let tablesInitialized = false;
let dbUnavailableUntil = 0;
let lastDbFallbackLog = '';
const runtimeFallbackSecret = crypto.randomBytes(32).toString('hex');

async function getSqlClient() {
  if (Date.now() < dbUnavailableUntil) return null;
  const dbUrl = sanitizeDbUrl(getDatabaseUrl());
  if (!dbUrl) return null;
  const sql = neon(dbUrl);
  if (!tablesInitialized) {
    try {
      await sql`
        CREATE TABLE IF NOT EXISTS appointments (
          id SERIAL PRIMARY KEY,
          token VARCHAR(50) NOT NULL UNIQUE,
          source VARCHAR(50) NOT NULL DEFAULT 'website',
          patient_name VARCHAR(150) NOT NULL,
          age INTEGER,
          phone VARCHAR(30) NOT NULL,
          email VARCHAR(150),
          treatment VARCHAR(150) NOT NULL,
          doctor VARCHAR(150) NOT NULL,
          appointment_date VARCHAR(50) NOT NULL,
          time_slot VARCHAR(100) NOT NULL,
          location VARCHAR(200) DEFAULT 'Nandyal - Sanjeevanagar (Opp Hotel Dwaraka)',
          notes TEXT,
          status VARCHAR(50) DEFAULT 'confirmed',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_appointments_phone ON appointments(phone);`;
      await sql`CREATE INDEX IF NOT EXISTS idx_appointments_token ON appointments(token);`;

      await sql`
        CREATE TABLE IF NOT EXISTS patients (
          id SERIAL PRIMARY KEY,
          patient_code VARCHAR(30) NOT NULL UNIQUE,
          full_name VARCHAR(150) NOT NULL,
          phone VARCHAR(30) NOT NULL,
          phone_normalized VARCHAR(20) NOT NULL UNIQUE,
          age INTEGER,
          gender VARCHAR(20),
          address VARCHAR(250),
          medical_alerts TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_patients_phone_norm ON patients(phone_normalized);`;

      await sql`
        CREATE TABLE IF NOT EXISTS visits (
          id SERIAL PRIMARY KEY,
          token VARCHAR(50) NOT NULL UNIQUE,
          patient_id INTEGER REFERENCES patients(id) ON DELETE SET NULL,
          appointment_id INTEGER,
          source VARCHAR(30) NOT NULL DEFAULT 'walk_in',
          patient_name VARCHAR(150) NOT NULL,
          age INTEGER,
          phone VARCHAR(30) NOT NULL,
          visit_date VARCHAR(20) NOT NULL,
          time_slot VARCHAR(100) NOT NULL,
          doctor VARCHAR(150) NOT NULL,
          treatment VARCHAR(150) NOT NULL,
          chief_complaint TEXT,
          clinical_notes TEXT,
          follow_up_date VARCHAR(20),
          status VARCHAR(30) NOT NULL DEFAULT 'waiting',
          total_fee NUMERIC(10, 2) NOT NULL DEFAULT 0,
          paid_amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_visits_date ON visits(visit_date);`;
      await sql`CREATE INDEX IF NOT EXISTS idx_visits_patient ON visits(patient_id);`;
      await sql`CREATE INDEX IF NOT EXISTS idx_visits_status ON visits(status);`;

      await sql`
        CREATE TABLE IF NOT EXISTS payments (
          id SERIAL PRIMARY KEY,
          visit_id INTEGER REFERENCES visits(id) ON DELETE CASCADE,
          patient_id INTEGER REFERENCES patients(id) ON DELETE CASCADE,
          receipt_no VARCHAR(40) NOT NULL UNIQUE,
          amount NUMERIC(10, 2) NOT NULL,
          payment_mode VARCHAR(30) NOT NULL DEFAULT 'Cash',
          notes TEXT,
          paid_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_payments_visit ON payments(visit_id);`;
      await sql`CREATE INDEX IF NOT EXISTS idx_payments_patient ON payments(patient_id);`;

      await sql`
        CREATE TABLE IF NOT EXISTS admin_config (
          id INTEGER PRIMARY KEY,
          password_hash TEXT,
          session_secret TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `;
      tablesInitialized = true;
    } catch (err) {
      dbUnavailableUntil = Date.now() + 5 * 60 * 1000;
      if (lastDbFallbackLog !== err.message) {
        lastDbFallbackLog = err.message;
        console.log('[DB Fallback Notice] Using in-memory store:', err.message);
      }
      return null;
    }
  }
  return sql;
}

// =============================================================================
// STAFF AUTHENTICATION (SCRYPT + HMAC-SHA256 BEARER TOKEN)
// =============================================================================
function getEnvAdminPasscode() {
  return (process.env.ADMIN_PASSCODE || process.env.ADMIN_PASSWORD || '').trim();
}

function hashPasscodeScrypt(passcode) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPasscodeScrypt(passcode, storedHash) {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  const actualBuf = crypto.scryptSync(passcode, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function verifyEnvPasscode(submitted, configured) {
  const h1 = crypto.createHash('sha256').update(submitted, 'utf8').digest();
  const h2 = crypto.createHash('sha256').update(configured, 'utf8').digest();
  return crypto.timingSafeEqual(h1, h2);
}

async function getAdminAuthState(sql) {
  const envPass = getEnvAdminPasscode();
  if (sql) {
    try {
      const rows = await sql`SELECT password_hash, session_secret FROM admin_config WHERE id = 1 LIMIT 1;`;
      const row = rows[0] || null;
      let sessionSecret = (process.env.SESSION_SECRET || '').trim() || (row && row.session_secret) || '';
      if (!sessionSecret) {
        sessionSecret = crypto.randomBytes(32).toString('hex');
        if (row) {
          await sql`UPDATE admin_config SET session_secret = ${sessionSecret} WHERE id = 1;`;
        } else {
          await sql`
            INSERT INTO admin_config (id, password_hash, session_secret)
            VALUES (1, NULL, ${sessionSecret})
            ON CONFLICT (id) DO NOTHING;
          `;
        }
      }
      if (envPass) {
        return { configured: true, source: 'env', passwordHash: null, sessionSecret };
      }
      if (row && row.password_hash) {
        return { configured: true, source: 'claimed', passwordHash: row.password_hash, sessionSecret };
      }
      return { configured: false, source: 'none', passwordHash: null, sessionSecret };
    } catch (err) {
      console.warn('[Admin Auth DB fallback]', err.message);
    }
  }

  const sessionSecret = (process.env.SESSION_SECRET || '').trim() || memoryStore.adminConfig.sessionSecret || runtimeFallbackSecret;
  if (envPass) {
    return { configured: true, source: 'env', passwordHash: null, sessionSecret };
  }
  if (memoryStore.adminConfig.passwordHash) {
    return { configured: true, source: 'claimed', passwordHash: memoryStore.adminConfig.passwordHash, sessionSecret };
  }
  return { configured: false, source: 'none', passwordHash: null, sessionSecret };
}

function signBearerToken(sessionSecret, ttlSeconds = 43200) {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    role: 'reception_admin',
    iat: nowSec,
    exp: nowSec + ttlSeconds,
    jti: crypto.randomBytes(8).toString('hex'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto.createHmac('sha256', sessionSecret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

function verifyBearerToken(token, sessionSecret) {
  if (!token || !sessionSecret) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto.createHmac('sha256', sessionSecret).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sigB64, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function extractBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  return auth.slice(7).trim();
}

async function requireAdminAuth(req, res, next) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ detail: 'Authentication required.' });
  }
  const sql = await getSqlClient();
  const state = await getAdminAuthState(sql);
  const verified = verifyBearerToken(token, state.sessionSecret);
  if (!verified) {
    return res.status(401).json({ detail: 'Session expired or invalid. Please sign in again.' });
  }
  req.adminUser = verified;
  req.dbSql = sql;
  next();
}

// =============================================================================
// PATIENT & VISIT SYNCHRONIZATION HELPERS
// =============================================================================
async function upsertPatientDb(sql, { fullName, phone, age, gender, address, medicalAlerts }) {
  const normPhone = normalizePhone(phone);
  if (!normPhone) {
    throw new Error('Valid phone number is required.');
  }
  const existing = await sql`
    SELECT * FROM patients WHERE phone_normalized = ${normPhone} LIMIT 1;
  `;
  if (existing.length > 0) {
    const p = existing[0];
    const [updated] = await sql`
      UPDATE patients SET
        full_name = COALESCE(NULLIF(${fullName || ''}, ''), full_name),
        phone = COALESCE(NULLIF(${phone || ''}, ''), phone),
        age = COALESCE(${age ?? null}, age),
        gender = COALESCE(NULLIF(${gender || ''}, ''), gender),
        address = COALESCE(NULLIF(${address || ''}, ''), address),
        medical_alerts = COALESCE(NULLIF(${medicalAlerts || ''}, ''), medical_alerts),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ${p.id}
      RETURNING *;
    `;
    return updated;
  }

  const countRows = await sql`SELECT COALESCE(MAX(id), 0) AS max_id FROM patients;`;
  const nextNum = Number(countRows[0]?.max_id || 0) + 1;
  const code = `SDC-P-${String(nextNum).padStart(4, '0')}`;
  const [created] = await sql`
    INSERT INTO patients (
      patient_code, full_name, phone, phone_normalized, age, gender, address, medical_alerts
    ) VALUES (
      ${code}, ${fullName}, ${phone}, ${normPhone}, ${age ?? null}, ${gender || null}, ${address || null}, ${medicalAlerts || null}
    )
    RETURNING *;
  `;
  return created;
}

function upsertPatientMemory({ fullName, phone, age, gender, address, medicalAlerts }) {
  const normPhone = normalizePhone(phone);
  const existing = memoryStore.patients.find((p) => p.phone_normalized === normPhone);
  if (existing) {
    if (fullName) existing.full_name = fullName;
    if (phone) existing.phone = phone;
    if (age !== undefined && age !== null) existing.age = age;
    if (gender) existing.gender = gender;
    if (address) existing.address = address;
    if (medicalAlerts) existing.medical_alerts = medicalAlerts;
    existing.updated_at = new Date().toISOString();
    return existing;
  }
  const id = memoryStore.nextPatientId++;
  const patient = {
    id,
    patient_code: `SDC-P-${String(id).padStart(4, '0')}`,
    full_name: fullName,
    phone,
    phone_normalized: normPhone,
    age: age ?? null,
    gender: gender || null,
    address: address || null,
    medical_alerts: medicalAlerts || null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  memoryStore.patients.unshift(patient);
  return patient;
}

async function syncAppointmentsToVisitsDb(sql) {
  if (!sql) return;
  try {
    const unsynced = await sql`
      SELECT a.*
      FROM appointments a
      LEFT JOIN visits v ON v.token = a.token
      WHERE v.id IS NULL
      ORDER BY a.id ASC
      LIMIT 200;
    `;
    for (const a of unsynced) {
      const patient = await upsertPatientDb(sql, {
        fullName: a.patient_name,
        phone: a.phone,
        age: a.age,
      });
      await sql`
        INSERT INTO visits (
          token, patient_id, appointment_id, source,
          patient_name, age, phone, visit_date, time_slot,
          doctor, treatment, chief_complaint, status
        ) VALUES (
          ${a.token}, ${patient.id}, ${a.id}, ${a.source || 'website'},
          ${a.patient_name}, ${a.age}, ${a.phone}, ${a.appointment_date}, ${a.time_slot},
          ${a.doctor}, ${a.treatment}, ${a.notes || ''}, ${a.status || 'confirmed'}
        )
        ON CONFLICT (token) DO NOTHING;
      `;
    }
  } catch (err) {
    console.warn('[Sync Notice]', err.message);
  }
}

function formatAppointmentRow(r) {
  return {
    id: r.id,
    token: r.token,
    patient_name: r.patient_name,
    age: r.age,
    phone: r.phone,
    email: r.email,
    appointment_date: r.appointment_date,
    time_slot: r.time_slot,
    doctor: r.doctor,
    treatment: r.treatment,
    location: r.location,
    notes: r.notes,
    status: r.status,
    source: r.source,
    created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
  };
}

function formatVisitRow(r) {
  const totalFee = Number(r.total_fee || 0);
  const paidAmount = Number(r.paid_amount || 0);
  return {
    id: r.id,
    token: r.token,
    patient_id: r.patient_id,
    patient_code: r.patient_code || null,
    appointment_id: r.appointment_id || null,
    source: r.source || 'walk_in',
    patient_name: r.patient_name,
    age: r.age,
    gender: r.gender || null,
    phone: r.phone,
    medical_alerts: r.medical_alerts || null,
    visit_date: r.visit_date,
    time_slot: r.time_slot,
    doctor: r.doctor,
    treatment: r.treatment,
    chief_complaint: r.chief_complaint || '',
    clinical_notes: r.clinical_notes || '',
    follow_up_date: r.follow_up_date || '',
    status: r.status || 'waiting',
    total_fee: totalFee,
    paid_amount: paidAmount,
    balance_due: Math.max(0, totalFee - paidAmount),
    created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
    updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
  };
}

function formatPaymentRow(r) {
  return {
    id: r.id,
    visit_id: r.visit_id,
    patient_id: r.patient_id,
    receipt_no: r.receipt_no,
    amount: Number(r.amount || 0),
    payment_mode: r.payment_mode || 'Cash',
    notes: r.notes || '',
    paid_at: r.paid_at ? new Date(r.paid_at).toISOString() : null,
    patient_name: r.patient_name || null,
    patient_code: r.patient_code || null,
    phone: r.phone || null,
    treatment: r.treatment || null,
    doctor: r.doctor || null,
    visit_date: r.visit_date || null,
    total_fee: r.total_fee !== undefined ? Number(r.total_fee) : null,
    paid_amount: r.paid_amount !== undefined ? Number(r.paid_amount) : null,
  };
}

// =============================================================================
// 1. PUBLIC HEALTH & WEBSITE APPOINTMENT ENDPOINTS
// =============================================================================
app.get(['/api/health', '/health'], async (req, res) => {
  let dbStatus = 'in-memory (mock)';
  const dbUrl = sanitizeDbUrl(getDatabaseUrl());
  if (dbUrl) {
    try {
      const sql = neon(dbUrl);
      const [row] = await sql`SELECT 1 as connected;`;
      if (row && (row.connected === 1 || row.connected === '1')) {
        dbStatus = 'connected';
      }
    } catch (e) {
      console.log('[AI Studio] Database unreachable — using in-memory fallback:', e.message);
      dbStatus = 'in-memory (mock fallback)';
    }
  }

  res.status(200).json({
    status: 'healthy',
    service: 'Sai Dento Care Clinic API',
    database: dbStatus,
    timestamp: new Date().toISOString(),
  });
});

app.post('/api/appointments/:idOrToken/cancel', handleCancelAppointment);
app.delete('/api/appointments/:idOrToken', handleCancelAppointment);

async function handleCancelAppointment(req, res) {
  const idOrToken = decodeURIComponent(req.params.idOrToken || '').trim();
  if (!idOrToken) {
    return res.status(400).json({ detail: 'Appointment ID or token is required.' });
  }

  try {
    const sql = await getSqlClient();
    if (sql) {
      if (/^\d+$/.test(idOrToken)) {
        const apptId = parseInt(idOrToken, 10);
        await sql`UPDATE appointments SET status = 'cancelled' WHERE id = ${apptId};`;
        await sql`UPDATE visits SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE appointment_id = ${apptId};`;
      } else {
        await sql`UPDATE appointments SET status = 'cancelled' WHERE token = ${idOrToken};`;
        await sql`UPDATE visits SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE token = ${idOrToken};`;
      }
      return res.status(200).json({ status: 'success', message: 'Appointment cancelled successfully' });
    }
  } catch (e) {
    console.warn('[AI Studio] DB cancel fallback to memory:', e.message);
  }

  const numericId = /^\d+$/.test(idOrToken) ? parseInt(idOrToken, 10) : null;
  for (const appt of memoryStore.appointments) {
    if ((numericId !== null && appt.id === numericId) || appt.token === idOrToken) {
      appt.status = 'cancelled';
    }
  }
  for (const v of memoryStore.visits) {
    if ((numericId !== null && v.appointment_id === numericId) || v.token === idOrToken) {
      v.status = 'cancelled';
      v.updated_at = new Date().toISOString();
    }
  }

  return res.status(200).json({ status: 'success', message: 'Appointment cancelled successfully' });
}

app.post(['/api/appointments', '/appointments'], async (req, res) => {
  const body = req.body || {};
  let token = body.token;
  if (!token || !String(token).trim()) {
    token = `SDC-2026-${Math.floor(1000 + Math.random() * 9000)}`;
  } else {
    token = String(token).trim();
  }

  const patientName = String(body.patient_name || '').trim();
  const phone = String(body.phone || '').trim();
  const dateVal = String(body.appointment_date || '').trim();
  const timeVal = String(body.time_slot || '').trim();

  if (!patientName || !phone || !dateVal || !timeVal) {
    return res.status(422).json({
      detail: 'patient_name, phone, appointment_date, and time_slot are required.',
    });
  }

  const parsedAge = body.age ? parseInt(body.age, 10) : null;
  const age = Number.isNaN(parsedAge) ? null : parsedAge;
  const email = body.email ? String(body.email).trim() : null;
  const doctorVal = String(body.doctor || 'Assigned Senior Dental Specialist').trim();
  const treatmentVal = String(body.treatment || 'Comprehensive Consultation & Checkup').trim();
  const locationVal = String(body.location || 'Nandyal - Sanjeevanagar (Opp Hotel Dwaraka)').trim();
  const notesVal = String(body.notes || '').trim();
  const sourceVal = String(body.source || 'website').trim();

  try {
    const sql = await getSqlClient();
    if (sql) {
      const [created] = await sql`
        INSERT INTO appointments (
          token, patient_name, age, phone, email,
          appointment_date, time_slot, doctor, treatment,
          location, notes, status, source
        ) VALUES (
          ${token}, ${patientName}, ${age}, ${phone}, ${email},
          ${dateVal}, ${timeVal}, ${doctorVal}, ${treatmentVal},
          ${locationVal}, ${notesVal}, 'confirmed', ${sourceVal}
        )
        RETURNING *;
      `;

      // Automatically link to patient master & unified clinic visits queue
      try {
        const patient = await upsertPatientDb(sql, {
          fullName: patientName,
          phone,
          age,
        });
        await sql`
          INSERT INTO visits (
            token, patient_id, appointment_id, source,
            patient_name, age, phone, visit_date, time_slot,
            doctor, treatment, chief_complaint, status
          ) VALUES (
            ${created.token}, ${patient.id}, ${created.id}, ${sourceVal},
            ${patientName}, ${age}, ${phone}, ${dateVal}, ${timeVal},
            ${doctorVal}, ${treatmentVal}, ${notesVal}, 'confirmed'
          )
          ON CONFLICT (token) DO NOTHING;
        `;
      } catch (linkErr) {
        console.warn('[Visit sync notice]', linkErr.message);
      }

      return res.status(201).json(formatAppointmentRow(created));
    }
  } catch (e) {
    console.warn('[AI Studio] DB insert fallback to memory:', e.message);
  }

  const nowIso = new Date().toISOString();
  const created = {
    id: memoryStore.nextAppointmentId++,
    token,
    patient_name: patientName,
    age,
    phone,
    email,
    appointment_date: dateVal,
    time_slot: timeVal,
    doctor: doctorVal,
    treatment: treatmentVal,
    location: locationVal,
    notes: notesVal,
    status: 'confirmed',
    source: sourceVal,
    created_at: nowIso,
  };
  memoryStore.appointments.unshift(created);

  const patient = upsertPatientMemory({ fullName: patientName, phone, age });
  const visitId = memoryStore.nextVisitId++;
  memoryStore.visits.unshift({
    id: visitId,
    token,
    patient_id: patient.id,
    appointment_id: created.id,
    source: sourceVal,
    patient_name: patientName,
    age,
    phone,
    visit_date: dateVal,
    time_slot: timeVal,
    doctor: doctorVal,
    treatment: treatmentVal,
    chief_complaint: notesVal,
    clinical_notes: '',
    follow_up_date: '',
    status: 'confirmed',
    total_fee: 0,
    paid_amount: 0,
    created_at: nowIso,
    updated_at: nowIso,
  });

  return res.status(201).json(created);
});

// Protect bulk appointment listing behind admin auth; allow single-token lookup if exact token provided
app.get(['/api/appointments', '/appointments'], async (req, res) => {
  const tokenParam = req.query.token ? String(req.query.token).trim() : null;
  const phoneParam = req.query.phone ? String(req.query.phone) : null;
  const rawLimit = parseInt(String(req.query.limit || '50'), 10);
  const limit = Math.min(Math.max(Number.isNaN(rawLimit) ? 50 : rawLimit, 1), 200);

  const sql = await getSqlClient();
  if (!tokenParam) {
    const bearer = extractBearerToken(req);
    const state = await getAdminAuthState(sql);
    if (!bearer || !verifyBearerToken(bearer, state.sessionSecret)) {
      return res.status(401).json({ detail: 'Admin authentication required to list appointments.' });
    }
  }

  try {
    if (sql) {
      let rows;
      if (tokenParam) {
        rows = await sql`
          SELECT * FROM appointments WHERE token = ${tokenParam} ORDER BY id DESC LIMIT ${limit};
        `;
      } else if (phoneParam) {
        const cleanDigits = phoneParam.replace(/\D/g, '');
        const pattern = `%${cleanDigits}%`;
        rows = await sql`
          SELECT * FROM appointments WHERE phone LIKE ${pattern} ORDER BY id DESC LIMIT ${limit};
        `;
      } else {
        rows = await sql`
          SELECT * FROM appointments ORDER BY id DESC LIMIT ${limit};
        `;
      }
      return res.status(200).json(rows.map(formatAppointmentRow));
    }
  } catch (e) {
    console.warn('[AI Studio] DB query fallback to memory:', e.message);
  }

  let results = memoryStore.appointments;
  if (tokenParam) {
    results = results.filter((r) => r.token === tokenParam);
  } else if (phoneParam) {
    const cleanDigits = phoneParam.replace(/\D/g, '');
    results = results.filter((r) => r.phone.replace(/\D/g, '').includes(cleanDigits));
  }
  return res.status(200).json(results.slice(0, limit));
});

// =============================================================================
// 2. ADMIN AUTH ENDPOINTS (/api/admin/auth/*)
// =============================================================================
app.get('/api/admin/auth/status', async (req, res) => {
  const sql = await getSqlClient();
  const state = await getAdminAuthState(sql);
  const token = extractBearerToken(req);
  const authenticated = Boolean(token && verifyBearerToken(token, state.sessionSecret));
  return res.status(200).json({
    configured: state.configured,
    source: state.source,
    authenticated,
  });
});

app.post('/api/admin/auth/setup', async (req, res) => {
  const passcode = String(req.body?.passcode || '').trim();
  if (passcode.length < 6 || passcode.length > 128) {
    return res.status(422).json({ detail: 'Passcode must be between 6 and 128 characters.' });
  }

  const sql = await getSqlClient();
  const state = await getAdminAuthState(sql);
  if (state.configured) {
    return res.status(409).json({ detail: 'Staff passcode is already configured. Please sign in.' });
  }

  const passwordHash = hashPasscodeScrypt(passcode);
  if (sql) {
    await sql`
      INSERT INTO admin_config (id, password_hash, session_secret)
      VALUES (1, ${passwordHash}, ${state.sessionSecret})
      ON CONFLICT (id) DO UPDATE SET
        password_hash = CASE
          WHEN admin_config.password_hash IS NULL THEN EXCLUDED.password_hash
          ELSE admin_config.password_hash
        END;
    `;
    const check = await sql`SELECT password_hash FROM admin_config WHERE id = 1;`;
    if (!check[0] || check[0].password_hash !== passwordHash) {
      return res.status(409).json({ detail: 'Staff passcode was already claimed.' });
    }
  } else {
    memoryStore.adminConfig.passwordHash = passwordHash;
  }

  const token = signBearerToken(state.sessionSecret);
  return res.status(201).json({
    token,
    expiresIn: 43200,
    source: 'claimed',
  });
});

app.post('/api/admin/auth/login', async (req, res) => {
  const passcode = String(req.body?.passcode || '').trim();
  if (!passcode) {
    return res.status(422).json({ detail: 'Please enter the clinic staff passcode.' });
  }

  const sql = await getSqlClient();
  const state = await getAdminAuthState(sql);
  if (!state.configured) {
    return res.status(400).json({ detail: 'Staff passcode is not set up yet.' });
  }

  let valid = false;
  if (state.source === 'env') {
    valid = verifyEnvPasscode(passcode, getEnvAdminPasscode());
  } else {
    valid = verifyPasscodeScrypt(passcode, state.passwordHash);
  }

  if (!valid) {
    return res.status(401).json({ detail: 'Incorrect passcode. Please try again.' });
  }

  const token = signBearerToken(state.sessionSecret);
  return res.status(200).json({
    token,
    expiresIn: 43200,
    source: state.source,
  });
});

app.post('/api/admin/auth/change-passcode', requireAdminAuth, async (req, res) => {
  const currentPasscode = String(req.body?.currentPasscode || '').trim();
  const newPasscode = String(req.body?.newPasscode || '').trim();
  if (newPasscode.length < 6 || newPasscode.length > 128) {
    return res.status(422).json({ detail: 'New passcode must be between 6 and 128 characters.' });
  }

  const sql = req.dbSql;
  const state = await getAdminAuthState(sql);
  if (state.source === 'env') {
    return res.status(400).json({ detail: 'Passcode is managed by the server environment (ADMIN_PASSCODE).' });
  }
  if (!verifyPasscodeScrypt(currentPasscode, state.passwordHash)) {
    return res.status(401).json({ detail: 'Current passcode is incorrect.' });
  }

  const newHash = hashPasscodeScrypt(newPasscode);
  if (sql) {
    await sql`UPDATE admin_config SET password_hash = ${newHash} WHERE id = 1;`;
  } else {
    memoryStore.adminConfig.passwordHash = newHash;
  }
  return res.status(200).json({ status: 'success', message: 'Staff passcode updated.' });
});

// =============================================================================
// 3. PROTECTED CLINIC RECEPTION, PATIENTS, BILLING & ANALYTICS ENDPOINTS
// =============================================================================

// 3A. Quick Phone Lookup for Walk-In Modal
app.get('/api/admin/patients/lookup', requireAdminAuth, async (req, res) => {
  const norm = normalizePhone(req.query.phone || '');
  if (norm.length < 7) {
    return res.status(200).json({ found: false });
  }
  const sql = req.dbSql;
  if (sql) {
    const patients = await sql`
      SELECT * FROM patients WHERE phone_normalized = ${norm} LIMIT 1;
    `;
    if (patients.length === 0) return res.status(200).json({ found: false });
    const p = patients[0];
    const [stats] = await sql`
      SELECT
        COUNT(*)::int AS visit_count,
        COALESCE(SUM(total_fee - paid_amount), 0)::float AS pending_due,
        MAX(visit_date) AS last_visit_date
      FROM visits
      WHERE patient_id = ${p.id} AND status != 'cancelled';
    `;
    return res.status(200).json({
      found: true,
      patient: {
        ...p,
        visit_count: stats?.visit_count || 0,
        pending_due: Math.max(0, Number(stats?.pending_due || 0)),
        last_visit_date: stats?.last_visit_date || null,
      },
    });
  }

  const p = memoryStore.patients.find((item) => item.phone_normalized === norm);
  if (!p) return res.status(200).json({ found: false });
  const pVisits = memoryStore.visits.filter((v) => v.patient_id === p.id && v.status !== 'cancelled');
  const pending = pVisits.reduce((sum, v) => sum + Math.max(0, Number(v.total_fee || 0) - Number(v.paid_amount || 0)), 0);
  return res.status(200).json({
    found: true,
    patient: {
      ...p,
      visit_count: pVisits.length,
      pending_due: pending,
      last_visit_date: pVisits[0]?.visit_date || null,
    },
  });
});

// 3B. List Visits / Queue
app.get('/api/admin/visits', requireAdminAuth, async (req, res) => {
  const sql = req.dbSql;
  const search = String(req.query.search || '').trim().toLowerCase();
  const dateFilter = String(req.query.date || '').trim();
  const statusFilter = String(req.query.status || '').trim();
  const sourceFilter = String(req.query.source || '').trim();
  const doctorFilter = String(req.query.doctor || '').trim();
  const pendingOnly = String(req.query.pending_only || '') === 'true';
  const rawLimit = parseInt(String(req.query.limit || '150'), 10);
  const limit = Math.min(Math.max(Number.isNaN(rawLimit) ? 150 : rawLimit, 1), 500);

  if (sql) {
    await syncAppointmentsToVisitsDb(sql);
    const searchLike = search ? `%${search}%` : null;
    const rows = await sql`
      SELECT
        v.*,
        p.patient_code,
        p.gender,
        p.medical_alerts
      FROM visits v
      LEFT JOIN patients p ON p.id = v.patient_id
      WHERE
        (${dateFilter || null}::text IS NULL OR v.visit_date = ${dateFilter || null})
        AND (${statusFilter || null}::text IS NULL OR v.status = ${statusFilter || null})
        AND (${sourceFilter || null}::text IS NULL OR v.source = ${sourceFilter || null})
        AND (${doctorFilter || null}::text IS NULL OR v.doctor = ${doctorFilter || null})
        AND (${pendingOnly}::boolean = FALSE OR (v.total_fee - v.paid_amount) > 0)
        AND (
          ${searchLike}::text IS NULL
          OR LOWER(v.patient_name) LIKE ${searchLike}
          OR v.phone LIKE ${searchLike}
          OR LOWER(v.token) LIKE ${searchLike}
          OR LOWER(COALESCE(p.patient_code, '')) LIKE ${searchLike}
          OR LOWER(v.treatment) LIKE ${searchLike}
        )
      ORDER BY v.visit_date DESC, v.id DESC
      LIMIT ${limit};
    `;
    return res.status(200).json(rows.map(formatVisitRow));
  }

  let rows = memoryStore.visits.map((v) => {
    const p = memoryStore.patients.find((pt) => pt.id === v.patient_id);
    return formatVisitRow({
      ...v,
      patient_code: p?.patient_code || null,
      gender: p?.gender || null,
      medical_alerts: p?.medical_alerts || null,
    });
  });

  if (dateFilter) rows = rows.filter((r) => r.visit_date === dateFilter);
  if (statusFilter) rows = rows.filter((r) => r.status === statusFilter);
  if (sourceFilter) rows = rows.filter((r) => r.source === sourceFilter);
  if (doctorFilter) rows = rows.filter((r) => r.doctor === doctorFilter);
  if (pendingOnly) rows = rows.filter((r) => r.balance_due > 0);
  if (search) {
    rows = rows.filter((r) =>
      [r.patient_name, r.phone, r.token, r.patient_code, r.treatment]
        .filter(Boolean)
        .some((val) => String(val).toLowerCase().includes(search))
    );
  }
  rows.sort((a, b) => (b.visit_date.localeCompare(a.visit_date) || b.id - a.id));
  return res.status(200).json(rows.slice(0, limit));
});

// 3C. Create Walk-In / Reception Visit
app.post('/api/admin/visits', requireAdminAuth, async (req, res) => {
  const b = req.body || {};
  const patientName = String(b.patient_name || '').trim();
  const phone = String(b.phone || '').trim();
  const normPhone = normalizePhone(phone);
  if (patientName.length < 2 || normPhone.length < 10) {
    return res.status(422).json({ detail: 'Patient name and valid 10-digit mobile number are required.' });
  }

  const parsedAge = b.age !== undefined && b.age !== '' && b.age !== null ? parseInt(b.age, 10) : null;
  const age = parsedAge && !Number.isNaN(parsedAge) ? parsedAge : null;
  const gender = String(b.gender || '').trim() || null;
  const address = String(b.address || '').trim() || null;
  const medicalAlerts = String(b.medical_alerts || '').trim() || null;
  const visitDate = String(b.visit_date || todayIsoDate()).trim();
  const timeSlot = String(b.time_slot || 'Walk-In Desk').trim();
  const doctor = String(b.doctor || 'Dr. M. Sai Kumar').trim();
  const treatment = String(b.treatment || 'Comprehensive Consultation & Checkup').trim();
  const chiefComplaint = String(b.chief_complaint || '').trim();
  const clinicalNotes = String(b.clinical_notes || '').trim();
  const followUpDate = String(b.follow_up_date || '').trim() || null;
  const allowedStatuses = new Set(['confirmed', 'waiting', 'in_chair', 'completed', 'cancelled']);
  const status = allowedStatuses.has(b.status) ? b.status : 'waiting';
  const source = b.source === 'website' ? 'website' : 'walk_in';
  const totalFee = Math.max(0, Number(b.total_fee || 0) || 0);
  const paidNow = Math.max(0, Number(b.paid_amount || 0) || 0);
  const paymentMode = String(b.payment_mode || 'Cash').trim();
  const paymentNotes = String(b.payment_notes || 'Initial visit payment').trim();
  const token = `SDC-W-${Math.floor(10000 + Math.random() * 90000)}`;

  const sql = req.dbSql;
  if (sql) {
    const patient = await upsertPatientDb(sql, {
      fullName: patientName,
      phone,
      age,
      gender,
      address,
      medicalAlerts,
    });
    const [visit] = await sql`
      INSERT INTO visits (
        token, patient_id, source, patient_name, age, phone,
        visit_date, time_slot, doctor, treatment,
        chief_complaint, clinical_notes, follow_up_date,
        status, total_fee, paid_amount
      ) VALUES (
        ${token}, ${patient.id}, ${source}, ${patientName}, ${age}, ${phone},
        ${visitDate}, ${timeSlot}, ${doctor}, ${treatment},
        ${chiefComplaint}, ${clinicalNotes}, ${followUpDate},
        ${status}, ${totalFee}, ${paidNow}
      )
      RETURNING *;
    `;

    let payment = null;
    if (paidNow > 0) {
      const receiptNo = `REC-${new Date().getFullYear()}-${String(visit.id).padStart(4, '0')}-${Math.floor(10 + Math.random() * 89)}`;
      const [payRow] = await sql`
        INSERT INTO payments (visit_id, patient_id, receipt_no, amount, payment_mode, notes)
        VALUES (${visit.id}, ${patient.id}, ${receiptNo}, ${paidNow}, ${paymentMode}, ${paymentNotes})
        RETURNING *;
      `;
      payment = formatPaymentRow({
        ...payRow,
        patient_name: patientName,
        patient_code: patient.patient_code,
        phone,
        treatment,
        doctor,
        visit_date: visitDate,
        total_fee: totalFee,
        paid_amount: paidNow,
      });
    }

    return res.status(201).json({
      visit: formatVisitRow({
        ...visit,
        patient_code: patient.patient_code,
        gender: patient.gender,
        medical_alerts: patient.medical_alerts,
      }),
      patient,
      payment,
    });
  }

  const nowIso = new Date().toISOString();
  const patient = upsertPatientMemory({
    fullName: patientName,
    phone,
    age,
    gender,
    address,
    medicalAlerts,
  });
  const visitId = memoryStore.nextVisitId++;
  const visit = {
    id: visitId,
    token,
    patient_id: patient.id,
    appointment_id: null,
    source,
    patient_name: patientName,
    age,
    phone,
    visit_date: visitDate,
    time_slot: timeSlot,
    doctor,
    treatment,
    chief_complaint: chiefComplaint,
    clinical_notes: clinicalNotes,
    follow_up_date: followUpDate || '',
    status,
    total_fee: totalFee,
    paid_amount: paidNow,
    created_at: nowIso,
    updated_at: nowIso,
  };
  memoryStore.visits.unshift(visit);

  let payment = null;
  if (paidNow > 0) {
    const payId = memoryStore.nextPaymentId++;
    const payRecord = {
      id: payId,
      visit_id: visit.id,
      patient_id: patient.id,
      receipt_no: `REC-${new Date().getFullYear()}-${String(payId).padStart(4, '0')}`,
      amount: paidNow,
      payment_mode: paymentMode,
      notes: paymentNotes,
      paid_at: nowIso,
    };
    memoryStore.payments.unshift(payRecord);
    payment = formatPaymentRow({
      ...payRecord,
      patient_name: patientName,
      patient_code: patient.patient_code,
      phone,
      treatment,
      doctor,
      visit_date: visitDate,
      total_fee: totalFee,
      paid_amount: paidNow,
    });
  }

  return res.status(201).json({
    visit: formatVisitRow({
      ...visit,
      patient_code: patient.patient_code,
      gender: patient.gender,
      medical_alerts: patient.medical_alerts,
    }),
    patient,
    payment,
  });
});

// 3D. Update Visit (Status, Clinical Notes, Treatment, Doctor, Fee, Follow-up)
app.patch('/api/admin/visits/:id', requireAdminAuth, async (req, res) => {
  const visitId = parseInt(req.params.id, 10);
  if (Number.isNaN(visitId)) {
    return res.status(400).json({ detail: 'Invalid visit ID.' });
  }
  const b = req.body || {};
  const allowedStatuses = new Set(['confirmed', 'waiting', 'in_chair', 'completed', 'cancelled']);
  if (b.status !== undefined && !allowedStatuses.has(b.status)) {
    return res.status(422).json({ detail: 'Invalid status value.' });
  }

  const totalFeeVal = b.total_fee !== undefined && b.total_fee !== null ? Math.max(0, Number(b.total_fee)) : null;

  const sql = req.dbSql;
  if (sql) {
    const existing = await sql`SELECT * FROM visits WHERE id = ${visitId} LIMIT 1;`;
    if (existing.length === 0) return res.status(404).json({ detail: 'Visit not found.' });

    const [updated] = await sql`
      UPDATE visits SET
        status = COALESCE(${b.status ?? null}, status),
        doctor = COALESCE(${b.doctor !== undefined ? String(b.doctor).trim() : null}, doctor),
        treatment = COALESCE(${b.treatment !== undefined ? String(b.treatment).trim() : null}, treatment),
        visit_date = COALESCE(${b.visit_date !== undefined ? String(b.visit_date).trim() : null}, visit_date),
        time_slot = COALESCE(${b.time_slot !== undefined ? String(b.time_slot).trim() : null}, time_slot),
        chief_complaint = COALESCE(${b.chief_complaint !== undefined ? String(b.chief_complaint) : null}, chief_complaint),
        clinical_notes = COALESCE(${b.clinical_notes !== undefined ? String(b.clinical_notes) : null}, clinical_notes),
        follow_up_date = COALESCE(${b.follow_up_date !== undefined ? String(b.follow_up_date) : null}, follow_up_date),
        total_fee = COALESCE(${totalFeeVal}, total_fee),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ${visitId}
      RETURNING *;
    `;

    if (b.status && updated.appointment_id) {
      await sql`UPDATE appointments SET status = ${b.status} WHERE id = ${updated.appointment_id};`;
    }

    const pRows = updated.patient_id
      ? await sql`SELECT patient_code, gender, medical_alerts FROM patients WHERE id = ${updated.patient_id} LIMIT 1;`
      : [];
    const p = pRows[0] || {};
    return res.status(200).json(formatVisitRow({ ...updated, ...p }));
  }

  const visit = memoryStore.visits.find((v) => v.id === visitId);
  if (!visit) return res.status(404).json({ detail: 'Visit not found.' });
  if (b.status !== undefined) visit.status = b.status;
  if (b.doctor !== undefined) visit.doctor = String(b.doctor).trim();
  if (b.treatment !== undefined) visit.treatment = String(b.treatment).trim();
  if (b.visit_date !== undefined) visit.visit_date = String(b.visit_date).trim();
  if (b.time_slot !== undefined) visit.time_slot = String(b.time_slot).trim();
  if (b.chief_complaint !== undefined) visit.chief_complaint = String(b.chief_complaint);
  if (b.clinical_notes !== undefined) visit.clinical_notes = String(b.clinical_notes);
  if (b.follow_up_date !== undefined) visit.follow_up_date = String(b.follow_up_date);
  if (totalFeeVal !== null) visit.total_fee = totalFeeVal;
  visit.updated_at = new Date().toISOString();

  if (b.status && visit.appointment_id) {
    const appt = memoryStore.appointments.find((a) => a.id === visit.appointment_id);
    if (appt) appt.status = b.status;
  }

  const p = memoryStore.patients.find((pt) => pt.id === visit.patient_id) || {};
  return res.status(200).json(
    formatVisitRow({
      ...visit,
      patient_code: p.patient_code,
      gender: p.gender,
      medical_alerts: p.medical_alerts,
    })
  );
});

// 3E. Patient Directory & Detailed History
app.get('/api/admin/patients', requireAdminAuth, async (req, res) => {
  const search = String(req.query.search || '').trim().toLowerCase();
  const sql = req.dbSql;

  if (sql) {
    await syncAppointmentsToVisitsDb(sql);
    const searchLike = search ? `%${search}%` : null;
    const rows = await sql`
      SELECT
        p.*,
        COUNT(v.id)::int AS visit_count,
        MAX(v.visit_date) AS last_visit_date,
        COALESCE(SUM(CASE WHEN v.status != 'cancelled' THEN v.total_fee ELSE 0 END), 0)::float AS total_billed,
        COALESCE(SUM(CASE WHEN v.status != 'cancelled' THEN v.paid_amount ELSE 0 END), 0)::float AS total_paid
      FROM patients p
      LEFT JOIN visits v ON v.patient_id = p.id
      WHERE
        ${searchLike}::text IS NULL
        OR LOWER(p.full_name) LIKE ${searchLike}
        OR p.phone LIKE ${searchLike}
        OR LOWER(p.patient_code) LIKE ${searchLike}
      GROUP BY p.id
      ORDER BY MAX(v.visit_date) DESC NULLS LAST, p.id DESC
      LIMIT 300;
    `;
    return res.status(200).json(
      rows.map((r) => ({
        ...r,
        total_billed: Number(r.total_billed || 0),
        total_paid: Number(r.total_paid || 0),
        pending_due: Math.max(0, Number(r.total_billed || 0) - Number(r.total_paid || 0)),
        created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
        updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
      }))
    );
  }

  let list = memoryStore.patients.map((p) => {
    const pVisits = memoryStore.visits.filter((v) => v.patient_id === p.id);
    const active = pVisits.filter((v) => v.status !== 'cancelled');
    const totalBilled = active.reduce((s, v) => s + Number(v.total_fee || 0), 0);
    const totalPaid = active.reduce((s, v) => s + Number(v.paid_amount || 0), 0);
    const sortedDates = pVisits.map((v) => v.visit_date).sort().reverse();
    return {
      ...p,
      visit_count: pVisits.length,
      last_visit_date: sortedDates[0] || null,
      total_billed: totalBilled,
      total_paid: totalPaid,
      pending_due: Math.max(0, totalBilled - totalPaid),
    };
  });

  if (search) {
    list = list.filter((p) =>
      [p.full_name, p.phone, p.patient_code].filter(Boolean).some((v) => String(v).toLowerCase().includes(search))
    );
  }
  return res.status(200).json(list);
});

app.get('/api/admin/patients/:id', requireAdminAuth, async (req, res) => {
  const patientId = parseInt(req.params.id, 10);
  if (Number.isNaN(patientId)) {
    return res.status(400).json({ detail: 'Invalid patient ID.' });
  }

  const sql = req.dbSql;
  if (sql) {
    const pRows = await sql`SELECT * FROM patients WHERE id = ${patientId} LIMIT 1;`;
    if (pRows.length === 0) return res.status(404).json({ detail: 'Patient not found.' });
    const patient = pRows[0];

    const visits = await sql`
      SELECT v.*, p.patient_code, p.gender, p.medical_alerts
      FROM visits v
      LEFT JOIN patients p ON p.id = v.patient_id
      WHERE v.patient_id = ${patientId}
      ORDER BY v.visit_date DESC, v.id DESC;
    `;
    const payments = await sql`
      SELECT pay.*, v.treatment, v.doctor, v.visit_date, v.total_fee, v.paid_amount,
             p.full_name AS patient_name, p.patient_code, p.phone
      FROM payments pay
      LEFT JOIN visits v ON v.id = pay.visit_id
      LEFT JOIN patients p ON p.id = pay.patient_id
      WHERE pay.patient_id = ${patientId}
      ORDER BY pay.paid_at DESC, pay.id DESC;
    `;

    const formattedVisits = visits.map(formatVisitRow);
    const active = formattedVisits.filter((v) => v.status !== 'cancelled');
    const totalBilled = active.reduce((s, v) => s + v.total_fee, 0);
    const totalPaid = active.reduce((s, v) => s + v.paid_amount, 0);

    return res.status(200).json({
      patient: {
        ...patient,
        created_at: patient.created_at ? new Date(patient.created_at).toISOString() : null,
        updated_at: patient.updated_at ? new Date(patient.updated_at).toISOString() : null,
      },
      summary: {
        visit_count: formattedVisits.length,
        total_billed: totalBilled,
        total_paid: totalPaid,
        pending_due: Math.max(0, totalBilled - totalPaid),
      },
      visits: formattedVisits,
      payments: payments.map(formatPaymentRow),
    });
  }

  const patient = memoryStore.patients.find((p) => p.id === patientId);
  if (!patient) return res.status(404).json({ detail: 'Patient not found.' });
  const visits = memoryStore.visits
    .filter((v) => v.patient_id === patientId)
    .sort((a, b) => b.visit_date.localeCompare(a.visit_date) || b.id - a.id)
    .map((v) =>
      formatVisitRow({
        ...v,
        patient_code: patient.patient_code,
        gender: patient.gender,
        medical_alerts: patient.medical_alerts,
      })
    );
  const payments = memoryStore.payments
    .filter((pay) => pay.patient_id === patientId)
    .map((pay) => {
      const v = memoryStore.visits.find((vis) => vis.id === pay.visit_id);
      return formatPaymentRow({
        ...pay,
        patient_name: patient.full_name,
        patient_code: patient.patient_code,
        phone: patient.phone,
        treatment: v?.treatment,
        doctor: v?.doctor,
        visit_date: v?.visit_date,
        total_fee: v?.total_fee,
        paid_amount: v?.paid_amount,
      });
    });

  const active = visits.filter((v) => v.status !== 'cancelled');
  const totalBilled = active.reduce((s, v) => s + v.total_fee, 0);
  const totalPaid = active.reduce((s, v) => s + v.paid_amount, 0);

  return res.status(200).json({
    patient,
    summary: {
      visit_count: visits.length,
      total_billed: totalBilled,
      total_paid: totalPaid,
      pending_due: Math.max(0, totalBilled - totalPaid),
    },
    visits,
    payments,
  });
});

app.patch('/api/admin/patients/:id', requireAdminAuth, async (req, res) => {
  const patientId = parseInt(req.params.id, 10);
  if (Number.isNaN(patientId)) {
    return res.status(400).json({ detail: 'Invalid patient ID.' });
  }
  const b = req.body || {};
  const parsedAge = b.age !== undefined && b.age !== '' && b.age !== null ? parseInt(b.age, 10) : null;
  const ageVal = parsedAge && !Number.isNaN(parsedAge) ? parsedAge : null;

  const sql = req.dbSql;
  if (sql) {
    const existing = await sql`SELECT * FROM patients WHERE id = ${patientId} LIMIT 1;`;
    if (existing.length === 0) return res.status(404).json({ detail: 'Patient not found.' });
    const phoneStr = b.phone !== undefined ? String(b.phone).trim() : null;
    const normPhone = phoneStr ? normalizePhone(phoneStr) : null;
    const [updated] = await sql`
      UPDATE patients SET
        full_name = COALESCE(${b.full_name !== undefined ? String(b.full_name).trim() : null}, full_name),
        phone = COALESCE(${phoneStr}, phone),
        phone_normalized = COALESCE(${normPhone}, phone_normalized),
        age = COALESCE(${ageVal}, age),
        gender = COALESCE(${b.gender !== undefined ? String(b.gender).trim() : null}, gender),
        address = COALESCE(${b.address !== undefined ? String(b.address).trim() : null}, address),
        medical_alerts = COALESCE(${b.medical_alerts !== undefined ? String(b.medical_alerts).trim() : null}, medical_alerts),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ${patientId}
      RETURNING *;
    `;
    return res.status(200).json(updated);
  }

  const p = memoryStore.patients.find((pt) => pt.id === patientId);
  if (!p) return res.status(404).json({ detail: 'Patient not found.' });
  if (b.full_name !== undefined) p.full_name = String(b.full_name).trim();
  if (b.phone !== undefined) {
    p.phone = String(b.phone).trim();
    p.phone_normalized = normalizePhone(p.phone);
  }
  if (ageVal !== null) p.age = ageVal;
  if (b.gender !== undefined) p.gender = String(b.gender).trim();
  if (b.address !== undefined) p.address = String(b.address).trim();
  if (b.medical_alerts !== undefined) p.medical_alerts = String(b.medical_alerts).trim();
  p.updated_at = new Date().toISOString();
  return res.status(200).json(p);
});

// 3F. Payments Ledger & Collect Payment
app.get('/api/admin/payments', requireAdminAuth, async (req, res) => {
  const search = String(req.query.search || '').trim().toLowerCase();
  const modeFilter = String(req.query.mode || '').trim();
  const sql = req.dbSql;

  if (sql) {
    const searchLike = search ? `%${search}%` : null;
    const rows = await sql`
      SELECT pay.*, v.treatment, v.doctor, v.visit_date, v.total_fee, v.paid_amount,
             p.full_name AS patient_name, p.patient_code, p.phone
      FROM payments pay
      LEFT JOIN visits v ON v.id = pay.visit_id
      LEFT JOIN patients p ON p.id = pay.patient_id
      WHERE
        (${modeFilter || null}::text IS NULL OR pay.payment_mode = ${modeFilter || null})
        AND (
          ${searchLike}::text IS NULL
          OR LOWER(pay.receipt_no) LIKE ${searchLike}
          OR LOWER(COALESCE(p.full_name, '')) LIKE ${searchLike}
          OR COALESCE(p.phone, '') LIKE ${searchLike}
          OR LOWER(COALESCE(v.treatment, '')) LIKE ${searchLike}
        )
      ORDER BY pay.paid_at DESC, pay.id DESC
      LIMIT 300;
    `;
    return res.status(200).json(rows.map(formatPaymentRow));
  }

  let rows = memoryStore.payments.map((pay) => {
    const v = memoryStore.visits.find((vis) => vis.id === pay.visit_id);
    const p = memoryStore.patients.find((pt) => pt.id === pay.patient_id);
    return formatPaymentRow({
      ...pay,
      patient_name: p?.full_name || v?.patient_name,
      patient_code: p?.patient_code,
      phone: p?.phone || v?.phone,
      treatment: v?.treatment,
      doctor: v?.doctor,
      visit_date: v?.visit_date,
      total_fee: v?.total_fee,
      paid_amount: v?.paid_amount,
    });
  });

  if (modeFilter) rows = rows.filter((r) => r.payment_mode === modeFilter);
  if (search) {
    rows = rows.filter((r) =>
      [r.receipt_no, r.patient_name, r.phone, r.treatment].filter(Boolean).some((val) => String(val).toLowerCase().includes(search))
    );
  }
  return res.status(200).json(rows);
});

app.post('/api/admin/payments', requireAdminAuth, async (req, res) => {
  const b = req.body || {};
  const visitId = parseInt(b.visit_id, 10);
  const amount = Number(b.amount || 0);
  const paymentMode = String(b.payment_mode || 'Cash').trim();
  const notes = String(b.notes || '').trim();
  const newTotalFee = b.total_fee !== undefined && b.total_fee !== null && b.total_fee !== '' ? Math.max(0, Number(b.total_fee)) : null;

  if (Number.isNaN(visitId) || amount <= 0) {
    return res.status(422).json({ detail: 'Valid visit_id and payment amount (> 0) are required.' });
  }

  const sql = req.dbSql;
  if (sql) {
    const vRows = await sql`SELECT * FROM visits WHERE id = ${visitId} LIMIT 1;`;
    if (vRows.length === 0) return res.status(404).json({ detail: 'Visit not found.' });
    const v = vRows[0];

    const updatedFee = newTotalFee !== null ? newTotalFee : Number(v.total_fee || 0);
    const updatedPaid = Number(v.paid_amount || 0) + amount;
    const finalFee = Math.max(updatedFee, updatedPaid);

    const [updatedVisit] = await sql`
      UPDATE visits SET
        total_fee = ${finalFee},
        paid_amount = ${updatedPaid},
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ${visitId}
      RETURNING *;
    `;

    const receiptNo = `REC-${new Date().getFullYear()}-${String(visitId).padStart(4, '0')}-${Math.floor(10 + Math.random() * 89)}`;
    const [payRow] = await sql`
      INSERT INTO payments (visit_id, patient_id, receipt_no, amount, payment_mode, notes)
      VALUES (${visitId}, ${v.patient_id}, ${receiptNo}, ${amount}, ${paymentMode}, ${notes})
      RETURNING *;
    `;

    const pRows = v.patient_id ? await sql`SELECT * FROM patients WHERE id = ${v.patient_id} LIMIT 1;` : [];
    const p = pRows[0] || {};

    return res.status(201).json({
      payment: formatPaymentRow({
        ...payRow,
        patient_name: p.full_name || updatedVisit.patient_name,
        patient_code: p.patient_code,
        phone: p.phone || updatedVisit.phone,
        treatment: updatedVisit.treatment,
        doctor: updatedVisit.doctor,
        visit_date: updatedVisit.visit_date,
        total_fee: updatedVisit.total_fee,
        paid_amount: updatedVisit.paid_amount,
      }),
      visit: formatVisitRow({
        ...updatedVisit,
        patient_code: p.patient_code,
        gender: p.gender,
        medical_alerts: p.medical_alerts,
      }),
    });
  }

  const v = memoryStore.visits.find((vis) => vis.id === visitId);
  if (!v) return res.status(404).json({ detail: 'Visit not found.' });
  const updatedFee = newTotalFee !== null ? newTotalFee : Number(v.total_fee || 0);
  v.paid_amount = Number(v.paid_amount || 0) + amount;
  v.total_fee = Math.max(updatedFee, v.paid_amount);
  v.updated_at = new Date().toISOString();

  const payId = memoryStore.nextPaymentId++;
  const nowIso = new Date().toISOString();
  const payRecord = {
    id: payId,
    visit_id: v.id,
    patient_id: v.patient_id,
    receipt_no: `REC-${new Date().getFullYear()}-${String(payId).padStart(4, '0')}`,
    amount,
    payment_mode: paymentMode,
    notes,
    paid_at: nowIso,
  };
  memoryStore.payments.unshift(payRecord);
  const p = memoryStore.patients.find((pt) => pt.id === v.patient_id) || {};

  return res.status(201).json({
    payment: formatPaymentRow({
      ...payRecord,
      patient_name: p.full_name || v.patient_name,
      patient_code: p.patient_code,
      phone: p.phone || v.phone,
      treatment: v.treatment,
      doctor: v.doctor,
      visit_date: v.visit_date,
      total_fee: v.total_fee,
      paid_amount: v.paid_amount,
    }),
    visit: formatVisitRow({
      ...v,
      patient_code: p.patient_code,
      gender: p.gender,
      medical_alerts: p.medical_alerts,
    }),
  });
});

// 3G. Clinic Analytics & Visualizations Endpoint
app.get('/api/admin/analytics', requireAdminAuth, async (req, res) => {
  const daysParam = parseInt(String(req.query.days || '14'), 10);
  const daysWindow = [7, 14, 30, 90].includes(daysParam) ? daysParam : 14;
  const today = todayIsoDate();

  const sql = req.dbSql;
  let visits = [];
  let payments = [];
  let totalPatients = 0;

  if (sql) {
    await syncAppointmentsToVisitsDb(sql);
    const [pCount] = await sql`SELECT COUNT(*)::int AS cnt FROM patients;`;
    totalPatients = Number(pCount?.cnt || 0);
    const vRows = await sql`SELECT * FROM visits ORDER BY visit_date DESC, id DESC LIMIT 2000;`;
    const payRows = await sql`SELECT * FROM payments ORDER BY paid_at DESC, id DESC LIMIT 2000;`;
    visits = vRows.map(formatVisitRow);
    payments = payRows.map(formatPaymentRow);
  } else {
    totalPatients = memoryStore.patients.length;
    visits = memoryStore.visits.map(formatVisitRow);
    payments = memoryStore.payments.map(formatPaymentRow);
  }

  // Build date axis for last N days
  const dateKeys = [];
  const baseDate = new Date(`${today}T00:00:00Z`);
  for (let i = daysWindow - 1; i >= 0; i--) {
    const d = new Date(baseDate.getTime() - i * 86400000);
    dateKeys.push(d.toISOString().slice(0, 10));
  }

  const dailyMap = new Map();
  for (const d of dateKeys) {
    dailyMap.set(d, { date: d, total_visits: 0, walk_in: 0, website: 0, revenue: 0 });
  }

  let todayVisits = 0;
  let todayWalkins = 0;
  let todayOnline = 0;
  let activeInQueue = 0;
  let completedToday = 0;
  let totalBilled = 0;
  let totalCollected = 0;
  let totalPendingDues = 0;
  let todayCollection = 0;

  const sourceBreakdown = { walk_in: 0, website: 0 };
  const statusBreakdown = { confirmed: 0, waiting: 0, in_chair: 0, completed: 0, cancelled: 0 };
  const treatmentMap = new Map();
  const doctorMap = new Map();
  const modeMap = new Map();

  for (const v of visits) {
    if (statusBreakdown[v.status] !== undefined) {
      statusBreakdown[v.status]++;
    }
    if (v.status !== 'cancelled') {
      if (v.source === 'website') sourceBreakdown.website++;
      else sourceBreakdown.walk_in++;

      totalBilled += v.total_fee;
      totalCollected += v.paid_amount;
      totalPendingDues += Math.max(0, v.total_fee - v.paid_amount);

      const tKey = v.treatment || 'General Consultation';
      const tEntry = treatmentMap.get(tKey) || { treatment: tKey, count: 0, revenue: 0 };
      tEntry.count++;
      tEntry.revenue += v.paid_amount;
      treatmentMap.set(tKey, tEntry);

      const dKey = v.doctor || 'Assigned Senior Dental Specialist';
      const dEntry = doctorMap.get(dKey) || { doctor: dKey, visits: 0, revenue: 0 };
      dEntry.visits++;
      dEntry.revenue += v.paid_amount;
      doctorMap.set(dKey, dEntry);

      if (dailyMap.has(v.visit_date)) {
        const dayEntry = dailyMap.get(v.visit_date);
        dayEntry.total_visits++;
        if (v.source === 'website') dayEntry.website++;
        else dayEntry.walk_in++;
      }
    }

    if (v.visit_date === today && v.status !== 'cancelled') {
      todayVisits++;
      if (v.source === 'website') todayOnline++;
      else todayWalkins++;
      if (v.status === 'waiting' || v.status === 'in_chair' || v.status === 'confirmed') activeInQueue++;
      if (v.status === 'completed') completedToday++;
    }
  }

  for (const pay of payments) {
    const modeKey = pay.payment_mode || 'Cash';
    const mEntry = modeMap.get(modeKey) || { mode: modeKey, count: 0, amount: 0 };
    mEntry.count++;
    mEntry.amount += pay.amount;
    modeMap.set(modeKey, mEntry);

    if (pay.paid_at) {
      const istPaidDate = new Date(new Date(pay.paid_at).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
      if (istPaidDate === today) {
        todayCollection += pay.amount;
      }
      if (dailyMap.has(istPaidDate)) {
        dailyMap.get(istPaidDate).revenue += pay.amount;
      }
    }
  }

  return res.status(200).json({
    today,
    days_window: daysWindow,
    overview: {
      total_patients: totalPatients,
      total_visits: visits.filter((v) => v.status !== 'cancelled').length,
      today_visits: todayVisits,
      today_walkins: todayWalkins,
      today_online: todayOnline,
      active_in_queue: activeInQueue,
      completed_today: completedToday,
      today_collection: todayCollection,
      total_billed: totalBilled,
      total_collected: totalCollected,
      total_pending_dues: totalPendingDues,
    },
    daily_series: Array.from(dailyMap.values()),
    source_breakdown: sourceBreakdown,
    status_breakdown: statusBreakdown,
    top_treatments: Array.from(treatmentMap.values()).sort((a, b) => b.count - a.count).slice(0, 8),
    doctor_breakdown: Array.from(doctorMap.values()).sort((a, b) => b.visits - a.visits),
    payment_modes: Array.from(modeMap.values()).sort((a, b) => b.amount - a.amount),
  });
});

// =============================================================================
// 4. STATIC ASSETS & ADMIN PORTAL ROUTES
// =============================================================================
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.get('/screen.png', (req, res) => {
  res.sendFile(path.join(__dirname, 'screen.png'));
});
app.get(['/admin', '/admin/', '/admin.html', '/admin/*splat'], (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});
app.get(['/', '/index.html', '/code.html'], (req, res) => {
  const target = req.path === '/code.html' ? 'code.html' : 'index.html';
  res.sendFile(path.join(__dirname, target));
});

// Fallback for unknown routes
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Endpoint not found' });
  }
  return res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Sai Dento Care Clinic server running at http://${HOST}:${PORT}`);
});
