import { useEffect, useRef } from 'react'
import { createChart, ColorType, LineStyle, LineSeries } from 'lightweight-charts'
import { animateChartData } from '../utils/animateChartData'
import { clearAxisLabels } from '../utils/clearAxisLabels'
import { useThemeValue } from '../hooks/useTheme'

const CHART_THEMES = {
  dark: {
    layout: {
      background: { type: ColorType.Solid, color: '#0e0e0e' },
      textColor: '#666666',
    },
    grid: {
      vertLines: { color: 'rgba(255,255,255,0.05)' },
      horzLines: { color: 'rgba(255,255,255,0.05)' },
    },
    rightPriceScale: { borderColor: '#333333' },
    timeScale: { borderColor: '#333333' },
  },
  light: {
    layout: {
      background: { type: ColorType.Solid, color: '#ffffff' },
      textColor: '#888888',
    },
    grid: {
      vertLines: { color: 'rgba(0,0,0,0.06)' },
      horzLines: { color: 'rgba(0,0,0,0.06)' },
    },
    rightPriceScale: { borderColor: '#000000' },
    timeScale: { borderColor: '#000000' },
  },
}

// Cyan is too faint on white and deep violet too faint on black, so each theme has its own pair.
// The dark violet is light enough for the library to put black text on its axis label.
const LINE_COLORS = {
  dark:  { actual: '#00d4ff', forecast: '#b39dff' },
  light: { actual: '#007a99', forecast: '#4a1dff' },
}

export default function ForecastChart({
  dates,
  actual,
  lastKnownDate,
  lastKnownClose,
  forecastDates,
  forecast,
  animationSpeed = 30,
}) {
  const containerRef = useRef(null)
  const chartRef     = useRef(null)
  const seriesRef    = useRef(null)
  const theme        = useThemeValue()
  const themeRef     = useRef(theme)
  themeRef.current   = theme

  // Data effect — rebuilds + animates only when data changes
  useEffect(() => {
    if (!containerRef.current || !dates?.length) return

    const localization = { tickmarksPriceFormatter: clearAxisLabels(() => [actualSeries, forecastSeries]) }
    const chart = createChart(containerRef.current, {
      ...CHART_THEMES[themeRef.current],
      width:  containerRef.current.clientWidth,
      height: 300,
      localization,
    })
    chart.applyOptions({ rightPriceScale: { entireTextOnly: true } })
    chartRef.current = chart

    const window60     = Math.min(60, dates.length)
    const recentDates  = dates.slice(-window60)
    const recentActual = actual.slice(-window60)

    const actualData = recentDates.map((d, i) => ({ time: d, value: recentActual[i] }))
    // The last known close comes after the evaluated prices. Older responses lack it.
    if (lastKnownDate != null && lastKnownClose != null) {
      actualData.push({ time: lastKnownDate, value: lastKnownClose })
    }
    const forecastData = [
      actualData[actualData.length - 1],
      ...forecastDates.map((d, i) => ({ time: d, value: forecast[i] })),
    ]

    // Both lines can end on the same price. One axis label then says it all;
    // a second would be stacked on top and hide the neighbouring prices.
    const endPrice = (points) => points[points.length - 1].value.toFixed(2)
    const sameEnd  = endPrice(actualData) === endPrice(forecastData)

    // The library's price lines cross the whole plot and hide a flat forecast
    const colors = LINE_COLORS[themeRef.current]
    const actualSeries = chart.addSeries(LineSeries, {
      color:            colors.actual,
      lineWidth:        2,
      priceLineVisible: false,
      lastValueVisible: !sameEnd,
    })
    const forecastSeries = chart.addSeries(LineSeries, {
      color:            colors.forecast,
      // Seven days are only a few dashes wide on a phone
      lineWidth:        containerRef.current.clientWidth < 480 ? 3 : 2,
      lineStyle:        LineStyle.Dashed,
      priceLineVisible: false,
    })
    seriesRef.current = { actual: actualSeries, forecast: forecastSeries }

    // Actual animates first, then forecast draws, then fitContent
    const cancelActual = animateChartData(actualSeries, actualData, animationSpeed, () => {
      cancelForecast = animateChartData(forecastSeries, forecastData, animationSpeed, () => {
        // Fixed edges make the library move the outer dates inwards instead of cutting them off.
        chart.applyOptions({ timeScale: { fixLeftEdge: true, fixRightEdge: true } })
        // Tags follow the newest visible price, but the library only re-labels the axis when the
        // price range changes. Setting the formatter again makes it do so.
        const relabel = () => chart.applyOptions({ localization })
        relabel()
        chart.timeScale().subscribeVisibleLogicalRangeChange(relabel)
        chart.timeScale().fitContent()
      })
    })
    let cancelForecast = () => {}

    const ro = new ResizeObserver(() => {
      const width = containerRef.current?.clientWidth
      if (!width || width === chart.options().width) return
      // Keep the same dates in view: all of them, or the ones the user zoomed or panned to
      const range = chart.timeScale().getVisibleLogicalRange()
      chart.applyOptions({ width })
      if (range) chart.timeScale().setVisibleLogicalRange(range)
    })
    ro.observe(containerRef.current)

    return () => {
      cancelActual()
      cancelForecast()
      ro.disconnect()
      chart.remove()
      chartRef.current = null
      seriesRef.current = null
    }
  }, [dates, actual, lastKnownDate, lastKnownClose, forecastDates, forecast, animationSpeed])

  // Theme effect — recolors existing chart, no rebuild, no re-animation
  useEffect(() => {
    chartRef.current?.applyOptions(CHART_THEMES[theme])
    seriesRef.current?.actual.applyOptions({ color: LINE_COLORS[theme].actual })
    seriesRef.current?.forecast.applyOptions({ color: LINE_COLORS[theme].forecast })
  }, [theme])

  // Shown beside the heading: a series title would be drawn over the newest points
  const key = [
    ['Actual',   `2px solid ${LINE_COLORS[theme].actual}`],
    ['Forecast', `2px dashed ${LINE_COLORS[theme].forecast}`],
  ]

  return (
    <div style={{ marginBottom: 32 }}>
      <div
        style={{
          display:       'flex',
          flexWrap:      'wrap',
          alignItems:    'baseline',
          gap:           '4px 16px',
          paddingBottom: 12,
          background:    'var(--bg)',
          color:         'var(--text)',
        }}
      >
        <h3 style={{ fontSize: 14, fontWeight: 600 }}>
          7-Day Forecast
        </h3>
        <div style={{ display: 'flex', gap: 16, fontSize: 11 }}>
          {key.map(([name, line]) => (
            <span key={name}>
              <span style={{ display: 'inline-block', width: 16, marginRight: 6, verticalAlign: 'middle', borderTop: line }} />
              {name}
            </span>
          ))}
        </div>
      </div>
      <div ref={containerRef} />
    </div>
  )
}
