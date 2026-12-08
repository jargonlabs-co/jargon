import { useEffect, useState } from 'react'
import { ChatGptMark } from './ChatGptMark'
import { ClaudeMark } from './ClaudeMark'
import { LoginPanel } from './LoginPanel'
import { LogoMark } from './LogoMark'

const STEPS = [
  {
    n: '1',
    title: 'Connect your data sources',
    body: 'The CRM, the calls, the inbox, and what’s already public.'
  },
  {
    n: '2',
    title: 'Build in any tool or sequencer',
    body: 'Outreach, Salesloft, Gong Engage, HubSpot, or the one your team already runs.'
  },
  {
    n: '3',
    title: 'Push to your sales team and assign to reps',
    body: 'The play lands with the rep who owns the book.'
  }
]

export function SignupPage({ onSignIn }: { onSignIn: () => void }) {
  const [scrolled, setScrolled] = useState(false)

  useEffect(() => {
    const previousTitle = document.title
    document.title = 'Create your account — Jargon'
    const description = document.querySelector('meta[name="description"]')
    const previousDescription = description?.getAttribute('content') ?? ''
    description?.setAttribute(
      'content',
      'Jargon turns a signal into the right, coordinated next action—across channels, reps, and the CRM.'
    )
    return () => {
      document.title = previousTitle
      if (previousDescription) description?.setAttribute('content', previousDescription)
    }
  }, [])

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  function signIn(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    event.preventDefault()
    onSignIn()
  }

  return (
    <div className="page signup-page">
      <div className="atmosphere" aria-hidden="true" />

      <header className={`nav ${scrolled ? 'scrolled' : ''}`}>
        <a className="nav-brand" href="/">
          <LogoMark size={26} />
          <span>Jargon</span>
        </a>
        <nav className="nav-links">
          <a href="#how">How it works</a>
          <a href="/docs">Docs</a>
        </nav>
        <div className="nav-actions">
          <a className="nav-login" href="/login" onClick={signIn}>
            Sign in
          </a>
        </div>
      </header>

      <main>
        <section className="signup-hero">
          <div className="signup-copy">
            <p className="eyebrow">For GTM and Marketing Ops</p>
            <h1>Helping sales teams execute better.</h1>
            <p className="signup-lede">
              Jargon turns a signal into the right, coordinated next action—across channels, reps,
              and the CRM.
            </p>
            <ul className="signup-points">
              <li>Generate more opportunities out of the data you already bought</li>
              <li>Pull in data from all tools and sources, regardless if it is in your CRM</li>
              <li>Push sales plays to Gong, Salesforce, Guided Selling, Nooks, and more</li>
            </ul>
            <div className="hero-available" aria-label="Available on Claude and ChatGPT">
              <span className="hero-available-label">Available on</span>
              <span className="hero-available-item">
                <ClaudeMark />
                Claude
              </span>
              <span className="hero-available-sep" aria-hidden="true" />
              <span className="hero-available-item">
                <ChatGptMark />
                ChatGPT
              </span>
            </div>
          </div>

          <div className="signup-card" id="create-account">
            <LoginPanel
              embedded
              showBrand
              showTabs={false}
              initialMode="register"
              registerLead="Create the account your GTM team runs from."
              onModeChange={(mode) => {
                if (mode === 'login') onSignIn()
              }}
            />
            <p className="signup-switch">
              Already have an account?{' '}
              <a href="/login" onClick={signIn}>
                Sign in
              </a>
            </p>
          </div>
        </section>

        <section className="signup-section" id="how">
          <div className="signup-section-head">
            <p className="eyebrow">How it works</p>
            <h2>Connect, build, and assign.</h2>
          </div>
          <ol className="signup-steps">
            {STEPS.map((step) => (
              <li key={step.n}>
                <span>{step.n}</span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
          <a className="btn primary large" href="#create-account">
            Create your account
          </a>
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
