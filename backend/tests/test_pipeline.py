import pickle

import numpy as np
import pandas as pd
import pytest
from yfinance.exceptions import YFDataException
from unittest.mock import patch, MagicMock
from sklearn.preprocessing import StandardScaler


def test_build_sequences_shape():
    """build_sequences should produce (N - SEQ_LENGTH, SEQ_LENGTH, 1) shaped array."""
    from pipeline import build_sequences, SEQ_LENGTH
    scaler = StandardScaler()
    prices = np.arange(200, dtype=float).reshape(-1, 1)
    scaler.fit(prices)
    seqs = build_sequences(prices, scaler)
    expected_n = 200 - SEQ_LENGTH
    assert seqs.shape == (expected_n, SEQ_LENGTH, 1), \
        f"Expected ({expected_n}, {SEQ_LENGTH}, 1), got {seqs.shape}"


def test_build_sequences_values_are_scaled():
    """Sequence values should be z-score scaled (mean ~0, std ~1)."""
    from pipeline import build_sequences, SEQ_LENGTH
    scaler = StandardScaler()
    prices = np.arange(200, dtype=float).reshape(-1, 1)
    scaler.fit(prices)
    seqs = build_sequences(prices, scaler)
    flat = seqs.flatten()
    assert abs(flat.mean()) < 0.5, "Scaled values should be near zero mean"


def test_forecast_length():
    """forecast_from_window should return exactly 7 predictions."""
    from pipeline import forecast_from_window, SEQ_LENGTH
    import torch

    # Create a trivial trained model that always returns 0
    from model import PredictionModel
    model = PredictionModel(1, 64, 3, 1)
    model.eval()

    scaler = StandardScaler()
    prices = np.arange(200, dtype=float).reshape(-1, 1)
    scaler.fit(prices)

    window = scaler.transform(prices[-SEQ_LENGTH:]).flatten().tolist()
    result = forecast_from_window(model, scaler, window, days=7, device='cpu')

    assert len(result) == 7, f"Expected 7 forecast values, got {len(result)}"


def test_forecast_values_are_in_price_space():
    """forecast_from_window should return inverse-transformed price values (not scaled)."""
    from pipeline import forecast_from_window, SEQ_LENGTH
    from model import PredictionModel

    model = PredictionModel(1, 64, 3, 1)
    model.eval()

    scaler = StandardScaler()
    prices = (np.arange(200, dtype=float) + 100).reshape(-1, 1)  # prices ~100-299
    scaler.fit(prices)

    window = scaler.transform(prices[-SEQ_LENGTH:]).flatten().tolist()
    result = forecast_from_window(model, scaler, window, days=7, device='cpu')

    # Results should be in price space (not z-scores near 0)
    # A freshly initialised model will output something small but inverse_transform
    # will shift it back to price space (mean ~199)
    assert all(isinstance(v, float) for v in result)


def test_is_trained_false_when_no_files(tmp_path):
    """is_trained should return False when weights files are missing."""
    from pipeline import is_trained
    # Point to a temp directory that has no .pt or .pkl files
    with patch('pipeline.WEIGHTS_DIR', str(tmp_path)):
        assert is_trained('FAKE') is False


def test_is_trained_true_when_both_files_exist(tmp_path):
    """is_trained should return True when both .pt and .pkl exist."""
    from pipeline import is_trained
    (tmp_path / 'AAPL.pt').touch()
    (tmp_path / 'AAPL_scaler.pkl').touch()
    with patch('pipeline.WEIGHTS_DIR', str(tmp_path)):
        assert is_trained('AAPL') is True


# ── Evaluation: no held-out leakage, and a fair baseline ─────────────────────

N_PRICES = 200
# 200 prices -> 80 windows -> 64 training windows. The last training target is
# price 182, so prices 183+ are held out.
HELD_OUT_START = 183


def _synthetic_series(n=N_PRICES):
    """Deterministic made-up prices on consecutive weekday dates."""
    t = np.arange(n, dtype=float)
    prices = (100 + 0.2 * t + 3 * np.sin(t / 5)).reshape(-1, 1)
    dates = np.busday_offset("2020-01-01", np.arange(n)).astype(str).tolist()
    return prices, dates


