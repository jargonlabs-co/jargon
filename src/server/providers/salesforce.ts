import type { ServerConfig } from '../config'
import type { DataStore } from '../store'
import type { Connection } from '../types'
import { createOAuthState, oauthRedirectUri, readSecrets, type ProviderSecrets } from '../connections'
import { encryptJson } from '../crypto'
import { isProduction } from '../env'

const API_VERSION = 'v59.0'

export type SalesforceCadence = {
  id: string
  name: string
  state?: string
}

function splitName(name: string): { FirstName?: string; LastName: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return { LastName: 'Unknown' }
  if (parts.length === 1) return { LastName: parts[0] }
  return { FirstName: parts[0], LastName: parts.slice(1).join(' ') }
}

export function isDemoSalesforce(config: ServerConfig, conn: Connection): boolean {
  return readSecrets(conn).accessToken === 'demo-salesforce-token' || !config.salesforce.clientId
}

export function salesforceAuthUrl(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  userId: string
): string {
  const state = createOAuthState(store, { orgId, userId, provider: 'salesforce' })
  if (!config.salesforce.clientId) {
    return `${config.publicUrl}/oauth/salesforce/callback?code=demo&state=${state.id}`
  }
  const url = new URL(`${config.salesforce.loginUrl}/services/oauth2/authorize`)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.salesforce.clientId)
  url.searchParams.set('redirect_uri', oauthRedirectUri(config, 'salesforce'))
  url.searchParams.set('scope', config.salesforce.scopes)
  url.searchParams.set('state', state.id)
  return url.toString()
}

export async function exchangeSalesforceCode(
  config: ServerConfig,
  code: string
): Promise<ProviderSecrets & { accountLabel: string }> {
  if (code === 'demo' || !config.salesforce.clientId) {
    if (isProduction()) throw new Error('Salesforce OAuth is not configured on this server')
    return {
      accessToken: 'demo-salesforce-token',
      accountLabel: 'Salesforce (demo)',
      extra: { instanceUrl: 'https://example.my.salesforce.com', apiVersion: API_VERSION }
    }
  }
  const res = await fetch(`${config.salesforce.loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.salesforce.clientId,
      client_secret: config.salesforce.clientSecret,
      redirect_uri: oauthRedirectUri(config, 'salesforce'),
      code
    })
  })
  if (!res.ok) throw new Error(`Salesforce token exchange failed: ${await res.text()}`)
  const json = (await res.json()) as {
    access_token: string
    refresh_token?: string
    instance_url?: string
    issued_at?: string
    token_type?: string
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    tokenType: json.token_type,
    extra: {
      instanceUrl: (json.instance_url || '').replace(/\/$/, ''),
      apiVersion: API_VERSION
    },
    accountLabel: json.instance_url ? new URL(json.instance_url).host : 'Salesforce'
  }
}

export function finishSalesforceOAuthHtml(config: ServerConfig, ok: boolean, message: string): string {
  const next = `${config.appUrl}/`
  return `<!doctype html><html><body style="font-family:system-ui;padding:40px">
  <h2>${ok ? 'Salesforce connected' : 'Salesforce connection failed'}</h2>
  <p>${message}</p>
  <p>Returning to Jargon…</p>
  <script>location.href=${JSON.stringify(next)}</script>
  <p><a href="${next}">Open Jargon</a></p>
  </body></html>`
}

export async function salesforceAccessToken(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  fetcher: typeof fetch = fetch
): Promise<{ token: string; instanceUrl: string }> {
  const secrets = readSecrets(conn)
  const instanceUrl = secrets.extra?.instanceUrl || ''
  if (isDemoSalesforce(config, conn)) {
    return { token: secrets.accessToken, instanceUrl: instanceUrl || 'https://example.my.salesforce.com' }
  }
  if (!instanceUrl) throw new Error('Salesforce instance URL missing — reconnect Salesforce')
  if (secrets.accessToken && (!secrets.expiresAt || secrets.expiresAt - 60_000 > Date.now())) {
    return { token: secrets.accessToken, instanceUrl }
  }
  if (!secrets.refreshToken) {
    store.update((db) => {
      const row = db.connections.find((c) => c.id === conn.id)
      if (!row) return
      row.status = 'error'
      row.error = 'Reconnect Salesforce'
      row.updatedAt = Date.now()
    })
    throw new Error('Salesforce needs to be reconnected in Jargon (Account → Data).')
  }
  const res = await fetcher(`${config.salesforce.loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: config.salesforce.clientId,
      client_secret: config.salesforce.clientSecret,
      refresh_token: secrets.refreshToken
    })
  })
  if (!res.ok) {
    store.update((db) => {
      const row = db.connections.find((c) => c.id === conn.id)
      if (!row) return
      row.status = 'error'
      row.error = 'Reconnect Salesforce'
      row.updatedAt = Date.now()
    })
    throw new Error(`Salesforce token refresh failed (${res.status}). Reconnect Salesforce.`)
  }
  const json = (await res.json()) as {
    access_token: string
    instance_url?: string
    issued_at?: string
  }
  const next: ProviderSecrets = {
    ...secrets,
    accessToken: json.access_token,
    expiresAt: Date.now() + 2 * 60 * 60 * 1000,
    extra: {
      ...secrets.extra,
      instanceUrl: (json.instance_url || instanceUrl).replace(/\/$/, ''),
      apiVersion: secrets.extra?.apiVersion || API_VERSION
    }
  }
  store.update((db) => {
    const row = db.connections.find((c) => c.id === conn.id)
    if (!row) return
    row.secretsCipher = encryptJson(next)
    row.updatedAt = Date.now()
  })
  return { token: next.accessToken, instanceUrl: next.extra!.instanceUrl! }
}

