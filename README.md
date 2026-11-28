# VDYO — AI Video Editing Studio

VDYO is a web-first video editing workspace. Customers sign in, create projects, upload private source footage, describe the desired edit, generate an AI-assisted creative brief, render a first-pass video and review/download the result.

## Product workflow

1. Sign in with Clerk and create a video project.
2. Upload source video clips to private S3-compatible object storage using short-lived signed URLs.
3. The AI Director converts the customer's brief and available file metadata into a structured editing plan. It does not claim to visually inspect footage.
4. Redis/BullMQ schedules the background render.
5. The FFmpeg worker downloads registered source clips, normalizes them to the requested aspect ratio, trims and concatenates them.
6. FFprobe checks that the resulting MP4 has valid video dimensions and duration before it is uploaded and the project is marked ready.
7. The customer previews and downloads the completed output from their authenticated project workspace.

## Implemented

- Responsive React/Vite studio dashboard with Clerk sign-in, project creation, search, status overview and project detail.
- Express API with schema validation, rate limiting, security headers, CORS and dependency health reporting.
- Clerk session verification and per-user project scoping for project operations.
- MongoDB project and asset model.
- Private S3-compatible storage with signed browser uploads, upload-size and declared content-type checks, worker downloads and final export uploads.
- OpenAI structured editing brief, with an explicit fallback when no API key is configured.
- Redis/BullMQ background queue.
- FFmpeg worker that creates a real first-pass MP4 montage from uploaded video clips, normalizes aspect ratio/audio, concatenates clips and probes the output.
- Customer-authorized project deletion for its stored source and export objects.
- GitHub Actions workflow for dependency installation, frontend build, backend syntax checks and automated unit tests.

## Honest feature boundaries

VDYO is currently an AI-assisted editing workflow, not yet a full autonomous creative editor. The AI Director plans from the customer's instructions and file metadata; visual scene understanding, highlight ranking and content-aware clip selection are not implemented. The renderer is a deterministic montage: it does not yet generate subtitles, select licensed music, add creative transitions, or support image-only/audio-only projects. Do not describe these capabilities as complete until implemented and tested.

WhatsApp messaging, WhatsApp webhooks, payment processing and payment-provider webhooks are intentionally not part of this product scope.

## Local development

Requirements: Node.js 22+, MongoDB, Redis, an S3-compatible private bucket, and FFmpeg + FFprobe on the worker host.

```bash
npm install
cp .env.example .env
npm run server
npm run dev
npm run worker
```

Run the frontend and API in separate terminals; run the worker in a third terminal. Configure the environment variables in `.env`. The worker needs access to the same private object-storage bucket as the API.

## API

- GET /api/health — API and dependency status.
- POST /api/projects — create a project.
- GET /api/projects — paginated project list.
- GET /api/projects/:id — project, expiring source links and final export link.
- POST /api/projects/:id/uploads — create a signed upload URL.
- POST /api/projects/:id/uploads/complete — verify uploaded object size and declared content type.
- POST /api/projects/:id/process — generate an editing brief and enqueue a render.
- DELETE /api/projects/:id — delete an owned project and associated media.

## Security and production readiness

- Configure Clerk keys and verify cross-account denial with end-to-end tests.
- Verify actual media signatures/checksums, not only browser-declared MIME types; add malware scanning.
- Keep source and export objects private; use short-lived signed URLs.
- Isolate FFmpeg workers and enforce CPU, memory, duration, file-size and codec/protocol limits.
- Add scheduled retention, audit events, backups, observability and load testing.
- Add integration tests for storage, queue, worker rendering and project lifecycle.
- Do not mark a project ready until an output object exists and passes output validation.
