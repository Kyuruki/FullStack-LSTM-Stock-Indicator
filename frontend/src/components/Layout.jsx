import { Outlet, useLocation } from 'react-router-dom'
import { useTheme } from '../hooks/useTheme'
import BackgroundCanvas from './BackgroundCanvas'
import CustomCursor from './CustomCursor'
import Navbar from './Navbar'
import { DEMO_BANNER } from '../demo/demoApi'

const IS_DEMO = typeof __DEMO__ !== 'undefined' && __DEMO__

export default function Layout() {
  const { theme, toggleTheme } = useTheme()
  const location = useLocation()

  return (
    <>
      <CustomCursor />
      <BackgroundCanvas theme={theme} />
      <Navbar
        theme={theme}
        toggleTheme={toggleTheme}
        banner={IS_DEMO ? (
          <div
            role="note"
            style={{
              borderTop:     '1px solid var(--border)',
              background:    'var(--bg)',
              color:         'var(--text)',
              fontSize:      11,
              letterSpacing: '0.04em',
              lineHeight:    1.4,
              textAlign:     'center',
              padding:       '6px 16px',
            }}
          >
            {DEMO_BANNER}
          </div>
        ) : null}
      />
      <main key={location.pathname} className="page-fade-in" style={{ position: 'relative', zIndex: 1 }}>
        <Outlet />
      </main>
    </>
  )
}
