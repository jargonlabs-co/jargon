import type { ServerConfig } from './config'
import { seedProject } from './seed'
import type { DataStore } from './store'
import type { DeploySpecInput, ProjectKind } from './types'
import { compileWorkspaceSpec } from '../shared/workspaceSpec'
import { parsePlay, playSpecInput, type Play } from '../shared/play'
import { UPSELL_STORES } from '../shared/upsellStores'
import { attachPlay } from './playResolve'
import type { BillingService } from './billing/types'
import { assertCanCreateTool, PlanLimitError } from './planLimits'
import type { HubSpotContactPull } from './providers/hubspot'
import { toManualContacts, type DeployContactInput } from './deployContacts'

export { PlanLimitError }

export type CreatedProject = {
  projectId: string
  hubspot?: HubSpotContactPull
}

export async function createProjectRecord(
  store: DataStore,
  config: ServerConfig,
  input: {
    orgId: string
    prompt: string
    kind: ProjectKind
    answers?: Record<string, string>
    contacts?: DeployContactInput[]
    spec?: DeploySpecInput
    billing?: BillingService
  }
): Promise<CreatedProject> {
  const { orgId, prompt } = input
  const play = parsePlay(prompt)
  const playSpec = play ? playSpecInput(play) : undefined
  if (input.billing) {
    await assertCanCreateTool(input.billing, store, orgId)
  }
  const provided = input.contacts?.length ? input.contacts : upsellContacts(play)
  const spec = compileWorkspaceSpec(prompt, {
    ...input.spec,
    ...(playSpec ?? {}),
    kind: playSpec?.kind ?? input.spec?.kind ?? input.kind,
    goal: playSpec?.goal ?? input.spec?.goal ?? input.answers?.goal,
    segment: playSpec?.segment || input.spec?.segment || input.answers?.segment
  })
  const finalAnswers = {
    ...(input.answers ?? {}),
    ...(provided
      ? {
          data_source: 'provided',
          prospect_count: String(provided.length),
          segment: spec.segment
        }
      : {})
  }
  let projectId = ''

  store.update((db) => {
    const project = seedProject(db, {
      orgId,
      prompt,
      kind: spec.kind,
      answers: finalAnswers,
      spec,
      contacts: provided ? toManualContacts(orgId, '', provided) : undefined
    })
    projectId = project.id
  })

  if (play) {
    await attachPlay(store, config, orgId, projectId, play)
    return { projectId }
  }

  return { projectId }
}

function upsellContacts(play: Play | null): DeployContactInput[] | undefined {
  if (play?.audience?.kind !== 'upsell') return undefined
  return UPSELL_STORES.map((store) => ({
    name: store.name,
    company: store.company,
    title: store.title,
    email: store.email,
    phone: store.phone,
    city: store.city,
    companyIndustry: 'Retail',
    attrs: {
      attention_pain: store.attentionPain,
      brand_addon: store.brandAddon,
      quiet_window: store.quietWindow
    }
  }))
}
