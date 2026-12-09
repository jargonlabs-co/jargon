import type { ServerConfig } from '../config'
import type { DataStore } from '../store'
import type { Connection } from '../types'
import {
  createOAuthState,
  oauthRedirectUri,
  readSecrets,
  upsertConnection,
  type ProviderSecrets
} from '../connections'
import { encryptJson } from '../crypto'
import { isProduction } from '../env'

const AUTHORIZE = 'https://app.gong.io/oauth2/authorize'
const TOKEN = 'https://app.gong.io/oauth2/generate-customer-token'
const DEFAULT_API = 'https://api.gong.io'

export type GongFlow = {
  id: string
  name: string
  folderId?: string
  visibility?: string
}

function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`
}

export function isDemoGong(config: ServerConfig, conn: Connection): boolean {
  return readSecrets(conn).accessToken === 'demo-gong-token' || (!config.gong.clientId && !readSecrets(conn).extra?.accessKey)
}

export function gongAuthUrl(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  userId: string
): string {
  const state = createOAuthState(store, { orgId, userId, provider: 'gong' })
  if (!config.gong.clientId) {
    return `${config.publicUrl}/oauth/gong/callback?code=demo&state=${state.id}`
  }
  const url = new URL(AUTHORIZE)
  url.searchParams.set('client_id', config.gong.clientId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', config.gong.scopes)
  url.searchParams.set('redirect_uri', oauthRedirectUri(config, 'gong'))
  url.searchParams.set('state', state.id)
  return url.toString()
}

export async function exchangeGongCode(
  config: ServerConfig,
  code: string
): Promise<ProviderSecrets & { accountLabel: string }> {
  if (code === 'demo' || !config.gong.clientId) {
    if (isProduction()) throw new Error('Gong OAuth is not configured on this server')
    return {
      accessToken: 'demo-gong-token',
      accountLabel: 'Gong (demo)',
      extra: { apiBaseUrl: DEFAULT_API }
    }
  }
  const res = await fetch(TOKEN, {
    method: 'POST',
    headers: {
      Authorization: basicAuth(config.gong.clientId, config.gong.clientSecret),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: oauthRedirectUri(config, 'gong'),
      client_id: config.gong.clientId
    })
  })
  if (!res.ok) throw new Error(`Gong token exchange failed: ${await res.text()}`)
  const json = (await res.json()) as {
    access_token: string
    refresh_token?: string
    expires_in?: number
    api_base_url_for_customer?: string
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: json.expires_in ? Date.now() + json.expires_in * 1000 : undefined,
    extra: { apiBaseUrl: json.api_base_url_for_customer || DEFAULT_API },
    accountLabel: 'Gong'
  }
}

/** Access-key connect for customers who create API credentials in Gong (no OAuth app required). */
export function connectGongAccessKey(
  store: DataStore,
  orgId: string,
  input: { accessKey: string; accessKeySecret: string; apiBaseUrl?: string; accountLabel?: string }
): Connection {
  const accessKey = input.accessKey.trim()
  const accessKeySecret = input.accessKeySecret.trim()
  if (!accessKey || !accessKeySecret) throw new Error('Gong access key and secret are required')
  return upsertConnection(store, {
    orgId,
    provider: 'gong',
    status: 'connected',
    accountLabel: input.accountLabel?.trim() || 'Gong API key',
    secrets: {
      accessToken: accessKey,
      extra: {
        accessKey,
        accessKeySecret,
        apiBaseUrl: (input.apiBaseUrl?.trim() || DEFAULT_API).replace(/\/$/, ''),
        auth: 'basic'
      }
    },
    meta: { mode: 'live', auth: 'basic' }
  })
}

async function refreshGongToken(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  secrets: ProviderSecrets,
  fetcher: typeof fetch
): Promise<ProviderSecrets> {
  if (!secrets.refreshToken || !config.gong.clientId) {
    throw new Error('Gong needs to be reconnected in Jargon (Account → Data).')
  }
  const res = await fetcher(TOKEN, {
    method: 'POST',
    headers: {
      Authorization: basicAuth(config.gong.clientId, config.gong.clientSecret),
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: secrets.refreshToken
    })
  })
  if (!res.ok) {
    store.update((db) => {
      const row = db.connections.find((c) => c.id === conn.id)
      if (!row) return
      row.status = 'error'
      row.error = 'Reconnect Gong'
      row.updatedAt = Date.now()
    })
    throw new Error(`Gong token refresh failed (${res.status}). Reconnect Gong in Jargon.`)
  }
  const json = (await res.json()) as {
    access_token: string
    refresh_token?: string
    expires_in?: number
    api_base_url_for_customer?: string
  }
  const next: ProviderSecrets = {
    ...secrets,
    accessToken: json.access_token,
    refreshToken: json.refresh_token || secrets.refreshToken,
    expiresAt: json.expires_in ? Date.now() + json.expires_in * 1000 : undefined,
    extra: {
      ...secrets.extra,
      apiBaseUrl: json.api_base_url_for_customer || secrets.extra?.apiBaseUrl || DEFAULT_API
    }
  }
  store.update((db) => {
    const row = db.connections.find((c) => c.id === conn.id)
    if (!row) return
    row.secretsCipher = encryptJson(next)
    row.updatedAt = Date.now()
  })
  return next
}

export async function gongAuthHeaders(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  fetcher: typeof fetch = fetch
): Promise<{ headers: Record<string, string>; apiBaseUrl: string }> {
  let secrets = readSecrets(conn)
  if (isDemoGong(config, conn) && secrets.accessToken === 'demo-gong-token') {
    return { headers: { Authorization: 'Bearer demo-gong-token' }, apiBaseUrl: DEFAULT_API }
  }
  if (secrets.extra?.auth === 'basic' && secrets.extra.accessKey && secrets.extra.accessKeySecret) {
    return {
      headers: {
        Authorization: basicAuth(secrets.extra.accessKey, secrets.extra.accessKeySecret)
      },
      apiBaseUrl: secrets.extra.apiBaseUrl || DEFAULT_API
    }
  }
  if (secrets.accessToken && (!secrets.expiresAt || secrets.expiresAt - 60_000 > Date.now())) {
    return {
      headers: { Authorization: `Bearer ${secrets.accessToken}` },
      apiBaseUrl: secrets.extra?.apiBaseUrl || DEFAULT_API
    }
  }
  secrets = await refreshGongToken(store, config, conn, secrets, fetcher)
  return {
    headers: { Authorization: `Bearer ${secrets.accessToken}` },
    apiBaseUrl: secrets.extra?.apiBaseUrl || DEFAULT_API
  }
}

export function finishGongOAuthHtml(config: ServerConfig, ok: boolean, message: string): string {
  const next = `${config.appUrl}/`
  return `<!doctype html><html><body style="font-family:system-ui;padding:40px">
  <h2>${ok ? 'Gong connected' : 'Gong connection failed'}</h2>
  <p>${message}</p>
  <p>Returning to Jargon…</p>
  <script>location.href=${JSON.stringify(next)}</script>
  <p><a href="${next}">Open Jargon</a></p>
  </body></html>`
}

export async function listGongFlows(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  ownerEmail: string,
  fetcher: typeof fetch = fetch
): Promise<GongFlow[]> {
  if (isDemoGong(config, conn) && readSecrets(conn).accessToken === 'demo-gong-token') {
    return [
      { id: 'demo-flow-1', name: 'Outbound demo flow', visibility: 'company' },
      { id: 'demo-flow-2', name: 'Inbound follow-up', visibility: 'company' }
    ]
  }
  const { headers, apiBaseUrl } = await gongAuthHeaders(store, config, conn, fetcher)
  const url = new URL(`${apiBaseUrl}/v2/flows`)
  if (ownerEmail.trim()) url.searchParams.set('flowOwnerEmail', ownerEmail.trim())
  const res = await fetcher(url, { headers })
  if (!res.ok) throw new Error(`Gong flows failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
  const json = (await res.json()) as {
    flows?: Array<{ id?: string | number; name?: string; folderId?: string; visibilityType?: string }>
  }
  return (json.flows ?? [])
    .filter((f) => f.id != null && f.name)
    .map((f) => ({
      id: String(f.id),
      name: String(f.name),
      folderId: f.folderId ? String(f.folderId) : undefined,
      visibility: f.visibilityType
    }))
}

