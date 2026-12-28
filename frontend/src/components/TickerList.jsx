import { useRef } from 'react'
import { ignoreHeldEnter } from '../utils/ignoreHeldEnter'

// Big enough for a finger, with a small gap so that a tap at the edge never works the
// neighbour. The focus outline goes inside, clear of it.
const tapArea = { minWidth: 24, minHeight: 24, flexShrink: 0, padding: 0, outlineOffset: -2 }

const DOUBLE_CLICK = 500 // ms, the usual limit between its two presses

export default function TickerList({ items, onLoad, onPin, onUnpin, onRemove, inputRef }) {
  const removal = useRef(null) // the last click or tap on an ×: { time, x, y }
  const isSecond = useRef(false)

  if (!items.length) return null

  // The pressed × is about to go, so move the keyboard focus to the × of the next or
  // previous chip. Not after a click or tap, or the next key press could remove that one too.
  function handleRemove(e, ticker) {
    const chip = e.currentTarget.parentElement
    const neighbour = chip.nextElementSibling || chip.previousElementSibling
    if (e.detail === 0) (neighbour?.lastElementChild || inputRef.current).focus()
    else removal.current = { time: e.timeStamp, x: e.clientX, y: e.clientY }
    onRemove(ticker)
  }

  // Another chip slides under the pointer, so the second press of a double click or tap is not
  // meant for it. The browser counts a double click, but not always the taps, so their time tells
  // too. Only at the same place, as a quick press elsewhere is meant. Keys have no detail.
  function ignoreSecondPress(e) {
    if (e.detail === 0) return
    if (e.type === 'mousedown') { // decides for its click too
      const last = removal.current
      isSecond.current = !!last && Math.hypot(e.clientX - last.x, e.clientY - last.y) < tapArea.minWidth
        && (e.detail > 1 || e.timeStamp - last.time <= DOUBLE_CLICK)
      if (!isSecond.current) removal.current = null
    }
    if (!isSecond.current) return
    e.preventDefault() // the focus stays where it is too
    e.stopPropagation()
  }

  return (
    <div
      className="over-lines"
      onKeyDown={ignoreHeldEnter}
      onMouseDownCapture={ignoreSecondPress}
      onClickCapture={ignoreSecondPress}
      style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12, width: 'fit-content' }}
    >
      {items.map(({ ticker, pinned }) => (
        <span
          key={ticker}
          style={{
            display:       'inline-flex',
            maxWidth:      '100%',
            alignItems:    'center',
            gap:           2,
            border:        '1px solid var(--border)',
            color:         'var(--text)',
            fontSize:      10,
            letterSpacing: '0.08em',
            textTransform: 'uppercase',
          }}
        >
          <button
            onClick={() => onLoad(ticker)}
            style={{
              background: 'none',
              border:     'none',
              cursor:     'pointer',
              color:      'var(--text)',
              fontSize:   10,
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              ...tapArea,
              flexShrink: 1,
              padding:    '4px 2px 4px 8px',
              fontFamily: 'inherit',
              textAlign:  'left',
              overflowWrap: 'anywhere',
            }}
          >
            {ticker}
          </button>
          <button
            aria-label={`${pinned ? 'Unpin' : 'Pin'} ${ticker}`}
            onClick={() => pinned ? onUnpin(ticker) : onPin(ticker)}
            style={{
              background: 'none',
              border:     'none',
              cursor:     'pointer',
              color:      'var(--text)',
              fontSize:   11,
              lineHeight: 1,
              ...tapArea,
            }}
          >
            {pinned ? '★' : '☆'}
          </button>
          <button
            aria-label={`Remove ${ticker}`}
            onClick={(e) => handleRemove(e, ticker)}
            style={{
              background: 'none',
              border:     'none',
              cursor:     'pointer',
              color:      'var(--text)',
              fontSize:   11,
              lineHeight: 1,
              ...tapArea,
            }}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  )
}