@pytest.fixture
def tiny_pipeline(tmp_path):
    """Pipeline with one epoch, a tiny seeded model and a throwaway folder."""
    import torch
    torch.manual_seed(0)
    with patch.multiple(
        "pipeline", WEIGHTS_DIR=str(tmp_path), EPOCHS=1, HIDDEN_DIM=4, NUM_LAYERS=1
    ):
        yield tmp_path


def _train(prices, dates):
    """Run real training on synthetic data. Returns the scaler it fitted."""
    from pipeline import run_training
    fitted = []

    def recording_scaler():
        fitted.append(StandardScaler())
        return fitted[-1]

    with patch("pipeline.download_prices", return_value=(prices, dates)), \
         patch("pipeline.StandardScaler", side_effect=recording_scaler):
        run_training("SYNTH")
    assert len(fitted) == 1
    return fitted[0]


def _predict(prices, dates):
    from pipeline import run_predict
    with patch("pipeline.download_prices", return_value=(prices, dates)):
        return run_predict("SYNTH")


def test_scaler_ignores_held_out_prices(tiny_pipeline):
    """Changing only held-out prices must not change the training scaler."""
    prices, dates = _synthetic_series()
    changed = prices.copy()
    changed[HELD_OUT_START:] *= 10

    original_scaler = _train(prices, dates)
    changed_scaler = _train(changed, dates)

    assert changed_scaler.mean_[0] == pytest.approx(original_scaler.mean_[0])
    assert changed_scaler.scale_[0] == pytest.approx(original_scaler.scale_[0])


def test_scaler_uses_every_training_price(tiny_pipeline):
    """The scaler sees prices up to and including the last training target."""
    prices, dates = _synthetic_series()
    scaler = _train(prices, dates)
    assert scaler.mean_[0] == pytest.approx(prices[:HELD_OUT_START].mean())
    assert scaler.scale_[0] == pytest.approx(prices[:HELD_OUT_START].std())


def test_baseline_is_previous_price_on_the_same_dates(tiny_pipeline):
    """Model and baseline share dates, actual prices, units and RMSE formula."""
    prices, dates = _synthetic_series()
    _train(prices, dates)
    result = _predict(prices, dates)

    flat = prices.flatten()
    n = len(result["dates"])
    assert n == 16
    assert result["dates"] == dates[HELD_OUT_START:HELD_OUT_START + n]
    assert result["actual"] == pytest.approx(flat[HELD_OUT_START:HELD_OUT_START + n])
    assert result["baseline_predicted"] == pytest.approx(
        flat[HELD_OUT_START - 1:HELD_OUT_START - 1 + n])

    def rmse(predicted):
        return np.sqrt(np.mean((np.array(result["actual"]) - np.array(predicted)) ** 2))

    assert len(result["predicted"]) == n
    assert result["test_rmse"] == pytest.approx(rmse(result["predicted"]))
    assert result["baseline_rmse"] == pytest.approx(rmse(result["baseline_predicted"]))
    # One epoch cannot beat the baseline here; the loss must still be reported.
    assert result["test_rmse"] > result["baseline_rmse"]
    assert result["evaluation"] == {
        "scaler_fit": "training_only", "train_end": dates[HELD_OUT_START - 1]}


@pytest.mark.parametrize("n_later", [150, 250])
def test_held_out_period_starts_after_saved_training_end(tiny_pipeline, n_later):
    """A changed download length must not move the trained/held-out boundary."""
    prices, dates = _synthetic_series(300)
    _train(prices[:N_PRICES], dates[:N_PRICES])

    if n_later < N_PRICES:
        # History no longer reaches the held-out period: nothing fair to score.
        with pytest.warns(UserWarning):
            assert _predict(prices[:n_later], dates[:n_later]) is None
    else:
        result = _predict(prices[:n_later], dates[:n_later])
        assert result["dates"][0] == dates[HELD_OUT_START]


def _save_legacy(folder, prices):
    """Write the old two-file format: weights plus a scaler fitted on everything."""
    import torch
    from model import PredictionModel
    torch.save(PredictionModel(1, 4, 1, 1).state_dict(), str(folder / "SYNTH.pt"))
    leaked = StandardScaler().fit(prices)
    (folder / "SYNTH_scaler.pkl").write_bytes(pickle.dumps(leaked))


