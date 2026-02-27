# Gold CFD Proxy (XAU/USD) - Railway Deployment

## Quick Deploy

### Step 1: Push to GitHub
```bash
cd gold-cfd
git remote add origin https://github.com/YOUR_USERNAME/gold-cfd.git
git push -u origin main
```

### Step 2: Deploy on Railway
1. Go to [railway.app](https://railway.app)
2. Click **New Project** → **Deploy from GitHub Repo**
3. Select the `gold-cfd` repo
4. Railway auto-detects the `railway.toml` config

### Step 3: Set Environment Variables
In Railway dashboard:
| Variable | Value | Required |
|----------|-------|----------|
| `PORT` | `3457` | ✅ Yes |
| `ALLOWED_ORIGINS` | `https://liquidvol.com` | ⚠️ For production |

### Step 4: Get your URL
Railway will give you a URL like: `https://gold-cfd-production.up.railway.app`

---

## Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /candles?timeframe=1m&limit=30` | Historical Gold candles |
| `GET /candles-footprint?timeframe=1m&limit=20` | Candles with volume profile |
| `GET /ticks?count=20` | Live tick data |
| `GET /health` | Health check with memory stats |
| `GET /info` | Legal disclaimer |

## Verify
```bash
curl https://your-railway-url.up.railway.app/health
```

## Local Development
```bash
npm install
npm run dev
# Server starts on http://localhost:3457
```

---

## Data Source
Data provided by **Dukascopy Bank SA** via stateless proxy.
Instrument: `xauusd` (Spot Gold / USD)
