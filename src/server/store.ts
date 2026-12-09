import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { Database } from './types'
import { isProduction } from './env'

export interface DataStore {
  get db(): Database
  persist(next?: Database): void
  update(mutator: (db: Database) => void): Database
  /** Wait for pending durable writes (Postgres). No-op for JsonStore. */
  flush?(): Promise<void>
  /** False once another process owns the state (Postgres). Absent means always the writer. */
  isWriter?(): Promise<boolean>
}

const EMPTY: Database = {
  users: [],
  orgs: [],
  memberships: [],
  sessions: [],
  apiKeys: [],
  subscriptions: [],
  orgBilling: [],
  creditWallets: [],
  creditLots: [],
  creditLedger: [],
  usageDaily: [],
  connections: [],
  oauthStates: [],
  projects: [],
  campaigns: [],
  sequences: [],
  steps: [],
  contacts: [],
  calls: [],
  messages: [],
  activities: [],
  idempotencyRecords: [],
  rateWindows: [],
  poolAssignments: [],
  mcpOAuthClients: [],
  mcpAuthCodes: [],
  mcpAccessTokens: [],
  suppressions: [],
  hubspotOutbox: [],
  sequencerEnrollOutbox: []
}

function migrateDb(raw: Partial<Database>): Database {
  const db: Database = { ...structuredClone(EMPTY), ...raw } as Database
  if (!db.apiKeys) db.apiKeys = []
  if (!db.subscriptions) db.subscriptions = []
  if (!db.orgBilling) db.orgBilling = []
  if (!db.creditWallets) db.creditWallets = []
  if (!db.creditLots) db.creditLots = []
  if (!db.creditLedger) db.creditLedger = []
  if (!db.usageDaily) db.usageDaily = []
  if (!db.idempotencyRecords) db.idempotencyRecords = []
  if (!db.rateWindows) db.rateWindows = []
  if (!db.poolAssignments) db.poolAssignments = []
  if (!db.mcpOAuthClients) db.mcpOAuthClients = []
  if (!db.mcpAuthCodes) db.mcpAuthCodes = []
  if (!db.mcpAccessTokens) db.mcpAccessTokens = []
  if (!db.suppressions) db.suppressions = []
  if (!db.hubspotOutbox) db.hubspotOutbox = []
  if (!db.sequencerEnrollOutbox) db.sequencerEnrollOutbox = []
  const legacy = db as Database & { shareLinks?: unknown; previewComments?: unknown }
  delete legacy.shareLinks
  delete legacy.previewComments
  for (const user of db.users) {
    const row = user as typeof user & { passwordHash?: unknown; passwordSalt?: unknown }
    delete row.passwordHash
    delete row.passwordSalt
  }
  for (const key of db.apiKeys) {
    if (!key.environment) {
      key.environment = key.prefix.startsWith('jarg_test_') ? 'sandbox' : 'live'
    }
  }
  // Backfill orgId on legacy single-tenant records
  const defaultOrgId = db.orgs[0]?.id
  if (defaultOrgId) {
    for (const p of db.projects) {
      if (!(p as { orgId?: string }).orgId) (p as { orgId: string }).orgId = defaultOrgId
    }
    for (const c of db.campaigns) {
      if (!(c as { orgId?: string }).orgId) (c as { orgId: string }).orgId = defaultOrgId
    }
    for (const s of db.sequences) {
      if (!(s as { orgId?: string }).orgId) (s as { orgId: string }).orgId = defaultOrgId
    }
    for (const s of db.steps) {
      if (!(s as { orgId?: string }).orgId) (s as { orgId: string }).orgId = defaultOrgId
    }
    for (const c of db.contacts) {
      if (!(c as { orgId?: string }).orgId) (c as { orgId: string }).orgId = defaultOrgId
    }
    for (const c of db.calls) {
      if (!(c as { orgId?: string }).orgId) (c as { orgId: string }).orgId = defaultOrgId
      if (!(c as { mode?: string }).mode) (c as { mode: string }).mode = 'demo'
    }
    for (const m of db.messages) {
      if (!(m as { orgId?: string }).orgId) (m as { orgId: string }).orgId = defaultOrgId
      if (!(m as { mode?: string }).mode) (m as { mode: string }).mode = 'demo'
    }
    for (const a of db.activities) {
      if (!(a as { orgId?: string }).orgId) (a as { orgId: string }).orgId = defaultOrgId
    }
  }
  for (const c of db.contacts) {
    if (!c.attrs) c.attrs = {}
  }
  return db
}

export class JsonStore implements DataStore {
  private filePath: string
  private data: Database

  constructor(filePath: string) {
    this.filePath = filePath
    this.data = this.load()
    this.persist()
  }

  get db(): Database {
    return this.data
  }

  private load(): Database {
    if (!existsSync(this.filePath)) {
      mkdirSync(dirname(this.filePath), { recursive: true })
      return structuredClone(EMPTY)
    }
    const text = readFileSync(this.filePath, 'utf8')
    try {
      return migrateDb(JSON.parse(text) as Partial<Database>)
    } catch (err) {
      throw new Error(
        `Could not parse ${this.filePath}; refusing to overwrite it (${err instanceof Error ? err.message : err})`
      )
    }
  }

  persist(next?: Database): void {
    if (next) this.data = next
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8')
  }

  update(mutator: (db: Database) => void): Database {
    mutator(this.data)
    this.persist()
    return this.data
  }

  async flush(): Promise<void> {
    /* sync write already completed in persist/update */
  }
}

export { migrateDb as migrateDatabase }

export function hostedDbPath(cwd = process.cwd()): string {
  return process.env.JARGON_DB_PATH ?? join(cwd, 'data', 'jargon-db.json')
}

/** Hosted API store — Postgres when DATABASE_URL is set, else JSON file (dev only). */
export async function createHostedStore(options: { onFenced?: () => void } = {}): Promise<{
  store: DataStore
  backend: 'postgres' | 'json'
  label: string
}> {
  const databaseUrl = process.env.DATABASE_URL?.trim()
  if (databaseUrl) {
    const { PgStore } = await import('./pgStore')
    const store = await PgStore.connect(databaseUrl, structuredClone(EMPTY))
    if (options.onFenced) store.onFenced = options.onFenced
    return { store, backend: 'postgres', label: 'postgres:jargon_records' }
  }
  if (isProduction()) {
    throw new Error('DATABASE_URL is required in production; JSON-file storage is dev only')
  }
  const dbPath = hostedDbPath()
  mkdirSync(dirname(dbPath), { recursive: true })
  const store = new JsonStore(dbPath)
  return { store, backend: 'json', label: dbPath }
}
