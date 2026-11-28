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

- **Web:** React + Vite; customer project intake, video/image/audio upload, project status, preview/download, revision feedback and version history.
- **Authentication:** Clerk sign-in and API session verification. Every project operation must be scoped to the authenticated user.
- **API:** Express, schema validation, rate limiting, health and project endpoints.
- **Data:** MongoDB project, customer, asset and job records.
- **Storage:** Private S3-compatible bucket; browser uploads use short-lived signed PUT URLs.
- **AI Director:** Converts the brief into an editing brief. During the worker stage, FFmpeg samples representative frames from video and image assets; a vision-capable OpenAI model selects source time ranges and shot order. The plan is validated against source durations and target runtime. Whisper can generate an SRT transcript; sequential fallback is used when visual AI is unavailable.
- **Queue:** Redis + BullMQ for background jobs.
- **Render worker:** FFprobe validates uploaded media; FFmpeg extracts representative frames, renders AI-selected video trims and still-image shots, mixes an optional uploaded music bed, applies basic fades, creates captions and probes the final output. Commands use argument arrays, temporary working directories, timeouts and bounded concurrency.
- **Quality control:** Validate final video stream, dimensions and duration before marking a project ready. The selected shot plan is stored with the project for review.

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


## Visual editing boundary

The current vision pass samples three representative frames per uploaded video and one frame per still image. It can choose and order time ranges based on those samples, but it does not inspect every frame or guarantee perfect semantic moment detection. The worker falls back to a sequential edit if the vision provider is unavailable. Whisper captions are exported as SRT and burned in only when the FFmpeg build supports libass. Uploaded audio can be mixed as a low-volume music bed; the customer is responsible for having the right to use it. Advanced transitions, a manual nonlinear timeline, word-level caption styling and multitrack controls remain future work.

## Revisions and retention

Revision feedback is stored on the project and included in the next AI planning request. Each successful regeneration retains the previous output and plan in revision history. Project deletion removes registered source objects, current export/caption objects and revision exports. Automated age-based retention still requires a scheduled cleanup job in the deployment environment.
