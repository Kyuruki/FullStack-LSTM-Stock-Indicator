// frontend/src/pages/DashboardPage.jsx
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLSTMApi } from '../hooks/useLSTMApi'
import { useWatchlist } from '../hooks/useWatchlist'
import TickerBar from '../components/TickerBar'
import TickerList from '../components/TickerList'
import SkeletonBlock from '../components/SkeletonBlock'
import ExportButton from '../components/ExportButton'
import TrainingStatus from '../components/TrainingStatus'
import MetricsRow from '../components/MetricsRow'
import PriceChart from '../components/PriceChart'
import ErrorChart from '../components/ErrorChart'
import ForecastChart from '../components/ForecastChart'
import { priceDecimals } from '../utils/priceDecimals'
import { DEMO_SAMPLES, DEMO_TRAIN_DISABLED, DEMO_METRICS_NOTE } from '../demo/demoApi'

const IS_DEMO = typeof __DEMO__ !== 'undefined' && __DEMO__

export default function DashboardPage() {
  const {
    data, status, progress, apiError,
    currentTicker, unreadable, retraining, loadTicker, trainTicker, isTraining, checkTraining,
  } = useLSTMApi()

  const { items, addRecent, pin, unpin, remove } = useWatchlist(isTraining)

  // Restore active training state for recent watchlist tickers after a reload
  // using /status only (no price downloads or new training).
  useEffect(() => {
    const recents = items.filter((item) => !item.pinned).map((item) => item.ticker)
    checkTraining(recents)
  }, [])

  const handleLoad = useCallback(async (ticker) => {
    const ok = await loadTicker(ticker)
    if (ok) addRecent(ticker)
  }, [loadTicker, addRecent])

  // A trained ticker joins the watchlist like a loaded one. One that is listed already may be
  // removed while the request waits, so leave that one alone.
  const handleTrain = async (ticker) => {
    if (IS_DEMO) return
    const listed = items.some((item) => item.ticker === ticker)
    const started = await trainTicker(ticker)
    if (started && !listed) addRecent(ticker)
  }

  // The text in the ticker box. Opening a chip puts its ticker there, so Load and
  // Train Model act on the ticker shown rather than on text typed earlier.
  const [tickerText, setTickerText] = useState('')
  const handleOpenChip = (ticker) => {
    setTickerText(ticker)
    handleLoad(ticker)
  }

  const inputRef = useRef(null) // gets the focus when the last chip is removed

  const idle    = status === 'idle'
  const loading = status === 'loading'
  const typed   = tickerText.trim().toUpperCase()
  const trainsOther = !IS_DEMO && (status === 'untrained' || status === 'error') && !!typed && typed !== currentTicker
  const earlier = status === 'error' && !!data // results from before a training that failed
  const hasNote = status === 'untrained' || earlier || retraining
  const decimals = data ? priceDecimals([...data.actual, data.last_known_close]) : 2

  return (
    <div
      style={{
        minHeight:      '100vh',
        display:        'flex',
        flexDirection:  'column',
        alignItems:     idle ? 'center' : 'stretch',
        justifyContent: idle ? 'center' : 'flex-start',
        padding:        idle ? (IS_DEMO ? '120px 16px 32px' : '16px') : (IS_DEMO ? '148px 24px 64px' : '96px 32px 64px'),
        maxWidth:       idle ? 'none' : 1200,
        margin:         '0 auto',
      }}
    >
      {/* Ticker entry — centered when idle, top-aligned when active */}
      <div className="over-lines" style={idle ? { width: '100%', maxWidth: 280 } : { width: 'fit-content', maxWidth: '100%' }}>
        <p
          className="label-caps"
          style={{
            marginBottom:  idle ? 32 : 24,
            textAlign:     idle ? 'center' : 'left',
            fontSize:      idle ? 22 : 13,
            letterSpacing: idle ? '0.2em' : '0.12em',
            overflowWrap:  'anywhere',
          }}
        >
          {/* Names the ticker here because it can be missing from the watchlist below */}
          {idle ? 'Stock Forecast' : `Stock Forecast: ${currentTicker}`}
        </p>
        {/* Tells a screen reader, once, what others see from the progress bar and the charts */}
        <span role="status" className="sr-only">
          {status === 'training' && `The model for ${currentTicker} is training.`}
          {status === 'complete' && `The forecast for ${currentTicker} is ready.`}
        </span>
        <TickerBar
          ticker={tickerText}
          setTicker={setTickerText}
          currentTicker={currentTicker}
          onLoad={handleLoad}
          onTrain={handleTrain}
          status={status}
          retraining={retraining}
          trainsOther={trainsOther}
          inputRef={inputRef}
          centered={idle}
          demo={IS_DEMO}
          placeholder={IS_DEMO ? DEMO_SAMPLES[0].ticker : undefined}
        />
        {IS_DEMO && idle && (
          <div style={{ marginTop: 20 }}>
            <p className="label-caps" style={{ textAlign: 'center', marginBottom: 10 }}>
              Sample tickers
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {DEMO_SAMPLES.map(({ ticker, description }) => (
                <button
                  key={ticker}
                  type="button"
                  onClick={(event) => {
                    // The sample button unmounts on load. Keep keyboard focus in the form.
                    if (event.detail === 0) inputRef.current?.focus({ preventScroll: true })
                    handleOpenChip(ticker)
                  }}
                  style={{
                    display:        'flex',
                    justifyContent: 'space-between',
                    alignItems:     'center',
                    width:          '100%',
                    padding:        '10px 14px',
                    background:     'var(--bg)',
                    border:         '1px solid var(--border)',
                    color:          'var(--text)',
                    fontSize:       11,
                    letterSpacing:  '0.08em',
                    textTransform:  'uppercase',
                    fontFamily:     'inherit',
                    cursor:         'pointer',
                  }}
                >
                  <strong>{ticker}</strong>
                  <span>{description}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Watchlist chips — below the constrained wrapper, visible in both states */}
      <TickerList
        items={items}
        onLoad={handleOpenChip}
        onPin={pin}
        onUnpin={unpin}
        onRemove={remove}
        inputRef={inputRef}
      />

      {IS_DEMO && (
        <p
          className="over-lines"
          style={{
            width:         'fit-content',
            maxWidth:      '100%',
            color:         'var(--text)',
            fontSize:      12,
            letterSpacing: '0.04em',
            marginTop:     12,
            marginBottom:  0,
            textAlign:     idle ? 'center' : 'left',
          }}
        >
          {DEMO_TRAIN_DISABLED}
        </p>
      )}

      {/* Below the chips, so they stay in place when a message comes or goes. The alert is always
          on the page, because some screen readers miss one that arrives with its text */}
      <div role="alert">
        {apiError && (
          <p
            className="over-lines"
            style={{ width: 'fit-content', color: 'var(--error)', fontSize: 13, letterSpacing: '0.04em', marginTop: 16, marginBottom: 0, overflowWrap: 'anywhere' }}
          >
            {apiError}
          </p>
        )}
      </div>

      {trainsOther && (
        <p
          id="train-target"
          className="over-lines"
          style={{ width: 'fit-content', color: 'var(--text)', fontSize: 12, letterSpacing: '0.04em', marginTop: 16, marginBottom: 0, overflowWrap: 'anywhere' }}
        >
          {`Train Model will train ${typed}, not ${currentTicker}.`}
        </p>
      )}

      {/* Always on the page, like the alert. What to do about a missing model is outside the
          status, because it changes while another ticker is typed and would be read out again */}
      <p
        className={hasNote ? 'over-lines' : undefined}
        style={hasNote ? {
          width:         'fit-content',
          color:         'var(--text)',
          fontSize:      12,
          letterSpacing: '0.04em',
          marginTop:     16,
        } : { margin: 0 }}
      >
        <span role="status">
          {status === 'untrained' && (unreadable ? `The saved model for ${currentTicker} could not be read` : 'No model found for this ticker')}
          {(earlier || retraining) && (
            <>
              <strong>These are the earlier results.</strong>{' '}
              {retraining ? 'A new training is still running.' : 'The last training did not deliver new ones.'}
            </>
          )}
        </span>
        {/* With another ticker typed, training would not replace this model */}
        {status === 'untrained' && (unreadable && trainsOther ? '.' : (
          <>
            {' '}— <strong>Train Model</strong> {unreadable ? 'to replace it' : 'to get started'}.
            Training can take ten minutes or more, depending on the computer.
          </>
        ))}
      </p>

      {/* Everything below only shows when not idle */}
      {!idle && (
        <>
          <TrainingStatus progress={progress} visible={status === 'training' || retraining} />

          <MetricsRow
            trainRmse={data?.train_rmse}
            testRmse={data?.test_rmse}
            baselineRmse={data?.baseline_rmse}
            evaluation={data?.evaluation}
            dates={data?.dates}
            decimals={decimals}
            visible={!!data}
            demoNote={IS_DEMO ? DEMO_METRICS_NOTE : null}
          />

          {/* Loading skeletons */}
          {loading && (
            <>
              <div style={{ display: 'flex', gap: 16, marginTop: 16, marginBottom: 32 }}>
                <SkeletonBlock width={160} height={72} />
                <SkeletonBlock width={160} height={72} />
              </div>
              <div style={{ marginBottom: 32 }}>
                <SkeletonBlock width="100%" height={300} />
              </div>
              <div style={{ marginBottom: 32 }}>
                <SkeletonBlock width="100%" height={200} />
              </div>
              <div style={{ marginBottom: 32 }}>
                <SkeletonBlock width="100%" height={300} />
              </div>
            </>
          )}

          {data && (
            <>
              {!IS_DEMO && (
                <div style={{ marginBottom: 24 }}>
                  <ExportButton
                    ticker={currentTicker}
                    dates={data.dates}
                    actual={data.actual}
                    predicted={data.predicted}
                    residuals={data.error}
                    lastKnownDate={data.last_known_date}
                    lastKnownClose={data.last_known_close}
                    lastDayMayBeOpen={data.last_day_may_be_open}
                    forecastDates={data.forecast_dates}
                    forecast={data.forecast}
                  />
                </div>
              )}
              <PriceChart
                dates={data.dates}
                actual={data.actual}
                predicted={data.predicted}
                decimals={decimals}
              />
              <ErrorChart
                dates={data.dates}
                error={data.error}
                testRmse={data.test_rmse}
                decimals={decimals}
              />
              <ForecastChart
                dates={data.dates}
                actual={data.actual}
                lastKnownDate={data.last_known_date}
                lastKnownClose={data.last_known_close}
                lastDayMayBeOpen={data.last_day_may_be_open}
                forecastDates={data.forecast_dates}
                forecast={data.forecast}
                decimals={decimals}
              />
            </>
          )}
        </>
      )}
    </div>
  )
}
