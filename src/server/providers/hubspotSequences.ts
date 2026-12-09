import type { ServerConfig } from '../config'
import type { DataStore } from '../store'
import type { Connection } from '../types'
import { hubspotAccessToken, isDemoHubSpot } from './hubspot'

const SEQUENCES = 'https://api.hubapi.com/automation/v4/sequences'
const ENROLLMENTS = 'https://api.hubapi.com/automation/v4/sequences/enrollments'
const OWNERS = 'https://api.hubapi.com/crm/v3/owners'

export type HubSpotSequence = {
  id: string
  name: string
  folderId?: string
}

export async function listHubSpotSequences(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  userId: string,
  fetcher: typeof fetch = fetch
): Promise<HubSpotSequence[]> {
  if (isDemoHubSpot(config, conn)) {
    return [
      { id: 'demo-seq-1', name: 'Outbound demo sequence' },
      { id: 'demo-seq-2', name: 'Meeting follow-up' }
    ]
  }
  const token = await hubspotAccessToken(store, config, conn, fetcher)
  const url = new URL(SEQUENCES)
  if (userId.trim()) url.searchParams.set('userId', userId.trim())
  const res = await fetcher(url, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(`HubSpot sequences failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
  const json = (await res.json()) as {
    results?: Array<{ id?: string | number; name?: string; folderId?: string }>
  }
  return (json.results ?? [])
    .filter((row) => row.id != null && row.name)
    .map((row) => ({
      id: String(row.id),
      name: String(row.name),
      folderId: row.folderId ? String(row.folderId) : undefined
    }))
}

/** Resolve the HubSpot user id for sequence enrollment (query param), preferring a matching owner email. */
export async function resolveHubSpotSequenceUserId(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  ownerEmail: string | undefined,
  fetcher: typeof fetch = fetch
): Promise<string | null> {
  if (isDemoHubSpot(config, conn)) return 'demo-user'
  const token = await hubspotAccessToken(store, config, conn, fetcher)
  const res = await fetcher(`${OWNERS}?limit=100&archived=false`, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (!res.ok) return null
  const json = (await res.json()) as {
    results?: Array<{ id?: string | number; email?: string; userId?: number | string }>
  }
  const owners = json.results ?? []
  const email = ownerEmail?.trim().toLowerCase()
  const match = email
    ? owners.find((o) => o.email?.trim().toLowerCase() === email)
    : owners[0]
  if (!match) return null
  if (match.userId != null) return String(match.userId)
  if (match.id != null) return String(match.id)
  return null
}

export async function enrollHubSpotSequence(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  input: {
    contactId: string
    sequenceId: string
    senderEmail: string
    userId: string
  },
  fetcher: typeof fetch = fetch
): Promise<{ ok: true; enrollmentId?: string } | { ok: false; error: string }> {
  if (isDemoHubSpot(config, conn)) {
    return { ok: true, enrollmentId: `demo-enroll-${input.contactId}` }
  }
  const token = await hubspotAccessToken(store, config, conn, fetcher)
  const url = new URL(ENROLLMENTS)
  url.searchParams.set('userId', input.userId)
  const res = await fetcher(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contactId: input.contactId,
      sequenceId: input.sequenceId,
      senderEmail: input.senderEmail
    })
  })
  if (!res.ok) {
    return { ok: false, error: `HubSpot sequence enroll failed (${res.status}): ${(await res.text()).slice(0, 300)}` }
  }
  const json = (await res.json()) as { id?: string }
  return { ok: true, enrollmentId: json.id ? String(json.id) : undefined }
}
