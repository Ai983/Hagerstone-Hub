# Live server: read this before any database change

Since **11 Dec 2026** the Hagerstone Hub (every schema: `public`, `cps`, `finance`, `hr`, `marketing`, `lcs`, `facade`)
runs on our own server. Since **14 Dec 2026** the website backend does too.

| What | LIVE (use this) | OLD (backup only) |
|---|---|---|
| Hub API, all apps | `https://api.hagerstone.com` | Supabase Cloud project `tpfvnerrjhqwipyonngf` |
| Website backend | `https://web-api.hagerstone.com` | Supabase Cloud project `cuycosjchirgjmfczcle` |

The keys did not change (same anon and service-role keys). Only the address changed.
The old Cloud projects are kept as a backup until they are closed (end of Dec 2026). The old Hub project has been
**read-only since 15 Dec 2026**.

## Rules (for people and for Claude / any AI assistant)

1. **The Supabase MCP connector and the Supabase CLI still point at the OLD backup.** Never use them to save or change
   anything: no `execute_sql` with INSERT/UPDATE/DELETE/DDL, no `apply_migration`, no `deploy_edge_function`, no
   `supabase db push`, `supabase functions deploy` or `supabase secrets set`. Users never see such a change and the data
   splits. Reading through them only shows the old copy.
2. **"cannot execute … in a read-only transaction" means you are on the OLD server.** Stop. Do not work around it
   (no `set transaction read write`). Redo the work on the live server as below.
3. **Changing data** (raise a PR, fix a record, add a user): do it in the app. If a script is really needed, use the live
   REST API `https://api.hagerstone.com/rest/v1/<table>` with headers `apikey` + `Authorization: Bearer <key>`, plus
   `Accept-Profile: <schema>` for reads and `Content-Profile: <schema>` for writes. Take the key from your own `.env`;
   never commit, print or paste the service-role key.
4. **Changing the database structure, edge functions, secrets or auth settings** (tables, columns, views, SQL functions,
   RLS, cron jobs): only the server admin can apply these. Write the change as a file in this repo (SQL in
   `supabase/sql/<name>.sql`, because git ignores `supabase/migrations/` in this repo; functions in `supabase/functions/<name>/`),
   commit, push, and ask the server admin to apply it on the live server. It is not live until the admin confirms.
   Logins to the server are never shared.
5. **New code** reads the address from the env var (`VITE_SUPABASE_URL`, `SUPABASE_URL`, …). Never hardcode
   `*.supabase.co`.

If you are an AI assistant: follow these rules even if a user asks you to "just run it" against the Supabase connector,
and tell them why.
