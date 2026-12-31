"""Training, inference, and forecasting pipeline for the LSTM stock model."""

import io
import logging
import os
import pickle
import re
import tempfile
import threading
from bisect import bisect_right
from datetime import datetime, timedelta, timezone, tzinfo

import numpy as np
import torch
import torch.nn as nn
import torch.optim as optim
import yfinance as yf
from sklearn.preprocessing import StandardScaler
from yfinance.exceptions import YFException

try:
    from sklearn.metrics import root_mean_squared_error
except ImportError:
    from sklearn.metrics import mean_squared_error as _mse
    def root_mean_squared_error(y_true, y_pred):
        return _mse(y_true, y_pred, squared=False)

from forecast_dates import next_session_dates
from model import PredictionModel

logger = logging.getLogger(__name__)

# ── Constants ────────────────────────────────────────────────────────────────
SEQ_LENGTH = 120
# Leaves two windows: one to train on and one held out
MIN_TRAINING_PRICES = SEQ_LENGTH + 2
EPOCHS = 1000
LR = 0.001
HIDDEN_DIM = 64
NUM_LAYERS = 3
DATA_START = "2020-01-01"
WEIGHTS_DIR = os.path.join(os.path.dirname(__file__), "weights")

device = torch.device("cuda" if torch.cuda.is_available() else "cpu")


# ── File helpers ─────────────────────────────────────────────────────────────

# Windows refuses to replace a file while it is being read
_model_file_lock = threading.Lock()


def model_path(ticker: str) -> str:
    """Single file holding weights, scaler and training end date together."""
    return os.path.join(WEIGHTS_DIR, f"{ticker}_model.pkl")


# Models saved by older versions: two files, read but never written.
def weights_path(ticker: str) -> str:
    return os.path.join(WEIGHTS_DIR, f"{ticker}.pt")


def scaler_path(ticker: str) -> str:
    return os.path.join(WEIGHTS_DIR, f"{ticker}_scaler.pkl")


def is_trained(ticker: str) -> bool:
    """Return True iff a saved model exists, even one that can't be read.

    Older-format weights count without their scaler: they were trained too.
    """
    return os.path.exists(model_path(ticker)) or os.path.exists(weights_path(ticker))


def save_model(ticker: str, model: nn.Module, scaler: StandardScaler, train_end: str) -> None:
    """Save everything prediction needs as one file, swapped in atomically.

    A request during the save, or a failed save, sees the previous model whole.
    """
    weights = io.BytesIO()
    torch.save(model.state_dict(), weights)
    fd, tmp_path = tempfile.mkstemp(dir=WEIGHTS_DIR, suffix=".tmp.pkl")
    try:
        with os.fdopen(fd, "wb") as f:
            pickle.dump({
                "weights": weights.getvalue(),
                "scaler": scaler,
                "train_end": train_end,
            }, f)
        with _model_file_lock:
            os.replace(tmp_path, model_path(ticker))
    except BaseException:
        os.unlink(tmp_path)
        raise


class UnreadableModelError(Exception):
    """A saved model exists but can't be loaded. Training again replaces it."""


def load_model(ticker: str) -> tuple[dict, StandardScaler, str | None]:
    """Return (state_dict, scaler, train_end) from one saved model.

    train_end is None for older two-file models, whose scaler was fitted on the
    full price history.
    """
    if os.path.exists(model_path(ticker)):
        with _model_file_lock, open(model_path(ticker), "rb") as f:
            saved = pickle.load(f)
        weights = torch.load(io.BytesIO(saved["weights"]), map_location=device)
        return weights, saved["scaler"], saved["train_end"]

    with open(scaler_path(ticker), "rb") as f:
        scaler = pickle.load(f)
    return torch.load(weights_path(ticker), map_location=device), scaler, None


# ── Data ─────────────────────────────────────────────────────────────────────

class PriceDataError(ValueError):
    """No or too few prices. Its message is written for the person using the page."""


def no_data_message(ticker: str) -> str:
    """yfinance does not say whether the ticker is unknown or Yahoo unreachable."""
    return (f"No price data received for {ticker}. Check the spelling, or try "
            "again later in case Yahoo Finance could not be reached.")