/**
 * Assign CRM contact/lead IDs to a Gong Engage flow.
 * Gong requires CRM IDs (HubSpot or Salesforce ids Gong already syncs).
 */
export async function assignGongFlowProspects(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  input: {
    flowId: string
    crmProspectIds: string[]
    flowInstanceOwnerEmail: string
  },
  fetcher: typeof fetch = fetch
): Promise<{ assigned: number; errors: string[] }> {
  const ids = [...new Set(input.crmProspectIds.map((id) => id.trim()).filter(Boolean))]
  if (!ids.length) return { assigned: 0, errors: ['No CRM ids to assign'] }
  if (isDemoGong(config, conn) && readSecrets(conn).accessToken === 'demo-gong-token') {
    return { assigned: ids.length, errors: [] }
  }
  const { headers, apiBaseUrl } = await gongAuthHeaders(store, config, conn, fetcher)
  const res = await fetcher(`${apiBaseUrl}/v2/flows/prospects/assign`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      flowId: input.flowId,
      crmProspectsIds: ids.slice(0, 100),
      flowInstanceOwnerEmail: input.flowInstanceOwnerEmail
    })
  })
  if (!res.ok) {
    return { assigned: 0, errors: [`Gong assign failed (${res.status}): ${(await res.text()).slice(0, 300)}`] }
  }
  const json = (await res.json()) as {
    flowInstances?: unknown[]
    errors?: Array<{ message?: string }>
  }
  const errors = (json.errors ?? []).map((e) => e.message || 'assign error').filter(Boolean)
  const assigned = Array.isArray(json.flowInstances) ? json.flowInstances.length : ids.length - errors.length
  return { assigned: Math.max(0, assigned), errors }
}
