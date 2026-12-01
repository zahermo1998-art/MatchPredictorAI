
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cron = require('node-cron');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

// تشغيل واجهة الموقع
app.use(express.static(
  path.join(__dirname, '..', 'MatchPredictorAI-Website', 'public')
));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_FOOTBALL_KEY;
const API_BASE = 'https://v3.football.api-sports.io';

let dailyCache = {
  updatedAt: null,
  fixtures: [],
  warning: null
};

async function apiGet(endpoint, params = {}) {
  if (!API_KEY) {
    throw new Error('API_FOOTBALL_KEY is not configured');
  }

  const response = await axios.get(`${API_BASE}${endpoint}`, {
    params,
    headers: { 'x-apisports-key': API_KEY },
    timeout: 20000
  });

  if (response.data.errors &&
      Object.keys(response.data.errors).length) {
    throw new Error(JSON.stringify(response.data.errors));
  }

  return response.data.response || [];
}

async function refreshDaily() {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Amman',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  const fixtures = await apiGet('/fixtures', {
    date,
    timezone: 'Asia/Amman'
  });

  const enriched = await Promise.all(
    fixtures.map(async (item) => {
      let prediction = null;

      try {
        const rows = await apiGet('/predictions', {
          fixture: item.fixture.id
        });
        prediction = rows[0] || null;
      } catch (_) {}

      return { ...item, prediction };
    })
  );

  dailyCache = {
    updatedAt: new Date().toISOString(),
    fixtures: enriched,
    warning: null
  };

  return dailyCache;
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    updatedAt: dailyCache.updatedAt
  });
});

app.get('/api/daily', async (_req, res) => {
  try {
    if (!dailyCache.updatedAt) {
      await refreshDaily();
    }
    res.json(dailyCache);
  } catch (error) {
    res.status(503).json({
      error: error.message,
      updatedAt: dailyCache.updatedAt,
      fixtures: dailyCache.fixtures
    });
  }
});

app.post('/api/refresh', async (_req, res) => {
  try {
    res.json(await refreshDaily());
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

cron.schedule(
  '0 8 * * *',
  () => refreshDaily().catch(
    err => console.error('Daily refresh failed:', err.message)
  ),
  { timezone: 'Asia/Amman' }
);

app.listen(PORT, () => {
  console.log(`Match Predictor API listening on ${PORT}`);

  refreshDaily().catch(
    err => console.error('Initial refresh failed:', err.message)
  );
});