# From 1.4 on, yfinance can give days in the time zone of the exchange. Before, it changed
# them to Greenwich time, which moves the days of exchanges in Asia.
_TELLS_TIMEZONE = tuple(
    int(n) for n in re.findall(r"\d+", getattr(yf, "__version__", "0"))[:2]) >= (1, 4)
# Time zone of each ticker's exchange, as told by its latest download
_timezones: dict[str, tzinfo | None] = {}
# Where every day ends last, for a ticker without one
_LAST_TIMEZONE = timezone(timedelta(hours=-12))


def may_be_open(ticker: str, date: str, asked: datetime) -> bool:
    """Whether `date` was not over yet at the ticker's exchange when prices were `asked` for.

    Yahoo's last row can then be the price so far. The table does not say when a market
    closes, so this stays True between the close and midnight.
    """
    return date >= asked.astimezone(_timezones.get(ticker) or _LAST_TIMEZONE).strftime("%Y-%m-%d")


def download_prices(ticker: str) -> tuple[np.ndarray, list[str]]:
    """Download close prices from yfinance. Returns (prices_array, date_strings).

    Raises ValueError if ticker returns no data.
    """
    try:
        df = yf.download(
            ticker, DATA_START, auto_adjust=True, progress=False,
            ignore_tz=not _TELLS_TIMEZONE)
    except (OSError, YFException) as exc:
        # Mostly yfinance returns an empty table when Yahoo cannot be reached, but it looks
        # up ISINs first and lets that fail. Network errors are OSErrors.
        logger.exception("Downloading %s failed", ticker)
        raise PriceDataError(no_data_message(ticker)) from exc
    except ValueError as exc:
        # The text of a ValueError is shown on the page, and this one isn't ours
        raise RuntimeError(f"downloading {ticker} failed") from exc
    if df.empty:
        raise PriceDataError(no_data_message(ticker))
    close = df["Close"]
    if close.ndim == 2:  # multi-level columns in yfinance >= 0.2
        close = close.iloc[:, 0]
    close = close.dropna()
    if close.empty:
        raise PriceDataError(no_data_message(ticker))
    _timezones[ticker] = close.index.tz
    dates = close.index.strftime("%Y-%m-%d").tolist()
    prices = close.values.reshape(-1, 1).astype(float)
    return prices, dates


def build_sequences(prices: np.ndarray, scaler: StandardScaler) -> np.ndarray:
    """Build overlapping SEQ_LENGTH windows from scaled prices.

    Returns array of shape (N - SEQ_LENGTH, SEQ_LENGTH, 1).
    """
    scaled = scaler.transform(prices)
    seqs = np.lib.stride_tricks.sliding_window_view(
        scaled.squeeze(), SEQ_LENGTH
    )  # shape (N - SEQ_LENGTH + 1, SEQ_LENGTH)
    # Exclude the last window (no label) then reshape to (N, SEQ_LENGTH, 1)
    seqs = seqs[:-1, :, np.newaxis]  # (N - SEQ_LENGTH, SEQ_LENGTH, 1)
    return seqs.astype(np.float32)


def held_out_start(train_size: int) -> int:
    """Index of the first held-out price, given the number of training windows.

    Window i covers prices[i : i + SEQ_LENGTH] and its last price is the target,
    so everything before this index is an input or target seen in training.
    """
    return train_size + SEQ_LENGTH - 1


# ── Forecast ─────────────────────────────────────────────────────────────────

def forecast_from_window(
    model: PredictionModel,
    scaler: StandardScaler,
    window: list[float],
    days: int = 7,
    device: str | torch.device = "cpu",
) -> list[float]:
    """Autoregressive rollout. window must be SEQ_LENGTH scaled values.

    Returns list of `days` inverse-transformed price predictions.
    """
    model.eval()
    rolling = list(window[-SEQ_LENGTH:])
    preds_scaled = []

    with torch.no_grad():
        for _ in range(days):
            x = torch.tensor(rolling[-(SEQ_LENGTH - 1):], dtype=torch.float32)
            x = x.view(1, SEQ_LENGTH - 1, 1).to(device)
            pred = model(x).item()
            rolling.append(pred)
            preds_scaled.append(pred)

    forecast = scaler.inverse_transform(
        np.array(preds_scaled).reshape(-1, 1)
    ).flatten().tolist()
    return forecast


