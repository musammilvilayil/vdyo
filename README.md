# VDYO — AI Video Editing Studio

VDYO is a web-first video editing workspace. Customers sign in, create projects, upload private video, image and audio assets, describe the desired edit, generate an AI-assisted brief, render a versioned video, request revisions and download the result/captions.

## Product workflow

1. Sign in with Clerk and create a video project.
2. Upload video clips, still images and optional music/audio to private S3-compatible object storage using short-lived signed URLs.
3. The AI Director creates a brief; the worker samples representative frames from videos and images and asks the vision model to select and order usable moments.
4. Redis/BullMQ schedules the background render.
5. The FFmpeg worker trims selected video ranges, turns still images into timed shots, adds optional music, applies basic fades and concatenates the edit.
6. FFprobe checks that the resulting MP4 has valid video dimensions and duration before it is uploaded and the project is marked ready.
7. The worker can generate speech captions (SRT) and burn them into the export when FFmpeg supports subtitle rendering. Customers can request a revision with feedback; previous exports remain available.

## Implemented

- Responsive React/Vite studio dashboard with Clerk sign-in, project creation, search, status overview and project detail.
- Express API with schema validation, rate limiting, security headers, CORS and dependency health reporting.
- Clerk session verification and per-user project scoping for project operations.
- MongoDB project and asset model.
- Private S3-compatible storage with signed browser uploads, upload-size and declared content-type checks, worker downloads and final export uploads.
- OpenAI structured editing brief, sampled-frame visual analysis and optional Whisper speech captions. The worker extracts representative frames; the vision model selects and orders bounded source time ranges. A deterministic fallback is used when AI is unavailable.
- Redis/BullMQ background queue.
- FFmpeg worker that samples video/image assets, applies AI-selected trims/order, creates image shots, mixes an optional audio bed, adds fades, generates captions where configured, concatenates and probes the output.
- Customer-authorized project deletion for source media, current exports, caption files and retained revision exports.
- Revision feedback and version history, with previous exports kept when a new revision is generated.
- GitHub Actions workflow for dependency installation, frontend build, backend syntax checks and automated unit tests.

## Honest feature boundaries

VDYO performs a first layer of visual understanding: it samples representative frames from uploaded videos and images and uses a vision-capable OpenAI model to choose and order source ranges. It can render still-image shots, mix an uploaded audio track as a music bed, create basic fades, and generate an SRT transcript with Whisper when an OpenAI key is configured. Subtitle burn-in depends on FFmpeg's libass support; the SRT remains available as a sidecar. This is not yet a full nonlinear editor or a frame-by-frame semantic understanding system. Licensed music sourcing, advanced transitions, a manual timeline editor, word-level caption styling and multi-track audio controls are not implemented.

WhatsApp messaging, WhatsApp webhooks, payment processing and payment-provider webhooks are intentionally not part of this product scope.

## Local development

Requirements: Node.js 22+, MongoDB, Redis, an S3-compatible private bucket, FFmpeg + FFprobe on the worker host, and an OpenAI API key for visual analysis/captions.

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
- Add content-signature/checksum verification and malware scanning; FFprobe validates that uploaded objects contain readable video streams before rendering.
- Keep source and export objects private; use short-lived signed URLs.
- Isolate FFmpeg workers and enforce CPU, memory, duration, file-size and codec/protocol limits.
- Add scheduled retention, audit events, backups, observability and load testing.
- Add integration tests for storage, queue, worker rendering and project lifecycle.
- Do not mark a project ready until an output object exists and passes output validation.
