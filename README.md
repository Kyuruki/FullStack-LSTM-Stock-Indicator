# StockSignal — LSTM Stock Forecast Dashboard

A full-stack web application that trains a Long Short-Term Memory (LSTM) neural network on historical stock price data and displays predictions alongside a 7-day autoregressive forecast.

---

https://github.com/user-attachments/assets/0d1b2016-7b57-4a12-b81e-f54a4ca1135c

## Features

- Train a per-ticker LSTM model directly from the UI
- View predicted vs. actual close prices on an interactive chart
- 7-day autoregressive price forecast
- Live training progress bar with RMSE metrics
- Model error shown next to a "tomorrow = today" baseline on the same held-out dates
- Watchlist with local persistence
- Dark-themed/Light Themed dashboard built with React + TailwindCSS

---

## Tech Stack

| Layer    | Technology                              |
|----------|-----------------------------------------|
| Frontend | React 18, Vite, TailwindCSS, Lightweight Charts, Three.js |
| Backend  | FastAPI, Uvicorn                        |
| ML       | PyTorch (LSTM), scikit-learn, yfinance  |

---

## Project Structure

```
FullStack-LTSM-Stock-Indicator/
├── backend/
│   ├── main.py          # FastAPI app & endpoints
│   ├── pipeline.py      # Data download, training, inference
│   ├── model.py         # LSTM model definition
│   ├── requirements.txt
│   ├── weights/         # Saved model weights & scalers (auto-created)
│   └── tests/
├── frontend/
│   ├── src/
│   │   ├── hooks/       # useLSTMApi, useWatchlist, useTheme, etc.
│   │   └── utils/
│   ├── index.html
│   └── package.json
└── Main.ipynb           # Exploratory notebook from my previous repository
```

---

## Getting Started

### Prerequisites

- Python 3.10+
- Node.js 18+

### Backend

```bash
cd backend
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000 --reload
```

The API will be available at `http://localhost:8000`.

### Frontend

```bash
cd frontend
npm install
npm run dev
```

The app will be available at `http://localhost:5173`.

### Static Demo Build

To build a static frontend demo with made-up sample data (`DEMO1`, `DEMO2`, `DEMO3`) and no backend required, run `VITE_DEMO=1 npm run build` from `frontend/` (PowerShell: `$env:VITE_DEMO='1'; npm run build`). Training and CSV export are disabled in the demo build.

---

## API Endpoints

| Method | Endpoint              | Description                              |
|--------|-----------------------|------------------------------------------|
| GET    | `/predict?ticker=AAPL` | Returns cached predictions or `{status: "untrained"}`, with `unreadable: true` if a saved model can't be loaded. Either has `training_progress` while a training of the ticker runs. Predictions have `last_day_may_be_open`: whether the day of the last price may not be over |
| POST   | `/train?ticker=AAPL`   | Starts background model training         |
| GET    | `/status?ticker=AAPL`  | Returns training progress and RMSE       |

---

## Model Details

- **Architecture**: 3-layer LSTM, hidden dim 64
- **Input**: 120-day sliding window of scaled close prices
- **Output**: Next-day close price prediction
- **Training**: 1000 epochs, Adam optimizer, MSE loss
- **Data split**: first 80% of windows for training, last 20% held out, in date order
- **Scaling**: fitted on training prices only
- **Baseline**: predicts each close as the previous close. Model and baseline use the same held-out dates, original price units and RMSE
- **Forecast**: 7-day autoregressive rollout from the last known window. For stocks, "7-day" means seven sessions from Monday to Friday, or on the days the ticker normally trades if those include weekends. The regular holidays of the New York exchanges are left out for tickers that trade there; other exchanges' holidays and one-off closures are not accounted for
- **Last price**: while a market is open, Yahoo's newest daily price is the price so far. Training and the scores leave the newest price out, but the forecast starts from it, so the dashboard says when its day may not be over. That is decided by the date at the exchange. The table does not say when the market closes, so the note stays until midnight there, and crypto always has it
- **Data source**: Yahoo Finance via `yfinance` (from 2020-01-01)

Model weights and scalers are saved per-ticker under `backend/weights/` and reused on subsequent loads.

Models saved before scaling was limited to training prices still load, but the dashboard flags them and shows no baseline comparison. Retrain the ticker to get one.

---

## Running Tests

```bash
cd backend
pytest
```

```bash
cd frontend
npm test
```
