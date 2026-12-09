# Customer data and privacy — where it stands

Status as of 2026-12-08. This is the current product behavior in code, not a customer-facing privacy policy.

Jargon keeps a working copy of the people a sequence will use. The source Claude read (a warehouse, CRM, Snowflake, Tray, or any other connector) stays the system of record. Jargon does not re-query that connector when a later step runs.

## Where the copy lives

Production stores everything in the Postgres database on `DATABASE_URL` (the product database on Railway, separate from any customer warehouse).

| Table | What it holds |
| --- | --- |
| `jargon_records` | One row per record. A person is `collection = 'contacts'`. `org_id` is the workspace. `data` is the full contact as JSON, including every source column. Messages, calls, steps, sequences, activities, and connections are other collections in the same table. |
| `jargon_state` | Ownership of the writer process. The old single-blob row is left in place after the move to `jargon_records`. |
| `jargon_state_snapshots` | Full copies of all workspaces: one at each boot and one each day, 14 kept of each, plus a snapshot taken before a restore. |

The API loads every workspace into memory on boot and serves reads from that copy. One process owns the database. A second replica is fenced off.

Without `DATABASE_URL`, local development writes the same document to `data/jargon-db.json` (or `JARGON_DB_PATH`). Production refuses to start on that file.

## What a pulled person contains

Each contact stores identity fields (name, company, title, one email, one phone, city, LinkedIn, domain, industry, company size, revenue) and every other column on `attrs`. Sequence status and the current step sit on the same row. Imported connector rows are saved with `source: 'manual'`.

One ingest call keeps 100 people. Each field value is kept up to 100,000 characters. A list field keeps up to 200 items, including nested objects.

## How people get in

1. **Claude.** `import_list`, `deploy_tool`, `add_contacts`, and `upsert_enrichment` take rows another Claude connector already returned (or a pasted table). Those rows are written into `jargon_records`.
2. **HubSpot, from the account.** Connecting HubSpot, or `POST /connections/hubspot/sync`, copies up to 100 HubSpot contacts into the workspace's projects.
3. **Railway or a Postgres URL, from the account.** `POST /connections/railway/sync` and the Postgres connection read the bound table and write those rows into the same contact store. The warehouse URL is stored with the connection secret.

Deploy from Claude does not open HubSpot, Railway, or Postgres on its own. Those copies happen only when the account connects them or a sync route runs.

## What else is stored

- **Sequence copy and sends.** Step subject and body, and each email or LinkedIn message (subject, body, status, provider ids), live in `jargon_records`. Reply polling stores a short snippet on an activity.
- **Calls.** A call row stores the contact, the number dialed, timing, and the outcome. Jargon does not store a recording or a transcript.
- **Connection secrets.** HubSpot tokens, Gmail and Outlook tokens, Railway tokens, and a customer Postgres URL are AES-256-GCM ciphertext (`secretsCipher`), keyed by `JARGON_ENCRYPTION_KEY`. Production will not boot with a missing or dev key. Contact and message JSON is stored in plaintext.
- **Account login.** Email and password live in Supabase Auth. Jargon stores the user id, name, and workspace membership.
- **Billing.** Stripe customer id and credit ledger. When Supabase billing is on, ledger rows live in Supabase (`credit_ledger` and related tables), not only in `jargon_records`.
- **Suppressions.** Per-workspace blocks for email, domain, phone, and LinkedIn. Hard bounces from the shared sending pool are stored with `orgId: null` and apply to every workspace.

## Who can read it

API, CLI, and Claude MCP calls resolve the signed-in workspace and look up that workspace's rows. A member can export the workspace with `GET /account/export` (Settings → Your data). The export includes contacts, messages, and the other workspace records. It omits connection secrets, sessions, and OAuth tokens.

The Claude connector returns people and their fields in tool results, so those values are in the Claude conversation that asked for them.

Ops can read the database, the in-memory copy, and the snapshots. `/health` reports only `{ ok, storage }`. `/health/details` requires `JARGON_ADMIN_TOKEN`.

## What leaves Jargon

| Destination | What is sent |
| --- | --- |
| The customer's Gmail or Outlook mailbox | Email subject and body, from the mailbox they connected. With no mailbox, sends can use the shared pool. |
| Plivo | The number dialed and call control. Jargon does not send a recording. |
| HeyReach | LinkedIn note and profile, on Jargon's HeyReach account. Customers do not bring a HeyReach key. |
| HubSpot, when that workspace has it connected and writeback is on | Sent emails, completed calls (outcome, duration, notes), notes, and meetings. People who did not come from HubSpot are matched by email and created there if missing. `meta.writeback = 'off'` stops this. The outbox keeps the payload until HubSpot accepts it. |
| HubSpot / Gong / Salesforce, when the user calls `push_sequence` | Contact upsert (as needed) and enrollment into a named HubSpot sequence, Gong Engage flow, or Salesforce cadence. Mapping ids are stored on the contact (`hubspot_id`, `salesforce_id`, `gong_crm_id`, sequence ids). |
| Stripe | Billing identity for the workspace. Prospect rows are not sent. |
| Supabase | The member's login. Prospect rows are not sent. |

Gong and Salesforce connections store OAuth or API credentials the same way as HubSpot (`secretsCipher`). See `docs/EXTERNAL-SEQUENCERS.md`.

## Export and deletion

`DELETE /account` requires a signed-in session (not an API key) and the workspace name typed back. It is refused while a paid plan is still active.

Deletion revokes mailbox tokens, removes the workspace's rows from `jargon_records`, and deletes the Supabase login of members who belong to no other workspace.

These copies remain:

- Snapshots in `jargon_state_snapshots` until they age out (14 boot, 14 daily).
- Railway volume backups of that Postgres database, if they are turned on.
- Global hard-bounce addresses (`orgId: null`).
- The Stripe customer, and Supabase billing ledger rows when that billing store is in use.

## Gaps

- All workspaces share one database and one in-memory copy. Isolation is by `org_id` on each query, not by a separate database.
- Prospect and message bodies are plaintext JSON. Only connection secrets are encrypted.
- A deleted workspace is still inside existing snapshots and any off-site backup of the database.
- A hard-bounced address from the shared pool is visible to the suppression check of every workspace.
- The API process holds every workspace's contacts in memory for the life of the process.
- Team roles are not enforced. The first membership is the workspace, and every member of it can export its data.
