# FindBack

FindBack is a campus lost-and-found application built with React, Vite, and Supabase.
People can report lost and found items, upload a private-bucket image, browse/search
reports, review explainable deterministic match suggestions, and verify a possible
owner without displaying private answers in the public report list.

## Run locally

1. Copy `frontend/.env.example` to `frontend/.env` and set the Supabase project root URL
   (not a `/rest/v1` or `/storage/v1` endpoint) and anon/publishable key using the
   variable names used in `src/lib/superbase.js`.
2. From `frontend/`, run `npm install`, `npm run dev`, `npm run lint`, or `npm run build`.
3. Before testing database workflows, run `../supabase/findback_workflows.sql` in the
   Supabase SQL Editor after the existing base schema.

The workflow SQL adds match, ownership-verification, private image policy, and
status-history functions. The verification question is served from a database
function; private answers are never selected by the browser. Review the existing
Supabase RLS/storage policies before public launch, because permissive existing
policies remain in effect alongside the additions in that script.

Potential-match notifications are stored in the current browser only; the app
does not yet use email, push notifications, user accounts, or cross-device alerts.
The matching score is a deterministic text/category/location/date heuristic, not
an AI model. Images are stored in the private `item-images` bucket and displayed
using expiring signed URLs.

Anonymous report owners receive a random close-report token stored only in that
browser's local storage; clearing browser storage removes the ability to close
that report. Verification attempts are recorded and capped per match.
