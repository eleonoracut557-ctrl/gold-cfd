/**
 * Gold CFD Data Server - Production Ready
 * 
 * A stateless passthrough proxy that fetches XAU/USD (Spot Gold) data from Dukascopy.
 * NO DATA IS STORED OR CACHED - each request fetches fresh data.
 * 
 * This complies with Dukascopy's terms: users fetch their own data,
 * server acts only as a CORS tunnel.
 * 
 * Environment Variables:
 *   PORT - Server port (default: 3457)
 *   ALLOWED_ORIGINS - Comma-separated allowed origins (default: *)
 * 
 * Run: node gold-server.js
 */

const express = require('express');
const cors = require('cors');
const { getRealTimeRates } = require('dukascopy-node');

const app = express();
const PORT = process.env.PORT || 3457;

// ── Memory & stability safeguards ──────────────────────────────────────────
const MAX_TICK_LIMIT = 15000;
const MAX_FOOTPRINT_CANDLES = 50;
const MAX_CANDLE_LIMIT = 300;
const REQUEST_TIMEOUT_MS = 30000;

let activeRequests = 0;
const MAX_CONCURRENT = 4;

function logMemory(label) {
    const mem = process.memoryUsage();
    console.log(`[MEM:${label}] RSS=${(mem.rss / 1024 / 1024).toFixed(1)}MB | Heap=${(mem.heapUsed / 1024 / 1024).toFixed(1)}/${(mem.heapTotal / 1024 / 1024).toFixed(1)}MB`);
}

setInterval(() => logMemory('periodic'), 5 * 60 * 1000);

// ── Parse allowed origins ──────────────────────────────────────────────────
const DEFAULT_ORIGINS = ['https://liquidvol.com', 'https://www.liquidvol.com'];
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
    ? [...DEFAULT_ORIGINS, ...process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())]
    : null;

// CORS configuration
app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (ALLOWED_ORIGINS) {
            if (ALLOWED_ORIGINS.includes(origin) || ALLOWED_ORIGINS.includes('*')) {
                return callback(null, true);
            }
            return callback(new Error('Not allowed by CORS'));
        }
        return callback(null, true);
    },
    credentials: true
}));