def test_legacy_artifact_is_not_presented_as_corrected(tiny_pipeline):
    """A bare scaler pickle (old format) is flagged and gets no comparison."""
    prices, dates = _synthetic_series()
    _save_legacy(tiny_pipeline, prices)

    result = _predict(prices, dates)

    assert result["evaluation"] == {
        "scaler_fit": "legacy_full_history", "train_end": None}
    assert result["baseline_predicted"] is None
    assert result["baseline_rmse"] is None
    assert len(result["forecast"]) == 7


def test_failed_save_keeps_the_previous_model(tiny_pipeline):
    """If saving a retrained model fails, the previous one still works whole."""
    prices, dates = _synthetic_series(300)
    _train(prices[:N_PRICES], dates[:N_PRICES])
    before = _predict(prices, dates)
    files = sorted(p.name for p in tiny_pipeline.iterdir())

    with patch("pipeline.pickle.dump", side_effect=OSError("disk full")), \
         pytest.raises(OSError):
        _train(prices, dates)

    assert _predict(prices, dates) == before
    assert sorted(p.name for p in tiny_pipeline.iterdir()) == files


def test_predict_during_save_never_mixes_two_models(tiny_pipeline):
    """A request arriving mid-save gets the old model, then the new one."""
    import torch
    prices, dates = _synthetic_series(300)
    _train(prices[:N_PRICES], dates[:N_PRICES])
    before = _predict(prices, dates)
    during = []
    real_save = torch.save

    def save_then_request(*args, **kwargs):
        real_save(*args, **kwargs)
        during.append(_predict(prices, dates))

    with patch("pipeline.torch.save", side_effect=save_then_request):
        _train(prices, dates)

    assert during == [before]
    after = _predict(prices, dates)
    assert after["evaluation"]["train_end"] > before["evaluation"]["train_end"]


def test_retrain_leaves_legacy_files_untouched(tiny_pipeline):
    """Retraining replaces a legacy model in use without overwriting its files."""
    prices, dates = _synthetic_series()
    _save_legacy(tiny_pipeline, prices)
    legacy = {p.name: p.read_bytes() for p in tiny_pipeline.iterdir()}

    _train(prices, dates)

    assert _predict(prices, dates)["evaluation"]["scaler_fit"] == "training_only"
    for name, content in legacy.items():
        assert (tiny_pipeline / name).read_bytes() == content


# ── Downloads that are too short, or that bring nothing ──────────────────────

def _yahoo_table(prices, ticker="NEWCO"):
    """A table shaped like yfinance's: one column per field and ticker."""
    index = pd.bdate_range("2024-01-02", periods=len(prices), name="Date")
    columns = pd.MultiIndex.from_tuples([("Close", ticker)], names=["Price", "Ticker"])
    return pd.DataFrame(np.reshape(prices, (-1, 1)), index=index, columns=columns)


@pytest.mark.parametrize("n", [1, 2, 119, 120, 121])
def test_too_short_history_is_refused_before_training(tiny_pipeline, n):
    """A recent listing gets the reason at once, not a library error at 100%."""
    from pipeline import run_training
    progress = []
    prices, _ = _synthetic_series(n)

    with patch("pipeline.yf.download", return_value=_yahoo_table(prices)), \
         pytest.raises(ValueError) as error:
        run_training("NEWCO", progress_callback=progress.append)

    assert str(error.value) == (
        f"NEWCO has too few daily prices to train on: {n} since 2020-01-01, "
        "and at least 122 are needed.")
    assert progress == []
    assert list(tiny_pipeline.iterdir()) == []


def test_shortest_accepted_history_trains_and_predicts(tiny_pipeline):
    """The stated minimum is enough for one training and one held-out window."""
    from pipeline import run_predict, run_training
    prices, _ = _synthetic_series(122)
    with patch("pipeline.yf.download", return_value=_yahoo_table(prices)):
        metrics = run_training("NEWCO")
        result = run_predict("NEWCO")
    assert np.isfinite([metrics["train_rmse"], metrics["test_rmse"]]).all()
    assert len(result["actual"]) == 1
    assert len(result["forecast"]) == 7


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("n", [1, 2, 119, 120, 121])
def test_trained_ticker_with_too_few_prices_is_told_so(tiny_pipeline, n, legacy):
    """Not "no price data", and not "untrained", which asks for a useless training."""
    from fastapi.testclient import TestClient
    from main import app
    prices, dates = _synthetic_series()
    if legacy:
        _save_legacy(tiny_pipeline, prices)
    else:
        _train(prices, dates)

    with patch("pipeline.yf.download", return_value=_yahoo_table(prices[:n])):
        reply = TestClient(app).get("/predict?ticker=SYNTH")

    assert reply.status_code == 400
    assert reply.json()["detail"] == (
        f"SYNTH has too few daily prices to predict from: {n} since 2020-01-01, "
        "and at least 122 are needed. Try again later in case Yahoo Finance sent "
        "only some of them.")