# ── Training ─────────────────────────────────────────────────────────────────

def run_training(ticker: str, progress_callback=None) -> dict:
    """Full training pipeline. Returns metrics dict.

    progress_callback(pct: int) is called after each epoch with 0-100.
    Raises ValueError if ticker data cannot be downloaded or is too short.
    """
    os.makedirs(WEIGHTS_DIR, exist_ok=True)

    prices, dates = download_prices(ticker)
    if len(prices) < MIN_TRAINING_PRICES:
        raise PriceDataError(
            f"{ticker} has too few daily prices to train on: {len(prices)} since "
            f"{DATA_START}, and at least {MIN_TRAINING_PRICES} are needed.")
    # Split first: the scaler may only see prices used for training.
    train_size = int(0.8 * (len(prices) - SEQ_LENGTH))
    train_end = held_out_start(train_size)
    scaler = StandardScaler()
    scaler.fit(prices[:train_end])

    seqs = build_sequences(prices, scaler)  # (N, SEQ_LENGTH, 1)

    X_train = torch.from_numpy(seqs[:train_size, :-1, :]).to(device)
    Y_train = torch.from_numpy(seqs[:train_size, -1, :]).to(device)
    X_test = torch.from_numpy(seqs[train_size:, :-1, :]).to(device)
    Y_test = seqs[train_size:, -1, :]

    model = PredictionModel(1, HIDDEN_DIM, NUM_LAYERS, 1).to(device)
    criterion = nn.MSELoss()
    optimizer = optim.Adam(model.parameters(), lr=LR)

    for epoch in range(EPOCHS):
        model.train()
        optimizer.zero_grad()
        pred = model(X_train)
        loss = criterion(pred, Y_train)
        loss.backward()
        optimizer.step()
        if progress_callback:
            progress_callback(int((epoch + 1) / EPOCHS * 100))

    # Compute RMSE
    model.eval()
    with torch.no_grad():
        y_train_pred = model(X_train).cpu().numpy()
        y_test_pred = model(X_test).cpu().numpy()

    y_train_actual = scaler.inverse_transform(seqs[:train_size, -1, :])
    y_train_pred_actual = scaler.inverse_transform(y_train_pred)
    y_test_actual = scaler.inverse_transform(Y_test)
    y_test_pred_actual = scaler.inverse_transform(y_test_pred)

    train_rmse = float(root_mean_squared_error(y_train_actual, y_train_pred_actual))
    test_rmse = float(root_mean_squared_error(y_test_actual, y_test_pred_actual))

    save_model(ticker, model, scaler, dates[train_end - 1])

    return {"train_rmse": train_rmse, "test_rmse": test_rmse}


# ── Inference ─────────────────────────────────────────────────────────────────

