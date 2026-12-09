import express from 'express'
import cors from 'cors'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import type { Server } from 'http'
import type { DataStore } from './store'
import {
  analyticsFor,
  bundleProject,
  isContactStatus,
  listProjectContacts,
  nextQueueContact
} from './queries'
import type { CallPhase, ContactStatus, ProjectKind } from './types'
import { loadConfig, type ServerConfig } from './config'
import {
  authPayload,
  destroySession,
  provisionWorkspace,
  requireAuth,
  toPublicUser
} from './auth'
import { adminTokenMatches, uid } from './crypto'
import {
  requestPasswordReset,
  signInWithPassword,
  signUpWithPassword,
  EmailNotConfirmedError,
  resendVerificationEmail,
  supabaseConfigured,
  updatePasswordWithAccessToken
} from './providers/supabaseAuth'
import {
  consumeOAuthState,
  getConnection,
  readSecrets,
  toPublicConnection,
  upsertConnection
} from './connections'
import { escapeEmailHtml as escapeHtml, platformGmailReady } from './providers/gmail'
import {
  exchangeMailboxCode,
  finishMailboxOAuthHtml,
  isMailboxProvider,
  mailboxAuthUrl,
  mailboxConfigured,
  revokeMailbox
} from './mailboxes'
import { mountComplianceRoutes } from './complianceRoutes'
import { toE164 } from '../shared/phone'
import { consumeRateLimit, ipRateLimit } from './rateLimit'
import { PlanLimitError } from './planLimits'
import { plivoSipUsername, poolHealth, PoolBudgetError } from './outboundPools'
import { isProduction } from './env'
import {
  addSuppression,
  OutboundBlockedError,
  readUnsubscribeToken,
  unsubscribePageHtml
} from './compliance'
import {
  hangupLiveCall,
  inspectLiveVoice,
  createVoiceToken,
  voiceIsLive
} from './providers/voice'
import {
  inspectPlivoVoice,
  plivoDialXml,
  plivoFormValue,
  plivoRejectXml,
  plivoWebhookBase,
  verifyPlivoSignature
} from './providers/plivo'
import {
  exchangeHubSpotCode,
  fetchHubSpotContacts,
  finishHubSpotOAuthHtml,
  hubspotAuthUrl,
  writeHubSpotContactsToProjects,
  hubspotAccessToken
} from './providers/hubspot'
import {
  connectGongAccessKey,
  exchangeGongCode,
  finishGongOAuthHtml,
  gongAuthUrl
} from './providers/gong'
import {
  exchangeSalesforceCode,
  finishSalesforceOAuthHtml,
  salesforceAuthUrl
} from './providers/salesforce'
import {
  DEFAULT_PROSPECTS_TABLE,
  fetchPostgresProspects,
  postgresAccountLabel,
  readPostgresSecrets,
  validatePostgresProspects,
  writePostgresContactsToProjects
} from './providers/postgresProspects'
import {
  exchangeRailwayCode,
  fetchRailwayDatabaseUrl,
  finishRailwayOAuthHtml,
  listRailwayPostgresTargets,
  railwayAuthUrl,
  resolveRailwayAccessToken,
  syncRailwayProspects
} from './providers/railway'
import { createApiKey, listApiKeys, revokeApiKey } from './apiKeys'
import { listPortalBuilds } from './portal'
import { inferDeployParamsAsync } from './deploy'
import { createProjectRecord } from './projectCreate'
import { parseDeploySpec } from '../shared/workspaceSpec'
import { createV1Router } from './v1'
import { mountMcp } from './mcpHttp'
import { claudeConnectorStatus } from './mcpOauth'
import { extractContactsFromPrompt, parseDeployContacts } from './deployContacts'
import {
  addPublicNote,
  applyDisposition,
  isSequenceStopStatus,
  completePublicCall,
  dashboardFor,
  outboundCallBlockReason,
  sendPublicMessage,
  startPublicCall
} from './publicApi'
import { createBillingService, chargeIfLive, meBillingFields, projectNamesFor, refundCredits } from './billing'
import { parseUsageRange } from './billing/view'
import { startOutboundScheduler } from './scheduler'
import { DeleteBlockedError, deleteOrg, exportOrgData } from './accountData'
import { errorHandler, requestLogger } from './observability'

