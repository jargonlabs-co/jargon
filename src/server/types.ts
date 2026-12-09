import type {
  CreditLedgerRow,
  CreditLotRow,
  CreditWalletRow,
  OrgBillingRow,
  UsageDailyRow
} from './billing/types'
import type { Play, PlayAssignment } from '../shared/play'
import type { Warmth } from '../shared/warmth'

export type { PlanId } from './billing/catalog'

export type ProjectKind = 'dialer' | 'sequencer' | 'cadence' | 'list' | 'today' | 'generic'
export type PrimarySurface = 'queue' | 'dial' | 'inbox' | 'linkedin' | 'sequence'
export type CampaignState = 'ACTIVE' | 'PAUSED' | 'DRAFT'
export type ContactStatus =
  | 'queued'
  | 'active'
  | 'completed'
  | 'replied'
  | 'no_answer'
  | 'interested'
  | 'not_interested'
  | 'meeting_booked'

/** HubSpot slice an unattended agent works. Reps only see people promoted out of it. */
export interface CrmSegment {
  leadStatus?: string
  lifecycleStage?: string
  listId?: string
}

export interface BookedMeeting {
  provider: 'gmail' | 'outlook'
  eventId: string
  htmlLink?: string
  start: string
  end: string
  title: string
  /** When the invite was sent. Missing on invites booked before this field existed. */
  bookedAt?: number
  /** Member who sent the invite. */
  userId?: string
}
export type CallPhase = 'dialing' | 'ringing' | 'connected' | 'completed' | 'failed'
export type CallMode = 'demo' | 'plivo'
export type MessageStatus = 'draft' | 'queued' | 'sent' | 'failed' | 'cancelled'
export type Channel = 'email' | 'call' | 'linkedin'
export type FieldOrigin = 'identity' | 'attrs'
export type FieldType = 'string' | 'number' | 'list'
export type { Warmth }

export interface WorkspaceBrief {
  goal: string
  /** Who gets enrolled on a CRM refresh. Cold contacts stay listed. */
  warmthRule: string
  lastSyncAt?: number
  /** Set after Claude asks and the user answers. The cadence itself lives on the Claude task. */
  scheduleChoice?: 'accepted' | 'declined'
  cadence?: string
  /** CRM slice the agent enrolls. Absent means the whole portal, on the rep lane. */
  segment?: CrmSegment
  /** User allowed Jargon to pull, enroll, and promote this workspace with no further prompt. */
  unattended?: 'accepted' | 'declined'
  /** Unix ms. The scheduler runs the agent lane when this is due. */
  nextAgentRunAt?: number
  summary: string
}

export interface FieldDef {
  key: string
  label: string
  type: FieldType
  origin: FieldOrigin
}

export type StepSendMode = 'manual' | 'auto'

export interface WorkspaceSpecStep {
  day: number
  channel: Channel
  label: string
  subject?: string
  body?: string
  /** Email steps only. Auto queues the send; manual becomes a task. */
  mode?: StepSendMode
  /** When set, only these contacts get the step. Absent or empty means everyone enrolled. Ids or exact names. */
  contactIds?: string[]
}

export interface WorkspaceSpec {
  goal: string
  segment: string
  primarySurface: PrimarySurface
  channels: Channel[]
  steps: WorkspaceSpecStep[]
  kind: ProjectKind
}

export type DeploySpecInput = {
  goal?: string
  segment?: string
  primarySurface?: PrimarySurface
  channels?: Channel[]
  steps?: WorkspaceSpecStep[]
  kind?: ProjectKind
}

export type ConnectionProvider =
  | 'hubspot'
  | 'heyreach'
  | 'postgres'
  | 'railway'
  | 'gong'
  | 'salesforce'
  | MailboxProvider
/** External sequencer a workspace can push into. */
export type SequencerProvider = 'gong' | 'salesforce' | 'hubspot'
/** The customer's own sending mailbox. */
export type MailboxProvider = 'gmail' | 'outlook'
export type ConnectionStatus = 'connected' | 'disconnected' | 'error' | 'pending'