export async function listSalesforceCadences(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  fetcher: typeof fetch = fetch
): Promise<SalesforceCadence[]> {
  if (isDemoSalesforce(config, conn)) {
    return [
      { id: 'demo-cadence-1', name: 'Outbound demo cadence', state: 'Active' },
      { id: 'demo-cadence-2', name: 'Nurture', state: 'Active' }
    ]
  }
  const { token, instanceUrl } = await salesforceAccessToken(store, config, conn, fetcher)
  const soql = encodeURIComponent(
    "SELECT Id, Name, State FROM ActionCadence WHERE State = 'Active' ORDER BY Name LIMIT 100"
  )
  const res = await fetcher(`${instanceUrl}/services/data/${API_VERSION}/query?q=${soql}`, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (!res.ok) throw new Error(`Salesforce cadences failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
  const json = (await res.json()) as {
    records?: Array<{ Id?: string; Name?: string; State?: string }>
  }
  return (json.records ?? [])
    .filter((r) => r.Id && r.Name)
    .map((r) => ({ id: String(r.Id), name: String(r.Name), state: r.State }))
}

/** Find or create a Contact by email. Returns the Salesforce Contact Id. */
export async function upsertSalesforceContact(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  contact: { email: string; name: string; company?: string; title?: string; phone?: string },
  fetcher: typeof fetch = fetch
): Promise<string | null> {
  const email = contact.email.trim()
  if (!email) return null
  if (isDemoSalesforce(config, conn)) return `003DEMO${Buffer.from(email).toString('hex').slice(0, 12)}`
  const { token, instanceUrl } = await salesforceAccessToken(store, config, conn, fetcher)
  const soql = encodeURIComponent(`SELECT Id FROM Contact WHERE Email = '${email.replace(/'/g, "\\'")}' LIMIT 1`)
  const search = await fetcher(`${instanceUrl}/services/data/${API_VERSION}/query?q=${soql}`, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (search.ok) {
    const json = (await search.json()) as { records?: Array<{ Id?: string }> }
    const found = json.records?.[0]?.Id
    if (found) return String(found)
  }
  const created = await fetcher(`${instanceUrl}/services/data/${API_VERSION}/sobjects/Contact`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...splitName(contact.name),
      Email: email,
      ...(contact.title?.trim() ? { Title: contact.title.trim() } : {}),
      ...(contact.phone?.trim() ? { Phone: contact.phone.trim() } : {})
    })
  })
  if (!created.ok) {
    if (created.status === 401 || created.status === 403) {
      throw new Error(`Salesforce contact create failed (${created.status})`)
    }
    return null
  }
  const json = (await created.json()) as { id?: string }
  return json.id ? String(json.id) : null
}

export async function assignSalesforceCadence(
  store: DataStore,
  config: ServerConfig,
  conn: Connection,
  input: {
    salesCadenceNameOrId: string
    targetId: string
    userId?: string
  },
  fetcher: typeof fetch = fetch
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (isDemoSalesforce(config, conn)) return { ok: true }
  const { token, instanceUrl } = await salesforceAccessToken(store, config, conn, fetcher)
  const res = await fetcher(
    `${instanceUrl}/services/data/${API_VERSION}/actions/standard/assignTargetToSalesCadence`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputs: [
          {
            salesCadenceNameOrId: input.salesCadenceNameOrId,
            targetId: input.targetId,
            ...(input.userId ? { userId: input.userId } : {})
          }
        ]
      })
    }
  )
  if (!res.ok) {
    return { ok: false, error: `Salesforce cadence enroll failed (${res.status}): ${(await res.text()).slice(0, 300)}` }
  }
  const json = (await res.json()) as Array<{ isSuccess?: boolean; errors?: Array<{ message?: string }> }>
  const row = Array.isArray(json) ? json[0] : undefined
  if (row && row.isSuccess === false) {
    return { ok: false, error: row.errors?.[0]?.message || 'Cadence enrollment failed' }
  }
  return { ok: true }
}