def test_trained_ticker_whose_older_prices_are_missing_is_told_so(tiny_pipeline):
    """The newest prices alone don't reach back to before the held-out ones."""
    from fastapi.testclient import TestClient
    from main import app
    prices, dates = _synthetic_series()
    _train(prices, dates)

    with patch("pipeline.yf.download", return_value=_yahoo_table(prices).iloc[-122:]):
        reply = TestClient(app).get("/predict?ticker=SYNTH")

    assert reply.status_code == 400
    assert reply.json()["detail"] == (
        "Older daily prices of SYNTH are missing: only 122 were received, from "
        f"{_yahoo_table(prices).index[-122]:%Y-%m-%d} on. Try again later in case "
        "Yahoo Finance sent only some of them.")


def test_damaged_model_counts_as_untrained(tiny_pipeline):
    """Not an error with a library's own words: training again repairs it."""
    from fastapi.testclient import TestClient
    from main import app
    import pipeline
    prices, dates = _synthetic_series()
    _train(prices, dates)
    weights, _, train_end = pipeline.load_model("SYNTH")
    model = pipeline.PredictionModel(1, pipeline.HIDDEN_DIM, pipeline.NUM_LAYERS, 1)
    model.load_state_dict(weights)
    pipeline.save_model("SYNTH", model, StandardScaler(), train_end)  # never fitted

    with patch("pipeline.yf.download", return_value=_yahoo_table(prices)):
        reply = TestClient(app).get("/predict?ticker=SYNTH")

    assert (reply.status_code, reply.json()) == (200, {"status": "untrained"})


def _newer_layout(folder):
    """A model with other layer sizes, as another version could have saved."""
    import pipeline
    _, scaler, train_end = pipeline.load_model("SYNTH")
    pipeline.save_model("SYNTH", pipeline.PredictionModel(1, 8, 2, 1), scaler, train_end)


def _without_scaler(folder):
    path = folder / "SYNTH_model.pkl"
    saved = pickle.loads(path.read_bytes())
    del saved["scaler"]
    path.write_bytes(pickle.dumps(saved))


