import { useEffect, useRef } from 'react'
import { useThemeValue } from '../hooks/useTheme'

const AWAY = -200 // out of sight

export default function CustomCursor() {
  const ringRef = useRef(null)
  const theme = useThemeValue()

  useEffect(() => {
    const ring = ringRef.current
    if (!ring) return

    let mouseX = AWAY, mouseY = AWAY
    let curX = AWAY, curY = AWAY
    let away = true
    let raf = null // null while the ring rests

    // A tap also sends mousemove, which would leave the ring behind on a touch screen
    const onMove = (e) => {
      if (e.pointerType === 'touch') return
      mouseX = e.clientX
      mouseY = e.clientY
      // Coming back, the ring appears at the mouse instead of flying in from out of sight
      if (away) {
        curX = mouseX
        curY = mouseY
        away = false
      }
      raf ??= requestAnimationFrame(loop)
    }

    const onLeave = (e) => {
      if (e.pointerType === 'touch') return
      mouseX = mouseY = curX = curY = AWAY
      away = true
      // Drawn now, as a page being left gets no more frames
      cancelAnimationFrame(raf)
      loop()
    }

    const loop = () => {
      curX += (mouseX - curX) * 0.18
      curY += (mouseY - curY) * 0.18
      const arrived = Math.abs(mouseX - curX) < 0.01 && Math.abs(mouseY - curY) < 0.01
      if (arrived) {
        curX = mouseX
        curY = mouseY
      }
      ring.style.transform = `translate(${curX}px, ${curY}px)`
      raf = arrived ? null : requestAnimationFrame(loop)
    }

    const page = document.documentElement
    window.addEventListener('pointermove', onMove)
    page.addEventListener('pointerleave', onLeave)
    window.addEventListener('pagehide', onLeave) // Back can show this page again as it was left

    return () => {
      window.removeEventListener('pointermove', onMove)
      page.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('pagehide', onLeave)
      cancelAnimationFrame(raf)
    }
  }, [])

  const isDark = theme === 'dark'
  const color = isDark ? '255,255,255' : '0,0,0'

  return (
    <div
      ref={ringRef}
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        width: 36,
        height: 36,
        marginLeft: -18,
        marginTop: -18,
        borderRadius: '50%',
        pointerEvents: 'none',
        zIndex: 99999,
        background: `rgba(${color}, 0.06)`,
        border: `1.5px solid rgba(${color}, 0.55)`,
        backdropFilter: 'blur(5px)',
        WebkitBackdropFilter: 'blur(5px)',
        willChange: 'transform',
        transform: `translate(${AWAY}px, ${AWAY}px)`, // until the mouse moves
      }}
    />
  )
}
