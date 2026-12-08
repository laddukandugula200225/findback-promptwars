# FindBack

**Find it. Verify it. Bring it back.**

FindBack is a campus lost-and-found recovery desk built to make matching useful
without treating a match score as proof of ownership. Reports are compared using
their public descriptions, category, location, and date. Claimants must answer a
private ownership question before a return can be recorded.

## What makes it different

- **Campus Pulse:** counts, leading categories and locations, and seven-day report
  cadence are calculated from loaded reports—not hard-coded demo statistics.
- **Explainable match briefs:** show the public signals behind a deterministic
  confidence score and keep private answers out of the public interface.
- **Recovery workflow:** supports pending verification, verified ownership,
  returned items, owner-requested closure, and status history.
- **Private image storage:** report photos use the existing private Supabase
  `item-images` bucket and expiring signed URLs.

## Run locally

**Live demo:** [findback-promptwars.vercel.app](https://findback-promptwars.vercel.app/)

1. Copy `frontend/.env.example` to `frontend/.env` and add the Supabase project
   root URL and anon/publishable key.
2. In the Supabase SQL Editor, run [`supabase/findback_workflows.sql`](./supabase/findback_workflows.sql)
   after the existing FindBack schema. This enables the safe report view,
   server-side report/match/verification workflows, storage policies, and status
   history.
3. Run the frontend:

   ```powershell
   cd frontend
   npm install
   npm run dev
   ```

   Use `npm run lint` and `npm run build` for checks.

## Deploy changes

The Vercel project is linked to `frontend`. From that directory, run:

```powershell
npm run deploy
```

This builds and publishes the current local frontend to the production URL.

## Passwordless sign-in

FindBack sends a Supabase email sign-in link; users must open the link to verify
their email. In Supabase **Authentication → URL Configuration**, allow both
`https://findback-promptwars.vercel.app/**` and `http://localhost:5173/**` as
redirect URLs. The signed-in email then appears in the navigation.

## Trust and current limits

Private ownership answers are not selected by public report queries; verification
is handled by database functions. Anonymous report owners can close a report from
the browser that created it; clearing that browser's local storage removes its
owner token. Notifications are browser-local, not email or push notifications.
Matching is a deterministic heuristic, not an AI model. The live frontend is
deployed on Vercel; reporting and recovery actions require the Supabase workflow
SQL above to be applied to the configured project.

Review the Supabase policies and bucket permissions before treating the service
as production-ready.
