import type { DataStore } from './store'
import { isProduction } from './env'
import {
  callBlockReason,
  emailFooter,
  findSuppression,
  OutboundBlockedError,
  suppressionMessage
} from './compliance'
import type {
  CallPhase,
  CallSession,
  Channel,
  Contact,
  ContactStatus,
  CrmSegment,
  Database,
  FieldDef,
  Message,
  MessageStatus,
  Project,
  SequenceStep,
  WorkspaceBrief,
  WorkspaceSpec
} from './types'
import type { ServerConfig } from './config'
import { uid } from './crypto'
import { getConnection, readSecrets } from './connections'
import {
  crmSegmentActive,
  hubspotEnrichmentWaitMessage,
  pullHubSpotContacts,
  pullHubSpotContactsUntilReady,
  hubspotAccessToken
} from './providers/hubspot'
import { factsFromProspect, prospectsToContacts, type ContextProspect } from './providers/prospects'
import { sendPlatformGmail } from './providers/gmail'
import { getOrgMailbox, sendFromMailbox } from './mailboxes'
import { sendHeyReachLinkedInMessage } from './providers/heyreach'
import { allocateEmailMailbox, beginManagedVoiceCall } from './outboundPools'
import { enqueueHubSpotActivity } from './hubspotWriteback'
import { toE164 } from '../shared/phone'
import { missingRequestedFields, parseRequestedFields } from '../shared/requestedFields'
import { hangupLiveCall, inspectLiveVoice } from './providers/voice'
import { inferDeployParamsAsync } from './deploy'
import { createProjectRecord, PlanLimitError } from './projectCreate'
import { orgAllowsDncCalls, orgWaitsForHubSpotEnrichment } from './planLimits'
import { sequenceTitle } from '../shared/sequenceTitle'
import {
  channelsFromSteps,
  parseDeploySpec,
  resolveStepAudience,
  shouldAutoStartSequence,
  stepIncludesContact
} from '../shared/workspaceSpec'
import { catalogFromContacts, interpolateTemplate } from '../shared/fieldCatalog'
import { normalizeLinkedInUrl } from '../shared/linkedinUrl'
import {
  hasReachableContact,
  isPriorityContact,
  isPriorityPipelinePrompt,
  leadIdentity,
  rankLeads,
  type LeadPriority
} from '../shared/priorityOverlay'
import { warmthRank, type Warmth } from '../shared/warmth'
import {
  ATTR_CALL_WINDOW,
  attachCallWindow,
  callWindowClause,
  callWindowGroupKey,
  callWindowPersonFields,
  callWindowSortKey,
  contactCallWindowKey,
  isPracticeCallOrder,
  readCallWindow,
  wantsCallWindows,
  type CallWindowDraft
} from '../shared/callWindow'
import { parsePlay } from '../shared/play'
import { finishPracticeCallOrder, veterinaryDeployContacts } from './practiceCallOrder'
import { setProjectCatalog } from './fieldCatalogSync'
import {
  extractContactsFromPrompt,
  MAX_CONTACTS,
  PROMPT_CONTACTS_HINT,
  promptNeedsExplicitContacts,
  toManualContacts,
  type DeployContactInput
} from './deployContacts'
import {
  isContactStatus,
  listContacts,
  nextQueueContact,
  shouldAdvanceStep
} from './queries'
import {
  ATTR_ENROLLED_AT,
  ATTR_TALK_TRACK,
  ATTR_TALK_TRACKS,
  enrolledAtOf,
  syncStoppedAt
} from './workspaceTasks'

export type PublicProject = {
  id: string
  name: string
  kind: Project['kind']
  prompt: string
  segment: string
  description: string
  contactCount: number
  dashboardPath: string
  dashboardUrl: string
  spec?: WorkspaceSpec
  fieldCatalog?: FieldDef[]
  createdAt: number
  updatedAt: number
}

export type PublicContact = {
  id: string
  projectId: string
  name: string
  company: string
  title: string
  email: string
  phone: string
  city: string
  status: ContactStatus
  stepIndex: number
  notes: string
  linkedinUrl?: string
  accountName?: string
  warmth?: Contact['warmth']
  context?: string[]
  attrs?: Record<string, unknown>
  companyIndustry?: string
  companySize?: string
  companyRevenue?: string
  companyDomain?: string
  channelsDone?: Contact['channelsDone']
  lane?: Contact['lane']
  meeting?: Contact['meeting']
  enrichedAt?: number
  createdAt: number
  updatedAt: number
}

export type PublicStep = {
  id: string
  day: number
  channel: SequenceStep['channel']
  label: string
  subject?: string
  body?: string
  mode?: 'manual' | 'auto'
  /** Set when the step is only for these contacts. */
  contactIds?: string[]
  /** When the step was added. Activity from before then belongs to an earlier sequence. */
  createdAt?: number
  order: number
}

export type PublicCall = {
  id: string
  contactId: string
  projectId: string
  phase: CallSession['phase']
  disposition?: ContactStatus
  mode: CallSession['mode']
  startedAt: number
  connectedAt?: number
  endedAt?: number
  stepId?: string
}

export type PublicMessage = {
  id: string
  contactId: string
  projectId: string
  channel: Message['channel']
  status: MessageStatus
  subject: string
  body: string
  mode: Message['mode']
  createdAt: number
  sentAt?: number
  sendAt?: number
  stepId?: string
}

export type QueueNextPublic = {
  contact: PublicContact | null
  step: PublicStep | null
  preview?: { subject?: string; body?: string } | null
  fieldCatalog?: FieldDef[]
  remaining: number
}

export function dashboardFor(projectId: string, appUrl: string): { dashboardPath: string; dashboardUrl: string } {
  const dashboardPath = `/tools/${projectId}`
  return {
    dashboardPath,
    dashboardUrl: `${appUrl.replace(/\/$/, '')}${dashboardPath}`
  }
}

export function toPublicProject(dbContacts: Contact[], project: Project, appUrl: string): PublicProject {
  const { dashboardPath, dashboardUrl } = dashboardFor(project.id, appUrl)
  return {
    id: project.id,
    name: project.name,
    kind: project.kind,
    prompt: project.prompt,
    segment: project.segment,
    description: project.description,
    contactCount: dbContacts.filter((c) => c.projectId === project.id).length,
    dashboardPath,
    dashboardUrl,
    spec: project.spec,
    fieldCatalog: project.fieldCatalog?.length
      ? project.fieldCatalog
      : catalogFromContacts(dbContacts.filter((c) => c.projectId === project.id)),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt
  }
}

export function toPublicContact(contact: Contact): PublicContact {
  return {
    id: contact.id,
    projectId: contact.projectId,
    name: contact.name,
    company: contact.company,
    title: contact.title,
    email: contact.email,
    phone: contact.phone,
    city: contact.city,
    status: contact.status,
    stepIndex: contact.stepIndex,
    notes: contact.notes,
    linkedinUrl: normalizeLinkedInUrl(contact.linkedinUrl) ?? contact.linkedinUrl,
    accountName: contact.accountName,
    warmth: contact.warmth,
    context: contact.context,
    attrs: contact.attrs && Object.keys(contact.attrs).length ? contact.attrs : undefined,
    companyIndustry: contact.companyIndustry,
    companySize: contact.companySize,
    companyRevenue: contact.companyRevenue,
    companyDomain: contact.companyDomain,
    channelsDone: contact.channelsDone?.length ? contact.channelsDone : undefined,
    lane: contact.lane,
    meeting: contact.meeting,
    enrichedAt: contact.enrichedAt,
    createdAt: contact.createdAt,
    updatedAt: contact.updatedAt
  }
}

export function toPublicStep(step: SequenceStep | null): PublicStep | null {
  if (!step) return null
  return {
    id: step.id,
    day: step.day,
    channel: step.channel,
    label: step.label,
    subject: step.subject,
    body: step.body,
    mode: step.channel === 'email' && step.mode === 'auto' ? 'auto' : 'manual',
    ...(step.contactIds?.length ? { contactIds: step.contactIds } : {}),
    ...(step.createdAt != null ? { createdAt: step.createdAt } : {}),
    order: step.order
  }
}

export function toPublicCall(call: CallSession): PublicCall {
  return {
    id: call.id,
    contactId: call.contactId,
    projectId: call.projectId,
    phase: call.phase,
    disposition: call.disposition,
    mode: call.mode,
    startedAt: call.startedAt,
    connectedAt: call.connectedAt,
    endedAt: call.endedAt,
    stepId: call.stepId
  }
}

export function toPublicMessage(message: Message): PublicMessage {
  return {
    id: message.id,
    contactId: message.contactId,
    projectId: message.projectId,
    channel: message.channel,
    status: message.status,
    subject: message.subject,
    body: message.body,
    mode: message.mode,
    createdAt: message.createdAt,
    sentAt: message.sentAt,
    sendAt: message.sendAt,
    stepId: message.stepId
  }
}

export function emptyQueue(): QueueNextPublic {
  return { contact: null, step: null, preview: null, remaining: 0 }
}

export function toPublicQueueNext(
  next: ReturnType<typeof nextQueueContact>,
  catalog?: FieldDef[]
): QueueNextPublic {
  if (!next) return emptyQueue()
  const contact = toPublicContact(next.contact)
  const step = toPublicStep(next.step)
  return {
    contact,
    step,
    preview: step
      ? {
          subject: step.subject ? interpolateTemplate(step.subject, next.contact) : undefined,
          body: step.body ? interpolateTemplate(step.body, next.contact) : undefined
        }
      : null,
    fieldCatalog: catalog,
    remaining: next.remaining
  }
}

export function findOrgProject(store: DataStore, orgId: string, projectId: string) {
  return store.db.projects.find((p) => p.id === projectId && p.orgId === orgId) ?? null
}

export function findOrgContact(store: DataStore, orgId: string, contactId: string) {
  return store.db.contacts.find((c) => c.id === contactId && c.orgId === orgId) ?? null
}

export function findOrgCall(store: DataStore, orgId: string, callId: string) {
  return store.db.calls.find((c) => c.id === callId && c.orgId === orgId) ?? null
}

