"""Forecast dates: one per trading session, starting after the last known price."""

from unittest.mock import patch

import numpy as np
import pytest


def _sessions(last, n, weekmask="1111100"):
    """The n session dates ending on `last`. Made-up calendar without holidays."""
    return np.busday_offset(
        last, np.arange(1 - n, 1), weekmask=weekmask).astype(str).tolist()


DAILY = "1111111"
SUN_TO_THU = "1111001"

STOCK_CASES = {
    "friday": ("2024-03-08", [
        "2024-03-11", "2024-03-12", "2024-03-13", "2024-03-14", "2024-03-15",
        "2024-03-18", "2024-03-19"]),
    "midweek": ("2024-03-06", [
        "2024-03-07", "2024-03-08", "2024-03-11", "2024-03-12", "2024-03-13",
        "2024-03-14", "2024-03-15"]),
    "month_end": ("2024-04-30", [
        "2024-05-01", "2024-05-02", "2024-05-03", "2024-05-06", "2024-05-07",
        "2024-05-08", "2024-05-09"]),
    # 2025-01-01 is a holiday in New York, but no ticker says that these are prices from there.
    "year_end": ("2024-12-30", [
        "2024-12-31", "2025-01-01", "2025-01-02", "2025-01-03", "2025-01-06",
        "2025-01-07", "2025-01-08"]),
    "leap_day": ("2024-02-28", [
        "2024-02-29", "2024-03-01", "2024-03-04", "2024-03-05", "2024-03-06",
        "2024-03-07", "2024-03-08"]),
    "no_leap_day": ("2023-02-28", [
        "2023-03-01", "2023-03-02", "2023-03-03", "2023-03-06", "2023-03-07",
        "2023-03-08", "2023-03-09"]),
}


# ── Helper (needs only numpy) ────────────────────────────────────────────────

@pytest.mark.parametrize("n_history", [1, 5, 300])
@pytest.mark.parametrize("case", list(STOCK_CASES))
def test_stock_dates_skip_weekends(case, n_history):
    from forecast_dates import next_session_dates
    last, expected = STOCK_CASES[case]
    assert next_session_dates(_sessions(last, n_history), 7) == expected


@pytest.mark.parametrize("n_history", [7, 300])
@pytest.mark.parametrize("last, expected", [
    ("2024-03-08", ["2024-03-09", "2024-03-10", "2024-03-11"]),  # Friday
    ("2024-03-09", ["2024-03-10", "2024-03-11", "2024-03-12"]),  # Saturday
    ("2024-02-28", ["2024-02-29", "2024-03-01", "2024-03-02"]),  # leap day
    ("2024-12-30", ["2024-12-31", "2025-01-01", "2025-01-02"]),  # year end
])
def test_weekend_trading_history_keeps_daily_dates(last, expected, n_history):
    from forecast_dates import next_session_dates
    assert next_session_dates(_sessions(last, n_history, DAILY), 3) == expected


def test_one_special_weekend_session_does_not_make_a_stock_daily():
    """Some exchanges hold a rare Saturday session; the next one is still Monday."""
    from forecast_dates import next_session_dates
    history = _sessions("2024-03-01", 300) + ["2024-03-02"]
    assert next_session_dates(history, 2) == ["2024-03-04", "2024-03-05"]
    history += ["2024-03-04", "2024-03-05", "2024-03-06", "2024-03-07", "2024-03-08"]
    assert next_session_dates(history, 2) == ["2024-03-11", "2024-03-12"]


@pytest.mark.parametrize("last, expected", [
    ("2024-03-06", ["2024-03-07", "2024-03-10", "2024-03-11"]),  # Wednesday
    ("2024-03-07", ["2024-03-10", "2024-03-11", "2024-03-12"]),  # Thursday
])
def test_sunday_to_thursday_market_skips_friday_and_saturday(last, expected):
    """Such as Saudi Arabia. Sunday prices do not mean it trades every day."""
    from forecast_dates import next_session_dates
    assert next_session_dates(_sessions(last, 300, SUN_TO_THU), 3) == expected


