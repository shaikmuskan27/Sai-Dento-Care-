import os
import re
import json
import hmac
import time
import base64
import random
import hashlib
import secrets
from contextlib import asynccontextmanager
from typing import Optional, List
from datetime import datetime, timedelta, timezone

import asyncpg
from fastapi import FastAPI, APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

RAW_DATABASE_URL = (
    os.getenv("DATABASE_URL") or
    os.getenv("POSTGRES_URL") or
    os.getenv("POSTGRES_PRISMA_URL") or
    os.getenv("POSTGRES_URL_NON_POOLING")
)

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IST_TZ = timezone(timedelta(hours=5, minutes=30))
_RUNTIME_FALLBACK_SECRET = secrets.token_hex(32)
_SCHEMA_READY = False


from urllib.parse import urlparse, unquote


def is_placeholder_db_url(url: Optional[str]) -> bool:
    if not url:
        return True
    try:
        parsed = urlparse(url)
        user = unquote(parsed.username or "").lower()
        pwd = unquote(parsed.password or "").lower()
        host = (parsed.hostname or "").lower()
        if parsed.scheme not in ("postgres", "postgresql"):
            return True
        if user in ("username", "user", "your_user", "your_username", "db_user"):
            return True
        if pwd in ("password", "pass", "your_password", "db_password"):
            return True
        if host in ("host", "your-host", "hostname", "ep-xxx.us-east-2.aws.neon.tech"):
            return True
        return False
    except Exception:
        return True


def sanitize_db_url(url: Optional[str]) -> Optional[str]:
    if not url:
        return None
    url = url.strip()
    if "channel_binding=" in url:
        url = re.sub(r'[&?]channel_binding=[^&]*', '', url)
        if '?' not in url and '&' in url:
            url = url.replace('&', '?', 1)
    if is_placeholder_db_url(url):
        return None
    return url


def normalize_phone(phone: Optional[str]) -> str:
    digits = "".join(filter(str.isdigit, str(phone or "")))
    if len(digits) > 10:
        return digits[-10:]
    return digits


def today_ist_iso() -> str:
    return datetime.now(IST_TZ).strftime("%Y-%m-%d")


async def get_db_connection():
    current_url = sanitize_db_url(
        os.getenv("DATABASE_URL") or
        os.getenv("POSTGRES_URL") or
        os.getenv("POSTGRES_PRISMA_URL") or
        os.getenv("POSTGRES_URL_NON_POOLING") or
        RAW_DATABASE_URL
    )
    if not current_url:
        raise HTTPException(
            status_code=500,
            detail="DATABASE_URL environment variable is not configured. Please set a valid Neon PostgreSQL URL."
        )
    try:
        return await asyncpg.connect(current_url)
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail=f"Unable to connect to clinic database: {str(e)}"
        )


async def ensure_schema(conn):
    global _SCHEMA_READY
    if _SCHEMA_READY:
        return
    await conn.execute("""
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
        CREATE INDEX IF NOT EXISTS idx_appointments_phone ON appointments(phone);
        CREATE INDEX IF NOT EXISTS idx_appointments_token ON appointments(token);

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
        CREATE INDEX IF NOT EXISTS idx_patients_phone_norm ON patients(phone_normalized);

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
        CREATE INDEX IF NOT EXISTS idx_visits_date ON visits(visit_date);
        CREATE INDEX IF NOT EXISTS idx_visits_patient ON visits(patient_id);
        CREATE INDEX IF NOT EXISTS idx_visits_status ON visits(status);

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
        CREATE INDEX IF NOT EXISTS idx_payments_visit ON payments(visit_id);
        CREATE INDEX IF NOT EXISTS idx_payments_patient ON payments(patient_id);

        CREATE TABLE IF NOT EXISTS admin_config (
            id INTEGER PRIMARY KEY,
            password_hash TEXT,
            session_secret TEXT,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
    """)
    _SCHEMA_READY = True


