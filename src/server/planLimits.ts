import { PLANS, type PlanId } from './billing/catalog'
import type { BillingService } from './billing/types'
import type { DataStore } from './store'

export class PlanLimitError extends Error {
  readonly code = 'plan_limit'
  readonly status = 403

  constructor(message: string) {
    super(message)
    this.name = 'PlanLimitError'
  }
}

/** Comma-separated member emails from env. Unset falls back to the internal dogfood account. */
function emailFlag(name: string): Set<string> {
  const raw = process.env[name] ?? 'tara@jargonlabs.co'
  return new Set(raw.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean))
}

export function countOrgTools(store: DataStore, orgId: string): number {
  return store.db.projects.filter((p) => p.orgId === orgId).length
}

function orgHasMemberIn(store: DataStore, orgId: string, emails: Set<string>): boolean {
  if (!emails.size) return false
  const memberIds = new Set(
    store.db.memberships.filter((membership) => membership.orgId === orgId).map((membership) => membership.userId)
  )
  return store.db.users.some((user) => memberIds.has(user.id) && emails.has(user.email.trim().toLowerCase()))
}

/** Orgs with a member in JARGON_UNLIMITED_TOOLS_EMAILS create tools with no plan cap. */
export function orgSkipsToolLimit(store: DataStore, orgId: string): boolean {
  return orgHasMemberIn(store, orgId, emailFlag('JARGON_UNLIMITED_TOOLS_EMAILS'))
}

/**
 * Orgs with a member in JARGON_HUBSPOT_ENRICHMENT_WAIT_EMAILS wait for Lusha to
 * write enrichment into HubSpot before enrolling. Customers never wait.
 */
export function orgWaitsForHubSpotEnrichment(store: DataStore, orgId: string): boolean {
  return orgHasMemberIn(store, orgId, emailFlag('JARGON_HUBSPOT_ENRICHMENT_WAIT_EMAILS'))
}

/**
 * Orgs with a member in JARGON_ALLOW_DNC_CALLS_EMAILS can dial a number that is
 * on the do-not-call list. The DNC note stays on the call step.
 */
export function orgAllowsDncCalls(store: DataStore, orgId: string): boolean {
  return orgHasMemberIn(store, orgId, emailFlag('JARGON_ALLOW_DNC_CALLS_EMAILS'))
}

function upgradeAsk(planId: PlanId, billingUrl?: string): string {
  const offer =
    planId === 'team'
      ? 'Unlimited is $50/month for as many sequences as you need. Call create_billing_link with intent upgrade and plan scale.'
      : 'Plus is $20/month for 10 sequences. Unlimited is $50/month. Call create_billing_link with intent upgrade and plan team, or plan scale.'
  const link = billingUrl ? ` Send the user to ${billingUrl}.` : ''
  return `${offer} Do not collect card details.${link}`
}

/** Stop a new sequence when the plan's sequence cap is full, and tell the model to offer an upgrade. */
export async function assertCanCreateTool(
  billing: BillingService,
  store: DataStore,
  orgId: string
): Promise<void> {
  const credits = await billing.getCredits(orgId)
  const planId = (credits.plan ?? 'free') as PlanId
  const plan = PLANS[planId] ?? PLANS.free
  if (plan.maxTools == null) return
  if (orgSkipsToolLimit(store, orgId)) return

  const used = countOrgTools(store, orgId)
  if (used >= plan.maxTools) {
    const noun = plan.maxTools === 1 ? 'sequence' : 'sequences'
    throw new PlanLimitError(
      `${plan.name} includes ${plan.maxTools} ${noun}. To build another, ${upgradeAsk(planId, credits.billingUrl)}`
    )
  }
}
