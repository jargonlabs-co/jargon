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
          <p>
            Effective December 10, 2026. This policy describes how Jargon handles information when you
            use jargonlabs.co and the Jargon service.
          </p>
        </header>

        <section className="docs-block">
          <h2>Who we are</h2>
          <p>
            Jargon helps sales teams send the next email, call, or LinkedIn message, including from
            Claude and ChatGPT. Questions about this policy go to{' '}
            <a href="mailto:tara@jargonlabs.co">tara@jargonlabs.co</a>.
          </p>
        </section>

        <section className="docs-block">
          <h2>Customer information</h2>
          <p>Jargon does not store customer information.</p>
          <p>
            Contact records, CRM fields, warehouse rows, and the contents of messages stay in the
            systems you already use. Your CRM, warehouse, and mailbox remain the source of that
            information. Jargon reads it only to carry out the email, call, or message you request,
            and does not keep a copy.
          </p>
          <p>
            We do not sell customer information, share it for advertising, or use it to train models.
            A request you make in Claude or ChatGPT is handled under that provider&apos;s own terms
            and privacy settings.
          </p>
        </section>

        <section className="docs-block">
          <h2>Your account</h2>
          <p>
            To sign you in and bill the workspace, we keep your name, work email, company name, and
            subscription status. Card numbers are collected and stored by Stripe.
          </p>
          <p>
            For this account information, Jargon is the business that decides why it is used. For
            customer information you process through the service, you decide the purpose and Jargon
            acts on your instructions. A data processing addendum is available on request.
          </p>
        </section>

        <section className="docs-block">
          <h2>Who receives information</h2>
          <p>
            The person or company you choose to email, call, or message receives what you send them.
            That send goes through the mailbox or channel you use for it.
          </p>
          <p>
            Login and payment providers process account and billing details so the account can run.
            We do not give them your customer information.
          </p>
        </section>

        <section className="docs-block">
          <h2>How long account information is kept</h2>
          <p>
            Account and billing records stay while the workspace is open, and longer when a billing,
            security, or legal obligation requires it. You can ask us to delete the account by
            emailing <a href="mailto:tara@jargonlabs.co">tara@jargonlabs.co</a>.
          </p>
        </section>

        <section className="docs-block">
          <h2>Security</h2>
          <p>
            We protect account information with access controls and encryption in transit. Connection
            credentials you authorize are encrypted.
          </p>
        </section>

        <section className="docs-block">
          <h2>Your rights</h2>
          <p>
            You can ask to access, correct, export, or delete the account information we hold, and
            you can object to processing where the law gives you that right. Email{' '}
            <a href="mailto:tara@jargonlabs.co">tara@jargonlabs.co</a>. We will not discriminate
            against you for asking.
          </p>
          <p>
            If your information was included in a message a Jargon customer sent, contact that
            customer. We will help them respond.
          </p>
        </section>

        <section className="docs-block">
          <h2>Children</h2>
          <p>
            Jargon is a business service and is not directed to children under 16. We do not
            knowingly collect personal information from them.
          </p>
        </section>

        <section className="docs-block">
          <h2>Changes</h2>
          <p>
            If this policy changes, the new version will be published on this page with a new
            effective date. If a change materially affects account information, we will notify
            account owners by email or in the product.
          </p>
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
        <p>Helping sales teams execute better.</p>
      </footer>
    </div>
  )
}
