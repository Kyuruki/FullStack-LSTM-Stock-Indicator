"""Ticker input validation for /predict, /train and /status (no market calls)."""

import pytest
from unittest.mock import patch
from fastapi.testclient import TestClient

import main

VALID = [
    ("AAPL", "AAPL"),
    ("aapl", "AAPL"),
    (" msft ", "MSFT"),
    ("^GSPC", "^GSPC"),
    ("BRK-B", "BRK-B"),
    ("0700.HK", "0700.HK"),
    ("M&M.NS", "M&M.NS"),
    ("BTC-USD", "BTC-USD"),
    ("EURUSD=X", "EURUSD=X"),
    ("GC=F", "GC=F"),
    ("DX-Y.NYB", "DX-Y.NYB"),
    ("AAPL240119C00190000", "AAPL240119C00190000"),
    ("A" * 32, "A" * 32),
]

INVALID = [
    "",
    "   ",
    ".",
    "..",
    "../AAPL",
    "..\\AAPL",
    "/etc/passwd",
    "C:\\temp\\AAPL",
    "C:AAPL",
    "sub/AAPL",
    "AAPL..HK",
    ".AAPL",
    "AAPL.",
    "^",
    "AAPL\x00",
    "AAPL\nMSFT",
    "AAPL MSFT",
    "AAPL,MSFT",
    "%2e%2e%2fAAPL",
    "<script>",
    "\u017fPY",  # long s: upper() would turn this into "SPY"
    "\uff21APL",  # full-width A
    "A" * 33,
]


@pytest.fixture
def client():
    with patch.dict(main.training_state, clear=True):
        yield TestClient(main.app)


@pytest.mark.parametrize("raw,expected", VALID)
def test_valid_ticker_is_normalized(client, raw, expected):
    with patch("main.is_trained", return_value=False) as is_trained, \
         patch("main.threading") as threading:
        predict = client.get("/predict", params={"ticker": raw})
        train = client.post("/train", params={"ticker": raw})
        status = client.get("/status", params={"ticker": raw})

    assert predict.status_code == train.status_code == status.status_code == 200
    is_trained.assert_called_once_with(expected)
    threading.Thread.assert_called_once()
    assert list(main.training_state) == [expected]
    assert status.json()["status"] == "training"


@pytest.mark.parametrize("raw", INVALID)
def test_predict_rejects_before_file_lookup(client, raw):
    with patch("main.is_trained") as is_trained, \
         patch("main.run_predict") as run_predict:
        resp = client.get("/predict", params={"ticker": raw})

    assert resp.status_code == 400
    assert resp.json() == {"detail": "Invalid ticker format"}
    is_trained.assert_not_called()
    run_predict.assert_not_called()


@pytest.mark.parametrize("raw", INVALID)
def test_train_rejects_before_state_or_thread(client, raw):
    with patch("main.threading") as threading:
        resp = client.post("/train", params={"ticker": raw})

    assert resp.status_code == 400
    assert resp.json() == {"detail": "Invalid ticker format"}
    threading.Thread.assert_not_called()
    assert main.training_state == {}


@pytest.mark.parametrize("raw", INVALID)
def test_status_rejects_with_terminal_error_state(client, raw):
    """The dashboard reads the body only, so it must carry an error status."""
    with patch("main._get_state") as get_state:
        resp = client.get("/status", params={"ticker": raw})

    assert resp.status_code == 400
    assert resp.json()["status"] == "error"
    assert resp.json()["error_message"] == "Invalid ticker format"
    get_state.assert_not_called()


# Windows treats these stems as devices whatever extension follows, so
# "CON.HK.pt" may not be a regular weights file there.
RESERVED = [
    "CON", "PRN", "AUX", "NUL",
    *(f"{port}{n}" for port in ("COM", "LPT") for n in range(1, 10)),
    "con", " Nul ", "CON.HK", "nul.de", "COM1.A.B",
]

# Look similar but are not reserved.
NOT_RESERVED = [
    "CONN", "COM", "COM0", "COM10", "LPT0", "CON-A", "NUL=F", "^CON", "A.CON",
]


@pytest.mark.parametrize("raw", RESERVED)
def test_windows_rejects_reserved_device_names(client, raw):
    with patch("main._ON_WINDOWS", True), \
         patch("main.is_trained", return_value=False) as is_trained, \
         patch("main.threading") as threading:
        predict = client.get("/predict", params={"ticker": raw})
        train = client.post("/train", params={"ticker": raw})
        status = client.get("/status", params={"ticker": raw})

    assert predict.status_code == train.status_code == status.status_code == 400
    assert status.json()["status"] == "error"
    is_trained.assert_not_called()
    threading.Thread.assert_not_called()
    assert main.training_state == {}


@pytest.mark.parametrize("raw", NOT_RESERVED)
def test_windows_accepts_names_resembling_devices(client, raw):
    with patch("main._ON_WINDOWS", True), \
         patch("main.is_trained", return_value=False) as is_trained:
        resp = client.get("/predict", params={"ticker": raw})

    assert resp.status_code == 200
    is_trained.assert_called_once_with(raw)


@pytest.mark.parametrize("raw", ["CON", "CON.DE", "PRN.TO"])
def test_other_platforms_accept_reserved_names(client, raw):
    """These are real Yahoo symbols, so only Windows servers refuse them."""
    with patch("main._ON_WINDOWS", False), \
         patch("main.is_trained", return_value=False) as is_trained:
        resp = client.get("/predict", params={"ticker": raw})

    assert resp.status_code == 200
    is_trained.assert_called_once_with(raw)
