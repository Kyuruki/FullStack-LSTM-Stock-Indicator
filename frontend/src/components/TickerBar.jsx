import { ignoreHeldEnter } from '../utils/ignoreHeldEnter'

/**
 * `ticker` is the text in the box; `currentTicker` is the ticker the page shows.
 * `retraining` is true while a new training of `currentTicker` runs beside its results.
 * `trainsOther` is true when Train Model would train the one in the box, and the page says so.
 */
export default function TickerBar({
  ticker, setTicker, currentTicker, onLoad, onTrain, status, retraining, trainsOther, inputRef, centered = false, demo = false, placeholder = '^GSPC',
}) {
  const typed = ticker.trim().toUpperCase()

  function handleLoad(e) {
    e.preventDefault()
    if (typed && !isTraining) onLoad(typed)
  }

  function handleTrain() {
    if (demo) return
    if (typed && !isTraining) onTrain(typed)
  }

  function handleRetrain() {
    if (demo || retraining) return
    if (!typed) setTicker(currentTicker) // so Train Model can retry it if this fails
    onTrain(currentTicker)
  }

  const isTraining  = status === 'training' || status === 'loading'
  const canTrain    = status === 'untrained' || status === 'error'
  const showRetrain = status === 'complete'

  const inlineBtn = {
    width:         'auto',
    padding:       '10px 20px',
    fontSize:      '9px',
    letterSpacing: '0.12em',
    textTransform: 'uppercase',
    fontFamily:    'inherit',
    cursor:        'pointer',
    border:        'none',
  }
  // Retrain and Train Model swap places, so both wrap to the next row at the same page width
  const trainBtn = { ...inlineBtn, minWidth: 130 }

  return (
    <div style={{ marginBottom: centered ? 0 : 24 }}>
      <form
        onSubmit={handleLoad}
        onKeyDown={ignoreHeldEnter}
        style={centered
          ? { display: 'flex', flexDirection: 'column', gap: 12 }
          : { display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }
        }
      >
        {/* While busy these are read-only or aria-disabled, because disabling drops the keyboard focus */}
        <input
          ref={inputRef}
          type="text"
          value={ticker}
          onChange={(e) => setTicker(e.target.value)}
          placeholder={placeholder}
          aria-label="Ticker"
          readOnly={isTraining}
          className="input-editorial"
          style={centered ? {} : { width: 200 }}
        />
        <button
          type="submit"
          disabled={!typed}
          aria-disabled={isTraining}
          className="btn-primary"
          style={centered ? undefined : inlineBtn}
        >
          Load
        </button>

        {/* One place for both, so React keeps the same button, and the focus on it, when they swap */}
        {showRetrain ? (
          <button
            type="button"
            onClick={handleRetrain}
            disabled={demo}
            aria-disabled={demo || retraining}
            style={{
              ...trainBtn,
              padding:     '9px 19px', // with the border, as tall as Train Model
              background:  'transparent',
              border:      '1px solid var(--text)',
              color:       'var(--text)',
              fontWeight:  600,
              ...((demo || retraining) && { opacity: 0.5, cursor: 'not-allowed' }),
            }}
          >
            Retrain
          </button>
        ) : (canTrain || isTraining) && ( // greyed out while busy, so the page below does not move
          <button
            type="button"
            onClick={handleTrain}
            disabled={demo || !typed}
            aria-disabled={demo || isTraining}
            aria-describedby={trainsOther ? 'train-target' : undefined}
            className="btn-primary"
            style={trainBtn}
          >
            Train Model
          </button>
        )}
      </form>
    </div>
  )
}
