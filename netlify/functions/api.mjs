import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';

const BOOKING_NOTIFY_EMAIL = (process.env.BOOKING_NOTIFY_EMAIL || 'wdym4787@gmail.com').trim();

function stripHeaderCrlf(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

async function notifyAppointmentEmail(appt) {
  const resendKey = (
    process.env.RESEND_API_KEY ||
    process.env.RESEND_API ||
    process.env.RESEND_KEY ||
    ''
  ).trim();
  if (!resendKey) return;
  try {
    const fromAddr = (process.env.RESEND_FROM || 'Sai Dento Care <onboarding@resend.dev>').trim();
    const subject = `New Appointment [${stripHeaderCrlf(appt.token)}] - ${stripHeaderCrlf(appt.patient_name)} (${stripHeaderCrlf(appt.appointment_date)})`;
    const text = [
      'NEW APPOINTMENT BOOKING - SAI DENTO CARE',
      `Token: ${appt.token}`,
      `Patient Name: ${appt.patient_name}`,
      `Age: ${appt.age ?? 'Not provided'}`,
      `Phone: ${appt.phone}`,
      `Preferred Date: ${appt.appointment_date}`,
      `Time Slot: ${appt.time_slot}`,
      `Doctor: ${appt.doctor}`,
      `Treatment: ${appt.treatment}`,
      `Clinic Branch: ${appt.location || 'Nandyal - Sanjeevanagar'}`,
      appt.notes ? `Notes: ${appt.notes}` : null,
    ].filter(Boolean).join('\n');
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: fromAddr, to: [BOOKING_NOTIFY_EMAIL], subject, text }),
    });
  } catch (err) {
    console.warn('[Email Notice]', err.message);
  }
}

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
  const now = new Date();
  const istDate = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return istDate.toISOString().slice(0, 10);
}

function isAllowedCorsOrigin(origin) {
  if (!origin) return false;
  const extra = (process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes(origin)) return true;
  return (
    origin === 'https://saidentocare.in' ||
    origin === 'https://www.saidentocare.in' ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  );
}

const baseSecurityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Type': 'application/json',
};

function buildHeaders(req, isAdmin = false) {
  if (isAdmin) {
    return {
      ...baseSecurityHeaders,
      'Cache-Control': 'no-store',
    };
  }
  const origin = req?.headers?.get?.('origin') || '';
  if (origin && isAllowedCorsOrigin(origin)) {
    return {
      ...baseSecurityHeaders,
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };
  }
  return baseSecurityHeaders;
}

function jsonRes(body, status = 200, isAdmin = false, req = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: buildHeaders(req, isAdmin),
  });
}

function constantTimeTextMatch(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (!s1 || s1.length !== s2.length) return false;
  return crypto.timingSafeEqual(Buffer.from(s1, 'utf8'), Buffer.from(s2, 'utf8'));
}

function constantTimePhoneMatch(a, b) {
  const p1 = normalizePhone(a);
  const p2 = normalizePhone(b);
  if (p1.length !== 10 || p2.length !== 10) return false;
  return crypto.timingSafeEqual(Buffer.from(p1, 'utf8'), Buffer.from(p2, 'utf8'));
}

async function ensureTables(sql) {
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
}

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
  if (envPass) return { configured: true, source: 'env', passwordHash: null, sessionSecret };
  if (row && row.password_hash) return { configured: true, source: 'claimed', passwordHash: row.password_hash, sessionSecret };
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
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function extractBearerToken(req) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  return auth.slice(7).trim();
}

async function upsertPatientDb(sql, { fullName, phone, age, gender, address, medicalAlerts }) {
  const normPhone = normalizePhone(phone);
  if (!normPhone) throw new Error('Valid phone number is required.');
  const existing = await sql`SELECT * FROM patients WHERE phone_normalized = ${normPhone} LIMIT 1;`;
  if (existing.length > 0) {
    const [updated] = await sql`
      UPDATE patients SET
        full_name = COALESCE(NULLIF(${fullName || ''}, ''), full_name),
        phone = COALESCE(NULLIF(${phone || ''}, ''), phone),
        age = COALESCE(${age ?? null}, age),
        gender = COALESCE(NULLIF(${gender || ''}, ''), gender),
        address = COALESCE(NULLIF(${address || ''}, ''), address),
        medical_alerts = COALESCE(NULLIF(${medicalAlerts || ''}, ''), medical_alerts),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ${existing[0].id}
      RETURNING *;
    `;
    return updated;
  }
  const countRows = await sql`SELECT COALESCE(MAX(id), 0) AS max_id FROM patients;`;
  const code = `SDC-P-${String(Number(countRows[0]?.max_id || 0) + 1).padStart(4, '0')}`;
  const [created] = await sql`
    INSERT INTO patients (patient_code, full_name, phone, phone_normalized, age, gender, address, medical_alerts)
    VALUES (${code}, ${fullName}, ${phone}, ${normPhone}, ${age ?? null}, ${gender || null}, ${address || null}, ${medicalAlerts || null})
    RETURNING *;
  `;
  return created;
}

