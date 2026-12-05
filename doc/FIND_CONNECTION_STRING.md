# How to Find Your MongoDB Atlas Connection String

## Step-by-step

1. Go to https://cloud.mongodb.com and sign in
2. Open the correct cluster:
   - **Production**: `chickenloop-db.iskyisd.mongodb.net`
   - **Development** (when provisioned): the cluster hosting `chickenloop_dev`
3. Click **Connect** → **Connect your application**
4. Copy the connection string template (it contains `<password>` placeholders)
5. Replace username/password from the password manager
6. Ensure the path includes the intended database (`/chickenloop` or `/chickenloop_dev`)

## Store the URI safely

- Local: `.env.local` (gitignored)
- Production: Vercel Environment Variables
- **Never** commit connection strings or passwords to Git
- **Never** paste production write credentials into chat logs or tracked docs

## Users (reference)

| Purpose | Typical username | Database |
|---------|------------------|----------|
| Vercel Production | `chickenloop-production` | `chickenloop` |
| Local development | `chickenloop-development` | `chickenloop_dev` |
| Read-only audits | `chickenloop-audit` | `chickenloop` |
