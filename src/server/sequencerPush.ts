import type { ServerConfig } from './config'
import type { DataStore } from './store'
import type { Contact, SequencerEnrollOutboxItem, SequencerProvider } from './types'
import { uid } from './crypto'
import { getConnection } from './connections'
import { resolveHubSpotContactId } from './hubspotWriteback'
import { hubspotAccessToken, isDemoHubSpot } from './providers/hubspot'
import {
  assignGongFlowProspects,
  isDemoGong,
  listGongFlows
} from './providers/gong'
import {
  assignSalesforceCadence,
  isDemoSalesforce,
  listSalesforceCadences,
  upsertSalesforceContact
} from './providers/salesforce'
import {
  enrollHubSpotSequence,
  listHubSpotSequences,
  resolveHubSpotSequenceUserId
} from './providers/hubspotSequences'
import { log, reportError } from './observability'
import { findOrgProject } from './publicApi'

const MAX_ATTEMPTS = 6
const BATCH = 40

export type ExternalSequence = {
  id: string
  name: string
  provider: SequencerProvider
}

export type PushSequenceInput = {
  provider: SequencerProvider
  /** Gong flow id, Salesforce cadence id/name, or HubSpot sequence id. */
  externalSequenceId: string
  /** Gong flow owner / HubSpot sender mailbox. */
  ownerEmail?: string
  /** HubSpot userId or Salesforce assignee user id. */
  ownerUserId?: string
  contactIds?: string[]
}

export type PushSequenceResult = {
  ok: true
  provider: SequencerProvider
  queued: number
  enrolled: number
  failed: Array<{ contactId: string; name: string; error: string }>
  nextAction?: string
}

function retryDelayMs(attempts: number): number {
  return Math.min(6 * 60 * 60 * 1000, 60_000 * 2 ** attempts)
}

