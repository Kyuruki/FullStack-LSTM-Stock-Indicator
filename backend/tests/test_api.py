"""Integration tests for the FastAPI endpoints using mocked pipeline functions."""

import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from unittest.mock import patch, MagicMock
from fastapi.testclient import TestClient


MOCK_PAYLOAD = {
    "ticker": "AAPL",
    "status": "complete",
    "dates": ["2024-01-02", "2024-01-03"],
    "actual": [185.2, 186.1],
    "predicted": [184.1, 185.7],
    "error": [1.1, 0.4],
    "train_rmse": 12.4,
    "test_rmse": 8.7,
    "baseline_predicted": [184.9, 185.2],
    "baseline_rmse": 0.67,
    "evaluation": {"scaler_fit": "training_only", "train_end": "2024-01-01"},
    "forecast_dates": ["2024-01-04", "2024-01-05", "2024-01-06",
                        "2024-01-07", "2024-01-08", "2024-01-09", "2024-01-10"],
    "forecast": [187.0, 188.1, 186.5, 189.2, 190.0, 188.7, 191.1],
}


@pytest.fixture
def client():
    from main import app
    return TestClient(app)


def test_predict_untrained_ticker(client):
    """GET /predict for unknown ticker returns {status: untrained}."""
    with patch("main.is_trained", return_value=False):
        resp = client.get("/predict?ticker=FAKE")
    assert resp.status_code == 200
    assert resp.json()["status"] == "untrained"


def test_predict_trained_ticker(client):
    """GET /predict for trained ticker returns full payload."""
    with patch("main.is_trained", return_value=True), \
         patch("main.run_predict", return_value=MOCK_PAYLOAD):
        resp = client.get("/predict?ticker=AAPL")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "complete"
    assert data["ticker"] == "AAPL"
    assert len(data["forecast"]) == 7
    assert data["baseline_rmse"] == 0.67
    assert data["evaluation"]["scaler_fit"] == "training_only"


def test_predict_legacy_model_has_no_baseline(client):
    """GET /predict passes the legacy flag through with an empty comparison."""
    legacy = {**MOCK_PAYLOAD, "baseline_predicted": None, "baseline_rmse": None,
              "evaluation": {"scaler_fit": "legacy_full_history", "train_end": None}}
    with patch("main.is_trained", return_value=True), \
         patch("main.run_predict", return_value=legacy):
        resp = client.get("/predict?ticker=AAPL")
    assert resp.status_code == 200
    data = resp.json()
    assert data["evaluation"] == {"scaler_fit": "legacy_full_history", "train_end": None}
    assert data["baseline_predicted"] is None
    assert data["baseline_rmse"] is None


def test_predict_invalid_ticker_returns_400(client):
    """GET /predict for invalid ticker (yfinance empty) returns HTTP 400."""
    with patch("main.is_trained", return_value=True), \
         patch("main.run_predict", side_effect=ValueError("No data found for ticker INVALIDXXX")):
        resp = client.get("/predict?ticker=INVALIDXXX")
    assert resp.status_code == 400


def test_predict_corrupt_weights_returns_untrained(client):
    """GET /predict when weights are corrupt returns {status: untrained}."""
    with patch("main.is_trained", return_value=True), \
         patch("main.run_predict", return_value=None):
        resp = client.get("/predict?ticker=CORRUPT")
    assert resp.status_code == 200
    assert resp.json()["status"] == "untrained"


def test_predict_tells_that_a_new_training_runs(client):
    """A page opened during a retrain gets the earlier results, and would not know.
    The training can end while they are made, so it counts if it ran before that."""
    import main

    def fake_predict(ticker):
        main._set_state(ticker, status="complete", progress=100)
        return dict(MOCK_PAYLOAD)

    running = {**main._DEFAULT_STATE, "status": "training", "progress": 42}
    with patch.dict(main.training_state, {"AAPL": running}, clear=True), \
         patch("main.is_trained", return_value=True), \
         patch("main.run_predict", side_effect=fake_predict):
        during = client.get("/predict?ticker=AAPL").json()
        after = client.get("/predict?ticker=AAPL").json()

    assert during == {**MOCK_PAYLOAD, "training_progress": 42}
    assert after == MOCK_PAYLOAD


@pytest.mark.parametrize("reply", ["complete", "unusable", "unreadable"])
def test_predict_tells_of_a_training_that_starts_meanwhile(client, reply):
    """The download of the prices can take a minute, and another tab can press Retrain."""
    import main

    def slow_predict(ticker):
        main._set_state(ticker, status="training", progress=3)
        if reply == "unreadable":
            raise main.UnreadableModelError("damaged")
        return dict(MOCK_PAYLOAD) if reply == "complete" else None

    with patch.dict(main.training_state, {}, clear=True), \
         patch("main.is_trained", return_value=True), \
         patch("main.run_predict", side_effect=slow_predict):
        answer = client.get("/predict?ticker=AAPL").json()

    assert answer["training_progress"] == 3


