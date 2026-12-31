import { useState, useEffect, useRef } from 'react'
import { Link, useLocation } from 'react-router-dom'

export default function Navbar({ theme, toggleTheme, banner = null }) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef(null)
  const hamburgerRef = useRef(null)
  const desktopThemeRef = useRef(null)
  const hiddenFocusRef = useRef(null)
  const location = useLocation()

  useEffect(() => {
    setMenuOpen(false)
  }, [location.pathname])

  function closeMenu() {
    // Don't leave keyboard focus on a control that is about to be hidden
    if (menuRef.current?.contains(document.activeElement)) hamburgerRef.current?.focus()
    setMenuOpen(false)
  }

  useEffect(() => {
    if (!menuOpen) return
    const onKeyDown = (e) => {
      if (e.key === 'Escape') closeMenu()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [menuOpen])

  // Same breakpoint as "Responsive nav" in global.css. Crossing it hides one set of
  // controls, so close the menu and move focus from them to their visible counterpart.
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 768px)')
    const onChange = () => {
      const focused = hiddenFocusRef.current ?? document.activeElement
      if (desktop.matches) {
        if (focused === hamburgerRef.current || menuRef.current?.contains(focused)) {
          desktopThemeRef.current?.focus()
        }
      } else if (focused === desktopThemeRef.current) {
        hamburgerRef.current?.focus()
      }
      // Clear last: moving focus off a hidden control records it again
      hiddenFocusRef.current = null
      setMenuOpen(false)
    }
    desktop.addEventListener('change', onChange)
    return () => desktop.removeEventListener('change', onChange)
  }, [])

  const navLinks = []

  const toggleLabel = theme === 'light' ? '☾ Dark' : '☀ Light'

  return (
    <header
      onBlur={(e) => {
        // Chrome blurs a control hidden by the breakpoint before the media query event
        // fires, so remember which one had focus.
        if (e.target.getClientRects().length === 0) hiddenFocusRef.current = e.target
      }}
      style={{
        position:    'fixed',
        top:         0,
        left:        0,
        right:       0,
        zIndex:      50,
        borderBottom: '1px solid var(--border)',
        background:  'var(--bg)',
      }}
    >
      <nav
        style={{
          display:        'flex',
          alignItems:     'center',
          justifyContent: 'space-between',
          padding:        '16px 32px',
          maxWidth:       '1200px',
          margin:         '0 auto',
        }}
      >
        {/* Wordmark */}
        <Link
          to="/"
          reloadDocument
          style={{
            color:          'var(--text)',
            fontWeight:     700,
            fontSize:       '12px',
            letterSpacing:  '0.18em',
            textTransform:  'uppercase',
            textDecoration: 'none',
          }}
        >
          StockSignal
        </Link>

        {/* Desktop links + toggle */}
        <div className="desktop-nav" style={{ gap: '24px', alignItems: 'center' }}>
          {navLinks.map(({ label, to }) => (
            <Link
              key={label}
              to={to}
              className={`nav-link${location.pathname === to ? ' active' : ''}`}
            >
              {label}
            </Link>
          ))}
          <button
            ref={desktopThemeRef}
            onClick={toggleTheme}
            style={{
              background:    'transparent',
              border:        '1px solid var(--text)',
              color:         'var(--text)',
              padding:       '3px 10px',
              fontSize:      '10px',
              letterSpacing: '0.1em',
              textTransform: 'uppercase',
              cursor:        'pointer',
              fontFamily:    'inherit',
            }}
          >
            {toggleLabel}
          </button>
        </div>

        {/* Hamburger — mobile only */}
        <button
          ref={hamburgerRef}
          className="hamburger-btn"
          onClick={() => setMenuOpen((v) => !v)}
          aria-label="Toggle navigation menu"
          aria-expanded={menuOpen}
          aria-controls="mobile-menu"
          style={{
            background:    'none',
            border:        'none',
            padding:       '8px',
            flexDirection: 'column',
            gap:           '5px',
            alignItems:    'center',
            cursor:        'pointer',
          }}
        >
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              style={{
                display:    'block',
                width:      24,
                height:     2,
                background: 'var(--text)',
              }}
            />
          ))}
        </button>
      </nav>

      {/* Mobile menu */}
      <div
        ref={menuRef}
        id="mobile-menu"
        className="mobile-menu"
        style={{
          overflow:   'hidden',
          maxHeight:  menuOpen ? '240px' : '0',
          transition: 'max-height 250ms ease',
          background: 'var(--bg)',
          borderTop:  '1px solid var(--border)',
        }}
      >
        <div
          // Unreachable as soon as it starts closing. React 18 drops a boolean here, so pass a
          // string; React 19 needs inert={!menuOpen} instead.
          inert={menuOpen ? undefined : ''}
          style={{
            display:       'flex',
            flexDirection: 'column',
            padding:       '16px 32px',
            gap:           '16px',
            // Keeps the closed menu out of the Tab order
            visibility:    menuOpen ? 'visible' : 'hidden',
            transition:    'visibility 250ms',
          }}
        >
          {navLinks.map(({ label, to }) => (
            <Link
              key={label}
              to={to}
              className="nav-link"
              onClick={() => setMenuOpen(false)}
            >
              {label}
            </Link>
          ))}
          <button
            onClick={() => { toggleTheme(); closeMenu() }}
            style={{
              background:    'transparent',
              border:        '1px solid var(--text)',
              color:         'var(--text)',
              padding:       '6px 10px',
              fontSize:      '10px',
              letterSpacing: '0.1em',
              textTransform: 'uppercase',
              cursor:        'pointer',
              fontFamily:    'inherit',
              alignSelf:     'flex-start',
            }}
          >
            {toggleLabel}
          </button>
        </div>
      </div>
      {banner}
    </header>
  )
}