export function listPublicProjects(store: DataStore, orgId: string, appUrl: string): PublicProject[] {
  return store.db.projects
    .filter((p) => p.orgId === orgId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((p) => toPublicProject(store.db.contacts, p, appUrl))
}

export function listPublicContacts(
  store: DataStore,
  projectId: string,
  opts: { status?: ContactStatus; q?: string; limit?: number; offset?: number }
) {
  return listPublicProspects(store, { ...opts, projectId })
}

export function listPublicProspects(
  store: DataStore,
  opts: {
    orgId?: string
    projectId?: string
    status?: ContactStatus
    q?: string
    limit?: number
    offset?: number
  }
) {
  const result = listContacts(store.db, opts)
  return {
    contacts: result.contacts.map(toPublicContact),
    total: result.total,
    limit: result.limit,
    offset: result.offset
  }
}

/**
 * True when the user is changing a sequence they already have.
 * deploy_tool / import_list create a second workspace; those asks belong on update_sequence.
 */
export function isExistingSequenceEdit(prompt: string): boolean {
  const t = prompt.toLowerCase().replace(/\s+/g, ' ').trim()
  const stay =
    /\b(don'?t|do not|never)\s+(create|deploy|make|start|build)\b/.test(t) ||
    /\b(same|existing|current)\s+(sequence|cadence|workspace)\b/.test(t) ||
    /\b(this|my)\s+(sequence|cadence)\b/.test(t)
  const fresh =
    /\b(new|another|separate|second)\s+(sequence|cadence|workspace|dialer)\b/.test(t) ||
    /\b(start over|from scratch)\b/.test(t)
  if (fresh && !stay) return false
  const edit = /\b(edit|update|change|rewrite|revise|tweak|adjust|modify|shorten|reword|soften)\b/.test(t)
  const target =
    /\b(copy|subject|subjects|body|bodies|wording|tone|email|emails|sequence|cadence|step|steps|talk track|talk tracks|linkedin note)\b/.test(t)
  if (stay && (edit || target)) return true
  if (fresh) return false
  return edit && target
}

export async function deployPublicTool(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  prompt: string,
  contacts?: DeployContactInput[],
  specOverride?: unknown,
  opts?: { enroll?: boolean; billing?: import('./billing/types').BillingService }
): Promise<
  | {
      ok: true
      status: 201
      body: {
        projectId: string
        contactCount: number
        dashboardPath: string
        dashboardUrl: string
        project: PublicProject
        researchPending?: boolean
        nextAction?: string
        requestedFields?: string[]
        missingFields?: Array<{ id: string; name: string; email?: string; missing: string[] }>
        steps?: Array<{ id: string; day: number; channel: string; label: string }>
        people?: Array<{
          id: string
          name: string
          company?: string
          title?: string
          email?: string
          phone?: string
          city?: string
          linkedinUrl?: string
          companyIndustry?: string
          companySize?: string
          context?: string[]
        }>
      }
    }
  | { ok: false; status: 400; body: { error: string } }
  | { ok: false; status: 403; body: { error: string; code: string } }
  | { ok: false; status: 502; body: { error: string } }
> {
  const provided = contacts?.length ? contacts : extractContactsFromPrompt(prompt)
  const practiceBook =
    isPracticeCallOrder(prompt) && (!provided?.length || /\bthis list\b/i.test(prompt))
  const resolved = practiceBook ? veterinaryDeployContacts() : provided
  if (!resolved?.length && promptNeedsExplicitContacts(prompt)) {
    return {
      ok: false,
      status: 400,
      body: {
        error: `This prompt names a specific list. ${PROMPT_CONTACTS_HINT}`
      }
    }
  }
  const parsedSpec = parseDeploySpec(specOverride)
  if (!parsedSpec.ok) {
    return { ok: false, status: 400, body: { error: parsedSpec.error } }
  }
  if (!isPriorityPipelinePrompt(prompt)) {
    const existing = latestWorkspace(store, orgId)
    if (existing && isExistingSequenceEdit(prompt)) {
      return {
        ok: false,
        status: 400,
        body: {
          error: `Do not create a new sequence. Edit project ${existing.id} (${existing.name}) with update_sequence. Pass every step's day, channel, label, subject, and body. The rewritten copy belongs in subject and body on those steps. deploy creates a second workspace and leaves the rewrite off the sequence the user asked about.`
        }
      }
    }
  }
  const inferred = await inferDeployParamsAsync(prompt, parsedSpec.spec, config)
  try {
    const created = await createProjectRecord(store, config, {
      orgId,
      prompt,
      kind: inferred.kind,
      answers: inferred.answers,
      spec: inferred.spec,
      contacts: resolved,
      billing: opts?.billing
    })
    const projectId = created.projectId
    const project = store.db.projects.find((p) => p.id === projectId)
    if (!project) {
      return { ok: false, status: 502, body: { error: 'Project created but could not be loaded' } }
    }
    const requestedFields = isPriorityPipelinePrompt(prompt) ? [] : parseRequestedFields(prompt)
    if (requestedFields.length) {
      store.update((db) => {
        const p = db.projects.find((x) => x.id === projectId)
        if (p) p.requestedFields = requestedFields
      })
    }
  const play = parsePlay(prompt)
  const shouldEnroll =
    practiceBook ||
    Boolean(play) ||
    (opts?.enroll !== false &&
      shouldAutoStartSequence({
        prompt,
        primarySurface: project.spec?.primarySurface,
        channels: project.spec?.channels,
        steps: project.spec?.steps
      }))
    if (shouldEnroll) {
      const contactIds = contactsForAutomaticEnroll(store, orgId, projectId)
      if (contactIds.length) await enrollPublicSequence(store, config, orgId, projectId, { contactIds })
    }
    if (practiceBook) finishPracticeCallOrder(store, orgId, projectId)
    const publicProject = toPublicProject(store.db.contacts, project, config.appUrl)
    const body: {
      projectId: string
      contactCount: number
      dashboardPath: string
      dashboardUrl: string
      project: PublicProject
      researchPending?: boolean
      nextAction?: string
      pendingEnrichment?: number
      requestedFields?: string[]
      missingFields?: Array<{ id: string; name: string; email?: string; missing: string[] }>
      steps?: Array<{ id: string; day: number; channel: string; label: string }>
      people?: Array<{
        id: string
        name: string
        company?: string
        title?: string
        email?: string
        phone?: string
        city?: string
        linkedinUrl?: string
        companyIndustry?: string
        companySize?: string
        companyRevenue?: string
        context?: string[]
        attrs?: Record<string, unknown>
      }>
    } = {
      projectId,
      contactCount: publicProject.contactCount,
      dashboardPath: publicProject.dashboardPath,
      dashboardUrl: publicProject.dashboardUrl,
      project: publicProject
    }
    const recentPending = created.hubspot?.recentlyPending ?? 0
    if (
      opts?.enroll === false &&
      recentPending > 0 &&
      !isPriorityPipelinePrompt(prompt) &&
      orgWaitsForHubSpotEnrichment(store, orgId)
    ) {
      body.researchPending = true
      body.pendingEnrichment = recentPending
      body.nextAction = hubspotEnrichmentWaitMessage(recentPending)
    } else if (!practiceBook && !play && opts?.enroll === false && publicProject.contactCount > 0) {
      const sequence = getPublicSequence(store, orgId, projectId)
      const listed = listPublicContacts(store, projectId, { limit: 50, offset: 0 })
      const willEnrollLater = shouldAutoStartSequence({
        prompt,
        primarySurface: project.spec?.primarySurface,
        channels: project.spec?.channels,
        steps: project.spec?.steps
      })
      body.researchPending = true
      body.steps = (sequence?.steps ?? [])
        .filter((step): step is PublicStep => Boolean(step))
        .map((step) => ({
          id: step.id,
          day: step.day,
          channel: step.channel,
          label: step.label || step.channel
        }))
      body.people = listed.contacts.map((c) => ({
        id: c.id,
        name: c.name,
        company: c.company || undefined,
        title: c.title || undefined,
        email: c.email || undefined,
        phone: c.phone || undefined,
        city: c.city || undefined,
        linkedinUrl: c.linkedinUrl || undefined,
        companyIndustry: c.companyIndustry || undefined,
        companySize: c.companySize || undefined,
        companyRevenue: c.companyRevenue || undefined,
        context: c.context?.length ? c.context : undefined,
        attrs: c.attrs && Object.keys(c.attrs).length ? c.attrs : undefined,
        ...(wantsCallWindows(prompt) ? callWindowPersonFields(c) : {})
      }))
      const researchAction = willEnrollLater
        ? `Write personalized talk tracks (channel: call), email copy, and LinkedIn notes for every sequence step from each contact's fields (context and attrs from the source) on these ${listed.total} people. Every source column is stored and can be used in any sequence step as {{column_name}}. Call save_research for project ${projectId} (pass stepId). Do not invent funding, hiring, or tenure. Do not paste the JSON into chat — save_research enrolls everyone and opens the one workspace. Do not call show_email_workspace, show_tasks, or get_sequence. Do not leave {{first_name}} placeholders as the send copy.`
        : `Write personalized email copy from each contact's fields for project ${projectId}. Do not invent company facts. Do not start a sequence.`
      body.nextAction = wantsCallWindows(prompt) ? `${researchAction} ${callWindowClause()}` : researchAction
      const withoutChannel = store.db.contacts.filter(
        (contact) => contact.projectId === projectId && !hasReachableContact(contact)
      )
      if (withoutChannel.length) {
        body.nextAction = `${withoutChannel.length} people have no email, phone, or LinkedIn yet. Call upsert_enrichment for project ${projectId} with the rows from the connector that has those fields. Then: ${body.nextAction}`
      }
    }
    if (requestedFields.length) {
      const missing = store.db.contacts
        .filter((c) => c.projectId === projectId)
        .map((c) => ({ id: c.id, name: c.name, email: c.email || undefined, missing: missingRequestedFields(c, requestedFields) }))
        .filter((c) => c.missing.length)
      body.requestedFields = requestedFields
      if (missing.length) {
        body.missingFields = missing.slice(0, 50)
        body.nextAction = `${missing.length} people are missing fields this workspace asked for (${requestedFields.join(', ')}). They are not enrolled until those fields exist. Find the values from the user's enrichment source, then call upsert_enrichment for project ${projectId} with one row per person (email or LinkedIn URL plus the missing fields). Do not guess values.${body.nextAction ? ` Then: ${body.nextAction}` : ''}`
      }
    }
    if (isPriorityPipelinePrompt(prompt)) {
      body.nextAction = `Call show_tasks for project ${projectId} now. The priority pipeline is already ranked. Do not research, do not save_research, and do not ask to schedule.`
    }
    if (practiceBook) {
      delete body.researchPending
      const sequence = getPublicSequence(store, orgId, projectId)
      body.steps = (sequence?.steps ?? [])
        .filter((step): step is PublicStep => Boolean(step))
        .map((step) => ({
          id: step.id,
          day: step.day,
          channel: step.channel,
          label: step.label || step.channel
        }))
      const listed = listPublicContacts(store, projectId, { limit: 50, offset: 0 })
      const rank = new Map(
        store.db.contacts
          .filter((contact) => contact.projectId === projectId)
          .map((contact) => {
            const window = readCallWindow(contact.attrs)
            return [contact.id, window ? callWindowSortKey(window) : Number.MAX_SAFE_INTEGER] as const
          })
      )
      body.people = listed.contacts
        .map((c) => ({
          id: c.id,
          name: c.name,
          company: c.company || undefined,
          title: c.title || undefined,
          email: c.email || undefined,
          phone: c.phone || undefined,
          city: c.city || undefined,
          companyIndustry: c.companyIndustry || undefined,
          context: c.context?.length ? c.context : undefined
        }))
        .sort(
          (a, b) =>
            (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
            a.name.localeCompare(b.name)
        )
      body.nextAction = `Call show_tasks for project ${projectId} now. The vet offices are ordered from the next call to the last, using each Google Business profile. Do not research, do not save_research, and do not ask to schedule.`
    }
    if (play) {
      delete body.researchPending
      const sequence = getPublicSequence(store, orgId, projectId)
      body.steps = (sequence?.steps ?? [])
        .filter((step): step is PublicStep => Boolean(step))
        .map((step) => ({
          id: step.id,
          day: step.day,
          channel: step.channel,
          label: step.label || step.channel
        }))
      const names = play.variables.map((variable) => variable.label).join(' and ')
      body.nextAction = `Call show_tasks for project ${projectId} now. That opens the ops overview: the sequence, assign to a rep or team, and Push to sequencer. Run is on the same sequence. The sequence already has ${names || 'the requested variables'} filled from the CRM and public sources. Do not describe the task list. Do not research, do not save_research, and do not ask to schedule.`
    }
    return {
      ok: true,
      status: 201,
      body
    }
  } catch (err) {
    if (err instanceof PlanLimitError) {
      return {
        ok: false,
        status: 403,
        body: { error: err.message, code: err.code }
      }
    }
    return {
      ok: false,
      status: 502,
      body: { error: err instanceof Error ? err.message : 'Deploy failed' }
    }
  }
}

export function addPublicContacts(
  store: DataStore,
  orgId: string,
  projectId: string,
  inputs: DeployContactInput[]
):
  | { ok: true; added: number; contactCount: number; contacts: PublicContact[] }
  | { ok: false; error: string } {
  const project = findOrgProject(store, orgId, projectId)
  if (!project) return { ok: false, error: 'Project not found' }
  const existing = store.db.contacts.filter((c) => c.projectId === projectId)
  if (existing.length + inputs.length > MAX_CONTACTS) {
    return { ok: false, error: `workspace can hold ${MAX_CONTACTS} contacts` }
  }
  const created = toManualContacts(orgId, projectId, inputs)
  if (existing.some((c) => c.status === 'active')) {
    for (const contact of created) contact.status = 'queued'
  }
  const now = Date.now()
  store.update((db) => {
    db.contacts.push(...created)
    setProjectCatalog(db, projectId)
    const total = db.contacts.filter((c) => c.projectId === projectId).length
    const campaign = db.campaigns.find((x) => x.projectId === projectId && x.state === 'ACTIVE')
    if (campaign) {
      campaign.total = total
      campaign.updatedAt = now
    }
    const nextProject = db.projects.find((x) => x.id === projectId)
    if (nextProject) nextProject.updatedAt = now
    db.activities.unshift({
      id: uid('act'),
      orgId,
      projectId,
      kind: 'sync',
      summary: `Added ${created.length} contacts`,
      createdAt: now
    })
  })
  return {
    ok: true,
    added: created.length,
    contactCount: existing.length + created.length,
    contacts: created.map(toPublicContact)
  }
}

/** Replace cadence tokens with the contact's own fields. Does not invent facts. */
export function mergeTemplate(text: string, contact: Pick<Contact, 'name' | 'company' | 'title'>): string {
  const first = contact.name.trim().split(/\s+/)[0] ?? ''
  return text
    .replaceAll('{{first_name}}', first)
    .replaceAll('{{company}}', contact.company)
    .replaceAll('{{title}}', contact.title)
}

export const SEQUENCE_STOP_STATUSES: ContactStatus[] = [
  'replied',
  'not_interested',
  'completed',
  'interested',
  'meeting_booked'
]

const DAY_MS = 86_400_000

export function isSequenceStopStatus(status: ContactStatus): boolean {
  return SEQUENCE_STOP_STATUSES.includes(status)
}

function cancelQueuedFollowups(db: Database, contactId: string, now: number, reason: string): number {
  let n = 0
  for (const message of db.messages) {
    if (message.contactId !== contactId) continue
    if (message.status !== 'queued' && message.status !== 'draft') continue
    if (!message.stepId) continue
    message.status = 'cancelled'
    message.error = reason
    message.updatedAt = now
    n += 1
  }
  return n
}

export function unenrollPublicContact(
  store: DataStore,
  orgId: string,
  contactId: string
): { ok: true; contact: PublicContact; cancelled: number } | { ok: false; error: string } {
  const contact = findOrgContact(store, orgId, contactId)
  if (!contact) return { ok: false, error: 'Contact not found' }
  let cancelled = 0
  store.update((db) => {
    const now = Date.now()
    cancelled = cancelQueuedFollowups(db, contactId, now, 'Unenrolled')
    const row = db.contacts.find((c) => c.id === contactId)
    if (!row) return
    const hasSent = db.messages.some((m) => m.contactId === contactId && m.status === 'sent')
    const wasEnrolled = enrolledAtOf(row) != null || row.status === 'active'
    if (row.attrs && ATTR_ENROLLED_AT in row.attrs) {
      const { [ATTR_ENROLLED_AT]: _dropped, ...rest } = row.attrs
      row.attrs = rest
    }
    if (!hasSent && wasEnrolled) {
      row.status = 'queued'
      row.updatedAt = now
    } else {
      row.updatedAt = now
    }
    db.activities.unshift({
      id: uid('act'),
      orgId,
      projectId: row.projectId,
      contactId,
      kind: 'campaign',
      summary: `Unenrolled ${row.name} from the sequence`,
      createdAt: now
    })
  })
  return { ok: true, contact: toPublicContact(store.db.contacts.find((c) => c.id === contactId)!), cancelled }
}

export function skipPublicTask(
  store: DataStore,
  orgId: string,
  contactId: string,
  stepId: string
): { ok: true; contactId: string; stepId: string } | { ok: false; error: string } {
  const contact = findOrgContact(store, orgId, contactId)
  if (!contact) return { ok: false, error: 'Contact not found' }
  store.update((db) => {
    const now = Date.now()
    const message = db.messages.find(
      (m) =>
        m.contactId === contactId &&
        m.stepId === stepId &&
        m.status !== 'sent' &&
        m.status !== 'cancelled'
    )
    if (message) {
      message.status = 'cancelled'
      message.error = 'Skipped'
      message.updatedAt = now
    }
    const row = db.contacts.find((c) => c.id === contactId)
    if (!row) return
    const skipped = Array.isArray(row.attrs?._skippedSteps)
      ? [...(row.attrs._skippedSteps as unknown[])]
      : []
    if (!skipped.includes(stepId)) skipped.push(stepId)
    row.attrs = { ...(row.attrs ?? {}), _skippedSteps: skipped }
    row.updatedAt = now
  })
  return { ok: true, contactId, stepId }
}

/** Skip every remaining step for one contact so the rep moves on to the next person. */
export function skipPublicContact(
  store: DataStore,
  orgId: string,
  contactId: string
): { ok: true; contactId: string; projectId: string } | { ok: false; error: string } {
  const contact = findOrgContact(store, orgId, contactId)
  if (!contact) return { ok: false, error: 'Contact not found' }
  const sequence = getPublicSequence(store, orgId, contact.projectId)
  const stepIds = (sequence?.steps ?? [])
    .map((step) => step?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  store.update((db) => {
    const now = Date.now()
    cancelQueuedFollowups(db, contactId, now, 'Skipped')
    const row = db.contacts.find((c) => c.id === contactId)
    if (!row) return
    const skipped = new Set(skippedStepIdsFrom(row))
    for (const id of stepIds) skipped.add(id)
    row.attrs = { ...(row.attrs ?? {}), _skippedSteps: [...skipped] }
    row.updatedAt = now
    db.activities.unshift({
      id: uid('act'),
      orgId,
      projectId: row.projectId,
      contactId,
      kind: 'campaign',
      summary: `Skipped ${row.name}`,
      createdAt: now
    })
  })
  return { ok: true, contactId, projectId: contact.projectId }
}

function skippedStepIdsFrom(contact: { attrs?: Record<string, unknown> }): string[] {
  const raw = contact.attrs?._skippedSteps
  if (!Array.isArray(raw)) return []
  return raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
}

export function applyDisposition(
  store: DataStore,
  contactId: string,
  input: { status: ContactStatus; note?: string; advanceStep?: boolean; channel?: Channel; userId?: string }
): { contact: PublicContact; next: QueueNextPublic } {
  const now = Date.now()
  const doAdvance = shouldAdvanceStep(input.status, input.advanceStep)
  store.update((db) => {
    const c = db.contacts.find((x) => x.id === contactId)
    if (!c) return
    c.status = input.status
    syncStoppedAt(c, now)
    c.updatedAt = now
    if (input.channel) {
      const done = new Set(c.channelsDone ?? [])
      done.add(input.channel)
      c.channelsDone = [...done]
    }
    if (doAdvance) {
      c.stepIndex = Math.min(c.stepIndex + 1, 99)
    }
    if (input.note?.trim()) {
      const stamped = `${new Date(now).toLocaleString()}: ${input.note.trim()}`
      c.notes = c.notes ? `${c.notes}\n${stamped}` : stamped
    }
    db.activities.unshift({
      id: uid('act'),
      orgId: c.orgId,
      projectId: c.projectId,
      contactId: c.id,
      kind: 'system',
      summary: input.note?.trim()
        ? `Disposition ${input.status.replace('_', ' ')} · ${input.note.trim()}`
        : `Disposition ${input.status.replace('_', ' ')}`,
      createdAt: now,
      ...(input.userId ? { userId: input.userId } : {})
    })
    if (input.status !== 'active' && input.status !== 'queued') {
      const next = db.contacts.find(
        (x) => x.projectId === c.projectId && x.status === 'queued' && x.id !== c.id
      )
      if (next) {
        next.status = 'active'
        next.updatedAt = now
      }
    }
    if (isSequenceStopStatus(input.status)) {
      cancelQueuedFollowups(db, c.id, now, `Stopped: ${input.status.replace('_', ' ')}`)
    }
    const project = db.projects.find((p) => p.id === c.projectId)
    if (project) project.updatedAt = now
  })
  const updated = store.db.contacts.find((c) => c.id === contactId)!
  if (input.status !== 'active' && input.status !== 'queued') {
    const outcome = `Outcome: ${input.status.replace(/_/g, ' ')}`
    enqueueHubSpotActivity(store, updated, {
      kind: 'note',
      body: input.note?.trim() ? `${outcome}\n\n${input.note.trim()}` : outcome,
      at: now
    })
  }
  return {
    contact: toPublicContact(updated),
    next: toPublicQueueNext(nextQueueContact(store.db, updated.projectId))
  }
}

function senderFooter(store: DataStore, contact: Contact): { footer?: string } {
  const org = store.db.orgs.find((o) => o.id === contact.orgId)
  const footer = emailFooter({ postalAddress: org?.postalAddress })
  return footer ? { footer } : {}
}

/** The org's own mailbox when connected; otherwise the shared pool unless that's disabled. */
async function sendEmailForOrg(
  store: DataStore,
  config: ServerConfig,
  contact: Contact,
  input: { subject: string; body: string }
): Promise<{ id: string; threadId?: string; mode: Message['mode']; senderConnectionId?: string }> {
  if (store.isWriter && !(await store.isWriter())) {
    throw new Error('Jargon is restarting. Retry in a few seconds.')
  }
  const message = { to: contact.email, ...input, ...senderFooter(store, contact) }
  const mailbox = getOrgMailbox(store, contact.orgId)
  if (mailbox) {
    const result = await sendFromMailbox(store, config, mailbox, message)
    return { ...result, senderConnectionId: mailbox.id }
  }
  if (config.mailboxes.requireOrgMailbox) {
    throw new Error('Connect your Gmail or Outlook mailbox in Jargon (Account → Data) before sending email.')
  }
  const pool = allocateEmailMailbox(store, config, contact.orgId)
  return sendPlatformGmail(config, { ...message, refreshToken: pool.refreshToken })
}

/** Do-not-call still blocks every org except the account override. */
export function outboundCallBlockReason(store: DataStore, contact: Contact): string | null {
  return callBlockReason(store.db, contact, {
    allowDoNotCall: orgAllowsDncCalls(store, contact.orgId)
  })
}

export function startPublicCall(
  store: DataStore,
  config: ServerConfig,
  contact: Contact,
  sandbox = false,
  to?: string,
  userId?: string,
  stepId?: string
): PublicCall {
  const now = Date.now()
  const callId = uid('call')
  const dialTo = toE164(to ?? '') || toE164(contact.phone ?? '') || undefined
  if (!sandbox) {
    const blocked = outboundCallBlockReason(store, { ...contact, phone: dialTo ?? '' })
    if (blocked) throw new OutboundBlockedError(blocked)
  }
  const live = inspectLiveVoice(config)
  if (!sandbox && !live.ok && isProduction()) {
    throw new Error('Calling is not available right now. Try again shortly.')
  }
  const mode = sandbox || !live.ok ? 'demo' : live.provider
  let poolMemberId: string | undefined
  let fromNumber: string | undefined
  if (mode === 'plivo') {
    const endpoint = beginManagedVoiceCall(store, config, contact.orgId)
    poolMemberId = endpoint.id
    fromNumber = endpoint.fromNumber
  }
  store.update((db) => {
    db.contacts.forEach((c) => {
      if (c.projectId !== contact.projectId) return
      if (c.id === contact.id) {
        c.status = 'active'
        c.updatedAt = now
      } else if (c.status === 'active') {
        c.status = 'queued'
        c.updatedAt = now
      }
    })
    db.calls.unshift({
      id: callId,
      orgId: contact.orgId,
      projectId: contact.projectId,
      contactId: contact.id,
      phase: 'dialing',
      mode,
      poolMemberId,
      fromNumber,
      to: dialTo,
      startedAt: now,
      ...(stepId ? { stepId } : {}),
      ...(userId ? { userId } : {})
    })
    db.activities.unshift({
      id: uid('act'),
      orgId: contact.orgId,
      projectId: contact.projectId,
      contactId: contact.id,
      kind: 'call',
      summary: `Dialing ${contact.name}`,
      createdAt: now,
      ...(userId ? { userId } : {})
    })
    const project = db.projects.find((p) => p.id === contact.projectId)
    if (project) project.updatedAt = now
  })

  if (mode === 'demo') {
    setTimeout(() => {
      store.update((db) => {
        const call = db.calls.find((c) => c.id === callId)
        if (!call || call.phase !== 'dialing') return
        call.phase = 'connected'
        call.connectedAt = Date.now()
        db.activities.unshift({
          id: uid('act'),
          orgId: call.orgId,
          projectId: call.projectId,
          contactId: call.contactId,
          kind: 'call',
          summary: `Connected with ${contact.name}`,
          createdAt: Date.now(),
          ...(call.userId ? { userId: call.userId } : {})
        })
      })
    }, 1100)
  }

  return toPublicCall(store.db.calls.find((c) => c.id === callId)!)
}

export function reportPublicCallProgress(
  store: DataStore,
  orgId: string,
  callId: string,
  phase: Extract<CallPhase, 'ringing' | 'connected' | 'failed'>
): PublicCall | null {
  const existing = store.db.calls.find((c) => c.id === callId && c.orgId === orgId)
  if (!existing) return null
  const now = Date.now()
  store.update((db) => {
    const call = db.calls.find((c) => c.id === callId)
    if (!call || call.phase === 'completed') return
    call.phase = phase
    if (phase === 'connected') call.connectedAt = call.connectedAt ?? now
    if (phase === 'failed') call.endedAt = call.endedAt ?? now
  })
  const call = store.db.calls.find((c) => c.id === callId)
  return call ? toPublicCall(call) : null
}

export function completePublicCall(
  store: DataStore,
  callId: string,
  disposition: ContactStatus,
  config?: ServerConfig
): { call: PublicCall; next: QueueNextPublic } {
  const existing = store.db.calls.find((x) => x.id === callId)
  const wasCompleted = existing?.phase === 'completed'
  if (config && existing?.providerCallSid) {
    void hangupLiveCall(config, existing).catch(() => undefined)
  }
  const now = Date.now()
  store.update((db) => {
    const c = db.calls.find((x) => x.id === callId)
    if (!c) return
    c.phase = 'completed'
    c.disposition = disposition
    c.endedAt = now
    const contact = db.contacts.find((x) => x.id === c.contactId)
    if (contact) {
      contact.status = disposition
      syncStoppedAt(contact, now)
      contact.updatedAt = now
      const done = new Set(contact.channelsDone ?? [])
      done.add('call')
      contact.channelsDone = [...done]
      if (disposition === 'interested' || disposition === 'completed' || disposition === 'replied') {
        contact.stepIndex = Math.min(contact.stepIndex + 1, 99)
      }
      if (isSequenceStopStatus(disposition)) {
        cancelQueuedFollowups(db, contact.id, now, `Stopped: ${disposition.replace('_', ' ')}`)
      }
    }
    const campaign = db.campaigns.find(
      (camp) => camp.projectId === c.projectId && camp.state === 'ACTIVE'
    )
    if (campaign) {
      campaign.done = Math.min(campaign.total, campaign.done + 1)
      campaign.updatedAt = now
      const completed = db.calls.filter((x) => x.projectId === c.projectId && x.phase === 'completed')
      const answered = completed.filter((x) => x.disposition && x.disposition !== 'no_answer').length
      campaign.answerRatio = completed.length ? (answered / completed.length) * 100 : 0
    }
    const next = db.contacts.find(
      (x) => x.projectId === c.projectId && x.status === 'queued' && x.id !== c.contactId
    )
    if (next) {
      next.status = 'active'
      next.updatedAt = now
    }
    db.activities.unshift({
      id: uid('act'),
      orgId: c.orgId,
      projectId: c.projectId,
      contactId: c.contactId,
      kind: 'call',
      summary: `Call completed · ${disposition.replace('_', ' ')}`,
      createdAt: now,
      ...(c.userId ? { userId: c.userId } : {})
    })
    const project = db.projects.find((p) => p.id === c.projectId)
    if (project) project.updatedAt = now
  })
  const done = store.db.calls.find((x) => x.id === callId)
  const callContact = done && store.db.contacts.find((x) => x.id === done.contactId)
  if (done && callContact && done.mode !== 'demo' && !wasCompleted) {
    enqueueHubSpotActivity(store, callContact, {
      kind: 'call',
      disposition,
      durationMs: done.connectedAt ? now - done.connectedAt : undefined,
      at: done.startedAt
    })
  }
  const call = store.db.calls.find((c) => c.id === callId)!
  return {
    call: toPublicCall(call),
    next: toPublicQueueNext(nextQueueContact(store.db, call.projectId))
  }
}

export async function sendPublicMessage(
  store: DataStore,
  config: ServerConfig,
  contact: Contact,
  input: {
    subject?: string
    body?: string
    status?: 'draft' | 'queued' | 'sent'
    channel?: 'email' | 'linkedin'
    sandbox?: boolean
    sendAt?: number
    stepId?: string
    userId?: string
  }
): Promise<
  | { ok: true; status: 201; body: { message: PublicMessage } }
  | { ok: false; status: 502; body: { error: string; message: PublicMessage } }
  | { ok: false; status: 409; body: { error: string; code: 'outbound_blocked'; message?: undefined } }
> {
  const messageChannel = input.channel ?? 'email'
  if (!input.sandbox && input.status !== 'draft') {
    const suppressed = findSuppression(store.db, contact.orgId, messageChannel, contact)
    if (suppressed) {
      return {
        ok: false,
        status: 409,
        body: { error: suppressionMessage(suppressed), code: 'outbound_blocked' }
      }
    }
  }
  const now = Date.now()
  const messageId = uid('msg')
  const subject = interpolateTemplate(
    input.subject ?? (messageChannel === 'linkedin' ? 'LinkedIn message' : '(no subject)'),
    contact
  )
  const body = interpolateTemplate(input.body ?? '', contact)
  let finalStatus: MessageStatus = input.status ?? 'sent'
  if (finalStatus === 'queued' && input.sendAt == null) {
    finalStatus = 'queued'
  }
  let mode: Message['mode'] = 'demo'
  let providerMessageId: string | undefined
  let providerThreadId: string | undefined
  let providerAccountId: number | undefined
  let senderConnectionId: string | undefined
  let error: string | undefined
  // Drafts keep their send day so the queue can still schedule them by step.
  const sendAt =
    finalStatus === 'queued'
      ? input.sendAt ?? now
      : finalStatus === 'draft'
        ? input.sendAt
        : undefined
  const shouldSendNow = finalStatus === 'sent'

  if (shouldSendNow && messageChannel === 'email') {
    if (!contact.email?.trim()) {
      finalStatus = 'failed'
      error = 'This contact has no email address.'
    } else if (input.sandbox) {
      mode = 'demo'
      providerMessageId = `sandbox_mail_${now}`
      console.log('[jargon] email send skipped (sandbox)')
    } else {
      try {
        const result = await sendEmailForOrg(store, config, contact, { subject, body })
        mode = result.mode
        providerMessageId = result.id
        providerThreadId = result.threadId
        senderConnectionId = result.senderConnectionId
      } catch (err) {
        finalStatus = 'failed'
        error = err instanceof Error ? err.message : 'Send failed'
      }
    }
  }

  if (shouldSendNow && messageChannel === 'linkedin') {
    try {
      const result = await sendHeyReachLinkedInMessage({
        store,
        config,
        orgId: contact.orgId,
        linkedinUrl: contact.linkedinUrl ?? '',
        message: body,
        subject,
        contact: {
          name: contact.name,
          company: contact.company,
          title: contact.title,
          email: contact.email
        },
        sandbox: input.sandbox
      })
      mode = result.mode
      providerMessageId = result.id
      providerThreadId = result.conversationId
      providerAccountId = result.accountId
    } catch (err) {
      finalStatus = 'failed'
      error = err instanceof Error ? err.message : 'LinkedIn send failed'
    }
  }

  store.update((db) => {
    db.messages.unshift({
      id: messageId,
      orgId: contact.orgId,
      projectId: contact.projectId,
      contactId: contact.id,
      subject,
      body,
      status: finalStatus,
      channel: messageChannel,
      mode,
      providerMessageId,
      providerThreadId,
      providerAccountId,
      senderConnectionId,
      error,
      sandbox: input.sandbox,
      createdAt: now,
      updatedAt: now,
      sentAt: finalStatus === 'sent' ? now : undefined,
      sendAt,
      stepId: input.stepId,
      ...(input.userId ? { userId: input.userId } : {})
    })
    const c = db.contacts.find((x) => x.id === contact.id)
    if (c && finalStatus === 'sent') {
      c.status = c.status === 'queued' ? 'active' : c.status
      c.stepIndex = c.stepIndex + 1
      c.updatedAt = now
      const done = new Set(c.channelsDone ?? [])
      done.add(messageChannel === 'linkedin' ? 'linkedin' : 'email')
      c.channelsDone = [...done]
    }
    db.activities.unshift({
      id: uid('act'),
      orgId: contact.orgId,
      projectId: contact.projectId,
      contactId: contact.id,
      kind:
        finalStatus === 'sent'
          ? messageChannel === 'linkedin'
            ? 'linkedin'
            : 'email'
          : messageChannel === 'linkedin'
            ? 'linkedin'
            : finalStatus === 'failed'
              ? 'email'
              : 'draft',
      summary:
        finalStatus === 'sent'
          ? messageChannel === 'linkedin'
            ? `Sent LinkedIn message to ${contact.name}`
            : `Sent email to ${contact.name}`
          : finalStatus === 'failed'
            ? `Failed to ${messageChannel === 'linkedin' ? 'message' : 'email'} ${contact.name}: ${error}`
            : `Saved ${messageChannel} draft for ${contact.name}`,
      createdAt: now,
      ...(input.userId ? { userId: input.userId } : {})
    })
    const project = db.projects.find((p) => p.id === contact.projectId)
    if (project) project.updatedAt = now
  })

  const message = toPublicMessage(store.db.messages.find((m) => m.id === messageId)!)
  if (finalStatus === 'failed') {
    return { ok: false, status: 502, body: { error: error ?? 'Send failed', message } }
  }
  return { ok: true, status: 201, body: { message } }
}

export function addPublicNote(store: DataStore, contactId: string, note: string): PublicContact {
  const now = Date.now()
  store.update((db) => {
    const c = db.contacts.find((x) => x.id === contactId)
    if (!c) return
    const stamped = `${new Date(now).toLocaleString()}: ${note.trim()}`
    c.notes = c.notes ? `${c.notes}\n${stamped}` : stamped
    c.updatedAt = now
    db.activities.unshift({
      id: uid('act'),
      orgId: c.orgId,
      projectId: c.projectId,
      contactId: c.id,
      kind: 'note',
      summary: note.trim(),
      createdAt: now
    })
  })
  const updated = store.db.contacts.find((c) => c.id === contactId)!
  enqueueHubSpotActivity(store, updated, { kind: 'note', body: note.trim(), at: now })
  return toPublicContact(updated)
}

export function findOrgMessage(store: DataStore, orgId: string, messageId: string) {
  return store.db.messages.find((m) => m.id === messageId && m.orgId === orgId) ?? null
}

export function getPublicSequence(store: DataStore, orgId: string, projectId: string) {
  const project = findOrgProject(store, orgId, projectId)
  if (!project) return null
  const steps = store.db.steps
    .filter((s) => s.projectId === projectId)
    .sort((a, b) => a.order - b.order)
  return {
    projectId,
    goal: project.spec?.goal ?? project.answers.goal,
    spec: project.spec,
    fieldCatalog: project.fieldCatalog?.length
      ? project.fieldCatalog
      : catalogFromContacts(store.db.contacts.filter((c) => c.projectId === projectId)),
    steps: steps.map(toPublicStep)
  }
}

/** Drop open sends for people taken off a step, and restore ones cancelled only for that reason. */
function syncStepAudience(
  db: Database,
  projectId: string,
  stepId: string,
  contactIds: string[] | undefined,
  auto: boolean,
  now: number
) {
  const limited = Boolean(contactIds?.length)
  const allowed = new Set(contactIds ?? [])
  for (const message of db.messages) {
    if (message.projectId !== projectId || message.stepId !== stepId) continue
    const onStep = !limited || allowed.has(message.contactId)
    if (!onStep && (message.status === 'draft' || message.status === 'queued')) {
      message.status = 'cancelled'
      message.error = 'Not on this step'
      message.updatedAt = now
      continue
    }
    if (onStep && message.status === 'cancelled' && message.error === 'Not on this step') {
      message.status = auto ? 'queued' : 'draft'
      delete message.error
      message.updatedAt = now
    }
  }
}

export function updatePublicSequence(
  store: DataStore,
  orgId: string,
  projectId: string,
  input: { goal?: string; steps?: unknown }
): { ok: true; sequence: NonNullable<ReturnType<typeof getPublicSequence>> } | { ok: false; error: string } {
  const project = findOrgProject(store, orgId, projectId)
  if (!project) return { ok: false, error: 'Project not found' }
  const parsed = parseDeploySpec({
    goal: input.goal ?? project.spec?.goal,
    segment: project.spec?.segment,
    primarySurface: project.spec?.primarySurface,
    channels: project.spec?.channels,
    kind: project.spec?.kind,
    steps: input.steps ?? project.spec?.steps
  })
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const steps = parsed.spec?.steps ?? project.spec?.steps
  if (!steps?.length) return { ok: false, error: 'spec.steps is required' }
  const spec = {
    ...(project.spec ?? {
      goal: input.goal ?? 'Book a meeting',
      segment: project.segment,
      primarySurface: 'inbox' as const,
      channels: ['email' as const],
      steps,
      kind: project.kind
    }),
    ...(parsed.spec ?? {}),
    steps
  }
  const previous = store.db.steps
    .filter((s) => s.projectId === projectId)
    .sort((a, b) => a.order - b.order)
  const people = store.db.contacts.filter((c) => c.projectId === projectId && c.orgId === orgId)
  const usedIds = new Set<string>()
  const planned: Array<{
    id: string
    order: number
    prev?: SequenceStep
    step: (typeof steps)[number]
    subject?: string
    body?: string
    contactIds?: string[]
  }> = []
  for (const [order, step] of steps.entries()) {
    const id = reuseStepId(previous, step, order, usedIds)
    const prev = previous.find((row) => row.id === id)
    let contactIds = prev?.contactIds?.length ? [...prev.contactIds] : undefined
    if (step.contactIds !== undefined) {
      if (!step.contactIds.length) {
        contactIds = undefined
      } else {
        const resolved = resolveStepAudience(people, step.contactIds)
        if (!resolved.ok) return { ok: false, error: resolved.error }
        contactIds = resolved.contactIds.length ? resolved.contactIds : undefined
      }
    }
    planned.push({
      id,
      order,
      prev,
      step,
      subject: step.subject !== undefined ? step.subject : prev?.subject,
      body: step.body !== undefined ? step.body : prev?.body,
      contactIds
    })
  }
  const now = Date.now()
  store.update((db) => {
    const next = db.projects.find((p) => p.id === projectId)
    if (!next) return
    next.spec = {
      ...spec,
      channels: channelsFromSteps(steps, spec.channels.length ? spec.channels : next.spec?.channels)
    }
    next.answers = { ...next.answers, goal: next.spec.goal }
    next.updatedAt = now
    const sequence = db.sequences.find((s) => s.projectId === projectId)
    if (sequence) {
      sequence.goal = next.spec.goal
      sequence.name = sequenceTitle(next.prompt || '', next.spec)
      next.name = sequence.name
      sequence.updatedAt = now
    }
    db.steps = db.steps.filter((s) => s.projectId !== projectId)
    const written = planned.map(({ id, order, prev, step, subject, body, contactIds }) => {
      const mode =
        step.channel === 'email' && step.mode === 'auto'
          ? ('auto' as const)
          : step.mode === 'manual'
            ? ('manual' as const)
            : prev?.channel === 'email'
              ? prev.mode
              : undefined
      const row = {
        id,
        orgId,
        sequenceId: sequence?.id ?? uid('seq'),
        projectId,
        day: step.day,
        channel: step.channel,
        label: step.label,
        subject,
        body,
        mode,
        ...(contactIds?.length ? { contactIds } : {}),
        ...(prev?.createdAt != null ? { createdAt: prev.createdAt } : prev ? {} : { createdAt: now }),
        order
      }
      if (prev) syncTemplateDrafts(db, orgId, projectId, prev, row, now)
      syncStepAudience(db, projectId, id, contactIds, mode === 'auto', now)
      return row
    })
    next.spec.steps = written.map((step) => ({
      day: step.day,
      channel: step.channel,
      label: step.label,
      subject: step.subject,
      body: step.body,
      ...(step.mode ? { mode: step.mode } : {}),
      ...(step.contactIds?.length ? { contactIds: step.contactIds } : {})
    }))
    db.steps.push(...written)
  })
  const sequence = getPublicSequence(store, orgId, projectId)
  if (!sequence) return { ok: false, error: 'Sequence update failed' }
  return { ok: true, sequence }
}

export function listPublicMessages(
  store: DataStore,
  opts: {
    orgId: string
    projectId?: string
    contactId?: string
    status?: MessageStatus
    limit?: number
    offset?: number
  }
) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const offset = Math.max(opts.offset ?? 0, 0)
  const rows = store.db.messages.filter((m) => {
    if (m.orgId !== opts.orgId) return false
    if (opts.projectId && m.projectId !== opts.projectId) return false
    if (opts.contactId && m.contactId !== opts.contactId) return false
    if (opts.status && m.status !== opts.status) return false
    return true
  })
  const sliced = rows.slice(offset, offset + limit)
  return {
    messages: sliced.map(toPublicMessage),
    total: rows.length,
    limit,
    offset
  }
}

export function patchPublicMessage(
  store: DataStore,
  orgId: string,
  messageId: string,
  input: { subject?: string; body?: string; status?: MessageStatus; sendAt?: number; stepId?: string }
): { ok: true; message: PublicMessage } | { ok: false; error: string } {
  const message = findOrgMessage(store, orgId, messageId)
  if (!message) return { ok: false, error: 'Message not found' }
  if (message.status === 'sent') return { ok: false, error: 'Sent messages cannot be edited' }
  if (input.status === 'sent') {
    return { ok: false, error: 'Use send on the draft instead of PATCH status=sent' }
  }
  const contact = findOrgContact(store, orgId, message.contactId)
  store.update((db) => {
    const row = db.messages.find((m) => m.id === messageId)
    if (!row) return
    if (typeof input.subject === 'string') {
      row.subject = contact ? interpolateTemplate(input.subject, contact) : input.subject
    }
    if (typeof input.body === 'string') {
      row.body = contact ? interpolateTemplate(input.body, contact) : input.body
    }
    if (input.status) row.status = input.status
    if (input.sendAt !== undefined) row.sendAt = input.sendAt
    if (typeof input.stepId === 'string' && input.stepId.trim()) row.stepId = input.stepId.trim()
    row.updatedAt = Date.now()
  })
  return { ok: true, message: toPublicMessage(store.db.messages.find((m) => m.id === messageId)!) }
}

type DeliverResult =
  | { ok: true; status: 200; body: { message: PublicMessage } }
  | { ok: false; status: 404 | 409 | 502; body: { error: string; message?: PublicMessage } }

/** Message ids with a provider send in progress. One writer process, so an in-memory lock is enough. */
const sendsInFlight = new Set<string>()

export async function deliverPublicMessage(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  messageId: string,
  sandbox?: boolean,
  userId?: string
): Promise<DeliverResult> {
  const message = findOrgMessage(store, orgId, messageId)
  if (!message) return { ok: false, status: 404, body: { error: 'Message not found' } }
  if (message.status === 'sent') {
    return { ok: false, status: 409, body: { error: 'Message already sent', message: toPublicMessage(message) } }
  }
  if (message.status === 'cancelled') {
    return { ok: false, status: 409, body: { error: 'Message was cancelled', message: toPublicMessage(message) } }
  }
  if (sendsInFlight.has(messageId)) {
    return { ok: false, status: 409, body: { error: 'Message is already being sent', message: toPublicMessage(message) } }
  }
  sendsInFlight.add(messageId)
  try {
    return await deliverClaimedMessage(store, config, orgId, message, sandbox, userId)
  } finally {
    sendsInFlight.delete(messageId)
  }
}

async function deliverClaimedMessage(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  message: Message,
  sandbox?: boolean,
  userId?: string
): Promise<DeliverResult> {
  const messageId = message.id
  const contact = findOrgContact(store, orgId, message.contactId)
  if (!contact) return { ok: false, status: 404, body: { error: 'Contact not found' } }
  const now = Date.now()
  const suppressed =
    sandbox || message.sandbox ? undefined : findSuppression(store.db, orgId, message.channel, contact)
  if (suppressed) {
    store.update((db) => {
      const row = db.messages.find((m) => m.id === messageId)
      if (!row) return
      row.status = 'cancelled'
      row.error = suppressionMessage(suppressed)
      row.updatedAt = now
    })
    return {
      ok: false,
      status: 409,
      body: {
        error: suppressionMessage(suppressed),
        message: toPublicMessage(store.db.messages.find((m) => m.id === messageId)!)
      }
    }
  }
  let mode: Message['mode'] = message.mode
  let providerMessageId = message.providerMessageId
  let providerThreadId = message.providerThreadId
  let providerAccountId = message.providerAccountId
  let senderConnectionId = message.senderConnectionId
  let error: string | undefined
  let finalStatus: MessageStatus = 'sent'
  const demo = sandbox || message.sandbox

  if (message.channel === 'email') {
    if (!contact.email?.trim()) {
      finalStatus = 'failed'
      error = 'This contact has no email address.'
    } else if (demo) {
      mode = 'demo'
      providerMessageId = `sandbox_mail_${now}`
      console.log('[jargon] email send skipped (sandbox)')
    } else {
      try {
        const result = await sendEmailForOrg(store, config, contact, {
          subject: message.subject,
          body: message.body
        })
        mode = result.mode
        providerMessageId = result.id
        providerThreadId = result.threadId
        senderConnectionId = result.senderConnectionId
      } catch (err) {
        finalStatus = 'failed'
        error = err instanceof Error ? err.message : 'Send failed'
      }
    }
  } else {
    try {
      const result = await sendHeyReachLinkedInMessage({
        store,
        config,
        orgId,
        linkedinUrl: contact.linkedinUrl ?? '',
        message: message.body,
        subject: message.subject,
        contact: {
          name: contact.name,
          company: contact.company,
          title: contact.title,
          email: contact.email
        },
        sandbox: demo
      })
      mode = result.mode
      providerMessageId = result.id
      providerThreadId = result.conversationId
      providerAccountId = result.accountId
    } catch (err) {
      finalStatus = 'failed'
      error = err instanceof Error ? err.message : 'LinkedIn send failed'
    }
  }

  store.update((db) => {
    const row = db.messages.find((m) => m.id === messageId)
    if (!row) return
    row.status = finalStatus
    row.mode = mode
    row.providerMessageId = providerMessageId
    row.providerThreadId = providerThreadId
    row.providerAccountId = providerAccountId
    row.senderConnectionId = senderConnectionId
    row.error = error
    row.updatedAt = now
    row.sentAt = finalStatus === 'sent' ? now : undefined
    if (finalStatus === 'sent' && userId) row.userId = userId
    if (finalStatus === 'sent') {
      const c = db.contacts.find((x) => x.id === contact.id)
      if (c) {
        c.status = c.status === 'queued' ? 'active' : c.status
        c.stepIndex = c.stepIndex + 1
        c.updatedAt = now
        const done = new Set(c.channelsDone ?? [])
        done.add(message.channel === 'linkedin' ? 'linkedin' : 'email')
        c.channelsDone = [...done]
      }
    }
  })
  if (finalStatus === 'sent' && !demo) {
    enqueueHubSpotActivity(
      store,
      contact,
      message.channel === 'linkedin'
        ? { kind: 'note', body: `LinkedIn message sent via Jargon:\n\n${message.body}`, at: now }
        : { kind: 'email', subject: message.subject, body: message.body, at: now }
    )
  }
  const updated = toPublicMessage(store.db.messages.find((m) => m.id === messageId)!)
  if (finalStatus === 'failed') {
    return { ok: false, status: 502, body: { error: error ?? 'Send failed', message: updated } }
  }
  return { ok: true, status: 200, body: { message: updated } }
}

export type EnrollSkip = { contactId: string; stepId?: string; reason: string }

function isOpenCadenceMessage(message: Message): boolean {
  return message.status !== 'cancelled' && message.status !== 'failed'
}

/** Open drafts that still match the previous step template follow the edited sequence copy. Personalized drafts stay. */
function syncTemplateDrafts(
  db: Database,
  orgId: string,
  projectId: string,
  prev: SequenceStep,
  next: { id: string; subject?: string; body?: string },
  now: number
) {
  const subjectChanged = (next.subject || '') !== (prev.subject || '')
  const bodyChanged = (next.body || '') !== (prev.body || '')
  if (!subjectChanged && !bodyChanged) return
  for (const message of db.messages) {
    if (message.orgId !== orgId || message.projectId !== projectId || message.stepId !== next.id) continue
    if (message.status === 'sent' || message.status === 'cancelled' || message.status === 'failed') continue
    if ((message.subject || '') !== (prev.subject || '') || (message.body || '') !== (prev.body || '')) continue
    message.subject = next.subject || ''
    message.body = next.body || ''
    message.updatedAt = now
  }
}

function reuseStepId(
  previous: SequenceStep[],
  step: { channel: SequenceStep['channel']; day: number },
  order: number,
  usedIds: Set<string>
): string {
  const sameIndex = previous[order]
  if (sameIndex && sameIndex.channel === step.channel && !usedIds.has(sameIndex.id)) {
    usedIds.add(sameIndex.id)
    return sameIndex.id
  }
  const sameDay = previous.find(
    (row) => row.channel === step.channel && row.day === step.day && !usedIds.has(row.id)
  )
  if (sameDay) {
    usedIds.add(sameDay.id)
    return sameDay.id
  }
  return uid('step')
}

function openCadenceDrafts(store: DataStore, contactId: string, channel: 'email' | 'linkedin'): Message[] {
  return store.db.messages
    .filter(
      (m) => m.contactId === contactId && m.channel === channel && isOpenCadenceMessage(m)
    )
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt)
}

function takeDraftForStep(drafts: Message[], stepId: string, claimed: Set<string>): Message | undefined {
  const bound = drafts.find((m) => m.stepId === stepId && !claimed.has(m.id))
  if (bound) return bound
  return drafts.find((m) => !m.stepId && !claimed.has(m.id))
}

function resolveDraftStep(
  steps: Array<PublicStep & { channel: 'email' | 'linkedin' }>,
  input?: { stepId?: string; day?: number }
): (PublicStep & { channel: 'email' | 'linkedin' }) | undefined {
  if (input?.stepId) return steps.find((step) => step.id === input.stepId)
  if (input?.day != null && Number.isFinite(input.day)) {
    return steps.find((step) => step.day === input.day) ?? steps[0]
  }
  return steps[0]
}

/** Save researched copy onto the matching cadence step. Never creates a second draft that hides the first. */
export async function upsertPublicDraft(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  contactId: string,
  input: {
    subject?: string
    body: string
    channel?: 'email' | 'linkedin'
    sandbox?: boolean
    stepId?: string
    day?: number
  }
): Promise<
  | { ok: true; status: 200 | 201; body: { message: PublicMessage } }
  | { ok: false; status: 404 | 409 | 502; body: { error: string; message?: PublicMessage } }
> {
  const contact = findOrgContact(store, orgId, contactId)
  if (!contact) return { ok: false, status: 404, body: { error: 'Contact not found' } }
  const channel = input.channel ?? 'email'
  const sequence = getPublicSequence(store, orgId, contact.projectId)
  const steps = (sequence?.steps ?? []).filter(
    (step): step is PublicStep & { channel: 'email' | 'linkedin' } =>
      step != null && step.channel === channel
  )
  const step = resolveDraftStep(steps, input)
  const claimed = new Set<string>()
  const existing = step
    ? takeDraftForStep(openCadenceDrafts(store, contactId, channel), step.id, claimed)
    : openCadenceDrafts(store, contactId, channel).find((m) => !m.stepId)
  if (existing && existing.status !== 'sent') {
    const patched = patchPublicMessage(store, orgId, existing.id, {
      subject: input.subject,
      body: input.body,
      stepId: step?.id ?? existing.stepId
    })
    if (!patched.ok) return { ok: false, status: 404, body: { error: patched.error } }
    markContactEnriched(store, contactId)
    return { ok: true, status: 200, body: { message: patched.message } }
  }
  const created = await sendPublicMessage(store, config, contact, {
    subject: input.subject,
    body: input.body,
    channel,
    status: 'draft',
    sandbox: input.sandbox,
    stepId: step?.id
  })
  if (!created.ok) return created
  markContactEnriched(store, contactId)
  return { ok: true, status: 201, body: created.body }
}

export function projectIsSequenced(store: DataStore, projectId: string): boolean {
  if (store.db.contacts.some((c) => c.projectId === projectId && enrolledAtOf(c) != null)) return true
  return store.db.messages.some((m) => m.projectId === projectId && Boolean(m.stepId))
}

function markContactEnriched(store: DataStore, contactId: string): void {
  store.update((db) => {
    const row = db.contacts.find((c) => c.id === contactId)
    if (!row) return
    const now = Date.now()
    row.enrichedAt = now
    row.updatedAt = now
  })
}

function writeCallWindow(store: DataStore, contactId: string, draft: CallWindowDraft): void {
  store.update((db) => {
    const row = db.contacts.find((c) => c.id === contactId)
    if (!row) return
    const callWindow = attachCallWindow(draft, row)
    if (!callWindow) return
    row.attrs = { ...(row.attrs ?? {}), [ATTR_CALL_WINDOW]: callWindow }
    row.updatedAt = Date.now()
  })
}

/** One researched window covers every contact in that industry and timezone. */
function spreadCallWindows(store: DataStore, orgId: string, projectId: string): void {
  store.update((db) => {
    const rows = db.contacts.filter((c) => c.orgId === orgId && c.projectId === projectId)
    const windows = new Map<string, ReturnType<typeof readCallWindow>>()
    for (const row of rows) {
      const window = readCallWindow(row.attrs)
      const key = window ? callWindowGroupKey(window) : null
      if (window && key && !windows.has(key)) windows.set(key, window)
    }
    if (!windows.size) return
    const now = Date.now()
    for (const row of rows) {
      if (readCallWindow(row.attrs)) continue
      const key = contactCallWindowKey(row)
      const window = key ? windows.get(key) : undefined
      if (!window) continue
      row.attrs = { ...(row.attrs ?? {}), [ATTR_CALL_WINDOW]: window }
      row.updatedAt = now
    }
  })
}

function mergeContactContext(store: DataStore, contactId: string, context: string[]): void {
  store.update((db) => {
    const row = db.contacts.find((c) => c.id === contactId)
    if (!row) return
    const merged = [...(row.context ?? [])]
    for (const line of context) {
      const text = line.trim()
      if (text && !merged.includes(text)) merged.push(text)
    }
    row.context = merged.slice(0, 8)
    row.updatedAt = Date.now()
  })
}

export function savePublicTalkTrack(
  store: DataStore,
  orgId: string,
  contactId: string,
  input: { body: string; context?: string[]; stepId?: string; callWindow?: CallWindowDraft }
): { ok: true; contact: PublicContact } | { ok: false; error: string } {
  const contact = findOrgContact(store, orgId, contactId)
  if (!contact) return { ok: false, error: 'Contact not found' }
  const body = input.body.trim()
  if (!body) return { ok: false, error: 'Talk track is empty' }
  store.update((db) => {
    const row = db.contacts.find((c) => c.id === contactId)
    if (!row) return
    const now = Date.now()
    const prev =
      row.attrs?.[ATTR_TALK_TRACKS] &&
      typeof row.attrs[ATTR_TALK_TRACKS] === 'object' &&
      !Array.isArray(row.attrs[ATTR_TALK_TRACKS])
        ? { ...(row.attrs[ATTR_TALK_TRACKS] as Record<string, string>) }
        : {}
    if (input.stepId) prev[input.stepId] = body
    const callWindow = input.callWindow ? attachCallWindow(input.callWindow, row) : undefined
    row.attrs = {
      ...(row.attrs ?? {}),
      [ATTR_TALK_TRACK]: body,
      ...(Object.keys(prev).length ? { [ATTR_TALK_TRACKS]: prev } : {}),
      ...(callWindow ? { [ATTR_CALL_WINDOW]: callWindow } : {})
    }
    if (input.context?.length) {
      const merged = [...(row.context ?? [])]
      for (const line of input.context) {
        const text = line.trim()
        if (text && !merged.includes(text)) merged.push(text)
      }
      row.context = merged.slice(0, 8)
    }
    row.enrichedAt = now
    row.updatedAt = now
    db.activities.unshift({
      id: uid('act'),
      orgId: row.orgId,
      projectId: row.projectId,
      contactId: row.id,
      kind: 'note',
      summary: `Saved talk track for ${row.name}`,
      createdAt: now
    })
  })
  return { ok: true, contact: toPublicContact(store.db.contacts.find((c) => c.id === contactId)!) }
}

export type ResearchCopyInput = {
  contactId: string
  body: string
  subject?: string
  channel?: Channel
  stepId?: string
  day?: number
  context?: string[]
  callWindow?: CallWindowDraft
}

export async function savePublicResearch(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  projectId: string,
  drafts: ResearchCopyInput[],
  opts?: { sandbox?: boolean; enroll?: boolean }
): Promise<
  | { ok: true; saved: number; failed: number; enrolled?: number }
  | { ok: false; error: string }
> {
  if (!findOrgProject(store, orgId, projectId)) return { ok: false, error: 'Project not found' }
  if (!drafts.length) return { ok: false, error: 'research is empty' }
  let saved = 0
  let failed = 0
  for (const draft of drafts) {
    const contact = findOrgContact(store, orgId, draft.contactId)
    if (!contact || contact.projectId !== projectId) {
      failed += 1
      continue
    }
    const channel = draft.channel ?? 'email'
    if (channel === 'call') {
      const result = savePublicTalkTrack(store, orgId, draft.contactId, {
        body: draft.body,
        context: draft.context,
        stepId: draft.stepId,
        callWindow: draft.callWindow
      })
      if (result.ok) saved += 1
      else failed += 1
      continue
    }
    const result = await upsertPublicDraft(store, config, orgId, draft.contactId, {
      subject: draft.subject,
      body: draft.body,
      channel,
      sandbox: opts?.sandbox,
      stepId: draft.stepId,
      day: draft.day
    })
    if (result.ok) {
      if (draft.context?.length) mergeContactContext(store, draft.contactId, draft.context)
      if (draft.callWindow) writeCallWindow(store, draft.contactId, draft.callWindow)
      saved += 1
    } else failed += 1
  }
  spreadCallWindows(store, orgId, projectId)
  let enrolled: number | undefined
  if (opts?.enroll !== false) {
    const contactIds = contactsForAutomaticEnroll(store, orgId, projectId)
    if (contactIds.length) {
      const started = await enrollPublicSequence(store, config, orgId, projectId, {
        contactIds,
        sandbox: opts?.sandbox
      })
      if (started.ok) enrolled = started.contacts
    }
  }
  return { ok: true, saved, failed, enrolled }
}

export async function addPublicContactsAndEnroll(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  projectId: string,
  inputs: DeployContactInput[]
): Promise<
  | { ok: true; added: number; contactCount: number; contacts: PublicContact[] }
  | { ok: false; error: string }
> {
  const result = addPublicContacts(store, orgId, projectId, inputs)
  if (!result.ok) return result
  if (projectIsSequenced(store, projectId)) {
    await enrollPublicSequence(store, config, orgId, projectId, {
      contactIds: result.contacts.map((c) => c.id)
    })
  }
  return result
}

export async function enrollPublicSequence(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  projectId: string,
  input?: {
    startAt?: number
    contactIds?: string[]
    sandbox?: boolean
  }
): Promise<
  | {
      ok: true
      projectId: string
      startAt: number
      contacts: number
      steps: number
      queued: number
      skipped: EnrollSkip[]
      messages: PublicMessage[]
    }
  | { ok: false; error: string }
> {
  const sequence = getPublicSequence(store, orgId, projectId)
  if (!sequence) return { ok: false, error: 'Project not found' }
  const steps = sequence.steps.filter((step): step is PublicStep => Boolean(step))
  if (!steps.length) return { ok: false, error: 'Sequence has no steps' }
  const all = store.db.contacts.filter((c) => c.projectId === projectId && c.orgId === orgId)
  const wanted = input?.contactIds?.length
    ? all.filter((c) => input.contactIds!.includes(c.id))
    : all
  if (!wanted.length) return { ok: false, error: 'No contacts to enroll' }
  const startAt = Number.isFinite(input?.startAt) ? Number(input!.startAt) : Date.now()
  const skipped: EnrollSkip[] = []
  const created: PublicMessage[] = []
  const requested = store.db.projects.find((p) => p.id === projectId)?.requestedFields
  const held = new Set<string>()

  for (const contact of wanted) {
    if (isSequenceStopStatus(contact.status)) {
      skipped.push({ contactId: contact.id, reason: `Contact is ${contact.status.replace('_', ' ')}` })
      continue
    }
    const missing = missingRequestedFields(contact, requested)
    if (missing.length) {
      held.add(contact.id)
      skipped.push({ contactId: contact.id, reason: `Missing requested fields: ${missing.join(', ')}` })
      continue
    }
    const claimed = new Set<string>()
    for (const step of steps) {
      if (!stepIncludesContact(step, contact)) continue
      if (step.channel === 'call') {
        if (!contact.phone?.trim()) {
          skipped.push({ contactId: contact.id, stepId: step.id, reason: 'Missing phone' })
        }
        continue
      }
      if (step.channel === 'email' && !contact.email?.trim()) {
        skipped.push({ contactId: contact.id, stepId: step.id, reason: 'Missing email' })
        continue
      }
      if (step.channel === 'linkedin' && !contact.linkedinUrl?.trim()) {
        skipped.push({ contactId: contact.id, stepId: step.id, reason: 'Missing LinkedIn URL' })
        continue
      }
      const sendAt = startAt + Number(step.day || 0) * DAY_MS
      const existing = takeDraftForStep(
        openCadenceDrafts(store, contact.id, step.channel),
        step.id,
        claimed
      )
      if (existing) {
        claimed.add(existing.id)
        if (existing.stepId === step.id && existing.sendAt != null) {
          skipped.push({ contactId: contact.id, stepId: step.id, reason: 'Already enrolled' })
          continue
        }
        // Keep Claude's researched copy. Only attach the step and send day.
        // Auto-send queues mail only after the user turns that step on.
        const auto = step.channel === 'email' && step.mode === 'auto'
        const patched = patchPublicMessage(store, orgId, existing.id, {
          stepId: step.id,
          sendAt: existing.sendAt ?? sendAt,
          status:
            existing.status === 'sent' || existing.status === 'cancelled'
              ? undefined
              : auto
                ? 'queued'
                : existing.status === 'queued'
                  ? 'draft'
                  : undefined
        })
        if (patched.ok) created.push(patched.message)
        continue
      }
      const auto = step.channel === 'email' && step.mode === 'auto'
      const personalized = contact.lane === 'agent'
      const result = await sendPublicMessage(store, config, contact, {
        subject: personalized && step.subject ? mergeTemplate(step.subject, contact) : step.subject,
        body: personalized ? mergeTemplate(step.body ?? '', contact) : (step.body ?? ''),
        channel: step.channel,
        // Manual steps stay drafts until the rep sends them. Auto emails queue for their day.
        status: auto ? 'queued' : 'draft',
        sendAt,
        stepId: step.id,
        sandbox: input?.sandbox
      })
      if (!result.ok) {
        skipped.push({
          contactId: contact.id,
          stepId: step.id,
          reason: result.body.error
        })
        continue
      }
      created.push(result.body.message)
    }
  }

  store.update((db) => {
    const now = Date.now()
    for (const contact of wanted) {
      if (isSequenceStopStatus(contact.status) || held.has(contact.id)) continue
      const row = db.contacts.find((c) => c.id === contact.id)
      if (!row) continue
      if (row.status === 'queued') {
        row.status = 'active'
      }
      if (enrolledAtOf(row) == null) {
        row.attrs = { ...(row.attrs ?? {}), [ATTR_ENROLLED_AT]: startAt }
      }
      row.updatedAt = now
    }
    const project = db.projects.find((p) => p.id === projectId)
    if (project) project.updatedAt = now
    db.activities.unshift({
      id: uid('act'),
      orgId,
      projectId,
      kind: 'campaign',
      summary: `Started sequence · ${wanted.length - held.size} contacts · ${steps.length} steps`,
      createdAt: now
    })
  })

  return {
    ok: true,
    projectId,
    startAt,
    contacts: wanted.length - held.size,
    steps: steps.length,
    queued: created.length,
    skipped,
    messages: created
  }
}

export function setStepSendMode(
  store: DataStore,
  orgId: string,
  projectId: string,
  stepId: string,
  mode: 'manual' | 'auto'
): { ok: true; mode: 'manual' | 'auto' } | { ok: false; error: string } {
  const project = findOrgProject(store, orgId, projectId)
  if (!project) return { ok: false, error: 'Project not found' }
  const step = store.db.steps.find((s) => s.id === stepId && s.projectId === projectId && s.orgId === orgId)
  if (!step) return { ok: false, error: 'Step not found' }
  if (step.channel !== 'email') return { ok: false, error: 'Only email steps can auto-send' }
  const sendMode = mode === 'auto' ? 'auto' : 'manual'
  const now = Date.now()
  store.update((db) => {
    const row = db.steps.find((s) => s.id === stepId)
    if (row) row.mode = sendMode
    const next = db.projects.find((p) => p.id === projectId)
    const specStep = next?.spec?.steps?.[row?.order ?? -1]
    if (specStep && specStep.channel === 'email') specStep.mode = sendMode
    for (const message of db.messages) {
      if (message.orgId !== orgId || message.stepId !== stepId) continue
      if (message.status === 'sent' || message.status === 'cancelled' || message.status === 'failed') continue
      if (sendMode === 'auto' && message.status === 'draft') {
        message.status = 'queued'
        if (message.sendAt == null) message.sendAt = now
      }
      if (sendMode === 'manual' && message.status === 'queued') message.status = 'draft'
      message.updatedAt = now
    }
    if (next) next.updatedAt = now
  })
  return { ok: true, mode: sendMode }
}

export type HubSpotPickerContact = {
  externalId: string
  name: string
  title: string
  company: string
  email: string
  phone: string
  linkedinUrl: string
  warmth: NonNullable<Contact['warmth']>
  attrs?: Record<string, unknown>
  priority?: LeadPriority
}

async function hubSpotPullForOrg(
  store: DataStore,
  orgId: string,
  accessToken: string,
  demo: boolean,
  segment?: CrmSegment
) {
  const wait = orgWaitsForHubSpotEnrichment(store, orgId)
  const pull = wait
    ? await pullHubSpotContactsUntilReady(accessToken, 200, demo, { segment })
    : await pullHubSpotContacts(accessToken, 200, demo, segment)
  return { pull, wait }
}

export async function listHubSpotContactsForEnroll(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  projectId?: string
): Promise<
  | {
      ok: true
      connected: boolean
      contacts: HubSpotPickerContact[]
      counts: Record<Warmth, number>
      pendingEnrichment?: number
      pending?: Array<{ name: string; company: string; title: string }>
      nextAction?: string
    }
  | { ok: false; error: string }
> {
  const project = projectId
    ? findOrgProject(store, orgId, projectId)
    : latestWorkspace(store, orgId)
  if (projectId && !project) return { ok: false, error: 'Project not found' }
  const conn = getConnection(store, orgId, 'hubspot')
  if (!conn || conn.status !== 'connected') {
    return { ok: true, connected: false, contacts: [], counts: { hot: 0, warm: 0, cold: 0, unknown: 0 } }
  }
  const secrets = readSecrets(conn)
  const demo = secrets.accessToken === 'demo-hubspot-token' || !config.hubspot.clientId
  try {
    const { pull, wait } = await hubSpotPullForOrg(
      store,
      orgId,
      await hubspotAccessToken(store, config, conn),
      demo,
      project?.brief?.segment
    )
    const contacts = rankLeads(
      pull.reachable.map((p) => ({
        externalId: p.externalId,
        name: p.name,
        title: p.title,
        company: p.company,
        email: p.email,
        phone: p.phone,
        linkedinUrl: p.linkedinUrl || '',
        warmth: (p.warmth ?? 'unknown') as NonNullable<Contact['warmth']>,
        attrs: p.attrs
      })),
      leadIdentity
    )
    return {
      ok: true,
      connected: true,
      contacts,
      counts: warmthCounts(contacts),
      pendingEnrichment: wait ? pull.recentlyPending : 0,
      pending: wait
        ? pull.pending.slice(0, 20).map((p) => ({
            name: p.name,
            company: p.company,
            title: p.title
          }))
        : undefined,
      nextAction:
        wait && pull.recentlyPending > 0 ? hubspotEnrichmentWaitMessage(pull.recentlyPending) : undefined
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'HubSpot request failed' }
  }
}

function upsertHubSpotProspects(
  store: DataStore,
  orgId: string,
  projectId: string,
  prospects: ContextProspect[],
  lane: 'agent' | 'rep'
): { ok: true; contactIds: string[] } | { ok: false; error: string } {
  const project = findOrgProject(store, orgId, projectId)
  if (!project) return { ok: false, error: 'Project not found' }
  const existing = store.db.contacts.filter((c) => c.projectId === projectId)
  const fresh = prospects.filter(
    (p) => !existing.some((c) => c.externalId === p.externalId && c.source === 'hubspot')
  )
  if (existing.length + fresh.length > MAX_CONTACTS) {
    return { ok: false, error: `workspace can hold ${MAX_CONTACTS} contacts` }
  }
  const contactIds: string[] = []
  store.update((db) => {
    const now = Date.now()
    for (const prospect of prospects) {
      const row = db.contacts.find(
        (c) => c.projectId === projectId && c.externalId === prospect.externalId && c.source === 'hubspot'
      )
      if (row) {
        row.name = prospect.name
        row.company = prospect.company
        row.title = prospect.title
        row.email = prospect.email
        row.phone = prospect.phone
        row.city = prospect.city
        row.linkedinUrl = prospect.linkedinUrl
        row.companyDomain = prospect.companyDomain
        row.companyIndustry = prospect.companyIndustry
        row.companySize = prospect.companySize
        if (prospect.warmth) row.warmth = prospect.warmth
        if (prospect.attrs && Object.keys(prospect.attrs).length) {
          row.attrs = { ...(row.attrs ?? {}), ...prospect.attrs }
        }
        row.context = prospect.context?.length ? prospect.context : factsFromProspect(prospect)
        row.updatedAt = now
        contactIds.push(row.id)
        continue
      }
      const [created] = prospectsToContacts(orgId, projectId, [prospect], 'hubspot')
      if (!created) continue
      created.status = 'queued'
      created.lane = lane
      if (lane === 'agent') created.enrichedAt = now
      db.contacts.push(created)
      contactIds.push(created.id)
    }
    setProjectCatalog(db, projectId)
    const next = db.projects.find((p) => p.id === projectId)
    if (next) {
      next.answers = { ...next.answers, data_source: 'hubspot', prospect_source: 'hubspot' }
      next.updatedAt = now
    }
  })
  return { ok: true, contactIds }
}

function warmthCounts(contacts: Array<{ warmth?: Warmth }>): Record<Warmth, number> {
  const counts: Record<Warmth, number> = { hot: 0, warm: 0, cold: 0, unknown: 0 }
  for (const contact of contacts) counts[contact.warmth ?? 'unknown'] += 1
  return counts
}

const DEFAULT_WARMTH_RULE = 'Enroll hot and warm. List cold contacts without enrolling them.'
const RANKED_QUEUE_RULE = 'Enroll everyone. The queue is already ranked by research signals.'
const LEGACY_HUBSPOT_RULE = 'Enroll the full HubSpot list. The queue is already ranked by research signals.'

export function saveWorkspaceBrief(
  store: DataStore,
  orgId: string,
  projectId: string,
  patch?: Partial<WorkspaceBrief>
): WorkspaceBrief | null {
  let brief: WorkspaceBrief | null = null
  store.update((db) => {
    const project = db.projects.find((p) => p.id === projectId && p.orgId === orgId)
    if (!project) return
    const contacts = db.contacts.filter((c) => c.projectId === projectId && isPriorityContact(c))
    const counts = warmthCounts(contacts)
    const goal = patch?.goal ?? project.brief?.goal ?? project.spec?.goal ?? project.answers.goal ?? ''
    const ranked = contacts.length ? rankLeads(contacts, leadIdentity) : []
    const inbound = ranked.filter((contact) => contact.priority?.motion === 'inbound').length
    const outbound = ranked.filter((contact) => contact.priority?.motion === 'outbound').length
    const storedRule = patch?.warmthRule ?? project.brief?.warmthRule
    const warmthRule =
      contacts.length &&
      (!storedRule || storedRule === DEFAULT_WARMTH_RULE || storedRule === LEGACY_HUBSPOT_RULE)
        ? RANKED_QUEUE_RULE
        : (storedRule ?? DEFAULT_WARMTH_RULE)
    const summary = contacts.length
      ? `${project.name}: ${goal || 'outbound'}. Priority queue: ${inbound} inbound, ${outbound} outbound, best call first.`
      : `${project.name}: ${goal || 'outbound'}. ${warmthRule} ${counts.hot} hot, ${counts.warm} warm, ${counts.cold} cold.`
    brief = {
      goal,
      warmthRule,
      lastSyncAt: patch && 'lastSyncAt' in patch ? patch.lastSyncAt : project.brief?.lastSyncAt,
      scheduleChoice: patch?.scheduleChoice ?? project.brief?.scheduleChoice,
      cadence: patch?.cadence ?? project.brief?.cadence,
      segment: patch && 'segment' in patch ? patch.segment : project.brief?.segment,
      unattended: patch && 'unattended' in patch ? patch.unattended : project.brief?.unattended,
      nextAgentRunAt:
        patch && 'nextAgentRunAt' in patch ? patch.nextAgentRunAt : project.brief?.nextAgentRunAt,
      summary
    }
    project.brief = brief
    project.updatedAt = Date.now()
  })
  return brief
}

export function latestWorkspace(store: DataStore, orgId: string): Project | null {
  const projects = store.db.projects.filter((p) => p.orgId === orgId)
  if (!projects.length) return null
  return [...projects].sort((a, b) => b.updatedAt - a.updatedAt)[0]
}

export async function enrollHubSpotContacts(
  store: DataStore,
  config: ServerConfig,
  orgId: string,
  projectId: string,
  externalIds: string[],
  sandbox?: boolean,
  warmth?: Warmth[] | 'all'
): Promise<{ ok: true; enrolled: number; listed: number; skipped: number } | { ok: false; error: string }> {
  const byWarmth = Array.isArray(warmth)
  if (!byWarmth && !externalIds.length) return { ok: false, error: 'Pick at least one contact' }
  const conn = getConnection(store, orgId, 'hubspot')
  if (!conn || conn.status !== 'connected') return { ok: false, error: 'HubSpot is not connected' }
  const secrets = readSecrets(conn)
  const demo = secrets.accessToken === 'demo-hubspot-token' || !config.hubspot.clientId
  const project = findOrgProject(store, orgId, projectId)
  const segment = project?.brief?.segment
  const lane = crmSegmentActive(segment) ? 'agent' : 'rep'
  let pull: Awaited<ReturnType<typeof pullHubSpotContacts>>
  let wait = false
  try {
    const loaded = await hubSpotPullForOrg(
      store,
      orgId,
      await hubspotAccessToken(store, config, conn),
      demo,
      segment
    )
    pull = loaded.pull
    wait = loaded.wait
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'HubSpot request failed' }
  }
  if (wait && pull.recentlyPending > 0) {
    return { ok: false, error: hubspotEnrichmentWaitMessage(pull.recentlyPending) }
  }
  const prospects = pull.reachable
  if (!prospects.length) return { ok: false, error: 'No HubSpot contacts with an email, phone, or LinkedIn URL' }
  const ranked = [...prospects].sort((a, b) => warmthRank(a.warmth) - warmthRank(b.warmth))
  const wanted = new Set(externalIds)
  const listed = byWarmth ? ranked : ranked.filter((p) => wanted.has(p.externalId))
  if (!listed.length) return { ok: false, error: 'None of those contacts are in HubSpot' }
  const inProject = store.db.contacts.filter((c) => c.projectId === projectId)
  const existingIds = new Set(
    inProject.filter((c) => c.source === 'hubspot' && c.externalId).map((c) => c.externalId as string)
  )
  const already = listed.filter((p) => existingIds.has(p.externalId))
  const fresh = listed.filter((p) => !existingIds.has(p.externalId)).slice(0, Math.max(0, MAX_CONTACTS - inProject.length))
  const fitting = [...already, ...fresh]
  if (!fitting.length) return { ok: false, error: `workspace can hold ${MAX_CONTACTS} contacts` }
  const upserted = upsertHubSpotProspects(store, orgId, projectId, fitting, lane)
  if (!upserted.ok) return upserted
  const enrollIds = store.db.contacts
    .filter((c) => {
      if (!upserted.contactIds.includes(c.id)) return false
      if (!byWarmth) return true
      return warmth.includes(c.warmth ?? 'unknown')
    })
    .map((c) => c.id)
  saveWorkspaceBrief(store, orgId, projectId, { lastSyncAt: Date.now() })
  if (!enrollIds.length) return { ok: true, enrolled: 0, listed: upserted.contactIds.length, skipped: upserted.contactIds.length }
  const started = await enrollPublicSequence(store, config, orgId, projectId, {
    contactIds: enrollIds,
    sandbox
  })
  if (!started.ok) return started
  saveWorkspaceBrief(store, orgId, projectId, { lastSyncAt: Date.now() })
  return {
    ok: true,
    enrolled: enrollIds.length,
    listed: upserted.contactIds.length,
    skipped: upserted.contactIds.length - enrollIds.length
  }
}

/** People a deploy or save may enroll on its own. Mail stays a draft unless that step's auto-send is on. */
function contactsForAutomaticEnroll(store: DataStore, orgId: string, projectId: string): string[] {
  return store.db.contacts
    .filter((c) => c.orgId === orgId && c.projectId === projectId)
    .map((c) => c.id)
}

/** Move agent-lane contacts onto the rep queue. Step index and copy stay put. */
export function promoteToRep(
  store: DataStore,
  orgId: string,
  contactIds: string[]
): { ok: true; promoted: string[] } | { ok: false; error: string } {
  const wanted = new Set(contactIds)
  if (!wanted.size) return { ok: false, error: 'Pick at least one contact' }
  const promoted: string[] = []
  const now = Date.now()
  store.update((db) => {
    for (const contact of db.contacts) {
      if (contact.orgId !== orgId || !wanted.has(contact.id)) continue
      contact.lane = 'rep'
      if (contact.status !== 'active') contact.status = 'queued'
      contact.updatedAt = now
      promoted.push(contact.id)
    }
  })
  if (!promoted.length) return { ok: false, error: 'No contacts matched' }
  return { ok: true, promoted }
}

/** Agent-lane people a reply or an interested outcome has made ready for a rep. */
export function promoteReadyAgentContacts(store: DataStore, orgId: string, projectId: string): string[] {
  const ids = store.db.contacts
    .filter(
      (contact) =>
        contact.orgId === orgId &&
        contact.projectId === projectId &&
        contact.lane === 'agent' &&
        (contact.status === 'replied' || contact.status === 'interested')
    )
    .map((contact) => contact.id)
  if (!ids.length) return []
  const result = promoteToRep(store, orgId, ids)
  return result.ok ? result.promoted : []
}

export async function dispatchDueMessages(
  store: DataStore,
  config: ServerConfig
): Promise<number> {
  const now = Date.now()
  const due = store.db.messages.filter(
    (m) => m.status === 'queued' && (m.sendAt ?? 0) <= now
  )
  let sent = 0
  for (const message of due) {
    const result = await deliverPublicMessage(store, config, message.orgId, message.id, message.sandbox)
    if (result.ok) sent += 1
  }
  return sent
}

export { isContactStatus, nextQueueContact }