export async function createApi(store: DataStore, config: ServerConfig = loadConfig()) {
  const billing = await createBillingService(store, config)
  startOutboundScheduler(store, config, billing)
  const app = express()
  app.use(requestLogger())
  app.use(cors({ origin: true, credentials: true }))
  app.use(
    express.static(join(dirname(fileURLToPath(import.meta.url)), 'public'), {
      maxAge: '7d',
      index: false,
      fallthrough: true
    })
  )
  app.post('/billing/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body ?? {}))
      const result = await billing.applyStripeWebhook(raw, req.header('stripe-signature'))
      res.json(result)
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'status' in err ? Number((err as { status: number }).status) : 400
      res.status(status || 400).json({ error: err instanceof Error ? err.message : 'Webhook failed' })
    }
  })
  app.use(express.json({ limit: '2mb' }))
  app.use(express.urlencoded({ extended: true }))

  const auth = requireAuth(store, config)
  const paramId = (value: string | string[]): string => (Array.isArray(value) ? value[0] : value)

  if (isProduction()) app.set('trust proxy', 1)
  const FIFTEEN_MIN = 15 * 60 * 1000
  app.use('/auth/login', ipRateLimit('sign-in', 20, FIFTEEN_MIN))
  app.use('/auth/register', ipRateLimit('sign-up', 5, FIFTEEN_MIN))
  app.use('/auth/forgot-password', ipRateLimit('password reset', 5, FIFTEEN_MIN))
  app.use('/auth/resend-verification', ipRateLimit('confirmation email', 5, FIFTEEN_MIN))
  app.use('/auth/reset-password', ipRateLimit('password reset', 10, FIFTEEN_MIN))
  // Claude calls these from shared Anthropic IPs, so the limits are loose.
  app.use('/oauth/register', ipRateLimit('client registration', 100, FIFTEEN_MIN))
  app.use('/oauth/token', ipRateLimit('token', 300, FIFTEEN_MIN))

  app.use('/v1', createV1Router(store, config, billing))
  mountMcp(app, store, config, billing)
  app.get('/openapi.json', (_req, res) => {
    res.redirect(302, '/v1/openapi.json')
  })

  // The API host (api.jargonlabs.co, and legacy www). Opening it in a browser should land on the app.
  app.get('/', (_req, res) => {
    res.redirect(302, `${config.appUrl}/`)
  })

  app.get('/health', (_req, res) => {
    res.json({ ok: true, storage: process.env.DATABASE_URL ? 'postgres' : 'json' })
  })

  app.get('/health/details', (req, res) => {
    if (!adminTokenMatches(req.header('authorization'))) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    res.json({
      ok: true,
      multiTenant: true,
      demoMode: config.demoMode,
      providers: {
        hubspot: config.hubspot.clientId ? 'live' : 'demo',
        gmail: platformGmailReady(config) ? 'live' : 'demo',
        plivo: inspectPlivoVoice(config).ok ? 'live' : 'demo',
        heyreach: config.heyreach.apiKey ? 'live' : 'unset',
        railway: config.railway.clientId ? 'live' : 'demo',
        auth: supabaseConfigured(config) ? 'supabase' : 'unconfigured',
        billing: billing.backend,
        stripe: billing.paymentsReady ? 'live' : 'pending'
      },
      publicUrl: config.publicUrl,
      storage: process.env.DATABASE_URL ? 'postgres' : 'json',
      userCount: store.db.users.length,
      outboundPools: poolHealth(store, config),
      features: { deploy: true, cli: true, mcp: true }
    })
  })

  // GET only shows a button: link scanners prefetch GETs. Mail clients' one-click (RFC 8058) POSTs.
  app.get('/u/:token', (req, res) => {
    const target = readUnsubscribeToken(paramId(req.params.token))
    res.type('html').send(
      unsubscribePageHtml(
        target
          ? `<p>Stop emails to <strong>${escapeHtml(target.email)}</strong>?</p>
<form method="post"><button type="submit">Unsubscribe</button></form>`
          : '<p>This unsubscribe link is invalid.</p>'
      )
    )
  })

  app.post('/u/:token', (req, res) => {
    const target = readUnsubscribeToken(paramId(req.params.token))
    if (!target || !store.db.orgs.some((o) => o.id === target.orgId)) {
      res.status(400).type('html').send(unsubscribePageHtml('<p>This unsubscribe link is invalid.</p>'))
      return
    }
    addSuppression(store, {
      orgId: target.orgId,
      kind: 'email',
      value: target.email,
      reason: 'unsubscribed',
      source: 'unsubscribe_link'
    })
    res.type('html').send(unsubscribePageHtml("<p>You're unsubscribed. You won't get more emails from this sender.</p>"))
  })

  // Claude concatenates the MCP host with dashboardPath.
  // The tool UI lives on JARGON_APP_URL (jargonlabs.co).
  app.get('/tools/:id', (req, res) => {
    const id = paramId(req.params.id)
    if (!id || !/^[\w-]+$/.test(id)) {
      res.status(404).json({ error: 'Not found' })
      return
    }
    res.redirect(302, dashboardFor(id, config.appUrl).dashboardUrl)
  })

  // ——— Auth: Supabase Auth only (passwords never stored on Railway) ———
  app.post('/auth/register', async (req, res) => {
    if (!supabaseConfigured(config)) {
      res.status(503).json({
        error: 'Auth is not configured. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY.'
      })
      return
    }
    const { email, password, name, orgName } = req.body as {
      email?: string
      password?: string
      name?: string
      orgName?: string
    }
    const trimmedName = name?.trim() ?? ''
    const trimmedOrg = orgName?.trim() ?? ''
    if (!trimmedName || !trimmedOrg || !email?.trim() || !password || password.length < 6) {
      res.status(400).json({ error: 'name, organization, email, and password (6+ chars) required' })
      return
    }
    const normalized = email.trim().toLowerCase()

    try {
      const signed = await signUpWithPassword(config, {
        email: normalized,
        password,
        name: trimmedName,
        orgName: trimmedOrg
      })
      if (signed.verificationRequired) {
        // The workspace is created at the first sign-in, after the email is confirmed.
        res.status(202).json({
          verificationRequired: true,
          email: normalized,
          message: `Check ${normalized} for a confirmation link, then sign in.`
        })
        return
      }
      const { user, org } = provisionWorkspace(store, {
        email: normalized,
        name: trimmedName,
        orgName: trimmedOrg,
        supabaseUserId: signed.supabaseUser.id
      })
      res.status(201).json(authPayload(store, signed.accessToken, user, org))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Register failed'
      if (/already registered|sign in instead/i.test(message)) {
        res.status(409).json({ error: message })
        return
      }
      res.status(400).json({ error: message })
    }
  })

  app.post('/auth/login', async (req, res) => {
    if (!supabaseConfigured(config)) {
      res.status(503).json({
        error: 'Auth is not configured. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY.'
      })
      return
    }
    const { email, password } = req.body as { email?: string; password?: string }
    if (!email || !password) {
      res.status(400).json({ error: 'email and password required' })
      return
    }
    const normalized = email.trim().toLowerCase()

    try {
      const signed = await signInWithPassword(config, { email: normalized, password })
      const meta = (signed.supabaseUser.user_metadata ?? {}) as { name?: unknown; orgName?: unknown }
      const { user, org } = provisionWorkspace(store, {
        email: normalized,
        name: typeof meta.name === 'string' ? meta.name : undefined,
        orgName: typeof meta.orgName === 'string' ? meta.orgName : undefined,
        supabaseUserId: signed.supabaseUser.id
      })
      res.json(authPayload(store, signed.accessToken, user, org))
    } catch (err) {
      if (err instanceof EmailNotConfirmedError) {
        res.status(403).json({ error: err.message, code: err.code })
        return
      }
      res.status(401).json({ error: err instanceof Error ? err.message : 'Invalid credentials' })
    }
  })

  app.post('/auth/resend-verification', async (req, res) => {
    if (!supabaseConfigured(config)) {
      res.status(503).json({ error: 'Auth is not configured.' })
      return
    }
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
    if (!email) {
      res.status(400).json({ error: 'email required' })
      return
    }
    try {
      await resendVerificationEmail(config, email)
    } catch (err) {
      console.warn('[jargon] resend verification failed', err instanceof Error ? err.message : err)
    }
    res.json({ ok: true, message: 'If that account is waiting for confirmation, a new link is on the way.' })
  })

  app.post('/auth/forgot-password', async (req, res) => {
    if (!supabaseConfigured(config)) {
      res.status(503).json({ error: 'Auth is not configured.' })
      return
    }
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
    if (!email) {
      res.status(400).json({ error: 'email required' })
      return
    }
    try {
      await requestPasswordReset(config, email, `${config.appUrl}/reset-password`)
    } catch (err) {
      // Supabase returns 200 when the address is unknown, so a thrown error is a real send failure
      // (rate limit, SMTP, redirect). Do not report that as success.
      console.warn('[jargon] password reset request failed', err instanceof Error ? err.message : err)
      const message = err instanceof Error ? err.message : ''
      const limited = /rate limit|too many|once every|over_email_send_rate_limit/i.test(message)
      res.status(limited ? 429 : 503).json({
        error: limited
          ? 'Too many emails were sent. Wait a few minutes, then try again. If you just created an account, use the confirmation link already in your inbox.'
          : 'Could not send a reset email. Try again in a few minutes.'
      })
      return
    }
    // 200 when Supabase accepted the request, including unknown addresses.
    res.json({ ok: true, message: 'If that email is registered, a reset link is on the way.' })
  })

  app.post('/auth/reset-password', async (req, res) => {
    if (!supabaseConfigured(config)) {
      res.status(503).json({ error: 'Auth is not configured.' })
      return
    }
    const { accessToken, password } = req.body as { accessToken?: string; password?: string }
    if (!accessToken?.trim() || !password) {
      res.status(400).json({ error: 'accessToken and password required' })
      return
    }
    try {
      await updatePasswordWithAccessToken(config, accessToken.trim(), password)
      res.json({ ok: true })
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not reset password' })
    }
  })

  app.post('/auth/logout', auth, (req, res) => {
    if (req.auth!.via === 'session') {
      destroySession(store, req.auth!.token)
    }
    res.status(204).end()
  })

  app.post('/auth/api-keys', auth, (req, res) => {
    const { name, environment } = req.body as {
      name?: string
      environment?: 'live' | 'sandbox'
    }
    if (environment && environment !== 'live' && environment !== 'sandbox') {
      res.status(400).json({ error: 'environment must be live or sandbox' })
      return
    }
    const { apiKey, token } = createApiKey(store, {
      orgId: req.auth!.org.id,
      userId: req.auth!.user.id,
      name: name?.trim() || 'API key',
      environment
    })
    res.status(201).json({
      id: apiKey.id,
      name: apiKey.name,
      prefix: apiKey.prefix,
      environment: apiKey.environment,
      key: token,
      createdAt: apiKey.createdAt
    })
  })

  app.get('/auth/api-keys', auth, (req, res) => {
    res.json(listApiKeys(store, req.auth!.org.id))
  })

  app.delete('/auth/api-keys/:id', auth, (req, res) => {
    const ok = revokeApiKey(store, req.auth!.org.id, paramId(req.params.id))
    if (!ok) {
      res.status(404).json({ error: 'API key not found' })
      return
    }
    res.status(204).end()
  })

  app.get('/auth/me', auth, async (req, res) => {
    const credits = await billing.getCredits(req.auth!.org.id)
    res.json({
      user: toPublicUser(req.auth!.user),
      org: req.auth!.org,
      demoMode: config.demoMode,
      outbound: {
        email: platformGmailReady(config) ? 'live' : 'demo',
        voice: voiceIsLive(config) ? 'live' : 'demo',
        linkedin: config.heyreach.apiKey ? 'live' : 'demo'
      },
      ...meBillingFields(credits),
      claude: claudeConnectorStatus(store, config, req.auth!.org.id)
    })
  })

  mountComplianceRoutes(app, store, auth, {
    suppressions: '/account/suppressions',
    compliance: '/account/compliance'
  })

  // ——— Portal & account ———
  app.get('/portal/builds', auth, (req, res) => {
    res.json({ builds: listPortalBuilds(store, req.auth!.org.id) })
  })

  app.patch('/account/org', auth, (req, res) => {
    const { name } = req.body as { name?: string }
    const trimmed = name?.trim()
    if (!trimmed) {
      res.status(400).json({ error: 'name required' })
      return
    }
    const orgId = req.auth!.org.id
    store.update((db) => {
      const org = db.orgs.find((o) => o.id === orgId)
      if (org) {
        org.name = trimmed
        org.updatedAt = Date.now()
      }
    })
    const org = store.db.orgs.find((o) => o.id === orgId)!
    res.json({ org })
  })

  app.get('/account/export', auth, (req, res) => {
    const data = exportOrgData(store, req.auth!.org.id)
    if (!data) {
      res.status(404).json({ error: 'Workspace not found' })
      return
    }
    const day = new Date().toISOString().slice(0, 10)
    res.setHeader('Content-Disposition', `attachment; filename="jargon-${req.auth!.org.slug}-${day}.json"`)
    res.json(data)
  })

  app.delete('/account', auth, async (req, res) => {
    if (req.auth!.via === 'api_key') {
      res.status(403).json({ error: 'Sign in at jargonlabs.co to delete your workspace.' })
      return
    }
    const org = req.auth!.org
    const confirm = typeof req.body?.confirm === 'string' ? req.body.confirm.trim() : ''
    if (confirm !== org.name.trim()) {
      res.status(400).json({ error: 'Type your workspace name to confirm.', code: 'confirm_required' })
      return
    }
    try {
      res.json({ ok: true, ...(await deleteOrg(store, config, billing, org.id)) })
    } catch (err) {
      if (err instanceof DeleteBlockedError) {
        res.status(409).json({ error: err.message, billingUrl: err.billingUrl })
        return
      }
      throw err
    }
  })

  app.get('/account', auth, async (req, res) => {
    const snapshot = await billing.snapshot(req.auth!.org.id, projectNamesFor(store, req.auth!.org.id))
    res.json({
      ...snapshot,
      claude: claudeConnectorStatus(store, config, req.auth!.org.id)
    })
  })

  app.get('/account/credits', auth, async (req, res) => {
    res.json(await billing.getCredits(req.auth!.org.id))
  })

  app.get('/account/usage', auth, async (req, res) => {
    const parsed = parseUsageRange(req.query)
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error })
      return
    }
    res.json(await billing.getUsage(req.auth!.org.id, projectNamesFor(store, req.auth!.org.id), parsed.range))
  })

  app.post('/account/billing-link', auth, async (req, res) => {
    const intent = req.body?.intent as 'upgrade' | 'topup' | 'portal' | undefined
    if (intent !== 'upgrade' && intent !== 'topup' && intent !== 'portal') {
      res.status(400).json({ error: 'intent must be upgrade, topup, or portal' })
      return
    }
    try {
      const link = await billing.createBillingLink({
        orgId: req.auth!.org.id,
        email: req.auth!.user.email,
        name: req.auth!.org.name,
        intent,
        plan: req.body?.plan,
        packId: req.body?.packId
      })
      res.json(link)
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Could not create billing link' })
    }
  })

  // ——— Data layer (customer) ———
  app.get('/connections', auth, (req, res) => {
    const list = store.db.connections
      .filter(
        (c) =>
          c.orgId === req.auth!.org.id &&
          (c.provider === 'hubspot' ||
            c.provider === 'postgres' ||
            c.provider === 'railway' ||
            c.provider === 'gong' ||
            c.provider === 'salesforce' ||
            isMailboxProvider(c.provider))
      )
      .map(toPublicConnection)
    res.json(list)
  })

  app.post('/connections/railway/start', auth, (req, res) => {
    if (!config.railway.clientId) {
      res.status(400).json({
        error:
          'Railway OAuth is not configured. Set RAILWAY_CLIENT_ID and RAILWAY_CLIENT_SECRET on the API.'
      })
      return
    }
    const { org, user } = req.auth!
    const url = railwayAuthUrl(store, config, org.id, user.id)
    res.json({ url })
  })

  app.get('/oauth/railway/callback', async (req, res) => {
    try {
      const { code, state } = req.query as { code?: string; state?: string }
      if (!code || !state) {
        res.status(400).send(finishRailwayOAuthHtml(config, false, 'Missing code/state'))
        return
      }
      const oauth = consumeOAuthState(store, state)
      if (!oauth) {
        res.status(400).send(finishRailwayOAuthHtml(config, false, 'Invalid or expired state'))
        return
      }
      const tokens = await exchangeRailwayCode(config, code)
      upsertConnection(store, {
        orgId: oauth.orgId,
        provider: 'railway',
        status: 'connected',
        accountLabel: tokens.accountLabel,
        secrets: tokens,
        meta: {
          mode: code === 'demo' || !config.railway.clientId ? 'demo' : 'live',
          needsBind: '1',
          table: DEFAULT_PROSPECTS_TABLE
        }
      })
      res.send(
        finishRailwayOAuthHtml(
          config,
          true,
          `Signed in as ${tokens.accountLabel}. Choose a Postgres project in Jargon.`
        )
      )
    } catch (err) {
      res
        .status(500)
        .send(
          finishRailwayOAuthHtml(config, false, err instanceof Error ? err.message : 'Error')
        )
    }
  })

  app.get('/connections/railway/resources', auth, async (req, res) => {
    const orgId = req.auth!.org.id
    try {
      const resolved = await resolveRailwayAccessToken(store, config, orgId)
      if (!resolved) {
        res.status(400).json({ error: 'Railway not connected' })
        return
      }
      const projects = await listRailwayPostgresTargets(resolved.accessToken, resolved.demo)
      res.json({ projects })
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to list Railway projects'
      })
    }
  })

  app.post('/connections/railway/bind', auth, async (req, res) => {
    const body = (req.body ?? {}) as {
      projectId?: string
      environmentId?: string
      serviceId?: string
      table?: string
      projectName?: string
      serviceName?: string
    }
    const orgId = req.auth!.org.id
    const conn = getConnection(store, orgId, 'railway')
    if (!conn || conn.status !== 'connected') {
      res.status(400).json({ error: 'Railway not connected — connect OAuth first' })
      return
    }
    if (!body.projectId?.trim() || !body.environmentId?.trim()) {
      res.status(400).json({ error: 'projectId and environmentId required' })
      return
    }
    const table = (body.table?.trim() || DEFAULT_PROSPECTS_TABLE).replace(/[^a-zA-Z0-9_]/g, '')
    try {
      const resolved = await resolveRailwayAccessToken(store, config, orgId)
      if (!resolved) {
        res.status(400).json({ error: 'Railway not connected' })
        return
      }
      // Validate we can resolve a DB URL (fails fast if private-only)
      if (!resolved.demo) {
        await fetchRailwayDatabaseUrl({
          accessToken: resolved.accessToken,
          projectId: body.projectId.trim(),
          environmentId: body.environmentId.trim(),
          serviceId: body.serviceId?.trim() || undefined,
          demo: false
        })
      }
      const labelParts = [
        body.projectName?.trim() || body.projectId.slice(0, 8),
        body.serviceName?.trim() || 'Postgres',
        table
      ]
      const connection = upsertConnection(store, {
        orgId,
        provider: 'railway',
        status: 'connected',
        accountLabel: labelParts.join(' · '),
        secrets: readSecrets(conn),
        meta: {
          ...conn.meta,
          needsBind: '0',
          projectId: body.projectId.trim(),
          environmentId: body.environmentId.trim(),
          serviceId: body.serviceId?.trim() || '',
          projectName: body.projectName?.trim() || '',
          serviceName: body.serviceName?.trim() || '',
          table,
          mode: resolved.demo ? 'demo' : 'live'
        }
      })
      res.json({ connection: toPublicConnection(connection), table })
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to bind Railway Postgres'
      })
    }
  })

  app.post('/connections/railway/sync', auth, async (req, res) => {
    const { projectId, limit } = req.body as { projectId?: string; limit?: number }
    const orgId = req.auth!.org.id
    try {
      const result = await syncRailwayProspects({
        store,
        config,
        orgId,
        projectId,
        limit
      })
      if (projectId) {
        res.json(bundleProject(store.db, projectId))
        return
      }
      res.json(result)
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Railway sync failed'
      })
    }
  })

  app.post('/connections/postgres/start', auth, async (req, res) => {
    const body = (req.body ?? {}) as {
      databaseUrl?: string
      table?: string
      columnMap?: Record<string, string>
    }
    const databaseUrl = body.databaseUrl?.trim() || ''
    const table = (body.table?.trim() || DEFAULT_PROSPECTS_TABLE).replace(/[^a-zA-Z0-9_]/g, '')
    const validated = await validatePostgresProspects(databaseUrl, table)
    if (!validated.ok) {
      res.status(400).json({ error: validated.error })
      return
    }
    const orgId = req.auth!.org.id
    const extra: Record<string, string> = { databaseUrl, table }
    if (body.columnMap && Object.keys(body.columnMap).length > 0) {
      extra.columnMap = JSON.stringify(body.columnMap)
    }
    const connection = upsertConnection(store, {
      orgId,
      provider: 'postgres',
      status: 'connected',
      accountLabel: validated.label || postgresAccountLabel(databaseUrl, table),
      secrets: {
        accessToken: databaseUrl,
        extra
      },
      meta: {
        table,
        rowCount: String(validated.rowCount),
        mode: 'live'
      }
    })
    res.json({
      connection: toPublicConnection(connection),
      rowCount: validated.rowCount,
      table
    })
  })

  app.post('/connections/postgres/sync', auth, async (req, res) => {
    const { projectId, limit } = req.body as { projectId?: string; limit?: number }
    const orgId = req.auth!.org.id
    const conn = getConnection(store, orgId, 'postgres')
    if (!conn || conn.status !== 'connected') {
      res.status(400).json({ error: 'Postgres prospects database not connected' })
      return
    }
    const secrets = readSecrets(conn)
    const { databaseUrl, table } = readPostgresSecrets(secrets)
    if (!databaseUrl) {
      res.status(400).json({ error: 'Postgres connection missing databaseUrl' })
      return
    }
    try {
      let columnMap: Record<string, string> | undefined
      if (secrets.extra?.columnMap) {
        try {
          columnMap = JSON.parse(secrets.extra.columnMap) as Record<string, string>
        } catch {
          columnMap = undefined
        }
      }
      const prospects = await fetchPostgresProspects({
        databaseUrl,
        table,
        limit: limit ?? 100,
        columnMap
      })
      const count = writePostgresContactsToProjects(store, orgId, prospects, projectId, {
        table
      })
      store.update((db) => {
        const c = db.connections.find((x) => x.id === conn.id)
        if (c) {
          c.lastSyncAt = Date.now()
          c.updatedAt = Date.now()
          c.meta = { ...c.meta, rowCount: String(prospects.length), table }
        }
      })
      if (projectId) {
        res.json(bundleProject(store.db, projectId))
        return
      }
      res.json({ count, source: 'postgres', table })
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Postgres sync failed'
      })
    }
  })

  app.post('/connections/:provider/start', auth, async (req, res) => {
    const provider = paramId(req.params.provider)
    if (provider === 'railway') {
      const { org, user } = req.auth!
      if (!config.railway.clientId) {
        res.status(400).json({
          error:
            'Railway OAuth is not configured. Set RAILWAY_CLIENT_ID and RAILWAY_CLIENT_SECRET.'
        })
        return
      }
      res.json({ url: railwayAuthUrl(store, config, org.id, user.id) })
      return
    }
    if (provider === 'postgres') {
      res.status(400).json({
        error: 'Prefer Connect Railway (OAuth). Advanced: POST /connections/postgres/start'
      })
      return
    }
    if (isMailboxProvider(provider)) {
      if (!mailboxConfigured(config, provider)) {
        res.status(400).json({
          error:
            provider === 'gmail'
              ? 'Gmail sending is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the API.'
              : 'Outlook sending is not configured. Set MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET on the API.'
        })
        return
      }
      const { org, user } = req.auth!
      res.json({ url: mailboxAuthUrl(store, config, provider, org.id, user.id) })
      return
    }
    if (provider === 'heyreach') {
      res.status(400).json({
        error: 'Calling and LinkedIn are sent by Jargon on managed infrastructure — no API keys needed.'
      })
      return
    }
    if (provider === 'gong') {
      const { org, user } = req.auth!
      res.json({ url: gongAuthUrl(store, config, org.id, user.id) })
      return
    }
    if (provider === 'salesforce') {
      if (!config.salesforce.clientId) {
        res.status(400).json({
          error:
            'Salesforce OAuth is not configured. Set SALESFORCE_CLIENT_ID and SALESFORCE_CLIENT_SECRET on the API.'
        })
        return
      }
      const { org, user } = req.auth!
      res.json({ url: salesforceAuthUrl(store, config, org.id, user.id) })
      return
    }
    if (provider !== 'hubspot') {
      res.status(400).json({
        error:
          'Unknown data source. Connect HubSpot, Railway, Gong, or Salesforce, or bring a list via Claude.'
      })
      return
    }
    const { org, user } = req.auth!
    const url = hubspotAuthUrl(store, config, org.id, user.id)
    res.json({ url })
  })

  app.post('/connections/gong/credentials', auth, (req, res) => {
    const body = (req.body ?? {}) as {
      accessKey?: string
      accessKeySecret?: string
      apiBaseUrl?: string
      accountLabel?: string
    }
    try {
      const connection = connectGongAccessKey(store, req.auth!.org.id, {
        accessKey: body.accessKey ?? '',
        accessKeySecret: body.accessKeySecret ?? '',
        apiBaseUrl: body.apiBaseUrl,
        accountLabel: body.accountLabel
      })
      res.json({ connection: toPublicConnection(connection) })
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gong credentials rejected' })
    }
  })

  app.get('/oauth/gong/callback', async (req, res) => {
    try {
      const { code, state } = req.query as { code?: string; state?: string }
      if (!code || !state) {
        res.status(400).send(finishGongOAuthHtml(config, false, 'Missing code/state'))
        return
      }
      const oauth = consumeOAuthState(store, state)
      if (!oauth) {
        res.status(400).send(finishGongOAuthHtml(config, false, 'Invalid or expired state'))
        return
      }
      const tokens = await exchangeGongCode(config, code)
      upsertConnection(store, {
        orgId: oauth.orgId,
        provider: 'gong',
        status: 'connected',
        accountLabel: tokens.accountLabel,
        secrets: tokens,
        meta: { mode: code === 'demo' || !config.gong.clientId ? 'demo' : 'live', auth: 'oauth' }
      })
      res.send(finishGongOAuthHtml(config, true, 'Gong is connected. You can push sequences into Engage flows.'))
    } catch (err) {
      res
        .status(500)
        .send(finishGongOAuthHtml(config, false, err instanceof Error ? err.message : 'Error'))
    }
  })

  app.get('/oauth/salesforce/callback', async (req, res) => {
    try {
      const { code, state } = req.query as { code?: string; state?: string }
      if (!code || !state) {
        res.status(400).send(finishSalesforceOAuthHtml(config, false, 'Missing code/state'))
        return
      }
      const oauth = consumeOAuthState(store, state)
      if (!oauth) {
        res.status(400).send(finishSalesforceOAuthHtml(config, false, 'Invalid or expired state'))
        return
      }
      const tokens = await exchangeSalesforceCode(config, code)
      upsertConnection(store, {
        orgId: oauth.orgId,
        provider: 'salesforce',
        status: 'connected',
        accountLabel: tokens.accountLabel,
        secrets: tokens,
        meta: { mode: code === 'demo' || !config.salesforce.clientId ? 'demo' : 'live' }
      })
      res.send(
        finishSalesforceOAuthHtml(
          config,
          true,
          'Salesforce is connected. You can push sequences into Sales Engagement cadences.'
        )
      )
    } catch (err) {
      res
        .status(500)
        .send(finishSalesforceOAuthHtml(config, false, err instanceof Error ? err.message : 'Error'))
    }
  })

  app.get('/oauth/hubspot/callback', async (req, res) => {
    try {
      const { code, state } = req.query as { code?: string; state?: string }
      if (!code || !state) {
        res.status(400).send(finishHubSpotOAuthHtml(config, false, 'Missing code/state'))
        return
      }
      const oauth = consumeOAuthState(store, state)
      if (!oauth) {
        res.status(400).send(finishHubSpotOAuthHtml(config, false, 'Invalid or expired state'))
        return
      }
      const tokens = await exchangeHubSpotCode(config, code)
      upsertConnection(store, {
        orgId: oauth.orgId,
        provider: 'hubspot',
        status: 'connected',
        accountLabel: tokens.accountLabel,
        secrets: tokens,
        meta: { mode: code === 'demo' || !config.hubspot.clientId ? 'demo' : 'live' }
      })
      const demo = tokens.accessToken === 'demo-hubspot-token' || !config.hubspot.clientId
      const prospects = await fetchHubSpotContacts(tokens.accessToken, 100, demo)
      writeHubSpotContactsToProjects(store, oauth.orgId, prospects)
      res.send(
        finishHubSpotOAuthHtml(
          config,
          true,
          `Loaded ${prospects.length} contacts into your tools.`
        )
      )
    } catch (err) {
      res
        .status(500)
        .send(finishHubSpotOAuthHtml(config, false, err instanceof Error ? err.message : 'Error'))
    }
  })

  app.get('/oauth/:provider/callback', async (req, res, next) => {
    const provider = paramId(req.params.provider)
    if (!isMailboxProvider(provider)) {
      next()
      return
    }
    try {
      const { code, state, error_description } = req.query as {
        code?: string
        state?: string
        error_description?: string
      }
      if (!code || !state) {
        res.status(400).send(finishMailboxOAuthHtml(config, provider, false, error_description || 'Missing code/state'))
        return
      }
      const oauth = consumeOAuthState(store, state)
      if (!oauth || oauth.provider !== provider) {
        res.status(400).send(finishMailboxOAuthHtml(config, provider, false, 'Invalid or expired state'))
        return
      }
      const { secrets, email, cursor } = await exchangeMailboxCode(config, provider, code)
      const replaced = store.db.connections.filter(
        (c) => c.orgId === oauth.orgId && isMailboxProvider(c.provider) && c.provider !== provider
      )
      for (const old of replaced) await revokeMailbox(old).catch(() => undefined)
      if (replaced.length) {
        const ids = new Set(replaced.map((c) => c.id))
        store.update((db) => {
          db.connections = db.connections.filter((c) => !ids.has(c.id))
        })
      }
      upsertConnection(store, {
        orgId: oauth.orgId,
        provider,
        status: 'connected',
        accountLabel: email,
        secrets,
        meta: { email, cursor }
      })
      res.send(finishMailboxOAuthHtml(config, provider, true, `Email will now send from ${email}.`))
    } catch (err) {
      res
        .status(500)
        .send(finishMailboxOAuthHtml(config, provider, false, err instanceof Error ? err.message : 'Error'))
    }
  })

  app.delete('/connections/:provider', auth, async (req, res) => {
    const provider = paramId(req.params.provider)
    if (!isMailboxProvider(provider)) {
      res.status(400).json({ error: 'Only email mailboxes can be disconnected here.' })
      return
    }
    const conn = getConnection(store, req.auth!.org.id, provider)
    if (!conn) {
      res.status(404).json({ error: 'Not connected' })
      return
    }
    await revokeMailbox(conn).catch(() => undefined)
    store.update((db) => {
      db.connections = db.connections.filter((c) => c.id !== conn.id)
    })
    res.json({ ok: true })
  })

  app.post('/connections/hubspot/sync', auth, async (req, res) => {
    const { projectId, limit } = req.body as { projectId?: string; limit?: number }
    const orgId = req.auth!.org.id
    const conn = getConnection(store, orgId, 'hubspot')
    if (!conn || conn.status !== 'connected') {
      res.status(400).json({ error: 'HubSpot not connected' })
      return
    }
    const secrets = readSecrets(conn)
    const demo = secrets.accessToken === 'demo-hubspot-token' || !config.hubspot.clientId
    try {
      const prospects = await fetchHubSpotContacts(
        await hubspotAccessToken(store, config, conn),
        limit ?? 100,
        demo
      )
      const count = writeHubSpotContactsToProjects(store, orgId, prospects, projectId)
      const connRow = store.db.connections.find((c) => c.id === conn.id)
      if (connRow) {
        store.update((db) => {
          const c = db.connections.find((x) => x.id === conn.id)
          if (c) {
            c.lastSyncAt = Date.now()
            c.updatedAt = Date.now()
          }
        })
      }
      if (projectId) {
        res.json(bundleProject(store.db, projectId))
        return
      }
      res.json({ count, source: 'hubspot' })
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'HubSpot sync failed' })
    }
  })

  app.get('/voice/token', auth, async (req, res) => {
    const identity = `user_${req.auth!.user.id}`.replace(/[^A-Za-z0-9_-]/g, '_')
    try {
      res.json(
        await createVoiceToken(config, identity, {
          store,
          orgId: req.auth!.org.id
        })
      )
    } catch (err) {
      const status =
        err && typeof err === 'object' && 'status' in err
          ? Number((err as { status: number }).status)
          : 503
      res.status(status || 503).json({
        error: err instanceof Error ? err.message : 'Voice is not ready'
      })
    }
  })

  const plivoCallbackUrl = `${plivoWebhookBase(config)}/voice/plivo/dial`

  const verifyPlivo: express.RequestHandler = (req, res, next) => {
    const authToken = config.plivo.authToken
    if (!authToken && !isProduction()) {
      next()
      return
    }
    const ok = verifyPlivoSignature({
      authToken,
      url: `${plivoWebhookBase(config)}${req.originalUrl}`,
      nonce: req.header('x-plivo-signature-v3-nonce'),
      signature: req.header('x-plivo-signature-v3'),
      params: (req.body ?? {}) as Record<string, unknown>
    })
    if (!ok) {
      console.warn(`[jargon] Rejected unsigned Plivo webhook ${req.path}`)
      res.status(403).end()
      return
    }
    next()
  }

  /** Pool member whose SIP endpoint placed the call (From = sip:user@phone.plivo.com). */
  function callerPoolMemberId(body: Record<string, unknown>): string | undefined {
    const from = plivoFormValue(body, 'From', 'CallerName')
    if (!from) return undefined
    let caller = ''
    try {
      caller = plivoSipUsername(from).toLowerCase()
    } catch {
      return undefined
    }
    return config.outboundPools.voiceEndpoints.find((m) => {
      try {
        return plivoSipUsername(m.endpointUsername).toLowerCase() === caller
      } catch {
        return false
      }
    })?.id
  }

  function attachPlivoCall(
    callId: string,
    callUuid: string,
    phase?: CallPhase,
    callerMemberId?: string
  ): void {
    store.update((db) => {
      const byId = callId ? db.calls.find((c) => c.id === callId) : undefined
      const bySid = callUuid ? db.calls.find((c) => c.providerCallSid === callUuid) : undefined
      const recent =
        !byId && !bySid && callerMemberId
          ? db.calls.find(
              (c) =>
                c.phase === 'dialing' &&
                c.poolMemberId === callerMemberId &&
                Date.now() - c.startedAt < 120_000
            )
          : undefined
      const call = byId ?? bySid ?? recent
      if (!call || call.phase === 'completed') return
      if (callUuid) call.providerCallSid = callUuid
      if (phase === 'ringing' && call.phase === 'dialing') call.phase = 'ringing'
      if (phase === 'connected') {
        call.phase = 'connected'
        call.connectedAt = call.connectedAt ?? Date.now()
      }
      if (phase === 'failed') {
        call.phase = 'failed'
        call.endedAt = call.endedAt ?? Date.now()
      }
    })
  }

  app.post('/voice/plivo/answer', verifyPlivo, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const headerTo = plivoFormValue(body, 'X-PH-To')
    const to = headerTo || plivoFormValue(body, 'To', 'Destination')
    const callId = plivoFormValue(body, 'X-PH-CallId', 'X-PH-Callid', 'CallId')
    const callUuid = plivoFormValue(body, 'CallUUID', 'ALegUUID')
    const callerMemberId = callerPoolMemberId(body)
    const call = callId
      ? store.db.calls.find((c) => c.id === callId)
      : undefined
    if (call?.poolMemberId && callerMemberId && call.poolMemberId !== callerMemberId) {
      console.warn(`[jargon] Plivo answer for ${callId} came from another org's endpoint`)
      res.type('text/xml').send(plivoRejectXml())
      return
    }
    const contact = call ? store.db.contacts.find((c) => c.id === call.contactId) : undefined
    if (isProduction() && !contact) {
      console.warn('[jargon] Plivo answer without a Jargon call; refusing to dial')
      res.type('text/xml').send(plivoRejectXml())
      return
    }
    const dialTo = call?.to || (contact && toE164(contact.phone)) || to
    const blocked = contact
      ? outboundCallBlockReason(store, { ...contact, phone: dialTo })
      : null
    if (blocked) {
      console.warn(`[jargon] Plivo answer blocked for ${callId}: ${blocked}`)
      attachPlivoCall(callId, callUuid, 'failed', callerMemberId)
      res.type('text/xml').send(plivoRejectXml())
      return
    }
    const callerFrom = callerMemberId
      ? config.outboundPools.voiceEndpoints.find((m) => m.id === callerMemberId)?.fromNumber
      : undefined
    const from =
      call?.fromNumber ||
      callerFrom ||
      config.outboundPools.voiceEndpoints[0]?.fromNumber ||
      config.plivo.fromNumber ||
      '+15555550100'
    attachPlivoCall(callId, callUuid, 'ringing', callerMemberId)
    res.type('text/xml').send(plivoDialXml(dialTo, from, plivoCallbackUrl))
  })

  app.post('/voice/plivo/dial', verifyPlivo, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const callId = plivoFormValue(body, 'X-PH-CallId', 'X-PH-Callid', 'CallId')
    const callUuid = plivoFormValue(body, 'DialALegUUID', 'ALegUUID', 'CallUUID')
    const action = plivoFormValue(body, 'DialAction', 'Event', 'DialBLegStatus').toLowerCase()
    const phase: CallPhase | undefined =
      action === 'answer' || action === 'connected'
        ? 'connected'
        : action === 'hangup'
          ? undefined
          : plivoFormValue(body, 'DialBLegStatus').toLowerCase() === 'ringing'
            ? 'ringing'
            : undefined
    attachPlivoCall(callId, callUuid, phase)
    res.status(204).end()
  })

  app.post('/voice/plivo/hangup', verifyPlivo, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const callId = plivoFormValue(body, 'X-PH-CallId', 'X-PH-Callid', 'CallId')
    const callUuid = plivoFormValue(body, 'CallUUID', 'ALegUUID')
    const cause = plivoFormValue(body, 'HangupCauseName', 'HangupCause').toLowerCase()
    const failed = /busy|no.answer|rejected|cancel|failed|timeout/.test(cause)
    attachPlivoCall(callId, callUuid, failed ? 'failed' : undefined)
    store.update((db) => {
      const byId = callId ? db.calls.find((c) => c.id === callId) : undefined
      const bySid = callUuid ? db.calls.find((c) => c.providerCallSid === callUuid) : undefined
      const call = byId ?? bySid
      if (!call || call.endedAt) return
      if (call.phase === 'dialing' || call.phase === 'ringing' || call.phase === 'connected') {
        if (!failed) call.phase = 'completed'
        call.endedAt = Date.now()
      }
    })
    res.status(204).end()
  })

  // ——— Projects (tenant-scoped) ———
  app.get('/projects', auth, (req, res) => {
    const orgId = req.auth!.org.id
    const projects = store.db.projects
      .filter((p) => p.orgId === orgId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
    res.json(projects)
  })

  app.post('/projects', auth, async (req, res) => {
    const { prompt, kind, answers } = req.body as {
      prompt?: string
      kind?: ProjectKind
      answers?: Record<string, string>
    }
    if (!prompt || !kind) {
      res.status(400).json({ error: 'prompt and kind required' })
      return
    }
    const orgId = req.auth!.org.id
    try {
      const created = await createProjectRecord(store, config, {
        orgId,
        prompt,
        kind,
        answers: answers ?? {},
        billing
      })
      res.status(201).json(bundleProject(store.db, created.projectId))
    } catch (err) {
      if (err instanceof PlanLimitError) {
        res.status(403).json({ error: err.message, code: err.code })
        return
      }
      res.status(502).json({ error: err instanceof Error ? err.message : 'Project create failed' })
    }
  })

  app.post('/tools/deploy', auth, async (req, res) => {
    const { prompt, kind, answers } = req.body as {
      prompt?: string
      kind?: ProjectKind
      answers?: Record<string, string>
    }
    if (!prompt?.trim()) {
      res.status(400).json({ error: 'prompt required' })
      return
    }
    const parsed = parseDeployContacts((req.body as { contacts?: unknown }).contacts)
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error })
      return
    }
    const contacts = parsed.contacts?.length ? parsed.contacts : extractContactsFromPrompt(prompt.trim())
    const parsedSpec = parseDeploySpec((req.body as { spec?: unknown }).spec)
    if (!parsedSpec.ok) {
      res.status(400).json({ error: parsedSpec.error })
      return
    }
    const inferred = await inferDeployParamsAsync(
      prompt.trim(),
      {
        ...parsedSpec.spec,
        kind: kind ?? parsedSpec.spec?.kind
      },
      config
    )
    const orgId = req.auth!.org.id
    try {
      const created = await createProjectRecord(store, config, {
        orgId,
        prompt: prompt.trim(),
        kind: kind ?? inferred.kind,
        answers: { ...inferred.answers, ...(answers ?? {}) },
        spec: inferred.spec,
        contacts,
        billing
      })
      const projectId = created.projectId
      const bundle = bundleProject(store.db, projectId)
      if (!bundle) {
        res.status(500).json({ error: 'Project created but could not be loaded' })
        return
      }
      const dashboard = dashboardFor(projectId, config.appUrl)
      res.status(201).json({
        projectId,
        project: bundle.project,
        contactCount: bundle.contacts.length,
        bundle,
        ...dashboard
      })
    } catch (err) {
      if (err instanceof PlanLimitError) {
        res.status(403).json({ error: err.message, code: err.code })
        return
      }
      res.status(502).json({ error: err instanceof Error ? err.message : 'Deploy failed' })
    }
  })

  app.get('/projects/:id', auth, (req, res) => {
    const project = store.db.projects.find(
      (p) => p.id === paramId(req.params.id) && p.orgId === req.auth!.org.id
    )
    if (!project) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    store.update((db) => {
      const p = db.projects.find((x) => x.id === paramId(req.params.id))
      if (p) p.updatedAt = Date.now()
    })
    res.json(bundleProject(store.db, paramId(req.params.id)))
  })

  app.delete('/projects/:id', auth, (req, res) => {
    const id = paramId(req.params.id)
    const project = store.db.projects.find((p) => p.id === id && p.orgId === req.auth!.org.id)
    if (!project) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    store.update((db) => {
      db.projects = db.projects.filter((p) => p.id !== id)
      db.campaigns = db.campaigns.filter((c) => c.projectId !== id)
      db.sequences = db.sequences.filter((s) => s.projectId !== id)
      db.steps = db.steps.filter((s) => s.projectId !== id)
      db.contacts = db.contacts.filter((c) => c.projectId !== id)
      db.calls = db.calls.filter((c) => c.projectId !== id)
      db.messages = db.messages.filter((m) => m.projectId !== id)
      db.activities = db.activities.filter((a) => a.projectId !== id)
    })
    res.status(204).end()
  })

  app.get('/projects/:id/analytics', auth, (req, res) => {
    const project = store.db.projects.find(
      (p) => p.id === paramId(req.params.id) && p.orgId === req.auth!.org.id
    )
    if (!project) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    res.json(analyticsFor(store.db, paramId(req.params.id)))
  })

  app.get('/projects/:id/activities', auth, (req, res) => {
    const project = store.db.projects.find(
      (p) => p.id === paramId(req.params.id) && p.orgId === req.auth!.org.id
    )
    if (!project) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    const items = store.db.activities
      .filter((a) => a.projectId === paramId(req.params.id))
      .sort((a, b) => b.createdAt - a.createdAt)
    res.json(items)
  })

  /** List contacts in a workspace (agent-friendly; no full bundle). */
  app.get('/projects/:id/contacts', auth, (req, res) => {
    const projectId = paramId(req.params.id)
    const project = store.db.projects.find(
      (p) => p.id === projectId && p.orgId === req.auth!.org.id
    )
    if (!project) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    const statusRaw = typeof req.query.status === 'string' ? req.query.status : undefined
    let status: ContactStatus | undefined
    if (statusRaw !== undefined) {
      if (!isContactStatus(statusRaw)) {
        res.status(400).json({ error: 'invalid status' })
        return
      }
      status = statusRaw
    }
    const limit = req.query.limit ? Number(req.query.limit) : undefined
    const offset = req.query.offset ? Number(req.query.offset) : undefined
    if (
      (limit !== undefined && !Number.isFinite(limit)) ||
      (offset !== undefined && !Number.isFinite(offset))
    ) {
      res.status(400).json({ error: 'limit and offset must be numbers' })
      return
    }
    const result = listProjectContacts(store.db, projectId, {
      status,
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      limit,
      offset
    })
    res.json(result)
  })

  /** Next actionable contact in the queue + current sequence step template. */
  app.get('/projects/:id/queue/next', auth, (req, res) => {
    const projectId = paramId(req.params.id)
    const project = store.db.projects.find(
      (p) => p.id === projectId && p.orgId === req.auth!.org.id
    )
    if (!project) {
      res.status(404).json({ error: 'Project not found' })
      return
    }
    const next = nextQueueContact(store.db, projectId)
    if (!next) {
      res.json({ contact: null, step: null, remaining: 0 })
      return
    }
    res.json(next)
  })

  app.post('/campaigns/:id/pause', auth, (req, res) => {
    const campaign = mutateCampaign(store, paramId(req.params.id), req.auth!.org.id, 'PAUSED')
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' })
      return
    }
    res.json(campaign)
  })

  app.post('/campaigns/:id/run', auth, (req, res) => {
    const campaign = mutateCampaign(store, paramId(req.params.id), req.auth!.org.id, 'ACTIVE')
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' })
      return
    }
    res.json(campaign)
  })

  app.patch('/contacts/:id', auth, (req, res) => {
    let contact = store.db.contacts.find(
      (c) => c.id === paramId(req.params.id) && c.orgId === req.auth!.org.id
    )
    if (!contact) {
      res.status(404).json({ error: 'Contact not found' })
      return
    }
    const body = req.body as {
      status?: ContactStatus
      notes?: string
      stepIndex?: number
    }
    if (body.status !== undefined && !isContactStatus(body.status)) {
      res.status(400).json({ error: 'invalid status' })
      return
    }
    if (body.stepIndex !== undefined && (!Number.isFinite(body.stepIndex) || body.stepIndex < 0)) {
      res.status(400).json({ error: 'invalid stepIndex' })
      return
    }
    const nextStatus = body.status
    const isOutcome = nextStatus !== undefined && nextStatus !== 'active' && nextStatus !== 'queued'
    if (isOutcome && nextStatus !== contact.status) {
      applyDisposition(store, contact.id, { status: nextStatus, advanceStep: false, userId: req.auth!.user.id })
    }
    store.update((db) => {
      const c = db.contacts.find((x) => x.id === paramId(req.params.id))
      if (!c) return
      if (nextStatus !== undefined && !isOutcome && !isSequenceStopStatus(c.status)) c.status = nextStatus
      if (typeof body.notes === 'string') c.notes = body.notes
      if (body.stepIndex !== undefined) c.stepIndex = Math.min(Math.floor(body.stepIndex), 99)
      c.updatedAt = Date.now()
      contact = c
      const project = db.projects.find((p) => p.id === c.projectId)
      if (project) project.updatedAt = Date.now()
    })
    res.json(contact)
  })

  /**
   * Log an outcome on a contact (works without an open call).
   * Body: { status, note?, advanceStep? }
   */
  app.post('/contacts/:id/disposition', auth, (req, res) => {
    const { status, note, advanceStep } = req.body as {
      status?: ContactStatus
      note?: string
      advanceStep?: boolean
    }
    if (!isContactStatus(status)) {
      res.status(400).json({ error: 'valid status required' })
      return
    }
    const contactId = paramId(req.params.id)
    const contact = store.db.contacts.find(
      (c) => c.id === contactId && c.orgId === req.auth!.org.id
    )
    if (!contact) {
      res.status(404).json({ error: 'Contact not found' })
      return
    }
    applyDisposition(store, contactId, { status, note, advanceStep, userId: req.auth!.user.id })
    const updated = store.db.contacts.find((c) => c.id === contactId)!
    const next = nextQueueContact(store.db, updated.projectId)
    res.json({
      contact: updated,
      next: next ?? { contact: null, step: null, remaining: 0 }
    })
  })

  app.post('/contacts/:id/calls', auth, async (req, res) => {
    const contact = store.db.contacts.find(
      (c) => c.id === paramId(req.params.id) && c.orgId === req.auth!.org.id
    )
    if (!contact) {
      res.status(404).json({ error: 'Contact not found' })
      return
    }
    if (!toE164(contact.phone ?? '')) {
      res.status(400).json({ error: 'Contact has no valid phone number' })
      return
    }
    const limited = consumeRateLimit(
      store,
      req.auth!.org.id,
      'call',
      req.auth!.environment ?? 'live'
    )
    if (!limited.ok) {
      res.status(429).json({
        error: `Call rate limit (${limited.limit}/15min). Retry in ${limited.retryAfterSec}s.`,
        retryAfterSec: limited.retryAfterSec
      })
      return
    }
    const voice = inspectLiveVoice(config)
    if (!voice.ok) {
      res.status(503).json({ error: voice.error })
      return
    }
    const charge = await chargeIfLive(billing, {
      orgId: req.auth!.org.id,
      sandbox: req.auth!.environment === 'sandbox',
      reason: 'call',
      projectId: contact.projectId,
      apiKeyId: req.auth!.apiKeyId
    })
    if (!charge.ok) {
      res.status(402).json({
        error: charge.error,
        code: charge.code,
        billingUrl: charge.billingUrl,
        remaining: charge.remaining
      })
      return
    }
    res.setHeader('X-Credits-Used', String(charge.creditsUsed))
    res.setHeader('X-Credits-Remaining', String(charge.remaining))
    try {
      const call = startPublicCall(
        store,
        config,
        contact,
        req.auth!.environment === 'sandbox',
        undefined,
        req.auth!.user.id
      )
      res.status(201).json({
        ...call,
        creditsUsed: charge.creditsUsed,
        creditsRemaining: charge.remaining
      })
    } catch (err) {
      if (charge.creditsUsed > 0) {
        await refundCredits(billing, req.auth!.org.id, charge.creditsUsed, 'refund')
      }
      if (err instanceof PoolBudgetError) {
        res.status(429).json({ error: err.message, code: err.code })
        return
      }
      if (err instanceof OutboundBlockedError) {
        res.status(409).json({ error: err.message, code: err.code })
        return
      }
      res.status(503).json({ error: err instanceof Error ? err.message : 'Call failed' })
    }
  })

  app.post('/calls/:id/progress', auth, (req, res) => {
    const phase = (req.body as { phase?: CallPhase }).phase
    if (phase !== 'ringing' && phase !== 'connected' && phase !== 'failed') {
      res.status(400).json({ error: 'phase must be ringing, connected, or failed' })
      return
    }
    const call = store.db.calls.find(
      (c) => c.id === paramId(req.params.id) && c.orgId === req.auth!.org.id
    )
    if (!call) {
      res.status(404).json({ error: 'Call not found' })
      return
    }
    const now = Date.now()
    store.update((db) => {
      const c = db.calls.find((x) => x.id === paramId(req.params.id))
      if (!c || c.phase === 'completed') return
      c.phase = phase
      if (phase === 'connected') c.connectedAt = c.connectedAt ?? now
    })
    res.json(store.db.calls.find((c) => c.id === paramId(req.params.id)))
  })

  app.post('/calls/:id/complete', auth, (req, res) => {
    const { disposition } = req.body as { disposition?: string }
    if (!isContactStatus(disposition)) {
      res.status(400).json({ error: 'valid disposition required' })
      return
    }
    const call = store.db.calls.find(
      (c) => c.id === paramId(req.params.id) && c.orgId === req.auth!.org.id
    )
    if (!call) {
      res.status(404).json({ error: 'Call not found' })
      return
    }
    completePublicCall(store, call.id, disposition, config)
    res.json({
      call: store.db.calls.find((c) => c.id === paramId(req.params.id)),
      bundle: bundleProject(store.db, call.projectId)
    })
  })

  app.post('/contacts/:id/messages', auth, async (req, res) => {
    const contact = store.db.contacts.find(
      (c) => c.id === paramId(req.params.id) && c.orgId === req.auth!.org.id
    )
    if (!contact) {
      res.status(404).json({ error: 'Contact not found' })
      return
    }
    const { subject, body, status, channel } = req.body as {
      subject?: string
      body?: string
      status?: 'draft' | 'queued' | 'sent'
      channel?: 'email' | 'linkedin'
    }
    if (status && !['draft', 'queued', 'sent'].includes(status)) {
      res.status(400).json({ error: 'invalid status' })
      return
    }
    if (channel && channel !== 'email' && channel !== 'linkedin') {
      res.status(400).json({ error: 'invalid channel' })
      return
    }
    const messageChannel = channel ?? 'email'
    const finalStatus = status ?? 'draft'
    let charge: Awaited<ReturnType<typeof chargeIfLive>> | null = null

    if (finalStatus === 'sent') {
      const limited = consumeRateLimit(
        store,
        req.auth!.org.id,
        'message',
        req.auth!.environment ?? 'live'
      )
      if (!limited.ok) {
        res.status(429).json({
          error: `Message rate limit (${limited.limit}/15min). Retry in ${limited.retryAfterSec}s.`,
          retryAfterSec: limited.retryAfterSec
        })
        return
      }
      charge = await chargeIfLive(billing, {
        orgId: req.auth!.org.id,
        sandbox: req.auth!.environment === 'sandbox',
        reason: messageChannel === 'linkedin' ? 'linkedin' : 'email',
        projectId: contact.projectId,
        apiKeyId: req.auth!.apiKeyId
      })
      if (!charge.ok) {
        res.status(402).json({
          error: charge.error,
          code: charge.code,
          billingUrl: charge.billingUrl,
          remaining: charge.remaining
        })
        return
      }
      res.setHeader('X-Credits-Used', String(charge.creditsUsed))
      res.setHeader('X-Credits-Remaining', String(charge.remaining))
    }

    const result = await sendPublicMessage(store, config, contact, {
      subject,
      body,
      status: finalStatus,
      channel: messageChannel,
      sandbox: req.auth!.environment === 'sandbox',
      userId: req.auth!.user.id
    })
    if (!result.ok && charge?.ok && charge.creditsUsed > 0) {
      await refundCredits(billing, req.auth!.org.id, charge.creditsUsed, 'refund')
    }
    if (!result.ok) {
      res.status(result.status).json({
        error: result.body.error,
        message: result.body.message,
        bundle: bundleProject(store.db, contact.projectId)
      })
      return
    }
    res.status(201).json({
      message: result.body.message,
      bundle: bundleProject(store.db, contact.projectId),
      creditsUsed: charge?.creditsUsed ?? 0,
      creditsRemaining: charge?.remaining
    })
  })

  app.post('/contacts/:id/notes', auth, (req, res) => {
    const { note } = req.body as { note?: string }
    if (!note?.trim()) {
      res.status(400).json({ error: 'note required' })
      return
    }
    const contact = store.db.contacts.find(
      (c) => c.id === paramId(req.params.id) && c.orgId === req.auth!.org.id
    )
    if (!contact) {
      res.status(404).json({ error: 'Contact not found' })
      return
    }
    addPublicNote(store, contact.id, note)
    res.json(store.db.contacts.find((c) => c.id === paramId(req.params.id)))
  })

  app.get('/calls/:id', auth, (req, res) => {
    const call = store.db.calls.find(
      (c) => c.id === paramId(req.params.id) && c.orgId === req.auth!.org.id
    )
    if (!call) {
      res.status(404).json({ error: 'Call not found' })
      return
    }
    res.json(call)
  })

  app.use(errorHandler())
  return app
}