async def init_db():
    try:
        conn = await get_db_connection()
        await ensure_schema(conn)
        await conn.close()
    except Exception as e:
        print(f"[DB Init Notice] Table check: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    if RAW_DATABASE_URL:
        try:
            await init_db()
        except Exception:
            pass
    yield


app = FastAPI(
    title="Sai Dento Care Clinic API",
    description="Backend API for Sai Dento Care Clinic Website, Reception Register, Billing & Analytics",
    version="2.0.0",
    lifespan=lifespan
)


@app.exception_handler(Exception)
async def global_json_exception_handler(request: Request, exc: Exception):
    return JSONResponse(
        status_code=500,
        content={"detail": f"Clinic server error: {str(exc)}"}
    )


@app.middleware("http")
async def scoped_cors_and_cache(request: Request, call_next):
    is_admin = request.url.path.startswith("/api/admin") or request.url.path.startswith("/admin/auth")
    if not is_admin and request.method == "OPTIONS":
        resp = Response(status_code=204)
        resp.headers["Access-Control-Allow-Origin"] = "*"
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
        return resp

    response = await call_next(request)
    if is_admin:
        response.headers["Cache-Control"] = "no-store"
    else:
        response.headers["Access-Control-Allow-Origin"] = "*"
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
    return response


# ---------------------------------------------------------
# Auth Helpers (scrypt + HMAC-SHA256)
# ---------------------------------------------------------
def get_env_admin_passcode() -> str:
    return (os.getenv("ADMIN_PASSCODE") or os.getenv("ADMIN_PASSWORD") or "").strip()


def hash_passcode_scrypt(passcode: str) -> str:
    salt = secrets.token_hex(16)
    derived = hashlib.scrypt(passcode.encode("utf-8"), salt=salt.encode("utf-8"), n=16384, r=8, p=1, dklen=64)
    return f"scrypt:{salt}:{derived.hex()}"


def verify_passcode_scrypt(passcode: str, stored_hash: Optional[str]) -> bool:
    if not stored_hash or not stored_hash.startswith("scrypt:"):
        return False
    parts = stored_hash.split(":")
    if len(parts) != 3:
        return False
    _, salt, expected_hex = parts
    derived = hashlib.scrypt(passcode.encode("utf-8"), salt=salt.encode("utf-8"), n=16384, r=8, p=1, dklen=64)
    try:
        expected = bytes.fromhex(expected_hex)
    except ValueError:
        return False
    return hmac.compare_digest(derived, expected)


def verify_env_passcode(submitted: str, configured: str) -> bool:
    h1 = hashlib.sha256(submitted.encode("utf-8")).digest()
    h2 = hashlib.sha256(configured.encode("utf-8")).digest()
    return hmac.compare_digest(h1, h2)


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(val: str) -> bytes:
    pad = "=" * (-len(val) % 4)
    return base64.urlsafe_b64decode(val + pad)


def sign_bearer_token(session_secret: str, ttl_seconds: int = 43200) -> str:
    now_sec = int(time.time())
    payload = {
        "role": "reception_admin",
        "iat": now_sec,
        "exp": now_sec + ttl_seconds,
        "jti": secrets.token_hex(8),
    }
    payload_b64 = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(session_secret.encode("utf-8"), payload_b64.encode("utf-8"), hashlib.sha256).digest()
    return f"{payload_b64}.{_b64url_encode(sig)}"


def verify_bearer_token(token: Optional[str], session_secret: Optional[str]) -> Optional[dict]:
    if not token or not session_secret or "." not in token:
        return None
    parts = token.split(".", 1)
    if len(parts) != 2:
        return None
    payload_b64, sig_b64 = parts
    expected_sig = _b64url_encode(
        hmac.new(session_secret.encode("utf-8"), payload_b64.encode("utf-8"), hashlib.sha256).digest()
    )
    if not hmac.compare_digest(sig_b64, expected_sig):
        return None
    try:
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        if not payload.get("exp") or int(payload["exp"]) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


def extract_bearer_token(request: Request) -> Optional[str]:
    auth = request.headers.get("authorization") or ""
    if not auth.startswith("Bearer "):
        return None
    return auth[7:].strip()


async def get_admin_auth_state(conn) -> dict:
    env_pass = get_env_admin_passcode()
    row = await conn.fetchrow("SELECT password_hash, session_secret FROM admin_config WHERE id = 1 LIMIT 1;")
    session_secret = (os.getenv("SESSION_SECRET") or "").strip() or (row["session_secret"] if row and row["session_secret"] else "")
    if not session_secret:
        session_secret = secrets.token_hex(32) if conn else _RUNTIME_FALLBACK_SECRET
        if row:
            await conn.execute("UPDATE admin_config SET session_secret = $1 WHERE id = 1;", session_secret)
        else:
            await conn.execute(
                "INSERT INTO admin_config (id, password_hash, session_secret) VALUES (1, NULL, $1) ON CONFLICT (id) DO NOTHING;",
                session_secret
            )

    if env_pass:
        return {"configured": True, "source": "env", "password_hash": None, "session_secret": session_secret}
    if row and row["password_hash"]:
        return {"configured": True, "source": "claimed", "password_hash": row["password_hash"], "session_secret": session_secret}
    return {"configured": False, "source": "none", "password_hash": None, "session_secret": session_secret}


async def require_admin_auth(request: Request):
    token = extract_bearer_token(request)
    if not token:
        raise HTTPException(status_code=401, detail="Authentication required.")
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        state = await get_admin_auth_state(conn)
        verified = verify_bearer_token(token, state["session_secret"])
        if not verified:
            raise HTTPException(status_code=401, detail="Session expired or invalid. Please sign in again.")
        return verified
    finally:
        await conn.close()


# ---------------------------------------------------------
# DB Sync & Formatting Helpers
# ---------------------------------------------------------
async def upsert_patient_db(conn, full_name: str, phone: str, age: Optional[int] = None,
                            gender: Optional[str] = None, address: Optional[str] = None,
                            medical_alerts: Optional[str] = None):
    norm_phone = normalize_phone(phone)
    if not norm_phone:
        raise HTTPException(status_code=422, detail="Valid phone number is required.")

    existing = await conn.fetchrow("SELECT * FROM patients WHERE phone_normalized = $1 LIMIT 1;", norm_phone)
    if existing:
        updated = await conn.fetchrow("""
            UPDATE patients SET
                full_name = COALESCE(NULLIF($2, ''), full_name),
                phone = COALESCE(NULLIF($3, ''), phone),
                age = COALESCE($4, age),
                gender = COALESCE(NULLIF($5, ''), gender),
                address = COALESCE(NULLIF($6, ''), address),
                medical_alerts = COALESCE(NULLIF($7, ''), medical_alerts),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
            RETURNING *;
        """, existing["id"], full_name or "", phone or "", age, gender or "", address or "", medical_alerts or "")
        return updated

    max_id = await conn.fetchval("SELECT COALESCE(MAX(id), 0) FROM patients;")
    code = f"SDC-P-{int(max_id) + 1:04d}"
    created = await conn.fetchrow("""
        INSERT INTO patients (patient_code, full_name, phone, phone_normalized, age, gender, address, medical_alerts)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *;
    """, code, full_name, phone, norm_phone, age, gender, address, medical_alerts)
    return created


async def sync_appointments_to_visits(conn):
    unsynced = await conn.fetch("""
        SELECT a.*
        FROM appointments a
        LEFT JOIN visits v ON v.token = a.token
        WHERE v.id IS NULL
        ORDER BY a.id ASC
        LIMIT 200;
    """)
    for a in unsynced:
        patient = await upsert_patient_db(conn, a["patient_name"], a["phone"], a["age"])
        await conn.execute("""
            INSERT INTO visits (
                token, patient_id, appointment_id, source,
                patient_name, age, phone, visit_date, time_slot,
                doctor, treatment, chief_complaint, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            ON CONFLICT (token) DO NOTHING;
        """, a["token"], patient["id"], a["id"], a["source"] or "website",
             a["patient_name"], a["age"], a["phone"], a["appointment_date"], a["time_slot"],
             a["doctor"], a["treatment"], a["notes"] or "", a["status"] or "confirmed")


def format_visit_row(r) -> dict:
    total_fee = float(r["total_fee"] or 0)
    paid_amount = float(r["paid_amount"] or 0)
    return {
        "id": r["id"],
        "token": r["token"],
        "patient_id": r["patient_id"],
        "patient_code": r.get("patient_code"),
        "appointment_id": r.get("appointment_id"),
        "source": r["source"] or "walk_in",
        "patient_name": r["patient_name"],
        "age": r["age"],
        "gender": r.get("gender"),
        "phone": r["phone"],
        "medical_alerts": r.get("medical_alerts"),
        "visit_date": r["visit_date"],
        "time_slot": r["time_slot"],
        "doctor": r["doctor"],
        "treatment": r["treatment"],
        "chief_complaint": r.get("chief_complaint") or "",
        "clinical_notes": r.get("clinical_notes") or "",
        "follow_up_date": r.get("follow_up_date") or "",
        "status": r["status"] or "waiting",
        "total_fee": total_fee,
        "paid_amount": paid_amount,
        "balance_due": max(0.0, total_fee - paid_amount),
        "created_at": r["created_at"].isoformat() if r.get("created_at") else None,
        "updated_at": r["updated_at"].isoformat() if r.get("updated_at") else None,
    }


def format_payment_row(r) -> dict:
    return {
        "id": r["id"],
        "visit_id": r["visit_id"],
        "patient_id": r["patient_id"],
        "receipt_no": r["receipt_no"],
        "amount": float(r["amount"] or 0),
        "payment_mode": r["payment_mode"] or "Cash",
        "notes": r.get("notes") or "",
        "paid_at": r["paid_at"].isoformat() if r.get("paid_at") else None,
        "patient_name": r.get("patient_name"),
        "patient_code": r.get("patient_code"),
        "phone": r.get("phone"),
        "treatment": r.get("treatment"),
        "doctor": r.get("doctor"),
        "visit_date": r.get("visit_date"),
        "total_fee": float(r["total_fee"]) if r.get("total_fee") is not None else None,
        "paid_amount": float(r["paid_amount"]) if r.get("paid_amount") is not None else None,
    }


# ---------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------
class AppointmentCreate(BaseModel):
    token: Optional[str] = None
    patient_name: str = Field(..., min_length=2, max_length=150)
    age: Optional[int] = Field(None, ge=1, le=120)
    phone: str = Field(..., min_length=10, max_length=25)
    email: Optional[str] = None
    appointment_date: str = Field(..., min_length=4)
    time_slot: str = Field(..., min_length=3)
    doctor: Optional[str] = "Assigned Senior Dental Specialist"
    treatment: Optional[str] = "Comprehensive Consultation & Checkup"
    location: Optional[str] = "Nandyal - Sanjeevanagar (Opp Hotel Dwaraka)"
    notes: Optional[str] = ""
    source: Optional[str] = "website"


class AppointmentResponse(BaseModel):
    id: int
    token: Optional[str] = None
    patient_name: str
    age: Optional[int] = None
    phone: str
    email: Optional[str] = None
    appointment_date: str
    time_slot: str
    doctor: str
    treatment: str
    location: Optional[str] = None
    notes: Optional[str] = None
    status: str
    source: str
    created_at: Optional[str] = None


class PasscodePayload(BaseModel):
    passcode: str = Field(..., min_length=1, max_length=128)


class ChangePasscodePayload(BaseModel):
    currentPasscode: str = Field(..., min_length=1, max_length=128)
    newPasscode: str = Field(..., min_length=6, max_length=128)


class WalkInVisitCreate(BaseModel):
    patient_name: str = Field(..., min_length=2, max_length=150)
    phone: str = Field(..., min_length=10, max_length=25)
    age: Optional[int] = Field(None, ge=1, le=120)
    gender: Optional[str] = None
    address: Optional[str] = None
    medical_alerts: Optional[str] = None
    visit_date: Optional[str] = None
    time_slot: Optional[str] = "Walk-In Desk"
    doctor: Optional[str] = "Dr. M. Sai Kumar"
    treatment: Optional[str] = "Comprehensive Consultation & Checkup"
    chief_complaint: Optional[str] = ""
    clinical_notes: Optional[str] = ""
    follow_up_date: Optional[str] = None
    status: Optional[str] = "waiting"
    source: Optional[str] = "walk_in"
    total_fee: Optional[float] = 0
    paid_amount: Optional[float] = 0
    payment_mode: Optional[str] = "Cash"
    payment_notes: Optional[str] = "Initial visit payment"


class VisitUpdatePayload(BaseModel):
    status: Optional[str] = None
    doctor: Optional[str] = None
    treatment: Optional[str] = None
    visit_date: Optional[str] = None
    time_slot: Optional[str] = None
    chief_complaint: Optional[str] = None
    clinical_notes: Optional[str] = None
    follow_up_date: Optional[str] = None
    total_fee: Optional[float] = None


class PatientUpdatePayload(BaseModel):
    full_name: Optional[str] = None
    phone: Optional[str] = None
    age: Optional[int] = Field(None, ge=1, le=120)
    gender: Optional[str] = None
    address: Optional[str] = None
    medical_alerts: Optional[str] = None


class PaymentCreatePayload(BaseModel):
    visit_id: int
    amount: float = Field(..., gt=0)
    payment_mode: Optional[str] = "Cash"
    notes: Optional[str] = ""
    total_fee: Optional[float] = None


# ---------------------------------------------------------
# API Router
# ---------------------------------------------------------
router = APIRouter()


@router.get("/health")
async def health_check():
    db_status = "not configured"
    active_url = os.getenv("DATABASE_URL") or os.getenv("POSTGRES_URL") or RAW_DATABASE_URL
    if active_url:
        try:
            conn = await get_db_connection()
            row = await conn.fetchval("SELECT 1;")
            await conn.close()
            if row == 1:
                db_status = "connected"
        except Exception as e:
            db_status = f"error: {str(e)}"

    return {
        "status": "healthy" if db_status == "connected" else "degraded",
        "service": "Sai Dento Care Clinic API",
        "database": db_status,
        "timestamp": datetime.utcnow().isoformat() + "Z"
    }


@router.post("/appointments", response_model=AppointmentResponse, status_code=status.HTTP_201_CREATED)
async def create_appointment(payload: AppointmentCreate):
    token = payload.token
    if not token or not token.strip():
        token = f"SDC-2026-{random.randint(1000, 9999)}"
    else:
        token = token.strip()

    phone = payload.phone.strip()
    patient_name = payload.patient_name.strip()
    date_val = payload.appointment_date.strip()
    time_val = payload.time_slot.strip()
    doctor_val = (payload.doctor or "Assigned Senior Dental Specialist").strip()
    treatment_val = (payload.treatment or "Comprehensive Consultation & Checkup").strip()
    location_val = (payload.location or "Nandyal - Sanjeevanagar (Opp Hotel Dwaraka)").strip()
    source_val = (payload.source or "website").strip()
    notes_val = (payload.notes or "").strip()

    conn = None
    try:
        conn = await get_db_connection()
        await ensure_schema(conn)
        row = await conn.fetchrow("""
            INSERT INTO appointments (
                token, patient_name, age, phone, email,
                appointment_date, time_slot, doctor, treatment,
                location, notes, status, source
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'confirmed', $12
            )
            RETURNING id, token, patient_name, age, phone, email,
                      appointment_date, time_slot, doctor, treatment,
                      location, notes, status, source, created_at;
        """,
            token, patient_name, payload.age, phone, payload.email,
            date_val, time_val, doctor_val, treatment_val,
            location_val, notes_val, source_val
        )

        try:
            patient = await upsert_patient_db(conn, patient_name, phone, payload.age)
            await conn.execute("""
                INSERT INTO visits (
                    token, patient_id, appointment_id, source,
                    patient_name, age, phone, visit_date, time_slot,
                    doctor, treatment, chief_complaint, status
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'confirmed')
                ON CONFLICT (token) DO NOTHING;
            """, row["token"], patient["id"], row["id"], source_val,
                 patient_name, payload.age, phone, date_val, time_val,
                 doctor_val, treatment_val, notes_val)
        except Exception as sync_err:
            print(f"[Visit Sync Notice] {sync_err}")

        return {
            "id": row["id"],
            "token": row["token"],
            "patient_name": row["patient_name"],
            "age": row["age"],
            "phone": row["phone"],
            "email": row["email"],
            "appointment_date": row["appointment_date"],
            "time_slot": row["time_slot"],
            "doctor": row["doctor"],
            "treatment": row["treatment"],
            "location": row["location"],
            "notes": row["notes"],
            "status": row["status"],
            "source": row["source"],
            "created_at": row["created_at"].isoformat() if row["created_at"] else None
        }
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Database error saving appointment: {str(e)}")
    finally:
        if conn:
            await conn.close()


@router.get("/appointments", response_model=List[AppointmentResponse])
async def list_appointments(
    request: Request,
    phone: Optional[str] = Query(None, description="Filter by phone number"),
    token: Optional[str] = Query(None, description="Filter by token"),
    limit: int = Query(50, ge=1, le=200)
):
    conn = None
    try:
        conn = await get_db_connection()
        await ensure_schema(conn)
        if not token:
            bearer = extract_bearer_token(request)
            state = await get_admin_auth_state(conn)
            if not bearer or not verify_bearer_token(bearer, state["session_secret"]):
                raise HTTPException(status_code=401, detail="Admin authentication required to list appointments.")

        if token:
            rows = await conn.fetch("""
                SELECT id, token, patient_name, age, phone, email,
                       appointment_date, time_slot, doctor, treatment,
                       location, notes, status, source, created_at
                FROM appointments
                WHERE token = $1
                ORDER BY id DESC LIMIT $2;
            """, token.strip(), limit)
        elif phone:
            clean_digits = "".join(filter(str.isdigit, phone))
            rows = await conn.fetch("""
                SELECT id, token, patient_name, age, phone, email,
                       appointment_date, time_slot, doctor, treatment,
                       location, notes, status, source, created_at
                FROM appointments
                WHERE phone LIKE $1
                ORDER BY id DESC LIMIT $2;
            """, f"%{clean_digits}%", limit)
        else:
            rows = await conn.fetch("""
                SELECT id, token, patient_name, age, phone, email,
                       appointment_date, time_slot, doctor, treatment,
                       location, notes, status, source, created_at
                FROM appointments
                ORDER BY id DESC LIMIT $1;
            """, limit)

        return [
            {
                "id": r["id"],
                "token": r["token"],
                "patient_name": r["patient_name"],
                "age": r["age"],
                "phone": r["phone"],
                "email": r["email"],
                "appointment_date": r["appointment_date"],
                "time_slot": r["time_slot"],
                "doctor": r["doctor"],
                "treatment": r["treatment"],
                "location": r["location"],
                "notes": r["notes"],
                "status": r["status"],
                "source": r["source"],
                "created_at": r["created_at"].isoformat() if r["created_at"] else None
            }
            for r in rows
        ]
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Database query error: {str(e)}")
    finally:
        if conn:
            await conn.close()


@router.post("/appointments/{id_or_token}/cancel")
@router.delete("/appointments/{id_or_token}")
async def cancel_appointment(id_or_token: str):
    conn = None
    try:
        conn = await get_db_connection()
        await ensure_schema(conn)
        if id_or_token.isdigit():
            appt_id = int(id_or_token)
            await conn.execute("UPDATE appointments SET status = 'cancelled' WHERE id = $1;", appt_id)
            await conn.execute("UPDATE visits SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE appointment_id = $1;", appt_id)
        else:
            tok = id_or_token.strip()
            await conn.execute("UPDATE appointments SET status = 'cancelled' WHERE token = $1;", tok)
            await conn.execute("UPDATE visits SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE token = $1;", tok)

        return {"status": "success", "message": "Appointment cancelled successfully"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Database error during cancellation: {str(e)}")
    finally:
        if conn:
            await conn.close()


# ---------------------------------------------------------
# Admin Auth Endpoints
# ---------------------------------------------------------
@router.get("/admin/auth/status")
async def admin_auth_status(request: Request):
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        state = await get_admin_auth_state(conn)
        token = extract_bearer_token(request)
        authenticated = bool(token and verify_bearer_token(token, state["session_secret"]))
        return {
            "configured": state["configured"],
            "source": state["source"],
            "authenticated": authenticated,
        }
    finally:
        await conn.close()


@router.post("/admin/auth/setup", status_code=status.HTTP_201_CREATED)
async def admin_auth_setup(payload: PasscodePayload):
    passcode = payload.passcode.strip()
    if len(passcode) < 6 or len(passcode) > 128:
        raise HTTPException(status_code=422, detail="Passcode must be between 6 and 128 characters.")

    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        state = await get_admin_auth_state(conn)
        if state["configured"]:
            raise HTTPException(status_code=409, detail="Staff passcode is already configured. Please sign in.")

        pw_hash = hash_passcode_scrypt(passcode)
        await conn.execute("""
            INSERT INTO admin_config (id, password_hash, session_secret)
            VALUES (1, $1, $2)
            ON CONFLICT (id) DO UPDATE SET
                password_hash = CASE
                    WHEN admin_config.password_hash IS NULL THEN EXCLUDED.password_hash
                    ELSE admin_config.password_hash
                END;
        """, pw_hash, state["session_secret"])

        check_hash = await conn.fetchval("SELECT password_hash FROM admin_config WHERE id = 1;")
        if check_hash != pw_hash:
            raise HTTPException(status_code=409, detail="Staff passcode was already claimed.")

        token = sign_bearer_token(state["session_secret"])
        return {"token": token, "expiresIn": 43200, "source": "claimed"}
    finally:
        await conn.close()


@router.post("/admin/auth/login")
async def admin_auth_login(payload: PasscodePayload):
    passcode = payload.passcode.strip()
    if not passcode:
        raise HTTPException(status_code=422, detail="Please enter the clinic staff passcode.")

    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        state = await get_admin_auth_state(conn)
        if not state["configured"]:
            raise HTTPException(status_code=400, detail="Staff passcode is not set up yet.")

        if state["source"] == "env":
            valid = verify_env_passcode(passcode, get_env_admin_passcode())
        else:
            valid = verify_passcode_scrypt(passcode, state["password_hash"])

        if not valid:
            raise HTTPException(status_code=401, detail="Incorrect passcode. Please try again.")

        token = sign_bearer_token(state["session_secret"])
        return {"token": token, "expiresIn": 43200, "source": state["source"]}
    finally:
        await conn.close()


@router.post("/admin/auth/change-passcode")
async def admin_auth_change_passcode(payload: ChangePasscodePayload, _admin=Depends(require_admin_auth)):
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        state = await get_admin_auth_state(conn)
        if state["source"] == "env":
            raise HTTPException(status_code=400, detail="Passcode is managed by the server environment (ADMIN_PASSCODE).")
        if not verify_passcode_scrypt(payload.currentPasscode.strip(), state["password_hash"]):
            raise HTTPException(status_code=401, detail="Current passcode is incorrect.")
        new_hash = hash_passcode_scrypt(payload.newPasscode.strip())
        await conn.execute("UPDATE admin_config SET password_hash = $1 WHERE id = 1;", new_hash)
        return {"status": "success", "message": "Staff passcode updated."}
    finally:
        await conn.close()


# ---------------------------------------------------------
# Protected Clinic Register, Patients, Payments & Analytics
# ---------------------------------------------------------
@router.get("/admin/patients/lookup")
async def admin_patient_lookup(phone: str = Query(""), _admin=Depends(require_admin_auth)):
    norm = normalize_phone(phone)
    if len(norm) < 7:
        return {"found": False}
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        p = await conn.fetchrow("SELECT * FROM patients WHERE phone_normalized = $1 LIMIT 1;", norm)
        if not p:
            return {"found": False}
        stats = await conn.fetchrow("""
            SELECT
                COUNT(*)::int AS visit_count,
                COALESCE(SUM(total_fee - paid_amount), 0)::float AS pending_due,
                MAX(visit_date) AS last_visit_date
            FROM visits
            WHERE patient_id = $1 AND status != 'cancelled';
        """, p["id"])
        p_dict = dict(p)
        p_dict["created_at"] = p_dict["created_at"].isoformat() if p_dict.get("created_at") else None
        p_dict["updated_at"] = p_dict["updated_at"].isoformat() if p_dict.get("updated_at") else None
        p_dict["visit_count"] = stats["visit_count"] if stats else 0
        p_dict["pending_due"] = max(0.0, float(stats["pending_due"] or 0)) if stats else 0.0
        p_dict["last_visit_date"] = stats["last_visit_date"] if stats else None
        return {"found": True, "patient": p_dict}
    finally:
        await conn.close()


@router.get("/admin/visits")
async def admin_list_visits(
    search: Optional[str] = Query(None),
    date: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    source: Optional[str] = Query(None),
    doctor: Optional[str] = Query(None),
    pending_only: bool = Query(False),
    limit: int = Query(150, ge=1, le=500),
    _admin=Depends(require_admin_auth),
):
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        await sync_appointments_to_visits(conn)
        s_like = f"%{search.strip().lower()}%" if search and search.strip() else None
        rows = await conn.fetch("""
            SELECT v.*, p.patient_code, p.gender, p.medical_alerts
            FROM visits v
            LEFT JOIN patients p ON p.id = v.patient_id
            WHERE
                ($1::text IS NULL OR v.visit_date = $1)
                AND ($2::text IS NULL OR v.status = $2)
                AND ($3::text IS NULL OR v.source = $3)
                AND ($4::text IS NULL OR v.doctor = $4)
                AND ($5::boolean = FALSE OR (v.total_fee - v.paid_amount) > 0)
                AND (
                    $6::text IS NULL
                    OR LOWER(v.patient_name) LIKE $6
                    OR v.phone LIKE $6
                    OR LOWER(v.token) LIKE $6
                    OR LOWER(COALESCE(p.patient_code, '')) LIKE $6
                    OR LOWER(v.treatment) LIKE $6
                )
            ORDER BY v.visit_date DESC, v.id DESC
            LIMIT $7;
        """, date or None, status_filter or None, source or None, doctor or None, pending_only, s_like, limit)
        return [format_visit_row(dict(r)) for r in rows]
    finally:
        await conn.close()


@router.post("/admin/visits", status_code=status.HTTP_201_CREATED)
async def admin_create_visit(payload: WalkInVisitCreate, _admin=Depends(require_admin_auth)):
    patient_name = payload.patient_name.strip()
    phone = payload.phone.strip()
    norm_phone = normalize_phone(phone)
    if len(patient_name) < 2 or len(norm_phone) < 10:
        raise HTTPException(status_code=422, detail="Patient name and valid 10-digit mobile number are required.")

    allowed_statuses = {"confirmed", "waiting", "in_chair", "completed", "cancelled"}
    visit_status = payload.status if payload.status in allowed_statuses else "waiting"
    source = "website" if payload.source == "website" else "walk_in"
    visit_date = (payload.visit_date or today_ist_iso()).strip()
    time_slot = (payload.time_slot or "Walk-In Desk").strip()
    doctor = (payload.doctor or "Dr. M. Sai Kumar").strip()
    treatment = (payload.treatment or "Comprehensive Consultation & Checkup").strip()
    total_fee = max(0.0, float(payload.total_fee or 0))
    paid_now = max(0.0, float(payload.paid_amount or 0))
    payment_mode = (payload.payment_mode or "Cash").strip()
    payment_notes = (payload.payment_notes or "Initial visit payment").strip()
    token = f"SDC-W-{random.randint(10000, 99999)}"

    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        patient = await upsert_patient_db(
            conn,
            full_name=patient_name,
            phone=phone,
            age=payload.age,
            gender=payload.gender,
            address=payload.address,
            medical_alerts=payload.medical_alerts,
        )
        visit = await conn.fetchrow("""
            INSERT INTO visits (
                token, patient_id, source, patient_name, age, phone,
                visit_date, time_slot, doctor, treatment,
                chief_complaint, clinical_notes, follow_up_date,
                status, total_fee, paid_amount
            ) VALUES (
                $1, $2, $3, $4, $5, $6,
                $7, $8, $9, $10,
                $11, $12, $13,
                $14, $15, $16
            )
            RETURNING *;
        """, token, patient["id"], source, patient_name, payload.age, phone,
             visit_date, time_slot, doctor, treatment,
             payload.chief_complaint or "", payload.clinical_notes or "", payload.follow_up_date or None,
             visit_status, total_fee, paid_now)

        payment = None
        if paid_now > 0:
            receipt_no = f"REC-{datetime.now(IST_TZ).year}-{visit['id']:04d}-{random.randint(10, 89)}"
            pay_row = await conn.fetchrow("""
                INSERT INTO payments (visit_id, patient_id, receipt_no, amount, payment_mode, notes)
                VALUES ($1, $2, $3, $4, $5, $6)
                RETURNING *;
            """, visit["id"], patient["id"], receipt_no, paid_now, payment_mode, payment_notes)
            p_data = dict(pay_row)
            p_data.update({
                "patient_name": patient_name,
                "patient_code": patient["patient_code"],
                "phone": phone,
                "treatment": treatment,
                "doctor": doctor,
                "visit_date": visit_date,
                "total_fee": total_fee,
                "paid_amount": paid_now,
            })
            payment = format_payment_row(p_data)

        v_data = dict(visit)
        v_data.update({
            "patient_code": patient["patient_code"],
            "gender": patient["gender"],
            "medical_alerts": patient["medical_alerts"],
        })
        p_out = dict(patient)
        p_out["created_at"] = p_out["created_at"].isoformat() if p_out.get("created_at") else None
        p_out["updated_at"] = p_out["updated_at"].isoformat() if p_out.get("updated_at") else None
        return {"visit": format_visit_row(v_data), "patient": p_out, "payment": payment}
    finally:
        await conn.close()


@router.patch("/admin/visits/{visit_id}")
async def admin_update_visit(visit_id: int, payload: VisitUpdatePayload, _admin=Depends(require_admin_auth)):
    allowed_statuses = {"confirmed", "waiting", "in_chair", "completed", "cancelled"}
    if payload.status is not None and payload.status not in allowed_statuses:
        raise HTTPException(status_code=422, detail="Invalid status value.")

    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        existing = await conn.fetchrow("SELECT * FROM visits WHERE id = $1 LIMIT 1;", visit_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Visit not found.")

        total_fee_val = max(0.0, float(payload.total_fee)) if payload.total_fee is not None else None
        updated = await conn.fetchrow("""
            UPDATE visits SET
                status = COALESCE($2, status),
                doctor = COALESCE($3, doctor),
                treatment = COALESCE($4, treatment),
                visit_date = COALESCE($5, visit_date),
                time_slot = COALESCE($6, time_slot),
                chief_complaint = COALESCE($7, chief_complaint),
                clinical_notes = COALESCE($8, clinical_notes),
                follow_up_date = COALESCE($9, follow_up_date),
                total_fee = COALESCE($10, total_fee),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
            RETURNING *;
        """, visit_id, payload.status,
             payload.doctor.strip() if payload.doctor is not None else None,
             payload.treatment.strip() if payload.treatment is not None else None,
             payload.visit_date.strip() if payload.visit_date is not None else None,
             payload.time_slot.strip() if payload.time_slot is not None else None,
             payload.chief_complaint, payload.clinical_notes, payload.follow_up_date, total_fee_val)

        if payload.status and updated["appointment_id"]:
            await conn.execute("UPDATE appointments SET status = $1 WHERE id = $2;", payload.status, updated["appointment_id"])

        p = await conn.fetchrow("SELECT patient_code, gender, medical_alerts FROM patients WHERE id = $1 LIMIT 1;", updated["patient_id"]) if updated["patient_id"] else None
        v_data = dict(updated)
        if p:
            v_data.update(dict(p))
        return format_visit_row(v_data)
    finally:
        await conn.close()


@router.get("/admin/patients")
async def admin_list_patients(search: Optional[str] = Query(None), _admin=Depends(require_admin_auth)):
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        await sync_appointments_to_visits(conn)
        s_like = f"%{search.strip().lower()}%" if search and search.strip() else None
        rows = await conn.fetch("""
            SELECT
                p.*,
                COUNT(v.id)::int AS visit_count,
                MAX(v.visit_date) AS last_visit_date,
                COALESCE(SUM(CASE WHEN v.status != 'cancelled' THEN v.total_fee ELSE 0 END), 0)::float AS total_billed,
                COALESCE(SUM(CASE WHEN v.status != 'cancelled' THEN v.paid_amount ELSE 0 END), 0)::float AS total_paid
            FROM patients p
            LEFT JOIN visits v ON v.patient_id = p.id
            WHERE
                $1::text IS NULL
                OR LOWER(p.full_name) LIKE $1
                OR p.phone LIKE $1
                OR LOWER(p.patient_code) LIKE $1
            GROUP BY p.id
            ORDER BY MAX(v.visit_date) DESC NULLS LAST, p.id DESC
            LIMIT 300;
        """, s_like)
        results = []
        for r in rows:
            d = dict(r)
            billed = float(d.get("total_billed") or 0)
            paid = float(d.get("total_paid") or 0)
            d["total_billed"] = billed
            d["total_paid"] = paid
            d["pending_due"] = max(0.0, billed - paid)
            d["created_at"] = d["created_at"].isoformat() if d.get("created_at") else None
            d["updated_at"] = d["updated_at"].isoformat() if d.get("updated_at") else None
            results.append(d)
        return results
    finally:
        await conn.close()


@router.get("/admin/patients/{patient_id}")
async def admin_patient_detail(patient_id: int, _admin=Depends(require_admin_auth)):
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        p = await conn.fetchrow("SELECT * FROM patients WHERE id = $1 LIMIT 1;", patient_id)
        if not p:
            raise HTTPException(status_code=404, detail="Patient not found.")

        visits_rows = await conn.fetch("""
            SELECT v.*, p.patient_code, p.gender, p.medical_alerts
            FROM visits v
            LEFT JOIN patients p ON p.id = v.patient_id
            WHERE v.patient_id = $1
            ORDER BY v.visit_date DESC, v.id DESC;
        """, patient_id)
        pay_rows = await conn.fetch("""
            SELECT pay.*, v.treatment, v.doctor, v.visit_date, v.total_fee, v.paid_amount,
                   p.full_name AS patient_name, p.patient_code, p.phone
            FROM payments pay
            LEFT JOIN visits v ON v.id = pay.visit_id
            LEFT JOIN patients p ON p.id = pay.patient_id
            WHERE pay.patient_id = $1
            ORDER BY pay.paid_at DESC, pay.id DESC;
        """, patient_id)

        visits = [format_visit_row(dict(r)) for r in visits_rows]
        active = [v for v in visits if v["status"] != "cancelled"]
        total_billed = sum(v["total_fee"] for v in active)
        total_paid = sum(v["paid_amount"] for v in active)
        p_out = dict(p)
        p_out["created_at"] = p_out["created_at"].isoformat() if p_out.get("created_at") else None
        p_out["updated_at"] = p_out["updated_at"].isoformat() if p_out.get("updated_at") else None

        return {
            "patient": p_out,
            "summary": {
                "visit_count": len(visits),
                "total_billed": total_billed,
                "total_paid": total_paid,
                "pending_due": max(0.0, total_billed - total_paid),
            },
            "visits": visits,
            "payments": [format_payment_row(dict(r)) for r in pay_rows],
        }
    finally:
        await conn.close()


@router.patch("/admin/patients/{patient_id}")
async def admin_update_patient(patient_id: int, payload: PatientUpdatePayload, _admin=Depends(require_admin_auth)):
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        existing = await conn.fetchrow("SELECT * FROM patients WHERE id = $1 LIMIT 1;", patient_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Patient not found.")

        phone_str = payload.phone.strip() if payload.phone is not None else None
        norm_phone = normalize_phone(phone_str) if phone_str else None
        updated = await conn.fetchrow("""
            UPDATE patients SET
                full_name = COALESCE($2, full_name),
                phone = COALESCE($3, phone),
                phone_normalized = COALESCE($4, phone_normalized),
                age = COALESCE($5, age),
                gender = COALESCE($6, gender),
                address = COALESCE($7, address),
                medical_alerts = COALESCE($8, medical_alerts),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
            RETURNING *;
        """, patient_id,
             payload.full_name.strip() if payload.full_name is not None else None,
             phone_str, norm_phone, payload.age,
             payload.gender.strip() if payload.gender is not None else None,
             payload.address.strip() if payload.address is not None else None,
             payload.medical_alerts.strip() if payload.medical_alerts is not None else None)
        p_out = dict(updated)
        p_out["created_at"] = p_out["created_at"].isoformat() if p_out.get("created_at") else None
        p_out["updated_at"] = p_out["updated_at"].isoformat() if p_out.get("updated_at") else None
        return p_out
    finally:
        await conn.close()


@router.get("/admin/payments")
async def admin_list_payments(
    search: Optional[str] = Query(None),
    mode: Optional[str] = Query(None),
    _admin=Depends(require_admin_auth),
):
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        s_like = f"%{search.strip().lower()}%" if search and search.strip() else None
        rows = await conn.fetch("""
            SELECT pay.*, v.treatment, v.doctor, v.visit_date, v.total_fee, v.paid_amount,
                   p.full_name AS patient_name, p.patient_code, p.phone
            FROM payments pay
            LEFT JOIN visits v ON v.id = pay.visit_id
            LEFT JOIN patients p ON p.id = pay.patient_id
            WHERE
                ($1::text IS NULL OR pay.payment_mode = $1)
                AND (
                    $2::text IS NULL
                    OR LOWER(pay.receipt_no) LIKE $2
                    OR LOWER(COALESCE(p.full_name, '')) LIKE $2
                    OR COALESCE(p.phone, '') LIKE $2
                    OR LOWER(COALESCE(v.treatment, '')) LIKE $2
                )
            ORDER BY pay.paid_at DESC, pay.id DESC
            LIMIT 300;
        """, mode or None, s_like)
        return [format_payment_row(dict(r)) for r in rows]
    finally:
        await conn.close()


@router.post("/admin/payments", status_code=status.HTTP_201_CREATED)
async def admin_create_payment(payload: PaymentCreatePayload, _admin=Depends(require_admin_auth)):
    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        v = await conn.fetchrow("SELECT * FROM visits WHERE id = $1 LIMIT 1;", payload.visit_id)
        if not v:
            raise HTTPException(status_code=404, detail="Visit not found.")

        updated_fee = max(0.0, float(payload.total_fee)) if payload.total_fee is not None else float(v["total_fee"] or 0)
        updated_paid = float(v["paid_amount"] or 0) + float(payload.amount)
        final_fee = max(updated_fee, updated_paid)

        updated_visit = await conn.fetchrow("""
            UPDATE visits SET
                total_fee = $2,
                paid_amount = $3,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $1
            RETURNING *;
        """, payload.visit_id, final_fee, updated_paid)

        receipt_no = f"REC-{datetime.now(IST_TZ).year}-{payload.visit_id:04d}-{random.randint(10, 89)}"
        pay_row = await conn.fetchrow("""
            INSERT INTO payments (visit_id, patient_id, receipt_no, amount, payment_mode, notes)
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING *;
        """, payload.visit_id, v["patient_id"], receipt_no, float(payload.amount),
             (payload.payment_mode or "Cash").strip(), (payload.notes or "").strip())

        p = await conn.fetchrow("SELECT * FROM patients WHERE id = $1 LIMIT 1;", v["patient_id"]) if v["patient_id"] else None
        p_name = p["full_name"] if p else updated_visit["patient_name"]
        p_code = p["patient_code"] if p else None
        p_phone = p["phone"] if p else updated_visit["phone"]

        pay_dict = dict(pay_row)
        pay_dict.update({
            "patient_name": p_name,
            "patient_code": p_code,
            "phone": p_phone,
            "treatment": updated_visit["treatment"],
            "doctor": updated_visit["doctor"],
            "visit_date": updated_visit["visit_date"],
            "total_fee": updated_visit["total_fee"],
            "paid_amount": updated_visit["paid_amount"],
        })
        v_dict = dict(updated_visit)
        if p:
            v_dict.update({
                "patient_code": p["patient_code"],
                "gender": p["gender"],
                "medical_alerts": p["medical_alerts"],
            })
        return {"payment": format_payment_row(pay_dict), "visit": format_visit_row(v_dict)}
    finally:
        await conn.close()


@router.get("/admin/analytics")
async def admin_analytics(days: int = Query(14), _admin=Depends(require_admin_auth)):
    days_window = days if days in (7, 14, 30, 90) else 14
    today = today_ist_iso()

    conn = await get_db_connection()
    try:
        await ensure_schema(conn)
        await sync_appointments_to_visits(conn)
        total_patients = await conn.fetchval("SELECT COUNT(*)::int FROM patients;") or 0
        v_rows = await conn.fetch("SELECT * FROM visits ORDER BY visit_date DESC, id DESC LIMIT 2000;")
        pay_rows = await conn.fetch("SELECT * FROM payments ORDER BY paid_at DESC, id DESC LIMIT 2000;")

        visits = [format_visit_row(dict(r)) for r in v_rows]
        payments = [format_payment_row(dict(r)) for r in pay_rows]

        base_dt = datetime.strptime(today, "%Y-%m-%d")
        daily_map = {}
        for i in range(days_window - 1, -1, -1):
            d_str = (base_dt - timedelta(days=i)).strftime("%Y-%m-%d")
            daily_map[d_str] = {"date": d_str, "total_visits": 0, "walk_in": 0, "website": 0, "revenue": 0.0}

        today_visits = today_walkins = today_online = active_in_queue = completed_today = 0
        total_billed = total_collected = total_pending_dues = today_collection = 0.0
        source_breakdown = {"walk_in": 0, "website": 0}
        status_breakdown = {"confirmed": 0, "waiting": 0, "in_chair": 0, "completed": 0, "cancelled": 0}
        treatment_map = {}
        doctor_map = {}
        mode_map = {}

        for v in visits:
            st = v["status"]
            if st in status_breakdown:
                status_breakdown[st] += 1
            if st != "cancelled":
                if v["source"] == "website":
                    source_breakdown["website"] += 1
                else:
                    source_breakdown["walk_in"] += 1

                total_billed += v["total_fee"]
                total_collected += v["paid_amount"]
                total_pending_dues += max(0.0, v["total_fee"] - v["paid_amount"])

                t_key = v["treatment"] or "General Consultation"
                t_entry = treatment_map.setdefault(t_key, {"treatment": t_key, "count": 0, "revenue": 0.0})
                t_entry["count"] += 1
                t_entry["revenue"] += v["paid_amount"]

                d_key = v["doctor"] or "Assigned Senior Dental Specialist"
                d_entry = doctor_map.setdefault(d_key, {"doctor": d_key, "visits": 0, "revenue": 0.0})
                d_entry["visits"] += 1
                d_entry["revenue"] += v["paid_amount"]

                if v["visit_date"] in daily_map:
                    day_e = daily_map[v["visit_date"]]
                    day_e["total_visits"] += 1
                    if v["source"] == "website":
                        day_e["website"] += 1
                    else:
                        day_e["walk_in"] += 1

            if v["visit_date"] == today and st != "cancelled":
                today_visits += 1
                if v["source"] == "website":
                    today_online += 1
                else:
                    today_walkins += 1
                if st in ("waiting", "in_chair", "confirmed"):
                    active_in_queue += 1
                if st == "completed":
                    completed_today += 1

        for pay in payments:
            m_key = pay["payment_mode"] or "Cash"
            m_entry = mode_map.setdefault(m_key, {"mode": m_key, "count": 0, "amount": 0.0})
            m_entry["count"] += 1
            m_entry["amount"] += pay["amount"]

            if pay.get("paid_at"):
                try:
                    dt_paid = datetime.fromisoformat(pay["paid_at"].replace("Z", "+00:00")).astimezone(IST_TZ)
                    d_paid = dt_paid.strftime("%Y-%m-%d")
                    if d_paid == today:
                        today_collection += pay["amount"]
                    if d_paid in daily_map:
                        daily_map[d_paid]["revenue"] += pay["amount"]
                except Exception:
                    pass

        return {
            "today": today,
            "days_window": days_window,
            "overview": {
                "total_patients": int(total_patients),
                "total_visits": len([v for v in visits if v["status"] != "cancelled"]),
                "today_visits": today_visits,
                "today_walkins": today_walkins,
                "today_online": today_online,
                "active_in_queue": active_in_queue,
                "completed_today": completed_today,
                "today_collection": today_collection,
                "total_billed": total_billed,
                "total_collected": total_collected,
                "total_pending_dues": total_pending_dues,
            },
            "daily_series": list(daily_map.values()),
            "source_breakdown": source_breakdown,
            "status_breakdown": status_breakdown,
            "top_treatments": sorted(treatment_map.values(), key=lambda x: x["count"], reverse=True)[:8],
            "doctor_breakdown": sorted(doctor_map.values(), key=lambda x: x["visits"], reverse=True),
            "payment_modes": sorted(mode_map.values(), key=lambda x: x["amount"], reverse=True),
        }
    finally:
        await conn.close()


app.include_router(router, prefix="/api")
app.include_router(router)

index_path = os.path.join(BASE_DIR, "index.html")
if os.path.exists(index_path):
    @app.get("/", include_in_schema=False)
    async def serve_index():
        return FileResponse(index_path)

admin_path = os.path.join(BASE_DIR, "admin.html")
if os.path.exists(admin_path):
    @app.get("/admin", include_in_schema=False)
    @app.get("/admin/", include_in_schema=False)
    @app.get("/admin.html", include_in_schema=False)
    async def serve_admin():
        return FileResponse(admin_path)

assets_path = os.path.join(BASE_DIR, "assets")
if os.path.exists(assets_path):
    app.mount("/assets", StaticFiles(directory=assets_path), name="assets")

screen_path = os.path.join(BASE_DIR, "screen.png")
if os.path.exists(screen_path):
    @app.get("/screen.png", include_in_schema=False)
    async def serve_screen():
        return FileResponse(screen_path)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("api.index:app", host="0.0.0.0", port=8000, reload=True)