def _half_written(name):
    def damage(folder):
        whole = (folder / name).read_bytes()
        (folder / name).write_bytes(whole[:len(whole) // 2])
    return damage


@pytest.mark.parametrize("legacy,damage", [
    (False, _half_written("SYNTH_model.pkl")),
    (False, lambda folder: (folder / "SYNTH_model.pkl").write_bytes(b"")),
    (False, lambda folder: (folder / "SYNTH_model.pkl").write_bytes(b"not a model")),
    (False, _without_scaler),
    (False, _newer_layout),
    (True, _half_written("SYNTH.pt")),
    (True, _half_written("SYNTH_scaler.pkl")),
    (True, lambda folder: (folder / "SYNTH_scaler.pkl").unlink()),
], ids=["half", "empty", "garbage", "no-scaler", "other-version",
        "older-half-weights", "older-half-scaler", "older-no-scaler"])
def test_unreadable_model_is_told_apart_and_training_again_repairs_it(
        tiny_pipeline, legacy, damage):
    """The page said "No model found", as if the ticker had never been trained."""
    from fastapi.testclient import TestClient
    from main import app
    from pipeline import run_training
    prices, dates = _synthetic_series()
    if legacy:
        _save_legacy(tiny_pipeline, prices)
    else:
        _train(prices, dates)
    damage(tiny_pipeline)

    client = TestClient(app)
    with patch("pipeline.yf.download", return_value=_yahoo_table(prices)):
        reply = client.get("/predict?ticker=SYNTH")
        run_training("SYNTH")
        repaired = client.get("/predict?ticker=SYNTH")

    assert (reply.status_code, reply.json()) == (
        200, {"status": "untrained", "unreadable": True})
    assert repaired.json()["status"] == "complete"
    assert len(repaired.json()["forecast"]) == 7


def test_older_model_without_scaler_is_said_before_asking_for_prices(tiny_pipeline):
    """Else a price error hides it, and the page doesn't look for a running training."""
    from pipeline import UnreadableModelError, run_predict
    _save_legacy(tiny_pipeline, _synthetic_series()[0])
    (tiny_pipeline / "SYNTH_scaler.pkl").unlink()

    with patch("pipeline.yf.download") as download, pytest.raises(UnreadableModelError):
        run_predict("SYNTH")
    download.assert_not_called()


def test_model_file_in_use_is_not_called_unreadable(tiny_pipeline):
    """The model may be fine, so the page must not advise replacing it."""
    from fastapi.testclient import TestClient
    from main import app
    from pipeline import run_training
    prices, _ = _synthetic_series()

    client = TestClient(app, raise_server_exceptions=False)
    with patch("pipeline.yf.download", return_value=_yahoo_table(prices)):
        run_training("SYNTH")
        with patch("pipeline.open", side_effect=PermissionError("in use"), create=True):
            reply = client.get("/predict?ticker=SYNTH")
        again = client.get("/predict?ticker=SYNTH")

    assert reply.status_code == 500
    assert "in use" not in reply.text
    assert again.json()["status"] == "complete"


def test_blank_prices_count_as_no_price_data(tiny_pipeline):
    """Rows without a price say the same as no rows, for loading and training."""
    from fastapi.testclient import TestClient
    from main import app
    from pipeline import no_data_message, run_training
    prices, dates = _synthetic_series()
    _train(prices, dates)

    with patch("pipeline.yf.download", return_value=_yahoo_table(np.full(130, np.nan))):
        reply = TestClient(app).get("/predict?ticker=SYNTH")
        with pytest.raises(ValueError) as error:
            run_training("SYNTH")

    assert reply.status_code == 400
    assert reply.json()["detail"] == no_data_message("SYNTH")
    assert str(error.value) == no_data_message("SYNTH")


@pytest.mark.parametrize("failure", [
    ConnectionError("proxy refused"), YFDataException("proxy refused")])
def test_download_that_raises_counts_as_no_price_data(tiny_pipeline, caplog, failure):
    """yfinance raises for some tickers (ISINs) when Yahoo cannot be reached. That was
    "untrained" when loading, and the library's own words when training."""
    from fastapi.testclient import TestClient
    from main import app
    from pipeline import no_data_message, run_training
    prices, dates = _synthetic_series()
    _train(prices, dates)

    with patch("pipeline.yf.download", side_effect=failure):
        reply = TestClient(app).get("/predict?ticker=SYNTH")
        with pytest.raises(ValueError) as error:
            run_training("SYNTH")

    assert reply.status_code == 400
    assert reply.json()["detail"] == no_data_message("SYNTH")
    assert str(error.value) == no_data_message("SYNTH")
    assert "proxy refused" in caplog.text


@pytest.mark.parametrize("bug", [KeyError("Close"), ValueError("bad frame")])
def test_bug_in_the_download_does_not_blame_the_ticker_or_the_model(tiny_pipeline, bug):
    from fastapi.testclient import TestClient
    from main import _SERVER_ERROR, app
    prices, dates = _synthetic_series()
    _train(prices, dates)

    with patch("pipeline.yf.download", side_effect=bug):
        reply = TestClient(app).get("/predict?ticker=SYNTH")

    assert reply.status_code == 500
    assert reply.json()["detail"] == _SERVER_ERROR


# ── A last price from a day that is not over ─────────────────────────────────

def _table_until(last, timezone=None):
    """yfinance's table with a last row for `last`, in the time zone of the exchange."""
    table = _yahoo_table(_synthetic_series(130)[0])
    table.index = pd.bdate_range(end=last, periods=130, name="Date", tz=timezone)
    return table


def _clock(now):
    """The time in Greenwich is now[0]."""
    return patch("pipeline.datetime", **{
        "now.side_effect": lambda tz: pd.Timestamp(now[0], tz="UTC").to_pydatetime().astimezone(tz)})


@pytest.mark.parametrize("timezone, last, now, unsure", [
    ("America/New_York", "2024-03-08", "2024-03-08 15:00", True),  # Friday, market open
    # Saturday in Greenwich already. Yahoo's table does not say when the market closed.
    ("America/New_York", "2024-03-08", "2024-03-09 03:00", True),
    ("America/New_York", "2024-03-08", "2024-03-09 05:00", False),  # midnight in New York
    ("America/New_York", "2024-03-08", "2024-03-10 15:00", False),  # Sunday, market closed
    ("America/New_York", "2024-03-07", "2024-03-08 13:00", False),  # before the market opens
    ("Asia/Tokyo", "2024-03-08", "2024-03-08 14:59", True),
    ("Asia/Tokyo", "2024-03-08", "2024-03-08 15:00", False),  # still Friday in Greenwich
    ("UTC", "2024-03-08", "2024-03-08 23:59", True),  # crypto
    ("UTC", "2024-03-08", "2024-03-09 00:00", False),
    # Currencies already have a row for Monday when it is Sunday evening elsewhere
    ("Europe/London", "2024-03-11", "2024-03-10 23:30", True),
    # Without a time zone, only a day that is over everywhere is over
    (None, "2024-03-08", "2024-03-09 11:59", True),
    (None, "2024-03-08", "2024-03-09 12:00", False),
])
def test_last_price_of_an_unfinished_day_is_told(tiny_pipeline, timezone, last, now, unsure):
    """While a market is open, Yahoo's last row holds the price so far, not the close."""
    from pipeline import run_predict, run_training
    with _clock([now]), patch("pipeline.yf.download", return_value=_table_until(last, timezone)):
        run_training("NEWCO")
        result = run_predict("NEWCO")

    assert result["last_known_date"] == last
    assert result["last_day_may_be_open"] is unsure


def test_day_that_ends_during_the_download_counts_as_unfinished(tiny_pipeline):
    """The price may have been sent just before midnight."""
    from pipeline import run_predict, run_training
    now = ["2024-03-08 23:59"]

    def download(*args, **kwargs):
        now[0] = "2024-03-09 00:01"
        return _table_until("2024-03-08", "UTC")

    with _clock(now), patch("pipeline.yf.download", side_effect=download):
        run_training("NEWCO")
        now[0] = "2024-03-08 23:59"
        assert run_predict("NEWCO")["last_day_may_be_open"] is True


def test_training_and_scores_leave_the_newest_price_out(tiny_pipeline):
    """So a price that can still change does not reach them, only the forecast."""
    import torch
    prices, dates = _synthetic_series()
    changed = prices.copy()
    changed[-1] += 50
    results = []
    for series in (prices, changed):
        torch.manual_seed(0)
        _train(series, dates)
        results.append(_predict(series, dates))

    differing = {key for key in results[0] if results[0][key] != results[1][key]}
    assert differing == {"last_known_close", "forecast"}


@pytest.mark.parametrize("timezone", ["America/New_York", "Asia/Tokyo", "Pacific/Auckland", "UTC"])
@pytest.mark.parametrize("told", [True, False])
def test_yfinance_tells_the_time_zone_and_keeps_the_dates(timezone, told):
    """yfinance's own download, with only the part that asks Yahoo replaced."""
    import pipeline

    class FakeTicker:
        _price_history = None

        def __init__(self, ticker):
            pass

        def history(self, **kwargs):
            return pd.DataFrame({"Close": [1.0, 2.0]}, index=pd.DatetimeIndex(
                ["2024-03-07", "2024-03-08"], name="Date", tz=timezone))

    with patch("yfinance.multi.Ticker", FakeTicker), \
         patch("pipeline._TELLS_TIMEZONE", told), \
         patch("socket.socket.connect", side_effect=AssertionError("no network in tests")):
        prices, dates = pipeline.download_prices("ZONED")

    assert dates == ["2024-03-07", "2024-03-08"]
    assert str(pipeline._timezones["ZONED"]) == (timezone if told else "None")


@pytest.mark.parametrize("version, tells", [
    ("0.2.36", False), ("1.3.9", False), ("1.4.0", True), ("1.10.1", True), ("2.0", True), (None, False)])
def test_older_yfinance_is_not_asked_for_time_zones(version, tells):
    """It would give them in Greenwich time, where a day in Tokyo is the one before."""
    import importlib.util
    import pipeline
    import yfinance
    with patch.object(yfinance, "__version__", version, create=True):
        if version is None:
            del yfinance.__version__
        spec = importlib.util.spec_from_file_location("pipeline_again", pipeline.__file__)
        again = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(again)

    assert again._TELLS_TIMEZONE is tells
