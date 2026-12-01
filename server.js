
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

const teamStatsCache = new Map();

// جلب مباريات اليوم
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
      id: match.competition?.id,
      name: match.competition?.name || 'غير محدد'
    },
    teams: {
      home: {
        id: match.homeTeam?.id,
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

// جلب آخر مباريات الفريق مع تخزين مؤقت
async function getTeamStats(teamId) {
  if (!teamId) {
    throw new Error('معرّف الفريق غير متوفر');
  }

  const cached = teamStatsCache.get(teamId);

  if (
    cached &&
    Date.now() - cached.time < 6 * 60 * 60 * 1000
  ) {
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

  const data = { matches };

  teamStatsCache.set(teamId, {
    time: Date.now(),
    data
  });

  return data;
}

// حساب أداء الفريق
function calculateTeamPerformance(matches, teamId) {
  if (!matches || matches.length === 0) {
    return null;
  }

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

    if (scored == null || conceded == null) {
      continue;
    }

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

// احتمال بواسون
function poissonProbability(lambda, goals) {
  let factorial = 1;

  for (let i = 2; i <= goals; i++) {
    factorial *= i;
  }

  return (
    Math.exp(-lambda) *
    Math.pow(lambda, goals) /
    factorial
  );
}

// تصنيف المخاطرة
function classifyRisk(probability) {
  if (probability >= 0.75) return 'منخفضة نسبياً';
  if (probability >= 0.60) return 'متوسطة';
  return 'مرتفعة';
}

// حساب أسواق المراهنات
function calculateBetMarkets(homeStats, awayStats) {
  if (!homeStats || !awayStats) {
    throw new Error('بيانات الفرق غير كافية للتحليل');
  }

  const homeLambda = Math.max(
    0.2,
    (homeStats.averageScored +
      awayStats.averageConceded) / 2
  );

  const awayLambda = Math.max(
    0.2,
    (awayStats.averageScored +
      homeStats.averageConceded) / 2
  );

  const maxGoals = 10;

  let homeWin = 0;
  let draw = 0;
  let awayWin = 0;
  let over05 = 0;
  let over15 = 0;
  let over25 = 0;
  let over35 = 0;
  let btts = 0;
  let homeScores = 0;
  let awayScores = 0;

  for (let h = 0; h <= maxGoals; h++) {
    for (let a = 0; a <= maxGoals; a++) {
      const probability =
        poissonProbability(homeLambda, h) *
        poissonProbability(awayLambda, a);

      if (h > a) homeWin += probability;
      else if (h === a) draw += probability;
      else awayWin += probability;

      if (h + a >= 1) over05 += probability;
      if (h + a >= 2) over15 += probability;
      if (h + a >= 3) over25 += probability;
      if (h + a >= 4) over35 += probability;

      if (h > 0 && a > 0) btts += probability;
      if (h > 0) homeScores += probability;
      if (a > 0) awayScores += probability;
    }
  }

  const pct = value =>
    Number((value * 100).toFixed(1));

  const markets = {
    result: {
      homeWin: pct(homeWin),
      draw: pct(draw),
      awayWin: pct(awayWin)
    },

    doubleChance: {
      homeOrDraw: pct(homeWin + draw),
      awayOrDraw: pct(awayWin + draw),
      eitherTeam: pct(homeWin + awayWin)
    },

    totals: {
      over05: pct(over05),
      under05: pct(1 - over05),
      over15: pct(over15),
      under15: pct(1 - over15),
      over25: pct(over25),
      under25: pct(1 - over25),
      over35: pct(over35),
      under35: pct(1 - over35)
    },

    bothTeamsToScore: {
      yes: pct(btts),
      no: pct(1 - btts)
    },

    teamToScore: {
      home: pct(homeScores),
      away: pct(awayScores)
    }
  };

  return {
    expectedGoals: {
      home: Number(homeLambda.toFixed(2)),
      away: Number(awayLambda.toFixed(2)),
      total: Number((homeLambda + awayLambda).toFixed(2))
    },

    markets,

    risk: {
      homeWin: classifyRisk(homeWin),
      draw: classifyRisk(draw),
      awayWin: classifyRisk(awayWin),
      over25: classifyRisk(over25),
      under25: classifyRisk(1 - over25),
      bothTeamsScore: classifyRisk(btts)
    },

    note: 'المخاطرة تصنيف إرشادي مبني على الاحتمال المحسوب وليست ضماناً للربح'
  };
}

// فحص الخدمة
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    updatedAt: dailyCache.updatedAt
  });
});

// مباريات اليوم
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

// تحليل مباراة
app.get('/api/analyze/:matchId', async (req, res) => {
  try {
    const matchId = Number(req.params.matchId);

    if (!Number.isInteger(matchId) || matchId <= 0) {
      return res.status(400).json({
        error: 'رقم المباراة غير صحيح'
      });
    }

    if (!dailyCache.updatedAt) {
      await refreshDaily();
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

    if (!homeId || !awayId) {
      return res.status(400).json({
        error: 'معرّفات الفريقين غير متوفرة'
      });
    }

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

    if (!homeStats || !awayStats) {
      return res.status(422).json({
        error: 'لا توجد مباريات سابقة كافية لتحليل الفريقين'
      });
    }

    const analysis = calculateBetMarkets(
      homeStats,
      awayStats
    );

    res.json({
      matchId,

      match: {
        home: dailyMatch.teams.home.name,
        away: dailyMatch.teams.away.name,
        league: dailyMatch.league.name,
        date: dailyMatch.fixture.date
      },

      home: {
        name: dailyMatch.teams.home.name,
        stats: homeStats
      },

      away: {
        name: dailyMatch.teams.away.name,
        stats: awayStats
      },

      analysis,

      confidence: {
        status: 'غير معايرة',
        explanation: 'لا يمكن إعطاء نسبة ثقة علمية قبل اختبار النموذج على نتائج تاريخية'
      },

      note: 'الاحتمالات تقديرات إحصائية أولية وليست ضماناً لنتائج المباريات أو الأرباح'
    });

  } catch (error) {
    console.error('Analysis error:', error.message);

    res.status(503).json({
      error: error.response?.data?.message || error.message
    });
  }
});

// تحديث يدوي للمباريات
app.post('/api/refresh', async (_req, res) => {
  try {
    res.json(await refreshDaily());
  } catch (error) {
    res.status(503).json({
      error: error.response?.data?.message || error.message
    });
  }
});

// تحديث يومي الساعة 8 صباحاً بتوقيت الأردن
cron.schedule(
  '0 8 * * *',
  () => refreshDaily().catch(err =>
    console.error('Daily refresh failed:', err.message)
  ),
  { timezone: 'Asia/Amman' }
);

// تشغيل الخادم
app.listen(PORT, () => {
  console.log(`Match Predictor listening on ${PORT}`);

  refreshDaily().catch(err =>
    console.error('Initial refresh failed:', err.message)
  );
});
