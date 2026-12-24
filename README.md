# kreier-gc

![GitHub License](https://img.shields.io/github/license/kreier/kreier-gc)
![GitHub Release](https://img.shields.io/github/v/release/kreier/kreier-gc)

Web dashboard and control plane for [kreier-gc.web.app](https://kreier-gc.web.app) and the GCP `e2-medium` VM hosting the `kreier/status` container.

## Architecture

- **Frontend (`public/`)**: Static HTML/CSS/JS hosted on Firebase Hosting. Authenticates users with Firebase Authentication (Google Sign-In) and calls `/api/*` with a Firebase ID token.
- **Backend (`functions/`)**: Cloud Functions for Firebase (2nd gen, `vmControl`) behind Firebase Hosting rewrites (`/api/**`). Verifies the Firebase ID token, checks `email_verified` and an `ALLOWED_EMAILS` allowlist, and calls the Compute Engine API (`@google-cloud/compute`) to inspect, start, or stop the VM.

## Repository Layout

- `firebase.json` — Firebase Hosting, Functions, and `/api/**` rewrite configuration
- `.firebaserc` — Default Firebase project (`kreier-gc`)
- `public/` — Static frontend (`index.html`, `styles.css`, `app.js`, `firebase-config.example.js`)
- `functions/` — Cloud Function (`index.js`, `package.json`, `.env.example`)

## Setup & Deployment

### 1. Configure Firebase & GCP

1. Ensure the **Compute Engine API** (`compute.googleapis.com`) and **Cloud Functions / Cloud Run** APIs are enabled in your GCP project.
2. In **Firebase Console -> Authentication -> Sign-in method**, enable **Google**.
3. Grant the Cloud Function's runtime service account permission to manage the VM:
   - Cloud Functions (2nd gen) runs on Cloud Run and **already uses a default runtime service account**: `<PROJECT_NUMBER>-compute@developer.gserviceaccount.com` (the Compute Engine default service account), which typically already has Editor permissions on the project.
   - To verify or grant least-privilege permissions in **Google Cloud Console** (IAM is managed in Google Cloud Console rather than Firebase Console):
     1. Open **Google Cloud Console -> IAM & Admin -> IAM** for project `kreier-gc`.
     2. Find `<PROJECT_NUMBER>-compute@developer.gserviceaccount.com` (check **Include Google-provided role grants** if hidden).
     3. Ensure it has **Compute Instance Admin (v1)** (`roles/compute.instanceAdmin.v1`) or a custom role with `compute.instances.get`, `compute.instances.start`, and `compute.instances.stop`. (If it already has **Editor**, it already has these permissions.)

### 2. Configure Environment Variables

Copy `functions/.env.example` to `functions/.env` and fill in your values:

```bash
cp functions/.env.example functions/.env
```

- `VM_PROJECT`: Optional GCP project ID if the VM is in a different project (defaults to the Firebase project; do not use `GCP_PROJECT`, which is reserved by Firebase)
- `GCP_ZONE`: Compute Engine zone (e.g. `us-central1-a`)
- `VM_INSTANCE`: Name of the `e2-medium` VM
- `ALLOWED_EMAILS`: Comma-separated list of authorized Google account emails

### 3. Install & Deploy

```bash
cd functions && npm install && cd ..
firebase deploy
```

> **Note:** Update `.firebaserc` and the `region` in `firebase.json` / `functions/index.js` if your project ID or preferred Cloud Functions region differs from `kreier-gc` / `us-central1`.
