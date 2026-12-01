const express = require('express');
const cors = require('cors');
const cron = require('node-cron');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_FOOTBALL_KEY;
const API_HOST = 'https://v3.football.api-sports.io';

let dailyCache = { updatedAt: null, response: null };

async function fetchDaily() {
  if (!API_KEY) throw new Error('API_FOOTBALL_KEY is not configured');
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Amman' }).format(new Date());
  const response = await fetch(`${API_HOST}/fixtures?date=${date}`, {
    headers: { 'x-apisports-key': API_KEY }
  });
  if (!response.ok) throw new Error(`API-Football returned ${response.status}`);
  const json = await response.json();
  const fixtures = (json.response || []).map(item => {
    const home = item.teams?.home?.name || 'الفريق الأول';
    const away = item.teams?.away?.name || 'الفريق الثاني';
    const status = item.fixture?.status?.short || '';
    return {
      id: item.fixture?.id,
      date: item.fixture?.date,
      league: item.league?.name,
      country: item.league?.country,
      home,
      away,
      status,
      recommendation: 'لا توجد توصية موثوقة تلقائياً؛ راجع الإحصائيات والتشكيلات قبل أي قرار.',
      confidence: null,
      risk: 'غير محدد'
    };
  });
  dailyCache = { updatedAt: new Date().toISOString(), response: { date, count: fixtures.length, fixtures } };
  return dailyCache.response;
}

app.get('/', (_req, res) => res.json({ service: 'MatchPredictorAI', status: 'running' }));
app.get('/api/daily', async (_req, res) => {
  try {
    const data = await fetchDaily();
    res.json(data);
  } catch (error) {
    if (dailyCache.response) return res.json(dailyCache.response);
    res.status(503).json({ error: error.message });
  }
});

cron.schedule('0 8 * * *', () => {
  fetchDaily().catch(err => console.error('Daily refresh failed:', err.message));
}, { timezone: 'Asia/Amman' });

app.listen(PORT, () => console.log(`MatchPredictorAI listening on ${PORT}`));
