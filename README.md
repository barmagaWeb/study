# Mozaker

This repository currently tracks the production Supabase migration history for Mozaker.

## Latest database migration

- `supabase/migrations/20261216210000_room_requests_invites_chat.sql`
- Adds approval-based room joining, join requests, limited-use invite links, and persistent room chat.
- Uses service-role-only access for the new tables and guarded database functions.
- Applied to the connected production project and verified after deployment.

## Source snapshot status

The uploaded `Mozaker-site-final(1).zip` was inspected. Its full application source tree has not yet been committed to this repository; this repository currently contains the database migration and this status file only. The local SQLite database files are intentionally not committed, to avoid publishing local or sample data.

## Production safety

Existing user records and existing tables were preserved. The migration is additive and does not replace the live database with the SQLite files from the archive.
