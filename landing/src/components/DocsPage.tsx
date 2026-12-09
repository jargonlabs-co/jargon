import { useEffect, useState } from 'react'
import { LogoMark } from './LogoMark'

/** Live MCP host. api.jargonlabs.co has no DNS record. */
const MCP_URL = 'https://www.jargonlabs.co/mcp'
const API_URL = 'https://www.jargonlabs.co'

const CLAUDE_CONNECTOR_URL = `https://claude.ai/customize/connectors?${new URLSearchParams({
  modal: 'add-custom-connector',
  connectorName: 'Jargon',
  connectorUrl: MCP_URL
}).toString()}`

const CLAUDE_CODE = `claude mcp add --scope user --transport http jargon ${MCP_URL}`

const FIRST_PROMPT = `Build a 5-touch outbound sequence over 10 days for these people:

| first_name | last_name | company | email | company_size | intent_topics |
| --- | --- | --- | --- | --- | --- |
| Ada | Lopez | Acme | ada@acme.com | 120 | CRM; outbound |`

const AREAS = [
  {
    id: 'connect',
    title: 'Connect',
    body: 'Add the Jargon connector in Claude or ChatGPT, then sign in with your Jargon account.'
  },
  {
    id: 'bring-data',
    title: 'Bring data',
    body: 'Pass people and every column from a warehouse, CRM, Snowflake, Tray, or any other Claude connector into a sequence.'
  },
  {
    id: 'build',
    title: 'Build sequences',
    body: 'Jargon owns the cadence ladder. Personalize with {{column_name}} tokens from the fields you brought in.'
  },
  {
    id: 'execute',
    title: 'Execute',
    body: 'Reps work email, LinkedIn, and calls in the in-chat workspace. Sends go from the mailbox you connected.'
  },
  {
    id: 'push',
    title: 'Push to sequencers',
    body: 'Enroll the same people into Gong Engage, Salesforce cadences, or HubSpot sequences you already run.'
  },
  {
    id: 'data',
    title: 'Data & privacy',
    body: 'Where pulled people live, what leaves Jargon, and how export and deletion work.'
  }
] as const

const TASK_MAP: Array<{ want: string; go: string; href: string }> = [
  { want: 'Install the connector', go: 'Connect', href: '#connect' },
  { want: 'Import people from another Claude connector', go: 'Bring data', href: '#bring-data' },
  { want: 'Use any source field in copy', go: 'Build sequences', href: '#build' },
  { want: 'Run the sequence in Claude', go: 'Execute', href: '#execute' },
  { want: 'Push into Gong, Salesforce, or HubSpot', go: 'Push to sequencers', href: '#push' },
  { want: 'Understand where customer data is stored', go: 'Data & privacy', href: '#data' },
  { want: 'Call the HTTP API with a key', go: 'Public API', href: '#api' }
]

interface Props {
  signedIn: boolean
  onOpenApp: () => void
}

