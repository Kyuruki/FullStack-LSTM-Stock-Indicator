"""FastAPI backend for the StockSignal LSTM dashboard."""

import logging
import os
import re
import threading
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from pipeline import (
    PriceDataError, UnreadableModelError, is_trained, run_predict, run_training)

logger = logging.getLogger(__name__)

app = FastAPI(title="StockSignal LSTM API")

# Shown on the page instead of the exception, which can hold paths and library messages
_SERVER_ERROR = ("Something unexpected went wrong on the server. Try again, or look "
                 "for the reason in the backend's log.")


# Must stay above the CORS middleware, which then wraps it. FastAPI's own reply to a
# crash gets no CORS header, so the page could not read it and blamed the connection.
@app.middleware("http")
async def answer_crashes(request, call_next):
    try:
        return await call_next(request)
    except Exception:
        logger.exception("%s %s failed", request.method, request.url.path)
        return JSONResponse(status_code=500, content={"detail": _SERVER_ERROR})


app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173"],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

# In-memory training state per ticker
training_state: dict[str, dict[str, Any]] = {}
# Requests run side by side, so only one at a time may check the state and start a training
_start_lock = threading.Lock()

_DEFAULT_STATE = {
    "status": "idle",
    "progress": 0,
    "train_rmse": None,
    "test_rmse": None,
    "error_message": None,
}


# Tickers become weight/scaler file names and state keys, so only the ASCII
# characters used by Yahoo symbols are allowed (^GSPC, BRK-B, 0700.HK, GC=F,
# M&M.NS). Dots must separate non-empty parts, which rules out "..".
_MAX_TICKER_LENGTH = 32
_TICKER_RE = re.compile(r"\^?[A-Za-z0-9][A-Za-z0-9&_=-]*(?:\.[A-Za-z0-9&_=-]+)*")

# Windows can resolve these stems to devices whatever extension follows, so
# "CON.DE.pt" is unsafe there. Some are real symbols (CON.DE, PRN.TO), so other
# platforms still accept them.
_ON_WINDOWS = os.name == "nt"
_WINDOWS_DEVICES = frozenset(
    ["CON", "PRN", "AUX", "NUL"]
    + [f"{port}{n}" for port in ("COM", "LPT") for n in range(1, 10)]
)


def _normalize_ticker(ticker: str) -> str:
    """Return the trimmed, upper-case ticker or raise HTTP 400 if not allowed."""
    ticker = ticker.strip()
    if len(ticker) > _MAX_TICKER_LENGTH or not _TICKER_RE.fullmatch(ticker):
        raise HTTPException(status_code=400, detail="Invalid ticker format")
    ticker = ticker.upper()
    if _ON_WINDOWS and ticker.split(".", 1)[0] in _WINDOWS_DEVICES:
        raise HTTPException(
            status_code=400,
            detail="Ticker is a reserved device name on this server",
        )
    return ticker


def _get_state(ticker: str) -> dict:
    return training_state.get(ticker, dict(_DEFAULT_STATE))


def _set_state(ticker: str, **kwargs) -> None:
    current = training_state.get(ticker, dict(_DEFAULT_STATE))
    training_state[ticker] = {**current, **kwargs}


# ── Endpoints ────────────────────────────────────────────────────────────────

@app.get("/predict")
def predict(ticker: str):
    """Return cached predictions or {status: untrained}.

    The latter has unreadable: true if there is a saved model that can't be loaded.
    Both have training_progress if a training of the ticker is running.
    """
    ticker = _normalize_ticker(ticker)
    # Read first: a training that ends meanwhile may be too late for this reply
    before = _get_state(ticker)

    def running() -> dict:
        # One can also start meanwhile, as downloading the prices may take a minute
        state = before if before["status"] == "training" else _get_state(ticker)
        return {"training_progress": state["progress"]} if state["status"] == "training" else {}

    if not is_trained(ticker):
        return {"status": "untrained", **running()}

    try:
        payload = run_predict(ticker)
    except ValueError as exc:
        # yfinance returned no data (invalid ticker, or Yahoo not reachable) or too little
        raise HTTPException(status_code=400, detail=str(exc))
    except UnreadableModelError:
        logger.exception("Predicting %s failed", ticker)
        return {"status": "untrained", "unreadable": True, **running()}

    if payload is None:
        # The model was missing or could not be used
        return {"status": "untrained", **running()}

    return {**payload, **running()}


@app.post("/train")
def train(ticker: str):
    """Start background training. No-op if already training for this ticker."""
    ticker = _normalize_ticker(ticker)

    def _run():
        try:
            def progress_cb(pct: int):
                _set_state(ticker, progress=pct)

            metrics = run_training(ticker, progress_callback=progress_cb)
            _set_state(
                ticker,
                status="complete",
                progress=100,
                train_rmse=metrics["train_rmse"],
                test_rmse=metrics["test_rmse"],
            )
        except PriceDataError as exc:
            _set_state(ticker, status="error", error_message=str(exc))
        except Exception:
            logger.exception("Training %s failed", ticker)
            _set_state(ticker, status="error", error_message=_SERVER_ERROR)

    with _start_lock:
        state = _get_state(ticker)
        if state["status"] == "training":
            return {"status": "already_training"}

        _set_state(ticker, status="training", progress=0,
                   train_rmse=None, test_rmse=None, error_message=None)
        try:
            threading.Thread(target=_run, daemon=True).start()
        except Exception:
            # Without this the ticker would stay "training" until a restart
            _set_state(ticker, status="error", error_message=_SERVER_ERROR)
            raise
    return {"status": "started"}


@app.get("/status")
def status(ticker: str):
    """Return current training state for a ticker."""
    try:
        ticker = _normalize_ticker(ticker)
    except HTTPException as exc:
        # The dashboard polls this body without checking the HTTP code, so
        # include an error state to make it stop polling.
        return JSONResponse(
            status_code=exc.status_code,
            content={
                **_DEFAULT_STATE,
                "status": "error",
                "error_message": exc.detail,
                "detail": exc.detail,
            },
        )
    state = _get_state(ticker)
    if state["status"] == "complete" and not is_trained(ticker):
        # Its files were deleted since, so there are no results to load
        return _DEFAULT_STATE
    return state
