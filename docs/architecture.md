# VDYO Web-first AI Video Editing Studio

## Product boundary

VDYO is a customer-facing web application for creating, processing and delivering edited videos. The core workflow is entirely web-based. WhatsApp messaging and payment processing are explicitly out of scope.

## System architecture

```mermaid
flowchart TD
  C[Customer Web Portal] --> API[Express API]
  API --> DB[(MongoDB)]
  API --> S3[(Private Object Storage)]
  API --> AI[AI Director]
  AI --> PLAN[Structured Editing Brief]
  API --> Q[Redis / BullMQ]
  Q --> W[Video Worker]
  W --> S3
  W --> QC[FFprobe Output Checks]
  QC --> API
  API --> PREVIEW[Signed Preview and Download]
```

## Services

- **Web:** React + Vite; customer project intake, upload progress, project status and preview/download.
- **Authentication:** Clerk sign-in and API session verification. Every project operation must be scoped to the authenticated user.
- **API:** Express, schema validation, rate limiting, health and project endpoints.
- **Data:** MongoDB project, customer, asset and job records.
- **Storage:** Private S3-compatible bucket; browser uploads use short-lived signed PUT URLs.
- **AI Director:** Converts project instructions and available media metadata into a structured editing brief. It must not claim visual inspection without actual visual inputs.
- **Queue:** Redis + BullMQ for background jobs.
- **Render worker:** FFmpeg invoked with argument arrays (never shell interpolation), temporary working directories and bounded concurrency.
- **Quality control:** Validate media streams, duration and dimensions before marking a project ready.

## Project lifecycle

`draft → awaiting_uploads → queued → analysing → editing → rendering → quality_check → ready`

Failures move to `failed` with a machine-readable error. Customer-facing status must never imply a render exists before the output object has been verified.

## API

- `GET /api/health` — configured dependency status.
- `POST /api/projects` — create a project.
- `GET /api/projects` — paginated project list.
- `GET /api/projects/:id` — project and expiring asset links.
- `POST /api/projects/:id/uploads` — create a signed upload URL.
- `POST /api/projects/:id/uploads/complete` — verify uploaded object size and declared content type.
- `POST /api/projects/:id/process` — generate an edit brief and enqueue a job.
- `DELETE /api/projects/:id` — delete an owned project and its associated objects.

## Security requirements before production

1. Validate the production Clerk instance and authorized origins; test cross-user access denial.
2. Validate S3 object ownership, actual file signatures and checksums; add malware scanning.
3. Add request-size limits, rate limits, MIME sniffing and per-user upload quotas.
4. Keep all storage private and use short-lived signed URLs.
5. Isolate FFmpeg workers, restrict codecs/protocols and enforce CPU/memory/time quotas.
6. Add deletion/retention controls and audit events for customer media.
7. Add idempotency keys, observability, backup/restore and queue dead-letter handling.

## Current implementation boundary

The repository contains the project model and API, signed-upload flow, AI edit-brief generation, queue integration, and an FFmpeg montage render pipeline. It does **not** yet perform scene-level visual analysis, semantic highlight selection, subtitle generation or creative transition design. The montage renderer is a real baseline output, not proof of full AI editing quality. Production deployment and end-to-end verification with real Clerk, database, Redis, private storage and worker services are still required.