async function syncAppointmentsToVisitsDb(sql) {
  const unsynced = await sql`
    SELECT a.* FROM appointments a LEFT JOIN visits v ON v.token = a.token
    WHERE v.id IS NULL ORDER BY a.id ASC LIMIT 200;
  `;
  for (const a of unsynced) {
    const patient = await upsertPatientDb(sql, { fullName: a.patient_name, phone: a.phone, age: a.age });
    await sql`
      INSERT INTO visits (
        token, patient_id, appointment_id, source, patient_name, age, phone,
        visit_date, time_slot, doctor, treatment, chief_complaint, status
      ) VALUES (
        ${a.token}, ${patient.id}, ${a.id}, ${a.source || 'website'}, ${a.patient_name}, ${a.age}, ${a.phone},
        ${a.appointment_date}, ${a.time_slot}, ${a.doctor}, ${a.treatment}, ${a.notes || ''}, ${a.status || 'confirmed'}
      ) ON CONFLICT (token) DO NOTHING;
    `;
  }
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

export default async (req) => {
  const url = new URL(req.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method.toUpperCase();
  const isAdminRoute = pathname.startsWith('/api/admin');
  const reply = (body, status = 200, adminFlag = isAdminRoute) => jsonRes(body, status, adminFlag, req);

  if (!isAdminRoute && method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: buildHeaders(req, false) });
  }

  const dbUrl = sanitizeDbUrl(getDatabaseUrl());

  if (pathname === '/api/health' || pathname === '/health') {
    let dbStatus = 'not configured';
    if (dbUrl) {
      try {
        const sql = neon(dbUrl);
        const [row] = await sql`SELECT 1 as connected;`;
        if (row && (row.connected === 1 || row.connected === '1')) dbStatus = 'connected';
      } catch (e) {
        console.warn('[Health Notice] DB check failed:', e.message);
        dbStatus = 'unavailable';
      }
    }
    const emailConfigured = Boolean(
      (process.env.RESEND_API_KEY || process.env.RESEND_API || process.env.RESEND_KEY || '').trim()
    );
    return reply({
      status: dbStatus === 'connected' ? 'healthy' : 'degraded',
      service: 'Sai Dento Care Clinic Serverless API',
      database: dbStatus,
      email_configured: emailConfigured,
      timestamp: new Date().toISOString(),
    }, 200, false);
  }

  if (!dbUrl) {
    return reply({ detail: 'Clinic database is not configured.' }, 500);
  }

  const sql = neon(dbUrl);
  try {
    await ensureTables(sql);
  } catch (err) {
    console.error('[DB Init Error]', err.message);
    return reply({ detail: 'Database initialization failed.' }, 500);
  }

  // Appointment Cancel (admin auth or token + matching phone verification)
  const cancelMatch = pathname.match(/^\/api\/appointments\/([^/]+)\/cancel$/) ||
    (method === 'DELETE' && pathname.match(/^\/api\/appointments\/([^/]+)$/));
  if (cancelMatch) {
    const idOrToken = decodeURIComponent(cancelMatch[1]).trim();
    if (!idOrToken || idOrToken.length > 64) {
      return reply({ detail: 'Valid appointment token is required.' }, 400, false);
    }

    const state = await getAdminAuthState(sql);
    const bearer = extractBearerToken(req);
    const isAdmin = Boolean(bearer && verifyBearerToken(bearer, state.sessionSecret));

    if (/^\d+$/.test(idOrToken)) {
      if (!isAdmin) {
        return reply({ detail: 'Admin authentication required to cancel by numeric ID.' }, 403, false);
      }
      const apptId = parseInt(idOrToken, 10);
      const existing = await sql`SELECT id FROM appointments WHERE id = ${apptId} LIMIT 1;`;
      if (!existing.length) return reply({ detail: 'Appointment not found.' }, 404, false);
      await sql`UPDATE appointments SET status = 'cancelled' WHERE id = ${apptId};`;
      await sql`UPDATE visits SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE appointment_id = ${apptId};`;
      return reply({ status: 'success', message: 'Appointment cancelled successfully' }, 200, false);
    }

    let providedPhone = url.searchParams.get('phone') || '';
    if (!providedPhone && method === 'POST') {
      try {
        const body = await req.json();
        providedPhone = String(body?.phone || '').trim();
      } catch {}
    }

    if (!isAdmin && normalizePhone(providedPhone).length !== 10) {
      return reply({ detail: 'Phone number verification is required to cancel an appointment.' }, 401, false);
    }

    const rows = await sql`SELECT id, phone FROM appointments WHERE token = ${idOrToken} LIMIT 1;`;
    if (!rows.length) {
      return reply({ detail: 'Appointment not found.' }, 404, false);
    }
    if (!isAdmin && !constantTimePhoneMatch(rows[0].phone, providedPhone)) {
      return reply({ detail: 'Phone number does not match this booking.' }, 403, false);
    }

    await sql`UPDATE appointments SET status = 'cancelled' WHERE token = ${idOrToken};`;
    await sql`UPDATE visits SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE token = ${idOrToken};`;
    return reply({ status: 'success', message: 'Appointment cancelled successfully' }, 200, false);
  }

  // Public Appointment Create / Auth-guarded List
  if (pathname === '/api/appointments' || pathname === '/appointments') {
    if (method === 'POST') {
      const body = await req.json();
      const token = `SDC-${new Date().getFullYear()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      const patientName = String(body.patient_name || '').trim();
      const phone = String(body.phone || '').trim();
      const normPhone = normalizePhone(phone);
      const dateVal = String(body.appointment_date || '').trim();
      const timeVal = String(body.time_slot || '').trim();

      if (patientName.length < 2 || patientName.length > 150) {
        return reply({ detail: 'Patient name must be between 2 and 150 characters.' }, 422, false);
      }
      if (!phone || phone.length > 25 || normPhone.length !== 10) {
        return reply({ detail: 'Please provide a valid 10-digit mobile number.' }, 422, false);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateVal)) {
        return reply({ detail: 'Preferred appointment_date must be in YYYY-MM-DD format.' }, 422, false);
      }
      if (timeVal.length < 3 || timeVal.length > 100) {
        return reply({ detail: 'Please select a valid appointment time slot.' }, 422, false);
      }

      let age = null;
      if (body.age !== undefined && body.age !== null && String(body.age).trim() !== '') {
        const parsedAge = Number(body.age);
        if (!Number.isInteger(parsedAge) || parsedAge < 1 || parsedAge > 120) {
          return reply({ detail: 'Patient age must be a whole number between 1 and 120.' }, 422, false);
        }
        age = parsedAge;
      }

      const rawEmail = body.email ? String(body.email).trim() : '';
      if (rawEmail && (rawEmail.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail))) {
        return reply({ detail: 'Please provide a valid email address.' }, 422, false);
      }
      const email = rawEmail || null;

      const doctorVal = String(body.doctor || 'Assigned Senior Dental Specialist').trim().slice(0, 150);
      const treatmentVal = String(body.treatment || 'Comprehensive Consultation & Checkup').trim().slice(0, 150);
      const locationVal = String(body.location || 'Nandyal - Sanjeevanagar (Opp Hotel Dwaraka)').trim().slice(0, 200);
      const notesVal = String(body.notes || '').trim().slice(0, 1000);
      const sourceVal = 'website';

      const [created] = await sql`
        INSERT INTO appointments (
          token, patient_name, age, phone, email, appointment_date, time_slot, doctor, treatment, location, notes, status, source
        ) VALUES (
          ${token}, ${patientName}, ${age}, ${phone}, ${email}, ${dateVal}, ${timeVal}, ${doctorVal}, ${treatmentVal}, ${locationVal}, ${notesVal}, 'confirmed', ${sourceVal}
        ) RETURNING *;
      `;
      const patient = await upsertPatientDb(sql, { fullName: patientName, phone, age });
      await sql`
        INSERT INTO visits (
          token, patient_id, appointment_id, source, patient_name, age, phone, visit_date, time_slot, doctor, treatment, chief_complaint, status
        ) VALUES (
          ${created.token}, ${patient.id}, ${created.id}, ${sourceVal}, ${patientName}, ${age}, ${phone}, ${dateVal}, ${timeVal}, ${doctorVal}, ${treatmentVal}, ${notesVal}, 'confirmed'
        ) ON CONFLICT (token) DO NOTHING;
      `;
      const out = { ...created, created_at: created.created_at ? new Date(created.created_at).toISOString() : null };
      await notifyAppointmentEmail(out);
      return reply(out, 201, false);
    }

    if (method === 'GET') {
      const tokenParam = (url.searchParams.get('token') || '').trim();
      const phoneParam = (url.searchParams.get('phone') || '').trim();
      const state = await getAdminAuthState(sql);
      const bearer = extractBearerToken(req);
      const isAdmin = Boolean(bearer && verifyBearerToken(bearer, state.sessionSecret));

      if (!isAdmin) {
        if (!tokenParam || normalizePhone(phoneParam).length !== 10) {
          return reply({ detail: 'Admin authentication or booking token + 10-digit phone verification is required.' }, 401, false);
        }
        let rows = await sql`SELECT * FROM appointments WHERE token = ${tokenParam} ORDER BY id DESC LIMIT 50;`;
        if (rows.length > 0 && !rows.some((r) => constantTimePhoneMatch(r.phone, phoneParam))) {
          return reply({ detail: 'Phone number does not match this booking.' }, 403, false);
        }
        rows = rows.filter((r) => constantTimePhoneMatch(r.phone, phoneParam));
        return reply(rows.map((r) => ({ ...r, created_at: r.created_at ? new Date(r.created_at).toISOString() : null })), 200, false);
      }

      const rows = tokenParam
        ? await sql`SELECT * FROM appointments WHERE token = ${tokenParam} ORDER BY id DESC LIMIT 50;`
        : await sql`SELECT * FROM appointments ORDER BY id DESC LIMIT 50;`;
      return reply(rows.map((r) => ({ ...r, created_at: r.created_at ? new Date(r.created_at).toISOString() : null })), 200, false);
    }
  }

  // Admin Auth Endpoints
  if (pathname === '/api/admin/auth/status' && method === 'GET') {
    const state = await getAdminAuthState(sql);
    const token = extractBearerToken(req);
    return jsonRes({
      configured: state.configured,
      source: state.source,
      authenticated: Boolean(token && verifyBearerToken(token, state.sessionSecret)),
    }, 200, true, req);
  }

  if (pathname === '/api/admin/auth/setup' && method === 'POST') {
    const body = await req.json();
    const requiredSetupSecret = (process.env.ADMIN_SETUP_SECRET || '').trim();
    if (requiredSetupSecret) {
      const suppliedSecret = String(req.headers.get('x-setup-secret') || body?.setup_secret || '').trim();
      if (!constantTimeTextMatch(suppliedSecret, requiredSetupSecret)) {
        return jsonRes({ detail: 'Valid setup authorization secret is required.' }, 403, true, req);
      }
    }

    const passcode = String(body?.passcode || '').trim();
    if (passcode.length < 6 || passcode.length > 128) {
      return jsonRes({ detail: 'Passcode must be between 6 and 128 characters.' }, 422, true, req);
    }
    const state = await getAdminAuthState(sql);
    if (state.configured) {
      return jsonRes({ detail: 'Staff passcode is already configured. Please sign in.' }, 409, true, req);
    }
    const passwordHash = hashPasscodeScrypt(passcode);
    await sql`
      INSERT INTO admin_config (id, password_hash, session_secret)
      VALUES (1, ${passwordHash}, ${state.sessionSecret})
      ON CONFLICT (id) DO UPDATE SET password_hash = CASE WHEN admin_config.password_hash IS NULL THEN EXCLUDED.password_hash ELSE admin_config.password_hash END;
    `;
    const check = await sql`SELECT password_hash FROM admin_config WHERE id = 1;`;
    if (!check[0] || check[0].password_hash !== passwordHash) {
      return jsonRes({ detail: 'Staff passcode was already claimed.' }, 409, true, req);
    }
    return jsonRes({ token: signBearerToken(state.sessionSecret), expiresIn: 43200, source: 'claimed' }, 201, true, req);
  }

  if (pathname === '/api/admin/auth/login' && method === 'POST') {
    const body = await req.json();
    const passcode = String(body?.passcode || '').trim();
    const state = await getAdminAuthState(sql);
    if (!state.configured) return jsonRes({ detail: 'Staff passcode is not set up yet.' }, 400, true, req);
    const valid = state.source === 'env'
      ? verifyEnvPasscode(passcode, getEnvAdminPasscode())
      : verifyPasscodeScrypt(passcode, state.passwordHash);
    if (!valid) return jsonRes({ detail: 'Incorrect passcode. Please try again.' }, 401, true, req);
    return jsonRes({ token: signBearerToken(state.sessionSecret), expiresIn: 43200, source: state.source }, 200, true, req);
  }

  // Protected Admin Routes
  if (isAdminRoute) {
    const state = await getAdminAuthState(sql);
    const bearer = extractBearerToken(req);
    if (!bearer || !verifyBearerToken(bearer, state.sessionSecret)) {
      return jsonRes({ detail: 'Authentication required.' }, 401, true);
    }

    if (pathname === '/api/admin/auth/change-passcode' && method === 'POST') {
      if (state.source === 'env') return jsonRes({ detail: 'Passcode is managed by ADMIN_PASSCODE env var.' }, 400, true);
      const b = await req.json();
      if (!verifyPasscodeScrypt(String(b?.currentPasscode || '').trim(), state.passwordHash)) {
        return jsonRes({ detail: 'Current passcode is incorrect.' }, 401, true);
      }
      const newPass = String(b?.newPasscode || '').trim();
      if (newPass.length < 6 || newPass.length > 128) return jsonRes({ detail: 'Invalid passcode length.' }, 422, true);
      await sql`UPDATE admin_config SET password_hash = ${hashPasscodeScrypt(newPass)} WHERE id = 1;`;
      return jsonRes({ status: 'success', message: 'Staff passcode updated.' }, 200, true);
    }

    if (pathname === '/api/admin/patients/lookup' && method === 'GET') {
      const norm = normalizePhone(url.searchParams.get('phone') || '');
      if (norm.length < 7) return jsonRes({ found: false }, 200, true);
      const pts = await sql`SELECT * FROM patients WHERE phone_normalized = ${norm} LIMIT 1;`;
      if (!pts.length) return jsonRes({ found: false }, 200, true);
      const p = pts[0];
      const [stats] = await sql`
        SELECT COUNT(*)::int AS visit_count, COALESCE(SUM(total_fee - paid_amount), 0)::float AS pending_due, MAX(visit_date) AS last_visit_date
        FROM visits WHERE patient_id = ${p.id} AND status != 'cancelled';
      `;
      return jsonRes({
        found: true,
        patient: { ...p, visit_count: stats?.visit_count || 0, pending_due: Math.max(0, Number(stats?.pending_due || 0)), last_visit_date: stats?.last_visit_date || null },
      }, 200, true);
    }

    if (pathname === '/api/admin/visits' && method === 'GET') {
      await syncAppointmentsToVisitsDb(sql);
      const search = (url.searchParams.get('search') || '').trim().toLowerCase();
      const searchLike = search ? `%${search}%` : null;
      const dateFilter = (url.searchParams.get('date') || '').trim() || null;
      const statusFilter = (url.searchParams.get('status') || '').trim() || null;
      const sourceFilter = (url.searchParams.get('source') || '').trim() || null;
      const doctorFilter = (url.searchParams.get('doctor') || '').trim() || null;
      const pendingOnly = url.searchParams.get('pending_only') === 'true';
      const rows = await sql`
        SELECT v.*, p.patient_code, p.gender, p.medical_alerts FROM visits v LEFT JOIN patients p ON p.id = v.patient_id
        WHERE (${dateFilter}::text IS NULL OR v.visit_date = ${dateFilter})
          AND (${statusFilter}::text IS NULL OR v.status = ${statusFilter})
          AND (${sourceFilter}::text IS NULL OR v.source = ${sourceFilter})
          AND (${doctorFilter}::text IS NULL OR v.doctor = ${doctorFilter})
          AND (${pendingOnly}::boolean = FALSE OR (v.total_fee - v.paid_amount) > 0)
          AND (${searchLike}::text IS NULL OR LOWER(v.patient_name) LIKE ${searchLike} OR v.phone LIKE ${searchLike} OR LOWER(v.token) LIKE ${searchLike} OR LOWER(COALESCE(p.patient_code, '')) LIKE ${searchLike} OR LOWER(v.treatment) LIKE ${searchLike})
        ORDER BY v.visit_date DESC, v.id DESC LIMIT 200;
      `;
      return jsonRes(rows.map(formatVisitRow), 200, true);
    }

    if (pathname === '/api/admin/visits' && method === 'POST') {
      const b = await req.json();
      const patientName = String(b.patient_name || '').trim();
      const phone = String(b.phone || '').trim();
      if (patientName.length < 2 || normalizePhone(phone).length < 10) {
        return jsonRes({ detail: 'Patient name and valid 10-digit mobile number are required.' }, 422, true);
      }
      const age = b.age ? parseInt(b.age, 10) : null;
      const patient = await upsertPatientDb(sql, { fullName: patientName, phone, age, gender: b.gender, address: b.address, medicalAlerts: b.medical_alerts });
      const totalFee = Math.max(0, Number(b.total_fee || 0));
      const paidNow = Math.max(0, Number(b.paid_amount || 0));
      const visitDate = String(b.visit_date || todayIsoDate()).trim();
      const token = `SDC-W-${Math.floor(10000 + Math.random() * 90000)}`;
      const [visit] = await sql`
        INSERT INTO visits (token, patient_id, source, patient_name, age, phone, visit_date, time_slot, doctor, treatment, chief_complaint, clinical_notes, follow_up_date, status, total_fee, paid_amount)
        VALUES (${token}, ${patient.id}, ${b.source === 'website' ? 'website' : 'walk_in'}, ${patientName}, ${age}, ${phone}, ${visitDate}, ${b.time_slot || 'Walk-In Desk'}, ${b.doctor || 'Dr. M. Sai Kumar'}, ${b.treatment || 'Comprehensive Consultation & Checkup'}, ${b.chief_complaint || ''}, ${b.clinical_notes || ''}, ${b.follow_up_date || null}, ${b.status || 'waiting'}, ${totalFee}, ${paidNow})
        RETURNING *;
      `;
      let payment = null;
      if (paidNow > 0) {
        const receiptNo = `REC-${new Date().getFullYear()}-${String(visit.id).padStart(4, '0')}-${Math.floor(10 + Math.random() * 89)}`;
        const [payRow] = await sql`
          INSERT INTO payments (visit_id, patient_id, receipt_no, amount, payment_mode, notes)
          VALUES (${visit.id}, ${patient.id}, ${receiptNo}, ${paidNow}, ${b.payment_mode || 'Cash'}, ${b.payment_notes || 'Initial visit payment'})
          RETURNING *;
        `;
        payment = formatPaymentRow({ ...payRow, patient_name: patientName, patient_code: patient.patient_code, phone, treatment: visit.treatment, doctor: visit.doctor, visit_date: visitDate, total_fee: totalFee, paid_amount: paidNow });
      }
      return jsonRes({ visit: formatVisitRow({ ...visit, patient_code: patient.patient_code, gender: patient.gender, medical_alerts: patient.medical_alerts }), patient, payment }, 201, true);
    }

    const visitMatch = pathname.match(/^\/api\/admin\/visits\/(\d+)$/);
    if (visitMatch && method === 'PATCH') {
      const visitId = parseInt(visitMatch[1], 10);
      const b = await req.json();
      const totalFeeVal = b.total_fee !== undefined && b.total_fee !== null ? Math.max(0, Number(b.total_fee)) : null;
      const [updated] = await sql`
        UPDATE visits SET
          status = COALESCE(${b.status ?? null}, status),
          doctor = COALESCE(${b.doctor ?? null}, doctor),
          treatment = COALESCE(${b.treatment ?? null}, treatment),
          chief_complaint = COALESCE(${b.chief_complaint ?? null}, chief_complaint),
          clinical_notes = COALESCE(${b.clinical_notes ?? null}, clinical_notes),
          follow_up_date = COALESCE(${b.follow_up_date ?? null}, follow_up_date),
          total_fee = COALESCE(${totalFeeVal}, total_fee),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ${visitId} RETURNING *;
      `;
      if (!updated) return jsonRes({ detail: 'Visit not found.' }, 404, true);
      if (b.status && updated.appointment_id) {
        await sql`UPDATE appointments SET status = ${b.status} WHERE id = ${updated.appointment_id};`;
      }
      return jsonRes(formatVisitRow(updated), 200, true);
    }

    if (pathname === '/api/admin/patients' && method === 'GET') {
      await syncAppointmentsToVisitsDb(sql);
      const search = (url.searchParams.get('search') || '').trim().toLowerCase();
      const sLike = search ? `%${search}%` : null;
      const rows = await sql`
        SELECT p.*, COUNT(v.id)::int AS visit_count, MAX(v.visit_date) AS last_visit_date,
               COALESCE(SUM(CASE WHEN v.status != 'cancelled' THEN v.total_fee ELSE 0 END), 0)::float AS total_billed,
               COALESCE(SUM(CASE WHEN v.status != 'cancelled' THEN v.paid_amount ELSE 0 END), 0)::float AS total_paid
        FROM patients p LEFT JOIN visits v ON v.patient_id = p.id
        WHERE ${sLike}::text IS NULL OR LOWER(p.full_name) LIKE ${sLike} OR p.phone LIKE ${sLike} OR LOWER(p.patient_code) LIKE ${sLike}
        GROUP BY p.id ORDER BY MAX(v.visit_date) DESC NULLS LAST, p.id DESC LIMIT 300;
      `;
      return jsonRes(rows.map((r) => ({ ...r, total_billed: Number(r.total_billed || 0), total_paid: Number(r.total_paid || 0), pending_due: Math.max(0, Number(r.total_billed || 0) - Number(r.total_paid || 0)) })), 200, true);
    }

    const patMatch = pathname.match(/^\/api\/admin\/patients\/(\d+)$/);
    if (patMatch && method === 'GET') {
      const pid = parseInt(patMatch[1], 10);
      const pRows = await sql`SELECT * FROM patients WHERE id = ${pid} LIMIT 1;`;
      if (!pRows.length) return jsonRes({ detail: 'Patient not found.' }, 404, true);
      const visits = await sql`SELECT v.*, p.patient_code, p.gender, p.medical_alerts FROM visits v LEFT JOIN patients p ON p.id = v.patient_id WHERE v.patient_id = ${pid} ORDER BY v.visit_date DESC, v.id DESC;`;
      const pays = await sql`SELECT pay.*, v.treatment, v.doctor, v.visit_date, v.total_fee, v.paid_amount, p.full_name AS patient_name, p.patient_code, p.phone FROM payments pay LEFT JOIN visits v ON v.id = pay.visit_id LEFT JOIN patients p ON p.id = pay.patient_id WHERE pay.patient_id = ${pid} ORDER BY pay.paid_at DESC, pay.id DESC;`;
      const fv = visits.map(formatVisitRow);
      const active = fv.filter((v) => v.status !== 'cancelled');
      const totalBilled = active.reduce((s, v) => s + v.total_fee, 0);
      const totalPaid = active.reduce((s, v) => s + v.paid_amount, 0);
      return jsonRes({ patient: pRows[0], summary: { visit_count: fv.length, total_billed: totalBilled, total_paid: totalPaid, pending_due: Math.max(0, totalBilled - totalPaid) }, visits: fv, payments: pays.map(formatPaymentRow) }, 200, true);
    }

    if (patMatch && method === 'PATCH') {
      const pid = parseInt(patMatch[1], 10);
      const b = await req.json();
      const ageVal = b.age ? parseInt(b.age, 10) : null;
      const [updated] = await sql`
        UPDATE patients SET age = COALESCE(${ageVal}, age), gender = COALESCE(${b.gender ?? null}, gender), address = COALESCE(${b.address ?? null}, address), medical_alerts = COALESCE(${b.medical_alerts ?? null}, medical_alerts), updated_at = CURRENT_TIMESTAMP
        WHERE id = ${pid} RETURNING *;
      `;
      if (!updated) return jsonRes({ detail: 'Patient not found.' }, 404, true);
      return jsonRes(updated, 200, true);
    }

    if (pathname === '/api/admin/payments' && method === 'GET') {
      const search = (url.searchParams.get('search') || '').trim().toLowerCase();
      const sLike = search ? `%${search}%` : null;
      const modeFilter = (url.searchParams.get('mode') || '').trim() || null;
      const rows = await sql`
        SELECT pay.*, v.treatment, v.doctor, v.visit_date, v.total_fee, v.paid_amount, p.full_name AS patient_name, p.patient_code, p.phone
        FROM payments pay LEFT JOIN visits v ON v.id = pay.visit_id LEFT JOIN patients p ON p.id = pay.patient_id
        WHERE (${modeFilter}::text IS NULL OR pay.payment_mode = ${modeFilter})
          AND (${sLike}::text IS NULL OR LOWER(pay.receipt_no) LIKE ${sLike} OR LOWER(COALESCE(p.full_name, '')) LIKE ${sLike} OR COALESCE(p.phone, '') LIKE ${sLike} OR LOWER(COALESCE(v.treatment, '')) LIKE ${sLike})
        ORDER BY pay.paid_at DESC, pay.id DESC LIMIT 300;
      `;
      return jsonRes(rows.map(formatPaymentRow), 200, true);
    }

    if (pathname === '/api/admin/payments' && method === 'POST') {
      const b = await req.json();
      const visitId = parseInt(b.visit_id, 10);
      const amount = Number(b.amount || 0);
      if (Number.isNaN(visitId) || amount <= 0) return jsonRes({ detail: 'Valid visit_id and amount required.' }, 422, true);
      const vRows = await sql`SELECT * FROM visits WHERE id = ${visitId} LIMIT 1;`;
      if (!vRows.length) return jsonRes({ detail: 'Visit not found.' }, 404, true);
      const v = vRows[0];
      const updatedPaid = Number(v.paid_amount || 0) + amount;
      const finalFee = Math.max(b.total_fee !== undefined ? Number(b.total_fee) : Number(v.total_fee || 0), updatedPaid);
      const [uv] = await sql`UPDATE visits SET total_fee = ${finalFee}, paid_amount = ${updatedPaid}, updated_at = CURRENT_TIMESTAMP WHERE id = ${visitId} RETURNING *;`;
      const receiptNo = `REC-${new Date().getFullYear()}-${String(visitId).padStart(4, '0')}-${Math.floor(10 + Math.random() * 89)}`;
      const [payRow] = await sql`INSERT INTO payments (visit_id, patient_id, receipt_no, amount, payment_mode, notes) VALUES (${visitId}, ${v.patient_id}, ${receiptNo}, ${amount}, ${b.payment_mode || 'Cash'}, ${b.notes || ''}) RETURNING *;`;
      return jsonRes({ payment: formatPaymentRow({ ...payRow, patient_name: uv.patient_name, phone: uv.phone, treatment: uv.treatment, doctor: uv.doctor, visit_date: uv.visit_date, total_fee: uv.total_fee, paid_amount: uv.paid_amount }), visit: formatVisitRow(uv) }, 201, true);
    }

    if (pathname === '/api/admin/analytics' && method === 'GET') {
      await syncAppointmentsToVisitsDb(sql);
      const daysParam = parseInt(url.searchParams.get('days') || '14', 10);
      const daysWindow = [7, 14, 30, 90].includes(daysParam) ? daysParam : 14;
      const today = todayIsoDate();
      const [pCount] = await sql`SELECT COUNT(*)::int AS cnt FROM patients;`;
      const vRows = await sql`SELECT * FROM visits ORDER BY visit_date DESC, id DESC LIMIT 2000;`;
      const payRows = await sql`SELECT * FROM payments ORDER BY paid_at DESC, id DESC LIMIT 2000;`;
      const visits = vRows.map(formatVisitRow);
      const payments = payRows.map(formatPaymentRow);

      const dailyMap = new Map();
      const baseDate = new Date(`${today}T00:00:00Z`);
      for (let i = daysWindow - 1; i >= 0; i--) {
        const d = new Date(baseDate.getTime() - i * 86400000).toISOString().slice(0, 10);
        dailyMap.set(d, { date: d, total_visits: 0, walk_in: 0, website: 0, revenue: 0 });
      }
      let todayVisits = 0, todayWalkins = 0, todayOnline = 0, activeInQueue = 0, completedToday = 0, totalBilled = 0, totalCollected = 0, totalPendingDues = 0, todayCollection = 0;
      const sourceBreakdown = { walk_in: 0, website: 0 };
      const statusBreakdown = { confirmed: 0, waiting: 0, in_chair: 0, completed: 0, cancelled: 0 };
      const treatmentMap = new Map(), doctorMap = new Map(), modeMap = new Map();

      for (const v of visits) {
        if (statusBreakdown[v.status] !== undefined) statusBreakdown[v.status]++;
        if (v.status !== 'cancelled') {
          if (v.source === 'website') sourceBreakdown.website++; else sourceBreakdown.walk_in++;
          totalBilled += v.total_fee; totalCollected += v.paid_amount; totalPendingDues += Math.max(0, v.total_fee - v.paid_amount);
          const te = treatmentMap.get(v.treatment) || { treatment: v.treatment, count: 0, revenue: 0 };
          te.count++; te.revenue += v.paid_amount; treatmentMap.set(v.treatment, te);
          const de = doctorMap.get(v.doctor) || { doctor: v.doctor, visits: 0, revenue: 0 };
          de.visits++; de.revenue += v.paid_amount; doctorMap.set(v.doctor, de);
          if (dailyMap.has(v.visit_date)) {
            const dEntry = dailyMap.get(v.visit_date);
            dEntry.total_visits++;
            if (v.source === 'website') dEntry.website++; else dEntry.walk_in++;
          }
        }
        if (v.visit_date === today && v.status !== 'cancelled') {
          todayVisits++;
          if (v.source === 'website') todayOnline++; else todayWalkins++;
          if (['waiting', 'in_chair', 'confirmed'].includes(v.status)) activeInQueue++;
          if (v.status === 'completed') completedToday++;
        }
      }
      for (const pay of payments) {
        const me = modeMap.get(pay.payment_mode) || { mode: pay.payment_mode, count: 0, amount: 0 };
        me.count++; me.amount += pay.amount; modeMap.set(pay.payment_mode, me);
        if (pay.paid_at) {
          const istDate = new Date(new Date(pay.paid_at).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
          if (istDate === today) todayCollection += pay.amount;
          if (dailyMap.has(istDate)) dailyMap.get(istDate).revenue += pay.amount;
        }
      }
      return jsonRes({
        today, days_window: daysWindow,
        overview: { total_patients: Number(pCount?.cnt || 0), total_visits: visits.filter((v) => v.status !== 'cancelled').length, today_visits: todayVisits, today_walkins: todayWalkins, today_online: todayOnline, active_in_queue: activeInQueue, completed_today: completedToday, today_collection: todayCollection, total_billed: totalBilled, total_collected: totalCollected, total_pending_dues: totalPendingDues },
        daily_series: Array.from(dailyMap.values()),
        source_breakdown: sourceBreakdown, status_breakdown: statusBreakdown,
        top_treatments: Array.from(treatmentMap.values()).sort((a, b) => b.count - a.count).slice(0, 8),
        doctor_breakdown: Array.from(doctorMap.values()).sort((a, b) => b.visits - a.visits),
        payment_modes: Array.from(modeMap.values()).sort((a, b) => b.amount - a.amount),
      }, 200, true);
    }
  }

  return jsonRes({ error: 'Endpoint not found' }, 404, isAdminRoute);
};

export const config = {
  path: ['/api/*'],
};