// Request logging
app.use((req, res, next) => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] ${req.method} ${req.path} - Origin: ${req.headers.origin || 'none'}`);
    next();
});

// ── Concurrency gate middleware ────────────────────────────────────────────
function concurrencyGate(req, res, next) {
    if (activeRequests >= MAX_CONCURRENT) {
        return res.status(503).json({ error: 'Server busy – try again in a few seconds' });
    }
    activeRequests++;
    res.on('finish', () => { activeRequests--; });
    next();
}

app.use('/candles', concurrencyGate);
app.use('/candles-footprint', concurrencyGate);
app.use('/ticks', concurrencyGate);

// Timeframe mapping
const TIMEFRAME_MAP = {
    '1m': 'm1',
    '5m': 'm5',
    '15m': 'm15',
    '30m': 'm30',
    '1h': 'h1',
    '4h': 'h4',
    '1d': 'd1',
};

const TIMEFRAME_MS_MAP = {
    '1m': 60 * 1000,
    '5m': 5 * 60 * 1000,
    '15m': 15 * 60 * 1000,
    '30m': 30 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '4h': 4 * 60 * 60 * 1000,
    '1d': 24 * 60 * 60 * 1000,
};

// ── Helper: fetch with timeout ─────────────────────────────────────────────
function fetchWithTimeout(fetchFn, timeoutMs = REQUEST_TIMEOUT_MS) {
    return Promise.race([
        fetchFn(),
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Request timed out')), timeoutMs)
        )
    ]);
}

/**
 * GET /candles - Historical Gold candles
 */
app.get('/candles', async (req, res) => {
    try {
        const timeframe = req.query.timeframe || '1m';
        const limit = Math.min(parseInt(req.query.limit) || 30, MAX_CANDLE_LIMIT);
        const mappedTimeframe = TIMEFRAME_MAP[timeframe] || 'm1';

        console.log(`[GOLD] Fetching ${limit} candles for ${timeframe}...`);

        const data = await fetchWithTimeout(() =>
            getRealTimeRates({
                instrument: 'xauusd',
                timeframe: mappedTimeframe,
                format: 'json',
                last: limit
            })
        );

        const candles = data.map(c => ({
            time: c.timestamp,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume || 0,
        }));

        console.log(`[GOLD] Returning ${candles.length} candles`);
        res.json(candles);
    } catch (error) {
        console.error('[GOLD] Error fetching candles:', error.message);
        res.status(500).json({ error: error.message });
    }
});

/**
 * GET /candles-footprint - Candles with footprint data
 */
app.get('/candles-footprint', async (req, res) => {
    try {
        const timeframe = req.query.timeframe || '1m';
        const limit = Math.min(parseInt(req.query.limit) || 20, MAX_FOOTPRINT_CANDLES);
        const mappedTimeframe = TIMEFRAME_MAP[timeframe] || 'm1';
        const bucketMs = TIMEFRAME_MS_MAP[timeframe] || (60 * 1000);

        console.log(`[GOLD] Fetching ${limit} footprint candles for ${timeframe}...`);
        logMemory('footprint-start');

        const candleData = await fetchWithTimeout(() =>
            getRealTimeRates({
                instrument: 'xauusd',
                timeframe: mappedTimeframe,
                format: 'json',
                last: limit
            })
        );

        if (!candleData || candleData.length === 0) {
            return res.json([]);
        }

        const ticksPerCandle = (bucketMs / (60 * 1000)) * 300;
        const tickLimit = Math.min(limit * ticksPerCandle, MAX_TICK_LIMIT);

        const tickData = await fetchWithTimeout(() =>
            getRealTimeRates({
                instrument: 'xauusd',
                timeframe: 'tick',
                format: 'json',
                last: tickLimit
            })
        );

        console.log(`[GOLD] Got ${tickData.length} ticks for footprint analysis`);

        // Process footprint data
        const footprintMap = new Map();

        candleData.forEach(c => {
            footprintMap.set(c.timestamp, {
                volumeProfile: {},
                delta: 0,
                tickCount: 0,
                totalLiquidity: 0
            });
        });

        let prevTick = null;
        let momentum = 0;
        let velocityBuffer = [];

        for (const tick of tickData) {
            const candleBucket = Math.floor(tick.timestamp / bucketMs) * bucketMs;
            const footprint = footprintMap.get(candleBucket);
            if (!footprint) continue;

            const midPrice = (tick.bidPrice + tick.askPrice) / 2;
            const priceKey = midPrice.toFixed(1);

            const bidLiquidity = tick.bidVolume || 1;
            const askLiquidity = tick.askVolume || 1;
            const totalLiq = bidLiquidity + askLiquidity;
            const liqRatio = bidLiquidity / totalLiq;

            if (!footprint.volumeProfile[priceKey]) {
                footprint.volumeProfile[priceKey] = { buy: 0, sell: 0, touches: 0 };
            }

            const level = footprint.volumeProfile[priceKey];
            level.touches++;
            footprint.tickCount++;
            footprint.totalLiquidity += totalLiq;

            if (prevTick) {
                const prevMid = (prevTick.bidPrice + prevTick.askPrice) / 2;
                const priceChange = midPrice - prevMid;
                const timeDelta = tick.timestamp - prevTick.timestamp;

                const velocity = timeDelta > 0 ? Math.abs(priceChange) / (timeDelta / 1000) : 0;
                velocityBuffer.push(velocity);
                if (velocityBuffer.length > 10) velocityBuffer.shift();
                const avgVelocity = velocityBuffer.reduce((a, b) => a + b, 0) / velocityBuffer.length;
                const velocityMult = velocity > avgVelocity * 1.5 ? 2.5 : (velocity > avgVelocity ? 1.5 : 1);

                if (priceChange > 0) {
                    momentum = Math.min(5, momentum > 0 ? momentum + 1 : 1);
                } else if (priceChange < 0) {
                    momentum = Math.max(-5, momentum < 0 ? momentum - 1 : -1);
                }
                const momentumMult = 1 + Math.abs(momentum) * 0.4;

                if (priceChange > 0.05) {
                    const aggression = (1 - liqRatio) * 2;
                    const weight = Math.ceil(velocityMult * momentumMult * (1 + aggression));
                    level.buy += weight;
                    footprint.delta += weight;
                } else if (priceChange < -0.05) {
                    const aggression = liqRatio * 2;
                    const weight = Math.ceil(velocityMult * momentumMult * (1 + aggression));
                    level.sell += weight;
                    footprint.delta -= weight;
                } else {
                    if (liqRatio > 0.65) {
                        level.buy += 1;
                        footprint.delta += 0.5;
                    } else if (liqRatio < 0.35) {
                        level.sell += 1;
                        footprint.delta -= 0.5;
                    }
                }
            }
            prevTick = tick;
        }

        // Build response
        const candles = candleData.map(c => {
            const fp = footprintMap.get(c.timestamp) || { volumeProfile: {}, delta: 0 };
            const cleanProfile = {};
            for (const [price, data] of Object.entries(fp.volumeProfile)) {
                cleanProfile[price] = {
                    buy: Math.round(data.buy),
                    sell: Math.round(data.sell)
                };
            }
            return {
                time: c.timestamp,
                open: c.open,
                high: c.high,
                low: c.low,
                close: c.close,
                volume: c.volume || 0,
                volumeProfile: cleanProfile,
                delta: Math.round(fp.delta),
            };
        });

        logMemory('footprint-end');
        console.log(`[GOLD] Returning ${candles.length} footprint candles`);
        res.json(candles);
    } catch (error) {
        console.error('[GOLD] Error fetching footprint candles:', error.message);
        res.status(500).json({ error: error.message });
    }
});

/**
 * GET /ticks - Recent ticks for live updates
 */
app.get('/ticks', async (req, res) => {
    try {
        const count = Math.min(parseInt(req.query.count) || 20, 100);

        const data = await fetchWithTimeout(() =>
            getRealTimeRates({
                instrument: 'xauusd',
                timeframe: 'tick',
                format: 'json',
                last: count
            })
        );

        const ticks = data.map(t => ({
            timestamp: t.timestamp,
            bidPrice: t.bidPrice,
            askPrice: t.askPrice,
            bidVolume: t.bidVolume || 0,
            askVolume: t.askVolume || 0,
        }));

        res.json(ticks);
    } catch (error) {
        console.error('[GOLD] Error fetching ticks:', error.message);
        res.status(500).json({ error: error.message });
    }
});

/**
 * GET /health - Health check
 */
app.get('/health', (req, res) => {
    const mem = process.memoryUsage();
    res.json({
        status: 'ok',
        service: 'Gold CFD Data Proxy (XAU/USD)',
        mode: 'stateless',
        uptime: Math.round(process.uptime()),
        memory: {
            rss: `${(mem.rss / 1024 / 1024).toFixed(1)}MB`,
            heapUsed: `${(mem.heapUsed / 1024 / 1024).toFixed(1)}MB`,
        },
        activeRequests,
        disclaimer: 'Data is 1-minute statistical averaging by Dukascopy, not actual exchange value'
    });
});

/**
 * GET /info - Legal disclaimer
 */
app.get('/info', (req, res) => {
    res.json({
        service: 'Gold CFD Data Proxy (XAU/USD)',
        dataSource: 'Dukascopy Bank SA',
        disclaimer: 'Gold CFD data represents 1-minute statistical averaging by Dukascopy, not the actual exchange value at a given time.',
        terms: 'This service acts as a stateless proxy. No data is stored or cached. Each user fetches their own data.',
        attribution: 'Data provided by Dukascopy Bank SA - https://www.dukascopy.com'
    });
});

// ── Graceful shutdown ──────────────────────────────────────────────────────
let server;

function gracefulShutdown(signal) {
    console.log(`\n[${signal}] Shutting down gracefully...`);
    if (server) {
        server.close(() => {
            console.log('[SHUTDOWN] Server closed');
            process.exit(0);
        });
        setTimeout(() => {
            console.error('[SHUTDOWN] Forced exit after timeout');
            process.exit(1);
        }, 10000);
    } else {
        process.exit(0);
    }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('uncaughtException', (err) => {
    console.error('[FATAL] Uncaught exception:', err.message);
    console.error(err.stack);
    logMemory('crash');
    process.exit(1);
});

process.on('unhandledRejection', (reason) => {
    console.error('[WARN] Unhandled rejection:', reason);
    logMemory('rejection');
});

server = app.listen(PORT, () => {
    logMemory('startup');
    console.log(`\n========================================`);
    console.log(`  Gold CFD Data Proxy (XAU/USD)`);
    console.log(`========================================`);
    console.log(`  Mode: STATELESS (no caching)`);
    console.log(`  Port: ${PORT}`);
    console.log(`  Max concurrent: ${MAX_CONCURRENT}`);
    console.log(`  Max ticks: ${MAX_TICK_LIMIT}`);
    console.log(`  CORS: ${ALLOWED_ORIGINS ? ALLOWED_ORIGINS.join(', ') : 'All origins (dev mode)'}`);
    console.log(`\n  Endpoints:`);
    console.log(`    GET /candles?timeframe=1m&limit=30`);
    console.log(`    GET /candles-footprint?timeframe=1m&limit=20`);
    console.log(`    GET /ticks?count=20`);
    console.log(`    GET /health`);
    console.log(`    GET /info`);
    console.log(`\n  Legal: Data provided by Dukascopy Bank SA`);
    console.log(`========================================\n`);
});
