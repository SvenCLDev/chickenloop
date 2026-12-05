# Local vs Production MongoDB

## Important: do not share one writable URI

**Local development** and **Vercel Production** must use **different** databases.

| Environment | Variable | Target |
|-------------|----------|--------|
| Local app / write scripts | `MONGODB_URI` | `chickenloop_dev` (user `chickenloop-development`) |
| Local read-only prod audits | `MONGODB_AUDIT_URI` | `chickenloop` on `chickenloop-db.iskyisd.mongodb.net` (user `chickenloop-audit`) |
| Vercel Production | `MONGODB_URI` | `chickenloop` on `chickenloop-db.iskyisd.mongodb.net` (user `chickenloop-production`) |

Do **not** copy a local development URI into Vercel Production.
Do **not** point local `MONGODB_URI` at production with a write-capable user.

Secrets live in `.env.local` (gitignored) and the Vercel dashboard / password manager — never in Git.

## Updating Vercel environment variables

1. Open the Vercel project → Settings → Environment Variables
2. Set Production `MONGODB_URI` to the production connection string from Atlas (password manager)
3. Redeploy Production after changes
4. Prefer the dashboard over sync scripts that push local env to Production

## Legacy note

Older docs referred to a shared Atlas cluster (`<LEGACY_CLUSTER_HOST>`) used by local and Vercel together. That model is **retired**. Treat that cluster as obsolete.