@pytest.mark.parametrize("unreadable", [False, True])
def test_predict_without_a_model_tells_that_a_training_runs(client, unreadable):
    """Else the page says that there is no model until /status answers too."""
    import main
    running = {**main._DEFAULT_STATE, "status": "training", "progress": 42}
    expected = {"status": "untrained", **({"unreadable": True} if unreadable else {})}
    with patch.dict(main.training_state, {"AAPL": running}, clear=True), \
         patch("main.is_trained", return_value=unreadable), \
         patch("main.run_predict", side_effect=main.UnreadableModelError("damaged")):
        during = client.get("/predict?ticker=AAPL").json()
        main._set_state("AAPL", status="error")
        after = client.get("/predict?ticker=AAPL").json()

    assert during == {**expected, "training_progress": 42}
    assert after == expected


def test_train_starts_background_job(client):
    """POST /train returns {status: started} and begins training."""
    with patch("main.is_trained", return_value=False), \
         patch("main.threading") as mock_thread:
        mock_thread.Thread.return_value = MagicMock()
        resp = client.post("/train?ticker=AAPL")
    assert resp.status_code == 200
    assert resp.json()["status"] == "started"


def test_train_noop_when_already_training(client):
    """POST /train returns already_training if ticker is in training state."""
    from main import training_state
    training_state["NOOP"] = {"status": "training", "progress": 50,
                               "train_rmse": None, "test_rmse": None,
                               "error_message": None}
    resp = client.post("/train?ticker=NOOP")
    assert resp.status_code == 200
    assert resp.json()["status"] == "already_training"
    del training_state["NOOP"]


def test_status_unknown_ticker_returns_idle(client):
    """GET /status for a ticker with no state returns idle defaults."""
    resp = client.get("/status?ticker=UNKNOWN_TICKER_XYZ")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "idle"
    assert data["progress"] == 0


def test_status_returns_training_state(client):
    """GET /status reflects the in-memory training state."""
    from main import training_state
    training_state["TSLA"] = {"status": "training", "progress": 42,
                               "train_rmse": None, "test_rmse": None,
                               "error_message": None}
    resp = client.get("/status?ticker=TSLA")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "training"
    assert data["progress"] == 42
    del training_state["TSLA"]


def test_status_does_not_call_a_deleted_model_complete(client, tmp_path):
    """The page loads the results of a finished training, and would find none."""
    import main
    done = {"status": "complete", "progress": 100, "train_rmse": 1.0,
            "test_rmse": 2.0, "error_message": None}
    with patch.dict(main.training_state, {"AAPL": done}, clear=True), \
         patch("pipeline.WEIGHTS_DIR", str(tmp_path)):
        without_model = client.get("/status?ticker=AAPL").json()
        (tmp_path / "AAPL_model.pkl").touch()
        with_model = client.get("/status?ticker=AAPL").json()

    assert without_model["status"] == "idle"
    assert without_model["progress"] == 0
    assert with_model == done


def test_failed_download_does_not_only_blame_the_ticker(client, tmp_path):
    """yfinance returns an empty table when Yahoo is unreachable as well as for
    an unknown ticker, so both replies must leave room for either."""
    import pandas as pd
    import main

    class InstantThread:
        def __init__(self, target, daemon):
            self.start = target

    (tmp_path / "AAPL_model.pkl").touch()
    with patch.dict(main.training_state, clear=True), \
         patch("pipeline.WEIGHTS_DIR", str(tmp_path)), \
         patch("pipeline.yf.download", return_value=pd.DataFrame()), \
         patch("main.threading.Thread", InstantThread):
        predict = client.get("/predict?ticker=AAPL")
        client.post("/train?ticker=AAPL")
        status = client.get("/status?ticker=AAPL").json()

    expected = ("No price data received for AAPL. Check the spelling, or try "
                "again later in case Yahoo Finance could not be reached.")
    assert predict.status_code == 400
    assert predict.json()["detail"] == expected
    assert status["status"] == "error"
    assert status["error_message"] == expected


# ── Unexpected errors ────────────────────────────────────────────────────────

PAGE = "http://localhost:5173"
INTERNAL = r"[Errno 13] Permission denied: 'C:\\srv\\weights\\AAPL_model.pkl'"
SERVER_ERROR = ("Something unexpected went wrong on the server. Try again, or look "
                "for the reason in the backend's log.")


