import { useEffect, useState } from 'react'
import { LogoMark } from './LogoMark'

interface Props {
  signedIn: boolean
  onOpenApp: () => void
}

export function PrivacyPage({ signedIn, onOpenApp }: Props) {
  const [scrolled, setScrolled] = useState(false)

  useEffect(() => {
    const previous = document.title
    document.title = 'Privacy policy — Jargon'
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
          <a href="/docs">Docs</a>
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
          <p className="eyebrow">Privacy</p>
          <h1>Privacy policy.</h1>
          <p>Effective December 4, 2026. This page describes how Jargon handles information on jargonlabs.co.</p>
        </header>

        <section className="docs-block">
          <h2>Who we are</h2>
          <p>
            Jargon helps sales teams turn a signal into the next email, call, or LinkedIn message,
            including from Claude and ChatGPT. Questions about this policy go to{' '}
            <a href="mailto:tara@jargonlabs.co">tara@jargonlabs.co</a>.
          </p>
        </section>

        <section className="docs-block">
          <h2>Information we collect</h2>
          <p>Account information: your name, email, company name, and login credentials.</p>
          <p>
            Workspace information you provide or connect: contact names, job titles, companies, email
            addresses, phone numbers, LinkedIn URLs, CRM fields, notes, sequences, drafts, and call
            outcomes.
          </p>
          <p>
            Product activity: which messages and calls you send, credit use, and billing status. Card
            numbers are collected by Stripe, not stored by Jargon.
          </p>
        </section>

        <section className="docs-block">
          <h2>How we use it</h2>
          <p>We use this information to run your account, carry out the outreach you direct, bill you, and keep the service secure. We do not sell personal information.</p>
        </section>

        <section className="docs-block">
          <h2>Who receives it</h2>
          <p>
            People and companies you choose to email, call, or message receive the content you send
            them.
          </p>
          <p>
            Claude and ChatGPT receive the workspace information needed to run a request when you
            connect Jargon there. Their privacy settings control whether that provider trains on what
            you submit. Check those settings before sharing personal information.
          </p>
          <p>
            Services you connect, such as HubSpot, Google, Microsoft, or Railway, exchange the data
            you authorize. Supabase handles account login. Stripe handles payment. Plivo carries
            phone calls. Our hosting providers store the service so it can run.
          </p>
        </section>

        <section className="docs-block">
          <h2>How long we keep it</h2>
          <p>
            We keep account and workspace information while your account is open, and longer when we
            need it for billing, security, or legal obligations. You can disconnect an integration
            from your account, and you can email us to ask for your workspace to be deleted.
          </p>
        </section>

        <section className="docs-block">
          <h2>Changes</h2>
          <p>If this policy changes, the new version will be published on this page with a new effective date.</p>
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
