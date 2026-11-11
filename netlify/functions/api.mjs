import { neon } from '@neondatabase/serverless';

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

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

async function ensureTable(sql) {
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
  } catch (err) {
    console.warn('[DB Init Notice]', err.message);
  }
}

export default async (req, context) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const url = new URL(req.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method.toUpperCase();

  const rawUrl = getDatabaseUrl();
  const dbUrl = sanitizeDbUrl(rawUrl);

  // 1. HEALTH CHECK: GET /api/health
  if (pathname === '/api/health' || pathname === '/health') {
    let dbStatus = 'not configured';
    if (dbUrl) {
      try {
        const sql = neon(dbUrl);
        const [row] = await sql`SELECT 1 as connected;`;
        if (row && (row.connected === 1 || row.connected === '1')) {
          dbStatus = 'connected';
        }
      } catch (e) {
        dbStatus = `error: ${e.message}`;
      }
    }
    return new Response(
      JSON.stringify({
        status: dbStatus === 'connected' ? 'healthy' : 'degraded',
        service: 'Sai Dento Care Clinic Netlify Serverless API',
        database: dbStatus,
        timestamp: new Date().toISOString(),
      }),
      { status: 200, headers: corsHeaders }
    );
  }

  // Database verification
  if (!dbUrl) {
    return new Response(
      JSON.stringify({
        detail: 'DATABASE_URL environment variable is not configured. Set it in Netlify Site Settings -> Environment variables.',
      }),
      { status: 500, headers: corsHeaders }
    );
  }

  const sql = neon(dbUrl);

  // Ensure table exists on first calls
  await ensureTable(sql);

  // 2. CANCEL APPOINTMENT: POST/DELETE /api/appointments/:id/cancel
  const cancelMatch = pathname.match(/^\/api\/appointments\/([^/]+)\/cancel$/) ||
                      (method === 'DELETE' && pathname.match(/^\/api\/appointments\/([^/]+)$/));

  if (cancelMatch) {
    const idOrToken = decodeURIComponent(cancelMatch[1]).trim();
    try {
      if (/^\d+$/.test(idOrToken)) {
        await sql`UPDATE appointments SET status = 'cancelled' WHERE id = ${parseInt(idOrToken, 10)};`;
      } else {
        await sql`UPDATE appointments SET status = 'cancelled' WHERE token = ${idOrToken};`;
      }
      return new Response(
        JSON.stringify({ status: 'success', message: 'Appointment cancelled successfully' }),
        { status: 200, headers: corsHeaders }
      );
    } catch (e) {
      return new Response(
        JSON.stringify({ detail: `Database error during cancellation: ${e.message}` }),
        { status: 500, headers: corsHeaders }
      );
    }
  }

  // 3. APPOINTMENTS COLLECTION: /api/appointments
  if (pathname === '/api/appointments' || pathname === '/appointments') {
    // CREATE APPOINTMENT (POST)
    if (method === 'POST') {
      try {
        const body = await req.json();

        let token = body.token;
        if (!token || !token.trim()) {
          token = `SDC-2026-${Math.floor(1000 + Math.random() * 9000)}`;
        }

        const patientName = (body.patient_name || '').trim();
        const phone = (body.phone || '').trim();
        const dateVal = (body.appointment_date || '').trim();
        const timeVal = (body.time_slot || '').trim();

        if (!patientName || !phone || !dateVal || !timeVal) {
          return new Response(
            JSON.stringify({ detail: 'patient_name, phone, appointment_date, and time_slot are required.' }),
            { status: 422, headers: corsHeaders }
          );
        }

        const age = body.age ? parseInt(body.age, 10) : null;
        const email = body.email ? body.email.trim() : null;
        const doctorVal = (body.doctor || 'Assigned Senior Dental Specialist').trim();
        const treatmentVal = (body.treatment || 'Comprehensive Consultation & Checkup').trim();
        const locationVal = (body.location || 'Nandyal - Sanjeevanagar (Opp Hotel Dwaraka)').trim();
        const notesVal = (body.notes || '').trim();
        const sourceVal = (body.source || 'website').trim();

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

        return new Response(
          JSON.stringify({
            id: created.id,
            token: created.token,
            patient_name: created.patient_name,
            age: created.age,
            phone: created.phone,
            email: created.email,
            appointment_date: created.appointment_date,
            time_slot: created.time_slot,
            doctor: created.doctor,
            treatment: created.treatment,
            location: created.location,
            notes: created.notes,
            status: created.status,
            source: created.source,
            created_at: created.created_at ? new Date(created.created_at).toISOString() : new Date().toISOString(),
          }),
          { status: 201, headers: corsHeaders }
        );
      } catch (e) {
        return new Response(
          JSON.stringify({ detail: `Database error saving appointment: ${e.message}` }),
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // LIST APPOINTMENTS (GET)
    if (method === 'GET') {
      try {
        const phoneParam = url.searchParams.get('phone');
        const tokenParam = url.searchParams.get('token');
        const limitParam = parseInt(url.searchParams.get('limit') || '50', 10);
        const limit = Math.min(Math.max(limitParam, 1), 200);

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

        const responseList = rows.map((r) => ({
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
        }));

        return new Response(JSON.stringify(responseList), { status: 200, headers: corsHeaders });
      } catch (e) {
        return new Response(
          JSON.stringify({ detail: `Database query error: ${e.message}` }),
          { status: 500, headers: corsHeaders }
        );
      }
    }
  }

  return new Response(JSON.stringify({ error: 'Endpoint not found' }), {
    status: 404,
    headers: corsHeaders,
  });
};

export const config = {
  path: ['/api/health', '/api/appointments', '/api/appointments/*'],
};