def test_market_that_changed_its_trading_week_follows_the_new_one():
    """Tel Aviv moved from Sunday-Thursday to Monday-Friday in January 2026."""
    from forecast_dates import next_session_dates
    history = _sessions("2026-01-01", 1500, SUN_TO_THU) + _sessions("2026-06-05", 110)
    assert next_session_dates(history, 2) == ["2026-06-08", "2026-06-09"]


# The closures of the New York exchanges as the NYSE published them, half days left out.
# 2022 and 2028 have no New Year's Day, as it falls on a Saturday.
NEW_YORK_CLOSURES = {
    2020: "01-01 01-20 02-17 04-10 05-25 07-03 09-07 11-26 12-25",
    2021: "01-01 01-18 02-15 04-02 05-31 07-05 09-06 11-25 12-24",
    2022: "01-17 02-21 04-15 05-30 06-20 07-04 09-05 11-24 12-26",
    2023: "01-02 01-16 02-20 04-07 05-29 06-19 07-04 09-04 11-23 12-25",
    2024: "01-01 01-15 02-19 03-29 05-27 06-19 07-04 09-02 11-28 12-25",
    2025: "01-01 01-20 02-17 04-18 05-26 06-19 07-04 09-01 11-27 12-25",
    2026: "01-01 01-19 02-16 04-03 05-25 06-19 07-03 09-07 11-26 12-25",
    2027: "01-01 01-18 02-15 03-26 05-31 06-18 07-05 09-06 11-25 12-24",
    2028: "01-17 02-21 04-14 05-29 06-19 07-04 09-04 11-23 12-25",
}


def _new_york_sessions(last, n):
    """The n session dates ending on `last`, without the published closures."""
    closed = [f"{year}-{day}" for year, days in NEW_YORK_CLOSURES.items() for day in days.split()]
    return np.busday_offset(last, np.arange(1 - n, 1), holidays=closed).astype(str).tolist()


@pytest.mark.parametrize("year", list(NEW_YORK_CLOSURES))
def test_new_york_closures_are_the_published_ones(year):
    from forecast_dates import next_session_dates
    weekdays = np.arange(f"{year}-01-01", f"{year + 1}-01-01", dtype="datetime64[D]")
    weekdays = weekdays[np.is_busday(weekdays)].astype(str).tolist()
    last_year = np.busday_offset(f"{year}-01-01", -1, roll="forward").astype(str)
    sessions = next_session_dates([last_year], len(weekdays), "SYNTH")
    closed = [day[5:] for day in weekdays if day not in sessions]
    assert " ".join(closed) == NEW_YORK_CLOSURES[year]


@pytest.mark.parametrize("ticker", ["SYNTH", "BRK-B", "^GSPC"])
@pytest.mark.parametrize("last, expected", [
    ("2025-11-26", ["2025-11-28", "2025-12-01"]),  # Thanksgiving; the half day after it is open
    ("2025-12-24", ["2025-12-26", "2025-12-29"]),  # Christmas
    ("2026-07-02", ["2026-07-06", "2026-07-07"]),  # Independence Day on a Saturday
    ("2027-12-30", ["2027-12-31", "2028-01-03"]),  # New Year's Day on a Saturday
])
def test_new_york_holidays_are_not_forecast(ticker, last, expected):
    from forecast_dates import next_session_dates
    assert next_session_dates(_new_york_sessions(last, 300), 2, ticker) == expected


@pytest.mark.parametrize("ticker", ["0700.HK", "SAP.DE", "DX-Y.NYB", "EURUSD=X", "GC=F"])
def test_tickers_of_other_markets_keep_new_york_holidays(ticker):
    """Even where the history has no prices on those days."""
    from forecast_dates import next_session_dates
    history = _new_york_sessions("2025-11-26", 300)
    assert next_session_dates(history, 2, ticker) == ["2025-11-27", "2025-11-28"]


def test_crypto_is_forecast_on_new_york_holidays():
    from forecast_dates import next_session_dates
    history = _sessions("2025-12-24", 300, DAILY)
    assert next_session_dates(history, 2, "BTC-USD") == ["2025-12-25", "2025-12-26"]


