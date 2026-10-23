import os
import re
import random
import uuid
from contextlib import asynccontextmanager
from typing import Optional, List
from datetime import datetime

import asyncpg
from fastapi import FastAPI, APIRouter, HTTPException, Query, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# Safe loading of .env for local development without crashing if dotenv is not in serverless runtime
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

# Check multiple common variable names (Vercel Neon integration often sets POSTGRES_URL)
RAW_DATABASE_URL = (
    os.getenv("DATABASE_URL") or
    os.getenv("POSTGRES_URL") or
    os.getenv("POSTGRES_PRISMA_URL") or
    os.getenv("POSTGRES_URL_NON_POOLING")
)


def sanitize_db_url(url: Optional[str]) -> Optional[str]:
    """Sanitize PostgreSQL URL for asyncpg compatibility across Linux/serverless."""
    if not url:
        return None
    url = url.strip()
    # asyncpg on some Linux environments may not recognize channel_binding
    if "channel_binding=" in url:
        url = re.sub(r'[&?]channel_binding=[^&]*', '', url)
        if '?' not in url and '&' in url:
            url = url.replace('&', '?', 1)
    return url


DATABASE_URL = sanitize_db_url(RAW_DATABASE_URL)

# Root directory for static frontend files
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


async def get_db_connection():
    """Create a new database connection with SSL required for Neon."""
    current_url = sanitize_db_url(
        os.getenv("DATABASE_URL") or
        os.getenv("POSTGRES_URL") or
        RAW_DATABASE_URL
    )
    if not current_url:
        raise HTTPException(
            status_code=500,
            detail="DATABASE_URL environment variable is not configured. Please set it in Vercel Project Settings."
        )
    return await asyncpg.connect(current_url)


async def init_db():
    """Ensure appointments table and helpful indexes exist."""
    try:
        conn = await get_db_connection()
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
        """)
        await conn.close()
    except Exception as e:
        print(f"[DB Init Notice] Table check: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Only try to init if a DB URL is provided
    if RAW_DATABASE_URL:
        try:
            await init_db()
        except Exception:
            pass
    yield


app = FastAPI(
    title="Sai Dento Care Clinic API",
    description="Backend API for Sai Dento Care Clinic Appointment Bookings with Neon PostgreSQL",
    version="1.0.0",
    lifespan=lifespan
)

# Enable CORS for seamless frontend calls from any origin
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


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


# ---------------------------------------------------------
# API Router
# ---------------------------------------------------------
router = APIRouter()


@router.get("/health")
async def health_check():
    """Verify API service and Neon PostgreSQL database connectivity."""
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
    """Save an appointment booking into Neon PostgreSQL."""
    token = payload.token
    if not token or not token.strip():
        token = f"SDC-2026-{random.randint(1000, 9999)}"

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
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Database error saving appointment: {str(e)}")
    finally:
        if conn:
            await conn.close()


@router.get("/appointments", response_model=List[AppointmentResponse])
async def list_appointments(
    phone: Optional[str] = Query(None, description="Filter by phone number"),
    token: Optional[str] = Query(None, description="Filter by token"),
    limit: int = Query(50, ge=1, le=200)
):
    """Retrieve appointments from Neon PostgreSQL."""
    conn = None
    try:
        conn = await get_db_connection()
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
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Database query error: {str(e)}")
    finally:
        if conn:
            await conn.close()


@router.post("/appointments/{id_or_token}/cancel")
@router.delete("/appointments/{id_or_token}")
async def cancel_appointment(id_or_token: str):
    """Mark an appointment as cancelled in the database."""
    conn = None
    try:
        conn = await get_db_connection()
        if id_or_token.isdigit():
            await conn.execute("""
                UPDATE appointments
                SET status = 'cancelled'
                WHERE id = $1;
            """, int(id_or_token))
        else:
            await conn.execute("""
                UPDATE appointments
                SET status = 'cancelled'
                WHERE token = $1;
            """, id_or_token.strip())

        return {"status": "success", "message": "Appointment cancelled successfully"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Database error during cancellation: {str(e)}")
    finally:
        if conn:
            await conn.close()


# Mount the router both at /api and at root for Vercel and local flexibility
app.include_router(router, prefix="/api")
app.include_router(router)


# Local development support: Serve index.html and static assets if run directly via uvicorn
index_path = os.path.join(BASE_DIR, "index.html")
if os.path.exists(index_path):
    @app.get("/", include_in_schema=False)
    async def serve_index():
        return FileResponse(index_path)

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
