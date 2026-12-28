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
    # 2025-01-01 is an exchange holiday; holidays are knowingly not skipped.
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


# ── run_predict (synthetic prices, fake model, no download) ──────────────────

def _predict(dates):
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
        result = pipeline.run_predict("SYNTH")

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
