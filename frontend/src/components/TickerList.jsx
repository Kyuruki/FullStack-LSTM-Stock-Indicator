import { ignoreHeldEnter } from '../utils/ignoreHeldEnter'

export default function TickerList({ items, onLoad, onPin, onUnpin, onRemove, inputRef }) {
  if (!items.length) return null

  // The pressed × is about to go, so move the keyboard focus to the × of the next or
  // previous chip. Not after a click or tap, or the next key press could remove that one too.
  function handleRemove(e, ticker) {
    const chip = e.currentTarget.parentElement
    const neighbour = chip.nextElementSibling || chip.previousElementSibling
    if (e.detail === 0) (neighbour?.lastElementChild || inputRef.current).focus()
    onRemove(ticker)
  }

  return (
    <div className="over-lines" onKeyDown={ignoreHeldEnter} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12, width: 'fit-content' }}>
      {items.map(({ ticker, pinned }) => (
        <span
          key={ticker}
          style={{
            display:       'inline-flex',
            maxWidth:      '100%',
            alignItems:    'center',
            gap:           6,
            padding:       '4px 8px',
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
              padding:    0,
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
              padding:    0,
              lineHeight: 1,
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
              padding:    0,
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  )
}
