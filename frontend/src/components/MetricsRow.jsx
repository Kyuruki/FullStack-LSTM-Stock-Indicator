const card = {
  border:     '1px solid var(--border)',
  background: 'var(--bg)',
  padding:    '16px 20px',
}

const note = {
  background: 'var(--bg)',
  color:      'var(--text)',
  fontSize:   13,
  lineHeight: 1.5,
  margin:     '12px 0 0',
}

function Metric({ label, value, decimals }) {
  return (
    <div style={card}>
      <div className="label-caps" style={{ marginBottom: 6 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color: 'var(--text)' }}>
        {value.toFixed(decimals)}
      </div>
    </div>
  )
}

function verdict(modelRmse, baselineRmse, decimals) {
  // Compare the values as displayed, so the sentence always matches the cards
  const difference = Number(modelRmse.toFixed(decimals)) - Number(baselineRmse.toFixed(decimals))
  const gap = Math.abs(difference).toFixed(decimals)
  if (Number(gap) === 0) {
    return `The model and baseline errors are the same to ${decimals === 2 ? 'two' : decimals} decimal places.`
  }
  return difference > 0
    ? `The model did worse than the baseline: its error was ${gap} higher.`
    : `The model did better than the baseline: its error was ${gap} lower.`
}

export default function MetricsRow({
  trainRmse, testRmse, baselineRmse, evaluation, dates, decimals = 2, visible, demoNote = null,
}) {
  if (!visible || trainRmse == null || testRmse == null) return null

  const legacy = evaluation?.scaler_fit === 'legacy_full_history'
  const comparable =
    evaluation?.scaler_fit === 'training_only' && baselineRmse != null && dates?.length > 0

  // Prices far under a cent, or very high ones, do not fit two cards on a phone
  const shown = comparable ? [testRmse, baselineRmse] : [trainRmse, testRmse]
  const wide  = decimals > 2 || shown.some((rmse) => rmse.toFixed(decimals).length > 7)

  return (
    <section aria-labelledby="evaluation-heading" style={{ margin: '16px 0 32px' }}>
      <h3
        id="evaluation-heading"
        style={{ background: 'var(--bg)', color: 'var(--text)', fontSize: 14, fontWeight: 600, margin: '0 0 12px' }}
      >
        {comparable && 'Model vs "Tomorrow = Today"'}
        {!comparable && (legacy ? 'Older Model: Scores Not Comparable' : 'Baseline Comparison Unavailable')}
      </h3>
      {demoNote && (
        <p style={{ ...note, margin: '0 0 12px', fontWeight: 600 }}>{demoNote}</p>
      )}
      <div
        style={{
          display:             'grid',
          gridTemplateColumns: `repeat(auto-fit, minmax(${wide ? 220 : 140}px, 1fr))`,
          gap:                 16,
          maxWidth:            560,
        }}
      >
        {comparable ? (
          <>
            <Metric label="LSTM model RMSE" value={testRmse} decimals={decimals} />
            <Metric label="Tomorrow = today RMSE" value={baselineRmse} decimals={decimals} />
          </>
        ) : (
          <>
            <Metric label={legacy ? 'Train RMSE (old)' : 'Train RMSE'} value={trainRmse} decimals={decimals} />
            <Metric label={legacy ? 'Test RMSE (old)' : 'Test RMSE'} value={testRmse} decimals={decimals} />
          </>
        )}
      </div>
      {comparable ? (
        <>
          <p style={{ ...note, fontWeight: 600 }}>{verdict(testRmse, baselineRmse, decimals)}</p>
          <p style={note}>
            Both are scored on the same {dates.length} held-out dates
            ({dates[0]} to {dates[dates.length - 1]}), in original price units. Lower is better.
            The baseline predicts each close as the previous close.
            Model RMSE on training data: {trainRmse.toFixed(decimals)}.
          </p>
        </>
      ) : (
        <p style={note}>
          {legacy
            ? 'This model was saved before a scoring fix. Its price scaling used the held-out prices, so these scores are not a fair test. Retrain to compare it with the "tomorrow = today" baseline.'
            : 'Some evaluation data is missing, so a comparison is unavailable.'}
        </p>
      )}
    </section>
  )
}
