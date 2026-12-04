import { useEffect, useState } from 'react'
import { LogoMark } from './LogoMark'

/** Live MCP host. api.jargonlabs.co has no DNS record. */
const MCP_URL = 'https://www.jargonlabs.co/mcp'

const CLAUDE_CONNECTOR_URL = `https://claude.ai/customize/connectors?${new URLSearchParams({
  modal: 'add-custom-connector',
  connectorName: 'Jargon',
  connectorUrl: MCP_URL
}).toString()}`

const CLAUDE_CODE = `claude mcp add --scope user --transport http jargon ${MCP_URL}`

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

      <main className="docs">
        <header className="docs-intro">
          <p className="eyebrow">Docs</p>
          <h1>Add the Jargon connector.</h1>
          <p>Paste this URL in Claude or ChatGPT, then sign in with your Jargon account.</p>
        </header>

        <section className="docs-block">
          <h2>Connector URL</h2>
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
        </section>

        <section className="docs-block">
          <h2>Claude</h2>
          <ol>
            <li>Open Customize, then Connectors.</li>
            <li>Choose Add custom connector.</li>
            <li>
              Paste <code>{MCP_URL}</code>.
            </li>
            <li>Continue and sign in with your Jargon account.</li>
          </ol>
        </section>

        <section className="docs-block">
          <h2>ChatGPT</h2>
          <ol>
            <li>Open Settings, then Connectors.</li>
            <li>
              Add a custom connector with <code>{MCP_URL}</code>.
            </li>
            <li>Sign in with your Jargon account.</li>
          </ol>
        </section>

        <section className="docs-block">
          <h2>Claude Code</h2>
          <pre>
            <code>{CLAUDE_CODE}</code>
          </pre>
          <p>Sign in when Claude asks. You do not paste an API key.</p>
        </section>
      </main>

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
        <p>Helping sales teams communicate better.</p>
      </footer>
    </div>
  )
}