function mutateCampaign(
  store: DataStore,
  id: string,
  orgId: string,
  state: 'ACTIVE' | 'PAUSED'
) {
  let campaign = store.db.campaigns.find((c) => c.id === id && c.orgId === orgId)
  if (!campaign) return null
  store.update((db) => {
    const c = db.campaigns.find((x) => x.id === id)
    if (!c) return
    c.state = state
    c.updatedAt = Date.now()
    db.activities.unshift({
      id: uid('act'),
      orgId: c.orgId,
      projectId: c.projectId,
      kind: 'campaign',
      summary: `${c.name} marked ${state}`,
      createdAt: Date.now()
    })
    campaign = c
  })
  return campaign
}

export async function startApiServer(
  store: DataStore,
  preferredPort = 8787,
  options?: { host?: string; config?: ServerConfig }
): Promise<{ server: Server; port: number; config: ServerConfig }> {
  const config = options?.config ?? loadConfig({ port: preferredPort })
  const host = options?.host ?? config.host
  const app = await createApi(store, config)

  async function listen(port: number): Promise<{ server: Server; port: number }> {
    return await new Promise((resolve, reject) => {
      const server = app.listen(port, host, () => resolve({ server, port }))
      server.on('error', reject)
    })
  }

  try {
    const result = await listen(preferredPort)
    config.port = result.port
    if (result.port !== preferredPort || !config.publicUrl) {
      config.publicUrl = `http://127.0.0.1:${result.port}`
    }
    return { ...result, config }
  } catch {
    const result = await listen(0)
    config.port = result.port
    config.publicUrl = `http://127.0.0.1:${result.port}`
    return { ...result, config }
  }
}