export interface User {
  id: string
  email: string
  name: string
  /** Supabase Auth user id — required for product login */
  supabaseUserId?: string
  createdAt: number
  updatedAt: number
}

export interface Org {
  id: string
  name: string
  slug: string
  /** Sender postal address for the email footer (CAN-SPAM). */
  postalAddress?: string
  createdAt: number
  updatedAt: number
}

export interface Membership {
  id: string
  orgId: string
  userId: string
  role: 'owner' | 'admin' | 'member'
  createdAt: number
}

export interface Session {
  id: string
  userId: string
  orgId: string
  tokenHash: string
  createdAt: number
  expiresAt: number
}

export type ApiKeyEnvironment = 'live' | 'sandbox'

export interface ApiKey {
  id: string
  orgId: string
  userId: string
  name: string
  /** First 8 chars of key for display, e.g. jarg_a1b2 */
  prefix: string
  tokenHash: string
  environment: ApiKeyEnvironment
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export interface ApiKeyPublic {
  id: string
  name: string
  prefix: string
  environment: ApiKeyEnvironment
  createdAt: number
  lastUsedAt?: number
  revokedAt?: number
}

export interface IdempotencyRecord {
  id: string
  orgId: string
  keyHash: string
  method: string
  path: string
  status: number
  body: unknown
  createdAt: number
  expiresAt: number
}

export interface RateWindow {
  id: string
  orgId: string
  action: 'message' | 'call' | 'pool_email' | 'pool_linkedin' | 'pool_voice' | 'mailbox_email'
  windowStart: number
  count: number
}

export type PoolChannel = 'email' | 'voice' | 'linkedin'

/** Sticky org → managed outbound resource (mailbox, SIP endpoint, or LI seat). */
export interface PoolAssignment {
  id: string
  orgId: string
  channel: PoolChannel
  memberId: string
  createdAt: number
}

export interface Connection {
  id: string
  orgId: string
  provider: ConnectionProvider
  status: ConnectionStatus
  accountLabel?: string
  /** AES-GCM encrypted JSON blob of provider tokens/credentials */
  secretsCipher: string
  meta: Record<string, string>
  lastSyncAt?: number
  error?: string
  createdAt: number
  updatedAt: number
}

export interface OAuthState {
  id: string
  orgId: string
  userId: string
  provider: ConnectionProvider
  codeVerifier?: string
  createdAt: number
  expiresAt: number
}

export interface Project {
  id: string
  orgId: string
  name: string
  kind: ProjectKind
  prompt: string
  segment: string
  team: string
  description: string
  answers: Record<string, string>
  /** Compiled motion: channels, primary surface, and sequence steps. */
  spec?: WorkspaceSpec
  /** Discovered variables for this workspace's source (identity + attrs). */
  fieldCatalog?: FieldDef[]
  /** Fields the deploy prompt asked the copy to use; contacts missing any are not enrolled. */
  requestedFields?: string[]
  /** What a new Claude chat or a scheduled run should resume. */
  brief?: WorkspaceBrief
  /** Audience and variable contract when the prompt was a play. */
  play?: Play
  /** Who this sequence is assigned to. */
  assignment?: PlayAssignment
  createdAt: number
  updatedAt: number
}

export interface Campaign {
  id: string
  orgId: string
  projectId: string
  name: string
  state: CampaignState
  type: string
  done: number
  total: number
  ringRatio: number
  answerRatio: number
  createdAt: number
  updatedAt: number
}

export interface Sequence {
  id: string
  orgId: string
  projectId: string
  name: string
  goal: string
  createdAt: number
  updatedAt: number
}

export interface SequenceStep {
  id: string
  orgId: string
  sequenceId: string
  projectId: string
  day: number
  channel: Channel
  label: string
  subject?: string
  body?: string
  /** Email steps only. Missing means manual. */
  mode?: 'manual' | 'auto'
  /** When set, only these contacts get the step. Absent or empty means everyone enrolled. */
  contactIds?: string[]
  /** When the step was added. Older activity must not complete a step created after it. */
  createdAt?: number
  order: number
}

export interface Contact {
  id: string
  orgId: string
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
  externalId?: string
  source?: 'seed' | 'manual' | 'hubspot' | 'heyreach' | 'postgres' | 'railway'
  accountName?: string
  channelsDone?: Channel[]
  linkedinUrl?: string
  companyDomain?: string
  companyIndustry?: string
  companySize?: string
  companyRevenue?: string
  /** CRM warmth. Missing means the contact was not scored. */
  warmth?: Warmth
  /** Short talk-track snippets for dialer / queue (e.g. tenure, funding). */
  context?: string[]
  /** Source-specific fields that are not part of the core identity. */
  attrs?: Record<string, unknown>
  /** Agent-lane contacts stay out of the rep queue until promoted. Missing means rep. */
  lane?: 'agent' | 'rep'
  meeting?: BookedMeeting
  enrichedAt?: number
  createdAt: number
  updatedAt: number
}

export interface CallSession {
  id: string
  orgId: string
  projectId: string
  contactId: string
  phase: CallPhase
  disposition?: ContactStatus
  providerCallSid?: string
  mode: CallMode
  /** Managed voice pool member (exclusive DID). */
  poolMemberId?: string
  /** Plivo-rented caller ID used on Dial XML (attestation A). */
  fromNumber?: string
  /** E.164 number dialed; differs from the contact phone when the dialer overrides it. */
  to?: string
  startedAt: number
  connectedAt?: number
  endedAt?: number
  /** Sequence step this call was placed for. Missing on older calls. */
  stepId?: string
  /** Member who placed the call. Missing on older calls. */
  userId?: string
}

export interface Message {
  id: string
  orgId: string
  projectId: string
  contactId: string
  subject: string
  body: string
  status: MessageStatus
  channel: 'email' | 'linkedin'
  providerMessageId?: string
  /** Gmail thread, Outlook conversation, or HeyReach conversation; replies are matched on it. */
  providerThreadId?: string
  providerAccountId?: number
  /** The org mailbox connection that sent it. Unset for the shared pool. */
  senderConnectionId?: string
  mode: 'demo' | 'gmail' | 'outlook' | 'heyreach'
  createdAt: number
  updatedAt: number
  sentAt?: number
  /** When status is queued, send at this unix ms. */
  sendAt?: number
  sandbox?: boolean
  error?: string
  /** Sequence step this message was enrolled from. */
  stepId?: string
  /** Member who sent it. Missing on agent sends and older messages. */
  userId?: string
}

export interface Activity {
  id: string
  orgId: string
  projectId: string
  contactId?: string
  kind: 'call' | 'email' | 'draft' | 'linkedin' | 'note' | 'campaign' | 'system' | 'sync'
  summary: string
  createdAt: number
  /** Member who took the action. Missing on inbound replies, agent sends, and older rows. */
  userId?: string
}

/** @deprecated Use orgBilling. Kept so hosted JSON/Postgres blobs migrate cleanly. */
export type SubscriptionStatus = 'active' | 'trialing' | 'past_due' | 'canceled' | 'none'

export interface Subscription {
  id: string
  orgId: string
  plan: 'free' | 'pro' | 'team' | 'scale'
  status: SubscriptionStatus
  stripeCustomerId?: string
  stripeSubscriptionId?: string
  currentPeriodEnd?: number
  createdAt: number
  updatedAt: number
}

export type OrgBillingRecord = OrgBillingRow
export type CreditWalletRecord = CreditWalletRow
export type CreditLotRecord = CreditLotRow
export type CreditLedgerRecord = CreditLedgerRow
export type UsageDailyRecord = UsageDailyRow

export interface McpOAuthClient {
  id: string
  clientId: string
  clientName: string
  redirectUris: string[]
  createdAt: number
}

export interface McpAuthCode {
  id: string
  codeHash: string
  clientId: string
  userId: string
  orgId: string
  redirectUri: string
  codeChallenge: string
  state?: string
  createdAt: number
  expiresAt: number
}

export interface McpAccessToken {
  id: string
  tokenHash: string
  clientId: string
  userId: string
  orgId: string
  createdAt: number
  expiresAt: number
  /** Rotated on every refresh; the old one stops working. */
  refreshHash?: string
  refreshExpiresAt?: number
}

export interface Database {
  users: User[]
  orgs: Org[]
  memberships: Membership[]
  sessions: Session[]
  apiKeys: ApiKey[]
  subscriptions: Subscription[]
  orgBilling: OrgBillingRecord[]
  creditWallets: CreditWalletRecord[]
  creditLots: CreditLotRecord[]
  creditLedger: CreditLedgerRecord[]
  usageDaily: UsageDailyRecord[]
  connections: Connection[]
  oauthStates: OAuthState[]
  projects: Project[]
  campaigns: Campaign[]
  sequences: Sequence[]
  steps: SequenceStep[]
  contacts: Contact[]
  calls: CallSession[]
  messages: Message[]
  activities: Activity[]
  idempotencyRecords: IdempotencyRecord[]
  rateWindows: RateWindow[]
  poolAssignments: PoolAssignment[]
  mcpOAuthClients: McpOAuthClient[]
  mcpAuthCodes: McpAuthCode[]
  mcpAccessTokens: McpAccessToken[]
  suppressions: Suppression[]
  hubspotOutbox: HubSpotOutboxItem[]
  /** Queue of people waiting to enroll into Gong / Salesforce / HubSpot sequences. */
  sequencerEnrollOutbox: SequencerEnrollOutboxItem[]
}

export type SuppressionKind = 'email' | 'domain' | 'phone' | 'linkedin'
export type SuppressionReason = 'unsubscribed' | 'bounced' | 'complaint' | 'do_not_call' | 'manual'

/** An activity waiting to be logged on the contact's HubSpot record. */
export interface HubSpotOutboxItem {
  id: string
  orgId: string
  contactId: string
  /** Empty until flush matches or creates the HubSpot person (by id or email). */
  hubspotContactId?: string
  email?: string
  kind: 'email' | 'call' | 'note' | 'meeting'
  properties: Record<string, string>
  attempts: number
  nextAttemptAt: number
  lastError?: string
  createdAt: number
}

/** One person waiting to enroll into an external sequencer (Gong flow, SF cadence, HubSpot sequence). */
export interface SequencerEnrollOutboxItem {
  id: string
  orgId: string
  projectId: string
  provider: SequencerProvider
  contactId: string
  /** Gong flow id, Salesforce ActionCadence id/name, or HubSpot sequence id. */
  externalSequenceId: string
  /** Gong flowInstanceOwnerEmail or HubSpot senderEmail. */
  ownerEmail?: string
  /** HubSpot userId query param, or Salesforce cadence assignee user id. */
  ownerUserId?: string
  attempts: number
  nextAttemptAt: number
  lastError?: string
  createdAt: number
}

/** A recipient Jargon must not contact. `orgId: null` applies to every org (hard bounces). */
export interface Suppression {
  id: string
  orgId: string | null
  kind: SuppressionKind
  /** Lowercased email or domain, E.164 phone, or normalized LinkedIn URL. */
  value: string
  reason: SuppressionReason
  source?: string
  createdAt: number
}

export interface ProjectBundle {
  project: Project
  campaigns: Campaign[]
  sequences: Sequence[]
  steps: SequenceStep[]
  contacts: Contact[]
  calls: CallSession[]
  messages: Message[]
  activities: Activity[]
  analytics: AnalyticsSummary
}

export interface AnalyticsSummary {
  enrolled: number
  contacted: number
  replied: number
  booked: number
  calls: number
  emailsSent: number
  openRate: number
  answerRate: number
}

export interface PublicUser {
  id: string
  email: string
  name: string
}

export interface AuthPayload {
  token: string
  user: PublicUser
  org: Org
}

export interface ConnectionPublic {
  id: string
  provider: ConnectionProvider
  status: ConnectionStatus
  accountLabel?: string
  meta: Record<string, string>
  lastSyncAt?: number
  error?: string
  updatedAt: number
}