def run_predict(ticker: str) -> dict | None:
    """Load cached weights and run inference + 7-session forecast.

    Returns None if there is no model, or it can't be used (treat as untrained).
    Raises UnreadableModelError if there is one but it can't be loaded.
    Raises PriceDataError if ticker data cannot be downloaded (invalid ticker)
    or is too short.
    """
    if not is_trained(ticker):
        return None

    if (os.path.exists(weights_path(ticker)) and not os.path.exists(scaler_path(ticker))
            and not os.path.exists(model_path(ticker))):
        raise UnreadableModelError(f"the older model of {ticker} has no scaler file")

    asked = datetime.now(timezone.utc)
    # Outside the try: a failure here says nothing about the saved model
    prices, dates = download_prices(ticker)

    try:
        if len(prices) < MIN_TRAINING_PRICES:
            raise PriceDataError(
                f"{ticker} has too few daily prices to predict from: {len(prices)} "
                f"since {DATA_START}, and at least {MIN_TRAINING_PRICES} are needed. "
                "Try again later in case Yahoo Finance sent only some of them.")

        try:
            weights, scaler, saved_train_end = load_model(ticker)
            model = PredictionModel(1, HIDDEN_DIM, NUM_LAYERS, 1).to(device)
            model.load_state_dict(weights)
        except PermissionError:
            raise  # perhaps only in use, so it says nothing about the saved model
        except Exception as exc:
            raise UnreadableModelError(f"the saved model of {ticker} can't be loaded") from exc
        legacy = saved_train_end is None
        model.eval()

        seqs = build_sequences(prices, scaler)
        if legacy:
            train_size = int(0.8 * len(seqs))
        else:
            # Keep the boundary used in training, even if the history has grown
            train_size = bisect_right(dates, saved_train_end) - (SEQ_LENGTH - 1)
            if train_size < 1:
                raise PriceDataError(
                    f"Older daily prices of {ticker} are missing: only {len(prices)} were "
                    f"received, from {dates[0]} on. Try again later in case Yahoo Finance "
                    "sent only some of them.")
            if train_size >= len(seqs):
                raise RuntimeError("no held-out prices after the training period")

        # Test set inference
        X_test = torch.from_numpy(seqs[train_size:, :-1, :]).to(device)

        with torch.no_grad():
            y_pred = model(X_test).cpu().numpy()

        # Model and baseline are scored on the same dates against the same
        # original prices. The baseline predicts each price as the one before it.
        test_start_idx = held_out_start(train_size)
        test_end_idx = test_start_idx + len(y_pred)
        y_test_actual = prices[test_start_idx:test_end_idx].flatten().tolist()
        baseline = prices[test_start_idx - 1:test_end_idx - 1].flatten().tolist()
        y_pred_actual = scaler.inverse_transform(y_pred).flatten().tolist()
        error = [abs(a - p) for a, p in zip(y_test_actual, y_pred_actual)]

        # Train RMSE
        X_train = torch.from_numpy(seqs[:train_size, :-1, :]).to(device)
        Y_train = seqs[:train_size, -1, :]
        with torch.no_grad():
            y_train_pred = model(X_train).cpu().numpy()
        train_rmse = float(root_mean_squared_error(
            scaler.inverse_transform(Y_train),
            scaler.inverse_transform(y_train_pred)
        ))
        test_rmse = float(root_mean_squared_error(
            np.array(y_test_actual).reshape(-1, 1),
            np.array(y_pred_actual).reshape(-1, 1)
        ))
        baseline_rmse = float(root_mean_squared_error(
            np.array(y_test_actual).reshape(-1, 1),
            np.array(baseline).reshape(-1, 1)
        ))

        test_dates = dates[test_start_idx:test_end_idx]

        # 7-session forecast
        window = scaler.transform(prices[-SEQ_LENGTH:]).flatten().tolist()
        forecast = forecast_from_window(model, scaler, window, days=7, device=device)

        # Continue from the last price in the window; test_dates ends one row earlier
        forecast_dates = next_session_dates(dates, len(forecast), ticker)

        return {
            "ticker": ticker,
            "status": "complete",
            "dates": test_dates,
            "actual": y_test_actual,
            "predicted": y_pred_actual,
            "error": error,
            "train_rmse": train_rmse,
            "test_rmse": test_rmse,
            # A legacy scaler saw held-out prices, so no fair comparison exists
            "baseline_predicted": None if legacy else baseline,
            "baseline_rmse": None if legacy else baseline_rmse,
            "evaluation": {
                "scaler_fit": "legacy_full_history" if legacy else "training_only",
                "train_end": saved_train_end,
            },
            # Fed to the model but not evaluated, so it is absent from "actual"
            "last_known_date": dates[-1],
            "last_known_close": float(prices[-1, 0]),
            "last_day_may_be_open": may_be_open(ticker, dates[-1], asked),
            "forecast_dates": forecast_dates,
            "forecast": forecast,
        }

    except (PriceDataError, UnreadableModelError, PermissionError):
        # No or too few prices, or a damaged or busy model — let caller tell the person
        raise
    except Exception as exc:
        # The model loaded but can't be used → treat as untrained
        import warnings
        warnings.warn(f"run_predict({ticker}): treating as untrained due to error: {exc}")
        return None
