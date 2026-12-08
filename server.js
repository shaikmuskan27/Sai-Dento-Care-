import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { neon } from '@neondatabase/serverless';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  next();
});

function getDatabaseUrl() {
  return (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL_NON_POOLING ||
    ''
  ).trim();
}

function sanitizeDbUrl(url) {
  if (!url) return '';
  return url.replace(/[&?]channel_binding=[^&]*/g, '');
}

// In-memory mock fallback store when DATABASE_URL is not configured or unreachable
const memoryAppointments = [];
let memoryNextId = 1;
let tableInitialized = false;

async function getSqlClient() {
  const dbUrl = sanitizeDbUrl(getDatabaseUrl());
  if (!dbUrl) return null;
  const sql = neon(dbUrl);
  if (!tableInitialized) {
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
      tableInitialized = true;
    } catch (err) {
      console.warn('[DB Init Notice]', err.message);
      return null;
    }
  }
  return sql;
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

// 1. Health Check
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
      console.warn('[AI Studio] Database unreachable — using in-memory mock:', e.message);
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

// 2. Cancel Appointment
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
        await sql`UPDATE appointments SET status = 'cancelled' WHERE id = ${parseInt(idOrToken, 10)};`;
      } else {
        await sql`UPDATE appointments SET status = 'cancelled' WHERE token = ${idOrToken};`;
      }
      return res.status(200).json({ status: 'success', message: 'Appointment cancelled successfully' });
    }
  } catch (e) {
    console.warn('[AI Studio] DB cancel fallback to memory:', e.message);
  }

  const numericId = /^\d+$/.test(idOrToken) ? parseInt(idOrToken, 10) : null;
  for (const appt of memoryAppointments) {
    if ((numericId !== null && appt.id === numericId) || appt.token === idOrToken) {
      appt.status = 'cancelled';
    }
  }

  return res.status(200).json({ status: 'success', message: 'Appointment cancelled successfully' });
}

// 3. Create Appointment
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

  const age = body.age ? parseInt(body.age, 10) : null;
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
      return res.status(201).json(formatAppointmentRow(created));
    }
  } catch (e) {
    console.warn('[AI Studio] DB insert fallback to memory:', e.message);
  }

  const created = {
    id: memoryNextId++,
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
    created_at: new Date().toISOString(),
  };
  memoryAppointments.unshift(created);
  return res.status(201).json(created);
});

// 4. List Appointments
app.get(['/api/appointments', '/appointments'], async (req, res) => {
  const phoneParam = req.query.phone ? String(req.query.phone) : null;
  const tokenParam = req.query.token ? String(req.query.token) : null;
  const rawLimit = parseInt(String(req.query.limit || '50'), 10);
  const limit = Math.min(Math.max(Number.isNaN(rawLimit) ? 50 : rawLimit, 1), 200);

  try {
    const sql = await getSqlClient();
    if (sql) {
      let rows;
      if (tokenParam) {
        rows = await sql`
          SELECT * FROM appointments
          WHERE token = ${tokenParam.trim()}
          ORDER BY id DESC LIMIT ${limit};
        `;
      } else if (phoneParam) {
        const cleanDigits = phoneParam.replace(/\D/g, '');
        const pattern = `%${cleanDigits}%`;
        rows = await sql`
          SELECT * FROM appointments
          WHERE phone LIKE ${pattern}
          ORDER BY id DESC LIMIT ${limit};
        `;
      } else {
        rows = await sql`
          SELECT * FROM appointments
          ORDER BY id DESC LIMIT ${limit};
        `;
      }
      return res.status(200).json(rows.map(formatAppointmentRow));
    }
  } catch (e) {
    console.warn('[AI Studio] DB query fallback to memory:', e.message);
  }

  let results = memoryAppointments;
  if (tokenParam) {
    const t = tokenParam.trim();
    results = results.filter((r) => r.token === t);
  } else if (phoneParam) {
    const cleanDigits = phoneParam.replace(/\D/g, '');
    results = results.filter((r) => r.phone.replace(/\D/g, '').includes(cleanDigits));
  }
  return res.status(200).json(results.slice(0, limit));
});

// Serve static assets safely (avoid exposing server/config files)
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.get('/screen.png', (req, res) => {
  res.sendFile(path.join(__dirname, 'screen.png'));
});
app.get(['/', '/index.html', '/code.html'], (req, res) => {
  const target = req.path === '/code.html' ? 'code.html' : 'index.html';
  res.sendFile(path.join(__dirname, target));
});

// Fallback to index.html for unknown non-API GET routes
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Endpoint not found' });
  }
  return res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Sai Dento Care Clinic server running at http://${HOST}:${PORT}`);
});
