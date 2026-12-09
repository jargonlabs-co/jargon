# External sequencer push (Gong, Salesforce, HubSpot)

## What this does

After people are in a Jargon workspace and a sequence exists, the customer can **enroll those same people into a sequence they already run** in:

- **Gong Engage** (flows)
- **Salesforce Sales Engagement** (cadences)
- **HubSpot Sequences**

Jargon does not replace those tools as the sender of record for that push. It creates/matches the person in the destination CRM when needed, then enrolls them into the named external sequence.

## Code that ships this

| Area | Files |
| --- | --- |
| Types / store | `ConnectionProvider` includes `gong` + `salesforce`; `sequencerEnrollOutbox` in `src/server/types.ts`, `src/server/store.ts` |
| Config | `gong` + `salesforce` blocks in `src/server/config.ts`; env keys in `.env.example` |
| Providers | `src/server/providers/gong.ts`, `salesforce.ts`, `hubspotSequences.ts` |
| Push + outbox | `src/server/sequencerPush.ts` (queue + immediate flush + scheduler flush) |
| Scheduler | `flushSequencerEnrollOutbox` in `src/server/scheduler.ts` |
| HTTP | Session: `/connections/gong|salesforce/start`, `/oauth/gong|salesforce/callback`, `POST /connections/gong/credentials`. API: `GET /v1/integrations/:provider/sequences`, `POST /v1/projects/:id/push-sequence` |
| MCP tools | `connect_gong`, `connect_salesforce`, `connect_hubspot`, `list_external_sequences`, `push_sequence` |

## MCP flow

1. `connect_gong` / `connect_salesforce` / `connect_hubspot` → user authorizes (or Gong API key).
2. `list_external_sequences` with `provider` (+ `ownerEmail` for Gong/HubSpot).
3. `push_sequence` with `projectId`, `provider`, `externalSequenceId`, and `ownerEmail` when required.

## Provider specifics

### Gong
- Enroll API: `POST /v2/flows/prospects/assign` with **CRM prospect ids** (HubSpot or Salesforce ids Gong already syncs).
- Jargon resolves a CRM id from `attrs.hubspot_id` / `attrs.salesforce_id` / `externalId`, or creates the person in a connected HubSpot or Salesforce account first.
- Requires `ownerEmail` (Engage user who owns the flow to-dos).
- Connect via OAuth (needs Gong Collective app credentials on the API) **or** paste Access Key + Secret (`connect_gong` / `POST /connections/gong/credentials`).

### Salesforce
- Upserts a Contact by email, then `POST .../actions/standard/assignTargetToSalesCadence`.
- Org needs Sales Engagement enabled; the authorizing user needs cadence permissions.
- Optional `ownerUserId` = Salesforce user who owns the cadence work.

### HubSpot
- Upserts/matches a contact, then `POST /automation/v4/sequences/enrollments?userId=…`.
- Requires Sales Hub Professional+ (or Service Hub Pro+) seats for Sequences API.
- Requires `ownerEmail` = connected HubSpot sender mailbox.
- OAuth scopes must include `automation.sequences.read` and `automation.sequences.enrollments.write`. Existing HubSpot connections must **reconnect** to grant those scopes.

## What you need to configure after deploy

### 1. Environment on the API service
```bash
# HubSpot — add sequence scopes; existing portals must reconnect
HUBSPOT_CLIENT_ID=…
HUBSPOT_CLIENT_SECRET=…
HUBSPOT_SCOPES=… automation.sequences.read automation.sequences.enrollments.write

# Gong OAuth (optional if customers only use API keys)
GONG_CLIENT_ID=…
GONG_CLIENT_SECRET=…
# Redirect: ${JARGON_PUBLIC_URL}/oauth/gong/callback
# Scopes: api:flows:read api:flows:write api:users:read

# Salesforce Connected App
SALESFORCE_CLIENT_ID=…
SALESFORCE_CLIENT_SECRET=…
# Callback: ${JARGON_PUBLIC_URL}/oauth/salesforce/callback
# Scopes: api refresh_token offline_access
# Optional: SALESFORCE_LOGIN_URL=https://test.salesforce.com for sandboxes
```

### 2. Vendor consoles
- **Gong:** Create a Collective / API integration (or document that customers create Company Settings → API access keys and paste them into Jargon). Add redirect URI. Request `api:flows:read` + `api:flows:write`.
- **Salesforce:** Create a Connected App with the callback URL above; enable OAuth; allow the API to run as users who can enroll cadences.
- **HubSpot:** Update the existing app scopes; ask customers who already connected HubSpot to reconnect once.

### 3. Product / UX follow-ups (not required for API + MCP)
- Account → Data UI tiles for Gong and Salesforce (OAuth / API key forms).
- “Push to sequencer” control in the sequence overview that calls the same `push_sequence` path.
- Map existing HubSpot writeback so activity continues after external enroll (already works when HubSpot is connected).

## Limits to know
- Gong cannot enroll without a CRM id Gong recognizes; HubSpot or Salesforce must be connected (or ids must already be on the contact).
- HubSpot sequence enroll is seat-gated by HubSpot.
- Salesforce cadence enroll fails if Sales Engagement is off or the user lacks permission.
- Push enrolls into the **existing** external sequence; it does not recreate Jargon’s day ladder as new steps inside Gong/SF/HubSpot.
