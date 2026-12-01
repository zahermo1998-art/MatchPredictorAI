
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cron = require('node-cron');
const path = require('path');

const app = express();

app.use(cors());
app.use(express.json());

app.use(express.static(
  path.join(__dirname, 'MatchPredictorAI-Website', 'public')
));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.FOOTBALL_DATA_TOKEN;
const API_BASE = 'https://api.football-data.org/v4';

let dailyCache = {
  updatedAt: null,
  fixtures: [],
  warning: null
};

async function refreshDaily() {
  if (!API_KEY) {
    throw new Error('FOOTBALL_DATA_TOKEN is not configured');
  }

  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Amman',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  const response = await axios.get(`${API_BASE}/matches`, {
    params: { date },
    headers: { 'X-Auth-Token': API_KEY },
    timeout: 20000
  });

  const matches = response.data.matches || [];

  const fixtures = matches.map(match => ({
    fixture: {
      id: match.id,
      date: match.utcDate,
      status: {
        long: match.status
      }
    },
    league: {
      id: match.homeTeam?.id,
      name: match.homeTeam?.name || 'غير محدد'
    },
    teams: {
      home: {
        name: match.homeTeam?.name || 'غير محدد'
      },
      away: {
        id: match.awayTeam?.id,
        name: match.awayTeam?.name || 'غير محدد'
      }
    },
    goals: {
      home: match.score?.fullTime?.home,
      away: match.score?.fullTime?.away
    },
    prediction: null
  }));

  dailyCache = {
    updatedAt: new Date().toISOString(),
    fixtures,
    warning: fixtures.length
      ? null
      : 'لا توجد مباريات متاحة لهذا اليوم في المسابقات المشمولة'
  };

  return dailyCache;
}

const teamStatsCache = new Map();

async function getTeamStats(teamId) {
  if (!teamId) return null;

  const cached = teamStatsCache.get(teamId);

  if (cached && Date.now() - cached.time < 6 * 60 * 60 * 1000) {
    return cached.data;
  }

  const dateTo = new Date();
  const dateFrom = new Date();
  dateFrom.setDate(dateFrom.getDate() - 365);

  const formatDate = date =>
    date.toISOString().slice(0, 10);

  const response = await axios.get(
    `${API_BASE}/teams/${teamId}/matches`,
    {
      params: {
        dateFrom: formatDate(dateFrom),
        dateTo: formatDate(dateTo),
        status: 'FINISHED',
        limit: 100
      },
      headers: {
        'X-Auth-Token': API_KEY
      },
      timeout: 20000
    }
  );

  const matches = (response.data.matches || [])
    .filter(match => match.status === 'FINISHED')
    .sort((a, b) =>
      new Date(b.utcDate) - new Date(a.utcDate)
    )
    .slice(0, 10);

  const data = {
    matches
  };

  teamStatsCache.set(teamId, {
    time: Date.now(),
    data
  });

  return data;
}
function calculateTeamPerformance(matches, teamId) {
  if (!matches || matches.length === 0) return null;

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let goalsFor = 0;
  let goalsAgainst = 0;

  for (const match of matches) {
    const isHome = match.homeTeam.id === teamId;

    const scored = isHome
      ? match.score.fullTime.home
      : match.score.fullTime.away;

    const conceded = isHome
      ? match.score.fullTime.away
      : match.score.fullTime.home;

    if (scored == null || conceded == null) continue;

    goalsFor += scored;
    goalsAgainst += conceded;

    if (scored > conceded) wins++;
    else if (scored === conceded) draws++;
    else losses++;
  }

  const total = wins + draws + losses;

  if (!total) return null;

  return {
    matches: total,
    wins,
    draws,
    losses,
    goalsFor,
    goalsAgainst,
    averageScored: Number((goalsFor / total).toFixed(2)),
    averageConceded: Number((goalsAgainst / total).toFixed(2)),
    points: wins * 3 + draws
  };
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
      error: error.response?.data?.message || error.message,
      updatedAt: dailyCache.updatedAt,
      fixtures: dailyCache.fixtures
    });
  }
});

app.get('/api/analyze/:matchId', async (req, res) => {
  try {
    const matchId = Number(req.params.matchId);

    if (!Number.isInteger(matchId) || matchId <= 0) {
      return res.status(400).json({ error: 'رقم المباراة غير صحيح' });
    }

    const dailyMatch = dailyCache.fixtures.find(
      match => match.fixture.id === matchId
    );

    if (!dailyMatch) {
      return res.status(404).json({
        error: 'المباراة غير موجودة في قائمة مباريات اليوم'
      });
    }

    const homeId = dailyMatch.teams.home.id;
    const awayId = dailyMatch.teams.away.id;

    const [homeData, awayData] = await Promise.all([
      getTeamStats(homeId),
      getTeamStats(awayId)
    ]);

    const homeStats = calculateTeamPerformance(
      homeData.matches,
      homeId
    );

    const awayStats = calculateTeamPerformance(
      awayData.matches,
      awayId
    );

    res.json({
      matchId,
      home: {
        name: dailyMatch.teams.home.name,
        stats: homeStats
      },
      away: {
        name: dailyMatch.teams.away.name,
        stats: awayStats
      },
      note: 'تحليل إحصائي أولي وليس ضماناً لنتيجة المباراة'
    });
  } catch (error) {
    res.status(503).json({
      error: error.response?.data?.message || error.message
    });
  }
});
app.post('/api/refresh', async (_req, res) => {
  try {
    res.json(await refreshDaily());
  } catch (error) {
    res.status(503).json({
      error: error.response?.data?.message || error.message
    });
  }
});

cron.schedule(
  '0 8 * * *',
  () => refreshDaily().catch(err =>
    console.error('Daily refresh failed:', err.message)
  ),
  { timezone: 'Asia/Amman' }
);

app.listen(PORT, () => {
  console.log(`Match Predictor listening on ${PORT}`);

  refreshDaily().catch(err =>
    console.error('Initial refresh failed:', err.message)
  );
});