function attrId(contact: Contact, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = contact.attrs?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function rememberAttr(store: DataStore, contactId: string, key: string, value: string): void {
  store.update((db) => {
    const row = db.contacts.find((c) => c.id === contactId)
    if (!row) return
    row.attrs = { ...(row.attrs ?? {}), [key]: value }
    row.updatedAt = Date.now()
  })
}

export async function listExternalSequences(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  provider: SequencerProvider,
  ownerEmail?: string
): Promise<{ ok: true; sequences: ExternalSequence[] } | { ok: false; error: string }> {
  const conn = getConnection(store, orgId, provider)
  if (!conn || conn.status !== 'connected') {
    return { ok: false, error: `${providerLabel(provider)} is not connected. Connect it under Account → Data, or call connect_${provider}.` }
  }
  try {
    if (provider === 'gong') {
      const email = ownerEmail?.trim() || conn.accountLabel || ''
      if (!email && !isDemoGong(config, conn)) {
        return { ok: false, error: 'Pass ownerEmail — the Gong user who can see the flows.' }
      }
      const flows = await listGongFlows(store, config, conn, email || 'demo@jargon.app')
      return { ok: true, sequences: flows.map((f) => ({ id: f.id, name: f.name, provider })) }
    }
    if (provider === 'salesforce') {
      const cadences = await listSalesforceCadences(store, config, conn)
      return { ok: true, sequences: cadences.map((c) => ({ id: c.id, name: c.name, provider })) }
    }
    const userId =
      (await resolveHubSpotSequenceUserId(store, config, conn, ownerEmail)) ||
      conn.meta.hubspotUserId ||
      ''
    if (!userId && !isDemoHubSpot(config, conn)) {
      return {
        ok: false,
        error: 'Could not resolve a HubSpot user id for sequences. Pass ownerEmail matching a HubSpot owner.'
      }
    }
    const sequences = await listHubSpotSequences(store, config, conn, userId || 'demo-user')
    return { ok: true, sequences: sequences.map((s) => ({ id: s.id, name: s.name, provider })) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : `${provider} list failed` }
  }
}

function providerLabel(provider: SequencerProvider): string {
  if (provider === 'gong') return 'Gong'
  if (provider === 'salesforce') return 'Salesforce'
  return 'HubSpot'
}

/**
 * Queue every selected contact for enrollment into an external sequencer.
 * The scheduler flushes the outbox; this also attempts an immediate flush so Claude gets a result.
 */
export async function pushSequenceToExternal(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  projectId: string,
  input: PushSequenceInput
): Promise<PushSequenceResult | { ok: false; error: string }> {
  const project = findOrgProject(store, orgId, projectId)
  if (!project) return { ok: false, error: 'Project not found' }
  const conn = getConnection(store, orgId, input.provider)
  if (!conn || conn.status !== 'connected') {
    return {
      ok: false,
      error: `${providerLabel(input.provider)} is not connected. Connect it first, then push again.`
    }
  }
  const externalSequenceId = input.externalSequenceId.trim()
  if (!externalSequenceId) {
    return { ok: false, error: 'externalSequenceId is required (the flow, cadence, or sequence id in that tool)' }
  }
  if (input.provider === 'gong' && !input.ownerEmail?.trim()) {
    return {
      ok: false,
      error: 'Gong requires ownerEmail — the Gong Engage user who will own the flow to-dos.'
    }
  }
  if (input.provider === 'hubspot' && !input.ownerEmail?.trim()) {
    return {
      ok: false,
      error: 'HubSpot requires ownerEmail — the connected HubSpot sender mailbox for the sequence.'
    }
  }

  const wanted = input.contactIds?.length ? new Set(input.contactIds) : null
  const contacts = store.db.contacts.filter(
    (c) =>
      c.orgId === orgId &&
      c.projectId === projectId &&
      (!wanted || wanted.has(c.id)) &&
      (c.email?.trim() ||
        attrId(c, ['hubspot_id', 'salesforce_id', 'sf_contact_id', 'gong_crm_id']) ||
        (c.source === 'hubspot' && c.externalId) ||
        (c.source === 'manual' && c.externalId))
  )
  if (!contacts.length) {
    return {
      ok: false,
      error:
        'No people to push. Each person needs an email, or a HubSpot / Salesforce id Gong can use as a CRM id.'
    }
  }

  const now = Date.now()
  const queuedIds: string[] = []
  store.update((db) => {
    for (const contact of contacts) {
      const existing = db.sequencerEnrollOutbox.find(
        (row) =>
          row.orgId === orgId &&
          row.projectId === projectId &&
          row.provider === input.provider &&
          row.contactId === contact.id &&
          row.externalSequenceId === externalSequenceId
      )
      if (existing) {
        existing.nextAttemptAt = now
        existing.ownerEmail = input.ownerEmail?.trim() || existing.ownerEmail
        existing.ownerUserId = input.ownerUserId?.trim() || existing.ownerUserId
        queuedIds.push(existing.id)
        continue
      }
      const id = uid('seqo')
      db.sequencerEnrollOutbox.push({
        id,
        orgId,
        projectId,
        provider: input.provider,
        contactId: contact.id,
        externalSequenceId,
        ownerEmail: input.ownerEmail?.trim(),
        ownerUserId: input.ownerUserId?.trim(),
        attempts: 0,
        nextAttemptAt: now,
        createdAt: now
      })
      queuedIds.push(id)
    }
    db.activities.unshift({
      id: uid('act'),
      orgId,
      projectId,
      kind: 'sync',
      summary: `Queued ${contacts.length} people for ${providerLabel(input.provider)} sequence ${externalSequenceId}`,
      createdAt: now
    })
  })

  const flushed = await flushSequencerEnrollOutbox(store, config, {
    orgId,
    projectId,
    provider: input.provider,
    ids: queuedIds
  })

  return {
    ok: true,
    provider: input.provider,
    queued: contacts.length,
    enrolled: flushed.enrolled,
    failed: flushed.failed,
    nextAction:
      flushed.failed.length && flushed.enrolled === 0
        ? `Fix the failed enrollments (${flushed.failed[0]?.error}), then call push_sequence again.`
        : flushed.failed.length
          ? `${flushed.enrolled} enrolled; ${flushed.failed.length} failed. Retry push_sequence for the failed people after fixing the errors.`
          : undefined
  }
}

async function resolveCrmIdForGong(
  store: DataStore,
  config: ServerConfig,
  contact: Contact
): Promise<{ crmId: string } | { error: string }> {
  const existing =
    attrId(contact, ['gong_crm_id', 'hubspot_id', 'salesforce_id', 'sf_contact_id']) ||
    (contact.externalId && (contact.source === 'hubspot' || contact.source === 'manual')
      ? contact.externalId
      : undefined)
  if (existing) return { crmId: existing }

  const hubspot = getConnection(store, contact.orgId, 'hubspot')
  if (hubspot && hubspot.status === 'connected' && contact.email?.trim()) {
    try {
      if (isDemoHubSpot(config, hubspot)) {
        const id = `hs-demo-${contact.id}`
        rememberAttr(store, contact.id, 'hubspot_id', id)
        rememberAttr(store, contact.id, 'gong_crm_id', id)
        return { crmId: id }
      }
      const token = await hubspotAccessToken(store, config, hubspot)
      const id = await resolveHubSpotContactId(fetch, token, contact)
      if (id) {
        rememberAttr(store, contact.id, 'hubspot_id', id)
        rememberAttr(store, contact.id, 'gong_crm_id', id)
        return { crmId: id }
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'HubSpot CRM resolve failed' }
    }
  }

  const salesforce = getConnection(store, contact.orgId, 'salesforce')
  if (salesforce && salesforce.status === 'connected' && contact.email?.trim()) {
    try {
      const id = await upsertSalesforceContact(store, config, salesforce, {
        email: contact.email,
        name: contact.name,
        company: contact.company,
        title: contact.title,
        phone: contact.phone
      })
      if (id) {
        rememberAttr(store, contact.id, 'salesforce_id', id)
        rememberAttr(store, contact.id, 'gong_crm_id', id)
        return { crmId: id }
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Salesforce CRM resolve failed' }
    }
  }

  return {
    error:
      'Gong enroll needs a CRM id. Connect HubSpot or Salesforce so Jargon can create the person there, or pass hubspot_id / salesforce_id on the contact.'
  }
}

async function enrollOne(
  store: DataStore,
  config: ServerConfig,
  item: SequencerEnrollOutboxItem,
  contact: Contact,
  fetcher: typeof fetch
): Promise<{ ok: true } | { ok: false; error: string }> {
  const conn = getConnection(store, item.orgId, item.provider)
  if (!conn || conn.status !== 'connected') {
    return { ok: false, error: `${providerLabel(item.provider)} is not connected` }
  }

  if (item.provider === 'gong') {
    const crm = await resolveCrmIdForGong(store, config, contact)
    if ('error' in crm) return { ok: false, error: crm.error }
    const ownerEmail = item.ownerEmail?.trim()
    if (!ownerEmail) return { ok: false, error: 'ownerEmail is required for Gong' }
    const result = await assignGongFlowProspects(
      store,
      config,
      conn,
      {
        flowId: item.externalSequenceId,
        crmProspectIds: [crm.crmId],
        flowInstanceOwnerEmail: ownerEmail
      },
      fetcher
    )
    if (result.errors.length && result.assigned === 0) {
      return { ok: false, error: result.errors[0] }
    }
    rememberAttr(store, contact.id, 'gong_flow_id', item.externalSequenceId)
    return { ok: true }
  }

  if (item.provider === 'salesforce') {
    let targetId =
      attrId(contact, ['salesforce_id', 'sf_contact_id']) ||
      (contact.externalId && contact.source === 'manual' ? contact.externalId : undefined)
    if (!targetId) {
      if (!contact.email?.trim()) return { ok: false, error: 'email required to create Salesforce contact' }
      targetId =
        (await upsertSalesforceContact(
          store,
          config,
          conn,
          {
            email: contact.email,
            name: contact.name,
            company: contact.company,
            title: contact.title,
            phone: contact.phone
          },
          fetcher
        )) ?? undefined
      if (!targetId) return { ok: false, error: 'Could not create or find Salesforce contact' }
      rememberAttr(store, contact.id, 'salesforce_id', targetId)
    }
    const assigned = await assignSalesforceCadence(
      store,
      config,
      conn,
      {
        salesCadenceNameOrId: item.externalSequenceId,
        targetId,
        userId: item.ownerUserId
      },
      fetcher
    )
    if (!assigned.ok) return assigned
    rememberAttr(store, contact.id, 'salesforce_cadence_id', item.externalSequenceId)
    return { ok: true }
  }

  // HubSpot sequence
  let hubspotContactId =
    attrId(contact, ['hubspot_id']) ||
    (contact.source === 'hubspot' && contact.externalId ? contact.externalId : undefined)
  if (!hubspotContactId) {
    if (!contact.email?.trim()) return { ok: false, error: 'email required to create HubSpot contact' }
    if (isDemoHubSpot(config, conn)) {
      hubspotContactId = `hs-demo-${contact.id}`
    } else {
      const token = await hubspotAccessToken(store, config, conn, fetcher)
      hubspotContactId =
        (await resolveHubSpotContactId(fetcher, token, contact)) ?? undefined
    }
    if (!hubspotContactId) return { ok: false, error: 'Could not create or find HubSpot contact' }
    rememberAttr(store, contact.id, 'hubspot_id', hubspotContactId)
  }
  const senderEmail = item.ownerEmail?.trim()
  if (!senderEmail) return { ok: false, error: 'ownerEmail (HubSpot sender) is required' }
  let userId = item.ownerUserId?.trim()
  if (!userId) {
    userId =
      (await resolveHubSpotSequenceUserId(store, config, conn, senderEmail, fetcher)) ||
      conn.meta.hubspotUserId ||
      undefined
  }
  if (!userId) {
    return { ok: false, error: 'Could not resolve HubSpot userId for sequence enrollment' }
  }
  const enrolled = await enrollHubSpotSequence(
    store,
    config,
    conn,
    {
      contactId: hubspotContactId,
      sequenceId: item.externalSequenceId,
      senderEmail,
      userId
    },
    fetcher
  )
  if (!enrolled.ok) return enrolled
  rememberAttr(store, contact.id, 'hubspot_sequence_id', item.externalSequenceId)
  if (enrolled.enrollmentId) rememberAttr(store, contact.id, 'hubspot_enrollment_id', enrolled.enrollmentId)
  return { ok: true }
}

export async function flushSequencerEnrollOutbox(
  store: DataStore,
  config: ServerConfig,
  opts?: {
    orgId?: string
    projectId?: string
    provider?: SequencerProvider
    ids?: string[]
  },
  fetcher: typeof fetch = fetch,
  now = Date.now()
): Promise<{ enrolled: number; failed: Array<{ contactId: string; name: string; error: string }> }> {
  const idSet = opts?.ids ? new Set(opts.ids) : null
  const due = store.db.sequencerEnrollOutbox
    .filter((item) => {
      if (item.nextAttemptAt > now) return false
      if (opts?.orgId && item.orgId !== opts.orgId) return false
      if (opts?.projectId && item.projectId !== opts.projectId) return false
      if (opts?.provider && item.provider !== opts.provider) return false
      if (idSet && !idSet.has(item.id)) return false
      return true
    })
    .slice(0, BATCH)

  let enrolled = 0
  const failed: Array<{ contactId: string; name: string; error: string }> = []

  const finish = (id: string) =>
    store.update((db) => {
      db.sequencerEnrollOutbox = db.sequencerEnrollOutbox.filter((x) => x.id !== id)
    })
  const retry = (item: SequencerEnrollOutboxItem, error: string, contact?: Contact) => {
    store.update((db) => {
      const row = db.sequencerEnrollOutbox.find((x) => x.id === item.id)
      if (!row) return
      row.attempts += 1
      row.lastError = error
      row.nextAttemptAt = now + retryDelayMs(row.attempts)
      if (row.attempts >= MAX_ATTEMPTS) {
        db.sequencerEnrollOutbox = db.sequencerEnrollOutbox.filter((x) => x.id !== item.id)
        log('warn', 'sequencer enroll dropped', {
          orgId: item.orgId,
          provider: item.provider,
          error
        })
      }
    })
    failed.push({
      contactId: item.contactId,
      name: contact?.name || item.contactId,
      error
    })
  }

  for (const item of due) {
    const contact = store.db.contacts.find((c) => c.id === item.contactId)
    if (!contact) {
      finish(item.id)
      failed.push({ contactId: item.contactId, name: item.contactId, error: 'Contact not found' })
      continue
    }
    try {
      const result = await enrollOne(store, config, item, contact, fetcher)
      if (result.ok) {
        finish(item.id)
        enrolled += 1
        continue
      }
      retry(item, result.error, contact)
    } catch (err) {
      retry(item, err instanceof Error ? err.message : 'network error', contact)
      if (item.attempts + 1 >= MAX_ATTEMPTS) {
        reportError(err, { source: 'sequencer-enroll', orgId: item.orgId })
      }
    }
  }
  return { enrolled, failed }
}