def test_prices_on_a_new_york_holiday_show_that_a_ticker_trades_elsewhere():
    """Such as ^FTSE, which has no dot. London closes on some of the days, but not on this one."""
    from forecast_dates import next_session_dates
    history = _new_york_sessions("2025-11-26", 300)
    history = sorted(history + ["2025-07-04"])
    assert next_session_dates(history, 2, "^FTSE") == ["2025-11-27", "2025-11-28"]


def test_prices_from_before_juneteenth_was_a_holiday_do_not_count_against_it():
    from forecast_dates import next_session_dates
    history = _new_york_sessions("2022-06-17", 600)
    assert "2021-06-18" in history
    assert next_session_dates(history, 2, "SYNTH") == ["2022-06-21", "2022-06-22"]


# ── run_predict (synthetic prices, fake model, no download) ──────────────────

def _predict(dates, ticker="SYNTH"):
    """Run run_predict on made-up prices, checking the model gets the last one."""
    import pipeline
    import torch

    prices = (100 + np.arange(len(dates), dtype=float)).reshape(-1, 1)
    scaler = pipeline.StandardScaler().fit(prices)
    windows = []

    class FakeModel:
        def __init__(self, *args):
            pass

        def to(self, device):
            return self

        def load_state_dict(self, weights):
            pass

        def eval(self):
            pass

        def __call__(self, x):
            return torch.from_numpy(np.zeros((len(x), 1), dtype=np.float32))

    def fake_forecast(model, scaler, window, days, device):
        windows.append(window)
        return [0.0] * days

    with patch.multiple(
        "pipeline",
        is_trained=lambda ticker: True,
        download_prices=lambda ticker: (prices, dates),
        load_model=lambda ticker: ({}, scaler, None),
        PredictionModel=FakeModel,
        forecast_from_window=fake_forecast,
    ):
        result = pipeline.run_predict(ticker)

    assert len(windows) == 1
    last_fed = scaler.inverse_transform(np.array([[windows[0][-1]]]))[0, 0]
    assert last_fed == pytest.approx(prices[-1, 0])
    return result


def test_predict_after_friday_close_skips_the_weekend():
    last, expected = STOCK_CASES["friday"]
    result = _predict(_sessions(last, 130))
    assert result["forecast_dates"] == expected
    assert len(result["forecast"]) == len(expected)


@pytest.mark.parametrize("weekmask", ["1111100", DAILY])
def test_first_forecast_date_follows_last_price_fed_to_model(weekmask):
    """The final price has no evaluation row, but the forecast starts from it."""
    dates = _sessions("2024-03-06", 130, weekmask)
    result = _predict(dates)
    assert dates[-1] == "2024-03-06"
    assert result["forecast_dates"][0] == "2024-03-07"
    assert result["dates"][-1] == dates[-2]  # evaluation period unchanged


def test_predict_keeps_daily_dates_for_weekend_trading():
    result = _predict(_sessions("2024-03-08", 130, DAILY))
    assert result["forecast_dates"] == [
        "2024-03-09", "2024-03-10", "2024-03-11", "2024-03-12", "2024-03-13",
        "2024-03-14", "2024-03-15"]


def test_predict_skips_new_york_holidays():
    result = _predict(_new_york_sessions("2025-12-23", 130))
    assert result["forecast_dates"] == [
        "2025-12-24", "2025-12-26", "2025-12-29", "2025-12-30", "2025-12-31",
        "2026-01-02", "2026-01-05"]


def test_predict_keeps_new_york_holidays_for_other_exchanges():
    result = _predict(_new_york_sessions("2025-12-23", 130), "SYNTH.L")
    assert result["forecast_dates"][:2] == ["2025-12-24", "2025-12-25"]


def test_predict_returns_last_known_close_between_actuals_and_forecast():
    """The price fed last is reported, so no session is missing from the response."""
    dates = _sessions("2024-03-08", 130)
    result = _predict(dates)
    assert result["last_known_date"] == "2024-03-08"
    assert result["last_known_close"] == 229.0  # _predict prices are 100, 101, ...
    assert type(result["last_known_close"]) is float  # plain JSON number
    shown = result["dates"] + [result["last_known_date"]] + result["forecast_dates"]
    assert shown == _sessions("2024-03-19", len(shown))
    assert result["actual"][-1] == 228.0  # evaluation still ends one row earlier