@pytest.mark.parametrize("method,path,broken", [
    ("GET", "/predict", "main.is_trained"),
    ("POST", "/train", "main._set_state"),
    ("GET", "/status", "main._get_state"),
])
def test_crash_reply_can_be_read_by_the_page_only(method, path, broken, caplog):
    """Without the CORS header the browser hides the reply, and the page says the
    backend cannot be reached. The reason goes to the log, not to the visitor."""
    import main
    client = TestClient(main.app, raise_server_exceptions=False)
    replies = []
    for origin in (PAGE, "http://elsewhere.example"):
        with patch.dict(main.training_state, clear=True), \
             patch(broken, side_effect=PermissionError(INTERNAL)):
            replies.append(client.request(
                method, path, params={"ticker": "AAPL"}, headers={"Origin": origin}))

    for reply in replies:
        assert reply.status_code == 500
        assert reply.json() == {"detail": SERVER_ERROR}
    assert replies[0].headers["access-control-allow-origin"] == PAGE
    assert "access-control-allow-origin" not in replies[1].headers
    assert INTERNAL in caplog.text and "Traceback" in caplog.text


def test_crash_in_training_does_not_show_internal_details(client, caplog):
    """Its message is shown on the page word for word, so only ours may be used."""
    import main

    class InstantThread:
        def __init__(self, target, daemon):
            self.start = target

    with patch.dict(main.training_state, clear=True), \
         patch("main.run_training", side_effect=PermissionError(INTERNAL)), \
         patch("main.threading.Thread", InstantThread):
        client.post("/train?ticker=AAPL")
        status = client.get("/status?ticker=AAPL").json()

    assert status["status"] == "error"
    assert status["error_message"] == SERVER_ERROR
    assert INTERNAL in caplog.text and "Traceback" in caplog.text


def test_training_that_cannot_start_can_be_tried_again(caplog):
    """The system can run out of threads. The ticker must not stay "training"."""
    import main
    client = TestClient(main.app, raise_server_exceptions=False)

    class NoThread:
        def __init__(self, target, daemon):
            pass

        def start(self):
            raise RuntimeError("can't start new thread")

    with patch.dict(main.training_state, clear=True):
        with patch("main.threading.Thread", NoThread):
            refused = client.post("/train?ticker=AAPL", headers={"Origin": PAGE})
        status = client.get("/status?ticker=AAPL").json()
        with patch("main.threading.Thread"):
            retried = client.post("/train?ticker=AAPL").json()

    assert refused.status_code == 500
    assert refused.json() == {"detail": SERVER_ERROR}
    assert refused.headers["access-control-allow-origin"] == PAGE
    assert status["status"] == "error"
    assert status["error_message"] == SERVER_ERROR
    assert retried == {"status": "started"}
    assert "can't start new thread" in caplog.text


def test_two_train_requests_at_once_start_one_training(client):
    """Both used to see "not training" when they came at the same instant."""
    import main

    # Holds a request that has read the state until the other one has read it too.
    # If the other has to wait its turn, the first goes on after a moment.
    both_read = threading.Barrier(2)
    real_get_state = main._get_state

    def slow_get_state(ticker):
        state = real_get_state(ticker)
        try:
            both_read.wait(timeout=1)
        except threading.BrokenBarrierError:
            pass
        return state

    release = threading.Event()
    trainings = []

    def fake_training(ticker, progress_callback):
        trainings.append(ticker)
        release.wait(timeout=30)
        return {"train_rmse": 1.0, "test_rmse": 1.0}

    with patch.dict(main.training_state, clear=True), \
         patch("main.run_training", fake_training):
        with patch("main._get_state", slow_get_state), ThreadPoolExecutor(2) as pool:
            replies = list(pool.map(
                lambda ticker: client.post("/train", params={"ticker": ticker}).json()["status"],
                ["AAPL", "aapl"]))
        release.set()
        deadline = time.monotonic() + 30
        while main.training_state["AAPL"]["status"] == "training" and time.monotonic() < deadline:
            time.sleep(0.01)

    assert sorted(replies) == ["already_training", "started"]
    assert trainings == ["AAPL"]


def test_request_during_a_failed_start_is_not_told_a_training_runs():
    """No training runs then, so it has to try to start one itself."""
    import main
    real_thread = threading.Thread
    starting, answered = threading.Event(), threading.Event()

    class NoThread:
        def __init__(self, target, daemon):
            pass

        def start(self):
            if not starting.is_set():
                starting.set()
                answered.wait(timeout=1)  # the other request answers now, unless it waits its turn
            raise RuntimeError("can't start new thread")

    replies = []

    def request():
        try:
            replies.append(main.train("AAPL")["status"])
        except RuntimeError:
            replies.append("could not start")

    with patch.dict(main.training_state, clear=True), \
         patch("main.threading.Thread", NoThread):
        first = real_thread(target=request)
        first.start()
        assert starting.wait(timeout=10)
        request()
        answered.set()
        first.join(timeout=10)

    assert replies == ["could not start", "could not start"]
