# Mozaker

This repository tracks production Supabase migrations and the Mozaker AI Edge Function source.

## Latest database migration

- `supabase/migrations/20261216210000_room_requests_invites_chat.sql`
- Adds approval-based room joining, join requests, limited-use invite links, and persistent room chat.
- Uses service-role-only access for the new tables and guarded database functions.
- Applied to the connected production project and verified after deployment.

## AI backend source

- `supabase/functions/mozaker-api/` contains the deployed `mozaker-api` Edge Function source and its TypeScript dependencies.
- Production Edge Function version: **103**.
- Tutor prompt registry version: **mozaker-tutor-v8.6**.
- The source includes request classification, provider routing, Arabic grammar parsing and verification, answer review, math/science checks, audit handling, and learning signals.
- Secrets are not committed. Provider credentials remain in Supabase Edge Function environment variables.

## Full application source

The frontend and complete application source tree from the previously inspected `Mozaker-site-final(1).zip` are not yet committed here. This repository currently contains the production migration history, AI Edge Function source, and this status file. Local SQLite data files are intentionally not committed.

## Production safety

Existing user records and existing tables were preserved. No database schema or student data was changed as part of the AI backend fix.


## Mozaker AI backend snapshot

- Supabase Edge Function: `mozaker-api` — production version **104** (ACTIVE).
- Tutor prompt version: `mozaker-tutor-v8.7`.
- This repository tracks the deployed backend TypeScript snapshot under `supabase/functions/mozaker-api/`.
- v104 adds broader school-question intent routing, independent review for recognized-subject conceptual answers, and a student-visible warning when a reviewer flags an issue that deterministic checks cannot confirm.
- No database schema, student records, provider credentials, or secrets are included in this snapshot.
- The full frontend is not included in this repository snapshot.
