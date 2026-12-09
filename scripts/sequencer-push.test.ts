import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loadConfig } from '../src/server/config.ts'
import { migrateDatabase, type DataStore } from '../src/server/store.ts'
import type { Contact, Database, Project } from '../src/server/types.ts'
import { upsertConnection } from '../src/server/connections.ts'
import { listExternalSequences, pushSequenceToExternal } from '../src/server/sequencerPush.ts'

const config = loadConfig({
  hubspot: { clientId: '', clientSecret: '', scopes: 'oauth' },
  gong: { clientId: '', clientSecret: '', scopes: 'api:flows:read' },
  salesforce: {
    clientId: '',
    clientSecret: '',
    loginUrl: 'https://login.salesforce.com',
    scopes: 'api'
  }
})

function memoryStore(db: Database): DataStore {
  return {
    get db() {
      return db
    },
    persist() {},
    update(mutator) {
      mutator(db)
      return db
    }
  }
}

function fixture() {
  const project = {
    id: 'p1',
    orgId: 'org_a',
    name: 'Dialer',
    kind: 'dialer',
    prompt: 'outbound',
    segment: '',
    team: '',
    description: '',
    answers: {},
    createdAt: 0,
    updatedAt: 0
  } as unknown as Project
  const contact = {
    id: 'c1',
    orgId: 'org_a',
    projectId: 'p1',
    name: 'Ada Lopez',
    company: 'Acme',
    title: 'VP Sales',
    email: 'ada@acme.test',
    phone: '+15551230000',
    city: '',
    status: 'queued',
    stepIndex: 0,
    notes: '',
    attrs: {},
    createdAt: 0,
    updatedAt: 0
  } as Contact
  return memoryStore(
    migrateDatabase({
      projects: [project],
      contacts: [contact],
      connections: []
    })
  )
}

describe('push_sequence', () => {
  it('refuses when the provider is not connected', async () => {
    const store = fixture()
    const result = await pushSequenceToExternal(store, config, 'org_a', 'p1', {
      provider: 'hubspot',
      externalSequenceId: 'seq_1',
      ownerEmail: 'rep@acme.test'
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.error, /not connected/i)
  })

  it('enrolls into a demo HubSpot sequence and stores the mapping', async () => {
    const store = fixture()
    upsertConnection(store, {
      orgId: 'org_a',
      provider: 'hubspot',
      status: 'connected',
      accountLabel: 'Demo HubSpot',
      secrets: { accessToken: 'demo-hubspot-token' },
      meta: { mode: 'demo' }
    })
    const listed = await listExternalSequences(store, config, 'org_a', 'hubspot', 'rep@acme.test')
    assert.equal(listed.ok, true)
    if (!listed.ok) return
    assert.ok(listed.sequences.some((s) => s.id === 'demo-seq-1'))

    const result = await pushSequenceToExternal(store, config, 'org_a', 'p1', {
      provider: 'hubspot',
      externalSequenceId: 'demo-seq-1',
      ownerEmail: 'rep@acme.test'
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.enrolled, 1)
    assert.equal(result.failed.length, 0)
    const contact = store.db.contacts.find((c) => c.id === 'c1')!
    assert.equal(contact.attrs?.hubspot_sequence_id, 'demo-seq-1')
    assert.ok(typeof contact.attrs?.hubspot_id === 'string')
  })

  it('enrolls into a demo Salesforce cadence', async () => {
    const store = fixture()
    upsertConnection(store, {
      orgId: 'org_a',
      provider: 'salesforce',
      status: 'connected',
      accountLabel: 'demo.my.salesforce.com',
      secrets: {
        accessToken: 'demo-salesforce-token',
        extra: { instanceUrl: 'https://example.my.salesforce.com' }
      },
      meta: { mode: 'demo' }
    })
    const result = await pushSequenceToExternal(store, config, 'org_a', 'p1', {
      provider: 'salesforce',
      externalSequenceId: 'demo-cadence-1'
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.enrolled, 1)
    const contact = store.db.contacts.find((c) => c.id === 'c1')!
    assert.equal(contact.attrs?.salesforce_cadence_id, 'demo-cadence-1')
    assert.ok(typeof contact.attrs?.salesforce_id === 'string')
  })

  it('enrolls into a demo Gong flow after resolving a HubSpot CRM id', async () => {
    const store = fixture()
    upsertConnection(store, {
      orgId: 'org_a',
      provider: 'gong',
      status: 'connected',
      accountLabel: 'Gong demo',
      secrets: { accessToken: 'demo-gong-token', extra: { apiBaseUrl: 'https://api.gong.io' } },
      meta: { mode: 'demo' }
    })
    upsertConnection(store, {
      orgId: 'org_a',
      provider: 'hubspot',
      status: 'connected',
      accountLabel: 'Demo HubSpot',
      secrets: { accessToken: 'demo-hubspot-token' },
      meta: { mode: 'demo' }
    })
    const result = await pushSequenceToExternal(store, config, 'org_a', 'p1', {
      provider: 'gong',
      externalSequenceId: 'demo-flow-1',
      ownerEmail: 'rep@acme.test'
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.enrolled, 1)
    const contact = store.db.contacts.find((c) => c.id === 'c1')!
    assert.equal(contact.attrs?.gong_flow_id, 'demo-flow-1')
    assert.ok(typeof contact.attrs?.gong_crm_id === 'string')
  })

  it('requires ownerEmail for Gong', async () => {
    const store = fixture()
    upsertConnection(store, {
      orgId: 'org_a',
      provider: 'gong',
      status: 'connected',
      secrets: { accessToken: 'demo-gong-token' },
      meta: { mode: 'demo' }
    })
    const result = await pushSequenceToExternal(store, config, 'org_a', 'p1', {
      provider: 'gong',
      externalSequenceId: 'demo-flow-1'
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.error, /ownerEmail/i)
  })
})
