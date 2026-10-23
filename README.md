# Sai Dento Care Clinic 🦷

> Advanced Multi-Speciality Dental Hospital located in Sanjeevanagar, Nandyal, Andhra Pradesh.

![Sai Dento Care Clinic](assets/dental_team.jpg)

## 🌟 Overview

Sai Dento Care is Nandyal's premier super-speciality dental surgical center led by **Dr. M. Sai Kumar, BDS (ICCOI Fellow)** and **Dr. Ch. Sumanthi, MDS (Conservative Dentistry & Endodontics)**.

This repository contains the official website application featuring:
- **Interactive AI Voice Concierge**: Voice-enabled dental triage, intelligent recommendations, and automated appointment scheduling powered by Web Speech synthesis.
- **6 Core Dental Specialities**:
  1. **Dental Implants** (Flapless 3D computer-guided, single/multiple teeth, immediate loading)
  2. **Smile Designing** (Digital Smile Design DSD, porcelain veneers, aesthetic symmetry)
  3. **Full Mouth Rehabilitation** (All-on-4 / All-on-6 fixed prosthetics in 72 hours)
  4. **Laser Route Canal Treatment** (Single-sitting painless RCT with diode laser sterilization)
  5. **Pedodontics** (Child-friendly operatory, fluoride therapy, preventive sealants)
  6. **Orthodontics (Clips)** (Ceramic & metal clips, self-ligating brackets, bite realignment)
- **Before & After Smile Transformation Gallery**: Clinical case studies showcasing verified patient transformations with an interactive Before vs. After drag comparison slider.
- **Instant Consultation Booking Form**: Simplified booking (Name, Age, Mobile Number, Date, Time Slot) with real-time storage in **Neon Serverless PostgreSQL**.
- **FastAPI Backend**: Native asynchronous API server (`/api/appointments`) with connection pooling, automated schema initialization, and interactive Swagger docs at `/docs`.
- **Vercel Serverless Ready**: Native deployment on Vercel with zero-configuration Python ASGI runtime and automatic static frontend routing.
- **Hospital-Grade Infrastructure**: NABH & ISO accredited sterilization, 3D CBCT digital diagnostics.

## 🚀 Getting Started

### 1. Run with FastAPI + Neon PostgreSQL Backend (Recommended)

Install dependencies and start the local development server:

```bash
pip install -r requirements.txt
uvicorn api.index:app --reload --port 8000
```

- Open the website: `http://localhost:8000/`
- Interactive API Documentation (Swagger UI): `http://localhost:8000/docs`
- Health Check: `http://localhost:8000/api/health`

### 2. Deploy to Vercel Seamlessly

This project is configured out-of-the-box for **Vercel** with `vercel.json`:
1. Push this repository to GitHub.
2. In [Vercel](https://vercel.com), click **Add New Project** and import your repository.
3. (Optional) Set the `DATABASE_URL` environment variable in Vercel settings if using a custom database, or use the pre-configured default Neon pooler string.
4. Click **Deploy**. Vercel will automatically deploy the static frontend and Python FastAPI serverless functions!

---

## 📁 Project Structure

```text
├── index.html            # Main website entry point (GitHub Pages ready)
├── code.html             # Clinic web application source
├── DESIGN.md             # Design tokens, typography & color system
├── README.md             # Project documentation
└── assets/               # High-resolution clinical media & branding
    ├── logo.png          # Sai Dento Care clinic logo (Shield & Tooth)
    ├── logo_transparent.png
    ├── dental_team.jpg   # Specialist surgeons hero showcase
    ├── case1_smile_design.jpg # Smile Designing before/after case
    ├── case2_implants.jpg     # Dental implants before/after case
    ├── case3_ortho.jpg        # Orthodontics clips before/after case
    └── case4_rehab.jpg        # Full mouth rehabilitation before/after case
```

## 📍 Clinic Location & Helpline

- **Address**: 25/178, Opposite Hotel Dwaraka, Sanjeevanagar, Nandyal - 518501, Andhra Pradesh, India
- **Phone**: [078938 41094](tel:07893841094)
- **Hours**: Mon – Sat: 9:00 AM – 9:00 PM | Sun: 9:00 AM – 2:00 PM
- **Emergency**: Priority 24/7 Dental Emergency Care

---
© 2024 Sai Dento Care Multi-Speciality Dental Hospital. All Rights Reserved.
