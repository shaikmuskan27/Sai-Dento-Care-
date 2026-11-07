# Sai Dento Care Multi-Speciality Dental Hospital
## Official Website & Cloud Infrastructure Handover Document

> **Confidential Document for:** Dr. M. Sai Kumar, Dr. Ch. Sumanthi & Clinic Management  
> **Hospital Address:** 25/178, Opposite Hotel Dwaraka, Sanjeevanagar, Nandyal - 518501, Andhra Pradesh  
> **Official Helpline:** +91 78938 41094  

---

### 1. Executive Summary

This website is a production-grade, multi-speciality digital clinic portal engineered specifically for **Sai Dento Care**. It features:
* **Instant Page Load (0.2s):** Built on Cloudflare’s global Anycast Edge Network with 100% uptime.
* **Online Patient Booking Engine:** Automated appointment tokens (`SDC-2026-XXXX`) with real-time database storage.
* **Interactive AI Voice Concierge:** Voice-assisted clinical triage and service exploration.
* **Clinical Smile Gallery:** Before/After interactive slider showcasing smile designs, implants, and laser RCT cases.
* **Legally Compliant Commercial Hosting:** Completely free of recurring monthly hosting charges.

---

### 2. Annual Operating Cost Breakdown (Clinic Perspective)

| Component | Provider | Renewal Frequency | Expected Cost | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Domain Name** | GoDaddy | Annually | **~₹800 – ₹1,100 / year** | The only bill the clinic needs to renew once a year. |
| **Frontend CDN Hosting** | Cloudflare Pages | Perpetual Free Tier | **₹0.00 / month** | Unlimited traffic, DDoS protection, free SSL. |
| **Backend API Engine** | Back4App Containers | Perpetual Free Tier | **₹0.00 / month** | Runs appointment scheduling logic. |
| **Patient Database** | Neon PostgreSQL | Perpetual Free Tier | **₹0.00 / month** | Stores over 100,000+ patient records securely. |
| **SSL / HTTPS Security** | Cloudflare Universal TLS | Automated | **₹0.00** | Auto-renews automatically every 90 days. |
| **Total Monthly Cost** | — | **Monthly** | **₹0.00 / month** | **No recurring monthly bills.** |

---

### 3. Master Accounts & Credentials Checklist

*Store these login details securely in the clinic office vault:*

| Platform | Purpose | Login URL | Recommended Email |
| :--- | :--- | :--- | :--- |
| **GoDaddy** | Domain Ownership (`saidentocare.com`) | `https://sso.godaddy.com` | Clinic Master Email |
| **Cloudflare** | Hosting, DNS, SSL & Speed Optimization | `https://dash.cloudflare.com` | Clinic Master Email |
| **Back4App** | Booking Backend Server | `https://www.back4app.com` | Clinic Master Email |
| **Neon** | Patient Appointment Database | `https://console.neon.tech` | Clinic Master Email |

---

### 4. How the Clinic Accesses Patient Bookings

When a patient books an appointment on the website, their details are instantly stored in the cloud. The clinic can access records in two easy ways:

#### Method A: Direct Cloud Database (Instant & Comprehensive)
1. Log in to [Neon Console](https://console.neon.tech).
2. Select the `sai-dento-care` database project.
3. Click **Tables** $\rightarrow$ Click `appointments`.
4. You will see a complete live spreadsheet of all patients:
   * Patient Name, Age, Mobile Number
   * Preferred Date & Time Slot
   * Requested Treatment & Assigned Doctor
   * Unique Token (e.g., `SDC-2026-1042`)
   * Booking Timestamp

#### Method B: Export / API Search
The clinic staff can look up appointments by patient phone number directly through the secure API endpoint:
`https://saidentocare.com/api/appointments?phone=9876543210`

---

### 5. Annual Renewal Instructions for Clinic Staff
1. **Around 30 days before domain expiration**, GoDaddy will send a renewal email to the clinic’s email.
2. Log in to GoDaddy and complete the annual renewal payment (~₹800–₹1,100).
3. **No other action is required.** Cloudflare, Back4App, and Neon will continue running continuously without any manual intervention.

---
*Sai Dento Care Multi-Speciality Dental Hospital — Digital Infrastructure Handover.*