export function DocsPage({ signedIn, onOpenApp }: Props) {
  const [scrolled, setScrolled] = useState(false)

  useEffect(() => {
    const previous = document.title
    document.title = 'Docs — Jargon'
    return () => {
      document.title = previous
    }
  }, [])

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  return (
    <div className="page">
      <div className="atmosphere" aria-hidden="true" />

      <header className={`nav ${scrolled ? 'scrolled' : ''}`}>
        <a className="nav-brand" href="/">
          <LogoMark size={26} />
          <span>Jargon</span>
        </a>
        <nav className="nav-links">
          <a href="/#connect">Connect</a>
          <a href="/#build">Build</a>
          <a href="/#execute">Execute</a>
          <a href="/docs" aria-current="page">
            Docs
          </a>
          <a href="/changelog">Changelog</a>
        </nav>
        <div className="nav-actions">
          {signedIn ? (
            <button type="button" className="nav-cta" onClick={onOpenApp}>
              Open app
            </button>
          ) : (
            <a
              className="nav-cta"
              href="https://calendly.com/tara_jargonlabs/30min"
              target="_blank"
              rel="noopener noreferrer"
            >
              Book a demo
            </a>
          )}
        </div>
      </header>

      <div className="docs-shell">
        <aside className="docs-toc" aria-label="On this page">
          <p className="docs-toc-label">On this page</p>
          <nav>
            <a href="#introduction">Introduction</a>
            {AREAS.map((area) => (
              <a key={area.id} href={`#${area.id}`}>
                {area.title}
              </a>
            ))}
            <a href="#api">Public API</a>
            <a href="#related">Related</a>
          </nav>
        </aside>

        <main className="docs">
          <header className="docs-intro" id="introduction">
            <p className="eyebrow">Docs</p>
            <h1>Introduction</h1>
            <p>
              Jargon runs outbound for GTM teams inside Claude and ChatGPT: bring people from any
              data source you already have connected, build a sequence, execute it in chat, and push
              the same people into Gong, Salesforce, or HubSpot when you want them there too.
            </p>
          </header>

          <aside className="docs-note" role="note">
            <strong>Start here.</strong> Create a Jargon account at{' '}
            <a href="https://jargonlabs.co">jargonlabs.co</a>, add the connector below, then ask
            Claude to build a sequence from a table of people. Every column on that table can become
            a <code>{'{{column_name}}'}</code> token in the copy.
          </aside>

          <section className="docs-block" id="areas">
            <h2>Product areas</h2>
            <p>
              Six areas, grouped by what you are doing. Pick the area for the job; each section below
              walks the simplest path and names the tools Claude calls.
            </p>
            <div className="docs-cards">
              {AREAS.map((area) => (
                <a key={area.id} className="docs-card" href={`#${area.id}`}>
                  <h3>{area.title}</h3>
                  <p>{area.body}</p>
                </a>
              ))}
            </div>
          </section>

          <section className="docs-block" id="map">
            <h2>What lives where</h2>
            <p>Use this map to pick the right section for your task:</p>
            <div className="docs-table-wrap">
              <table className="docs-table">
                <thead>
                  <tr>
                    <th scope="col">If you want to…</th>
                    <th scope="col">Go to</th>
                  </tr>
                </thead>
                <tbody>
                  {TASK_MAP.map((row) => (
                    <tr key={row.href}>
                      <td>{row.want}</td>
                      <td>
                        <a href={row.href}>{row.go}</a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="docs-block" id="connect">
            <h2>Connect</h2>
            <p>
              The connector is an MCP server Claude or ChatGPT talks to. You sign in with your Jargon
              account — you do not paste an API key into chat.
            </p>

            <h3>Connector URL</h3>
            <p className="docs-url">
              <code>{MCP_URL}</code>
            </p>
            <div className="docs-actions">
              <a className="btn primary" href={CLAUDE_CONNECTOR_URL} target="_blank" rel="noopener noreferrer">
                Add in Claude
              </a>
              <a
                className="btn ghost"
                href="https://chatgpt.com/#settings/Connectors"
                target="_blank"
                rel="noopener noreferrer"
              >
                Open ChatGPT connectors
              </a>
            </div>

            <h3>Claude</h3>
            <ol>
              <li>Open Customize, then Connectors.</li>
              <li>Choose Add custom connector.</li>
              <li>
                Paste <code>{MCP_URL}</code>.
              </li>
              <li>Continue and sign in with your Jargon account.</li>
            </ol>

            <h3>ChatGPT</h3>
            <ol>
              <li>Open Settings, then Connectors.</li>
              <li>
                Add a custom connector with <code>{MCP_URL}</code>.
              </li>
              <li>Sign in with your Jargon account.</li>
            </ol>

            <h3>Claude Code</h3>
            <pre>
              <code>{CLAUDE_CODE}</code>
            </pre>
            <p>Sign in when Claude asks. You do not paste an API key.</p>
          </section>

          <section className="docs-block" id="bring-data">
            <h2>Bring data</h2>
            <p>
              Facts come from rows another Claude connector already returned — a warehouse, CRM,
              Snowflake, Tray, or any other dataset — or from a table you paste. Put those rows in
              the tool argument as a markdown table, CSV, or JSON. A name, or a first and last name,
              is enough. Every other column is stored on the person.
            </p>

            <h3>First call</h3>
            <p>
              Ask Claude to build a sequence and include the people in the same message. Claude
              should call <code>import_list</code> or <code>deploy_tool</code> with the table in{' '}
              <code>workspace</code>.
            </p>
            <pre>
              <code>{FIRST_PROMPT}</code>
            </pre>

            <h3>Tools</h3>
            <ul className="docs-list">
              <li>
                <code>import_list</code> / <code>deploy_tool</code> — ingest people and build cadence
                structure
              </li>
              <li>
                <code>add_contacts</code> — append more people to an existing workspace
              </li>
              <li>
                <code>upsert_enrichment</code> — merge more fields onto people already stored (match
                by email, LinkedIn, CRM id, contact id, or name + company)
              </li>
              <li>
                <code>list_contacts</code> / <code>get_prospect</code> — read people already in Jargon
              </li>
            </ul>
            <p>
              One call keeps 100 people and reports how many were left out. People without email,
              phone, or LinkedIn are still stored; follow <code>nextAction</code> and call{' '}
              <code>upsert_enrichment</code> when a channel is needed.
            </p>
          </section>

          <section className="docs-block" id="build">
            <h2>Build sequences</h2>
            <p>
              Jargon owns the day ladder (channels, days, labels). Claude writes personalized copy
              from each contact&apos;s fields, then <code>save_research</code> enrolls everyone and
              opens the workspace.
            </p>
            <ul className="docs-list">
              <li>
                Any stored column is available as <code>{'{{column_name}}'}</code> or{' '}
                <code>{'{{attrs.column_name}}'}</code> in sequence steps.
              </li>
              <li>
                Identity fields include name, email, phone, title, company, city, LinkedIn, industry,
                company size, and revenue.
              </li>
              <li>
                Edit an existing sequence with <code>update_sequence</code> on the same{' '}
                <code>projectId</code> — do not deploy a second workspace for a copy rewrite.
              </li>
            </ul>
            <aside className="docs-note" role="note">
              <strong>Fields.</strong> Table headers keep their meaning. A &quot;Company Size&quot;
              column stays company size; it is not collapsed into company name. Nested list values
              (for example open roles with URLs) are kept for merge into copy.
            </aside>
          </section>

          <section className="docs-block" id="execute">
            <h2>Execute</h2>
            <p>
              After <code>save_research</code>, work stays in Claude. The workspace has Contacts,
              Sequence, and Tasks. Tasks is one contact at a time: email, then the LinkedIn note,
              then the call.
            </p>
            <ul className="docs-list">
              <li>
                Email sends from the mailbox connected at Account → Data (Gmail or Outlook).
              </li>
              <li>Phone and LinkedIn are sent by Jargon on managed infrastructure.</li>
              <li>
                Open due work with <code>show_tasks</code>. Reporting and rep drilldowns use{' '}
                <code>show_admin</code>.
              </li>
            </ul>
          </section>

          <section className="docs-block" id="push">
            <h2>Push to sequencers</h2>
            <p>
              When the sequence exists in Jargon and you want the same people enrolled in a tool you
              already run, connect that tool, list its sequences, then push.
            </p>

            <h3>Flow</h3>
            <ol>
              <li>
                <code>connect_gong</code>, <code>connect_salesforce</code>, or{' '}
                <code>connect_hubspot</code> — authorize (Gong also accepts an API access key).
              </li>
              <li>
                <code>list_external_sequences</code> with <code>provider</code> (and{' '}
                <code>ownerEmail</code> for Gong or HubSpot).
              </li>
              <li>
                <code>push_sequence</code> with <code>projectId</code>, <code>provider</code>, and{' '}
                <code>externalSequenceId</code>.
              </li>
            </ol>

            <div className="docs-table-wrap">
              <table className="docs-table">
                <thead>
                  <tr>
                    <th scope="col">Provider</th>
                    <th scope="col">Enrolls into</th>
                    <th scope="col">Needs</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Gong</td>
                    <td>Engage flow</td>
                    <td>
                      <code>ownerEmail</code>; a CRM id Gong recognizes (HubSpot or Salesforce on the
                      contact, or create via a connected CRM)
                    </td>
                  </tr>
                  <tr>
                    <td>Salesforce</td>
                    <td>Sales Engagement cadence</td>
                    <td>Sales Engagement enabled; optional assignee <code>ownerUserId</code></td>
                  </tr>
                  <tr>
                    <td>HubSpot</td>
                    <td>Sequence</td>
                    <td>
                      Sales Hub Pro+; <code>ownerEmail</code> as the sender mailbox; reconnect HubSpot
                      if sequence scopes were just added
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              Push enrolls into the existing external sequence. It does not recreate Jargon&apos;s day
              ladder as new steps inside that tool. Activity writeback to HubSpot (emails, calls,
              notes, meetings) continues when HubSpot is connected and writeback is on.
            </p>
          </section>

          <section className="docs-block" id="data">
            <h2>Data &amp; privacy</h2>
            <p>
              Pulled people and their fields are stored in Jargon&apos;s database so a sequence can run
              later — a day-5 step, a rep opening Tasks, or a push into Gong. The source Claude read
              is not queried again at send time.
            </p>
            <ul className="docs-list">
              <li>
                Production storage is Postgres (<code>jargon_records</code>, one row per contact and
                related records).
              </li>
              <li>
                Connection tokens (HubSpot, Gong, Salesforce, mailboxes) are encrypted. Contact and
                message bodies are stored as application data for the workspace.
              </li>
              <li>
                Export: Settings → Your data, or <code>GET /account/export</code>.
              </li>
              <li>
                Delete: Settings → Your data, or <code>DELETE /account</code> (sign in; type the
                workspace name; cancel a paid plan first).
              </li>
            </ul>
            <p>
              Full detail: <a href="/privacy">Privacy policy</a>.
            </p>
          </section>

          <section className="docs-block" id="api">
            <h2>Public API</h2>
            <p>
              The same product surface is available over HTTPS with a Jargon API key (
              <code>Authorization: Bearer</code>). Base URL:
            </p>
            <p className="docs-url">
              <code>{API_URL}/v1</code>
            </p>
            <ul className="docs-list">
              <li>
                <code>POST /v1/tools/deploy</code> — create a workspace from a prompt (and optional
                contacts)
              </li>
              <li>
                <code>GET /v1/integrations/:provider/sequences</code> — list Gong flows, Salesforce
                cadences, or HubSpot sequences
              </li>
              <li>
                <code>POST /v1/projects/:id/push-sequence</code> — enroll workspace people into that
                external sequence
              </li>
            </ul>
            <p>
              Create keys in the Jargon app under your account. Prefer the Claude connector for
              day-to-day GTM work; use the API for scripts and automation.
            </p>
          </section>

          <section className="docs-block" id="related">
            <h2>Related</h2>
            <ul className="docs-list">
              <li>
                <a href="/changelog">Changelog</a>
              </li>
              <li>
                <a href="/privacy">Privacy policy</a>
              </li>
              <li>
                <a href="https://jargonlabs.co/billing">Billing</a>
              </li>
              <li>
                <a href="mailto:tara@jargonlabs.co">Contact support</a>
              </li>
            </ul>
          </section>
        </main>
      </div>

      <footer className="footer">
        <a className="footer-brand" href="/">
          <LogoMark size={22} />
          <span>Jargon</span>
        </a>
        <a className="footer-link" href="/docs">
          Docs
        </a>
        <a className="footer-link" href="/changelog">
          Changelog
        </a>
        <p>Helping sales teams execute better.</p>
      </footer>
    </div>
  )
}
