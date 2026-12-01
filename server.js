
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cron = require('node-cron');
const path = require('path');

const app = express();

// ==========================================
// إعدادات الموقع
// ==========================================

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.FOOTBALL_DATA_TOKEN;
const API_BASE = 'https://api.football-data.org/v4';

const TIME_ZONE = 'Asia/Amman';

const DAILY_CACHE_TTL = 5 * 60 * 1000;
const TEAM_CACHE_TTL = 6 * 60 * 60 * 1000;
const COMPETITIONS_CACHE_TTL = 6 * 60 * 60 * 1000;

app.use(cors());
app.use(express.json());

app.use(express.static(
  path.join(__dirname, 'MatchPredictorAI-Website', 'public')
));

// ==========================================
// التخزين المؤقت
// ==========================================

let dailyCache = {
  date: null,
  updatedAt: null,
  fixtures: [],
  source: 'football-data.org',
  sourceCount: 0,
  resultSet: null,
  filters: null,
  warning: null
};

let competitionsCache = {
  updatedAt: null,
  competitions: []
};

const teamStatsCache = new Map();
const analysisInProgress = new Map();

let dailyRefreshPromise = null;
let competitionsRefreshPromise = null;

// ==========================================
// أدوات مساعدة
// ==========================================

// الحصول على تاريخ الأردن بصيغة YYYY-MM-DD
function getAmmanDate() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());

  const values = {};

  for (const part of parts) {
    values[part.type] = part.value;
  }

  return `${values.year}-${values.month}-${values.day}`;
}

// تحويل أخطاء API إلى رسائل واضحة
function getApiError(error) {
  const status = error.response?.status;
  const apiMessage = error.response?.data?.message;

  if (status === 401 || status === 403) {
    return 'مفتاح API غير صالح أو لا يملك صلاحية الوصول لهذه البيانات';
  }

  if (status === 429) {
    return 'تم تجاوز الحد المسموح لطلبات API. حاول بعد قليل';
  }

  if (status === 404) {
    return 'البيانات المطلوبة غير موجودة لدى المصدر';
  }

  if (status >= 500) {
    return 'مصدر بيانات المباريات يواجه مشكلة مؤقتة';
  }

  return apiMessage || error.message || 'حدث خطأ غير معروف';
}

// طلب موحد من مصدر البيانات
async function apiGet(endpoint, params = {}) {
  if (!API_KEY) {
    throw new Error('FOOTBALL_DATA_TOKEN غير موجود في إعدادات Render');
  }

  return axios.get(`${API_BASE}${endpoint}`, {
    params,
    headers: {
      'X-Auth-Token': API_KEY
    },
    timeout: 20000
  });
}

// ==========================================
// جلب مباريات اليوم
// ==========================================

async function refreshDaily(force = false) {
  const today = getAmmanDate();

  // منع تكرار طلب التحديث في نفس اللحظة
  if (dailyRefreshPromise) {
    return dailyRefreshPromise;
  }

  // استخدام التخزين المؤقت إذا كانت البيانات حديثة
  if (
    !force &&
    dailyCache.date === today &&
    dailyCache.updatedAt &&
    Date.now() - new Date(dailyCache.updatedAt).getTime() < DAILY_CACHE_TTL
  ) {
    return dailyCache;
  }

  dailyRefreshPromise = (async () => {
    try {
      const response = await apiGet('/matches', {
        date: today
      });

      const matches = response.data.matches || [];

      const fixtures = matches.map(match => ({
        fixture: {
          id: match.id,
          date: match.utcDate,
          status: {
            long: match.status,
            short: match.status
          },
          matchday: match.matchday,
          stage: match.stage
        },

        league: {
          id: match.competition?.id,
          name: match.competition?.name || 'غير محدد',
          code: match.competition?.code || null,
          emblem: match.competition?.emblem || null
        },

        teams: {
          home: {
            id: match.homeTeam?.id,
            name: match.homeTeam?.name || 'غير محدد',
            shortName: match.homeTeam?.shortName || null,
            crest: match.homeTeam?.crest || null
          },

          away: {
            id: match.awayTeam?.id,
            name: match.awayTeam?.name || 'غير محدد',
            shortName: match.awayTeam?.shortName || null,
            crest: match.awayTeam?.crest || null
          }
        },

        goals: {
          home: match.score?.fullTime?.home ?? null,
          away: match.score?.fullTime?.away ?? null
        },

        prediction: null
      }));

      // ترتيب المباريات حسب وقت بدايتها
      fixtures.sort((a, b) =>
        new Date(a.fixture.date) - new Date(b.fixture.date)
      );

      dailyCache = {
        date: today,
        updatedAt: new Date().toISOString(),
        fixtures,
        source: 'football-data.org',
        sourceCount: response.data.resultSet?.count ?? matches.length,
        resultSet: response.data.resultSet || null,
        filters: response.data.filters || null,
        warning: fixtures.length === 0
          ? 'لم يرجع مصدر البيانات أي مباريات لهذا التاريخ ضمن المسابقات المتاحة لحسابك'
          : null
      };

      return dailyCache;

    } catch (error) {
      console.error('Daily refresh error:', getApiError(error));

      // الاحتفاظ بآخر بيانات سليمة عند فشل التحديث
      dailyCache = {
        ...dailyCache,
        warning: getApiError(error)
      };

      throw error;

    } finally {
      dailyRefreshPromise = null;
    }
  })();

  return dailyRefreshPromise;
}

// ==========================================
// جلب المسابقات المتاحة للحساب
// ==========================================

async function getCompetitions(force = false) {
  if (
    !force &&
    competitionsCache.updatedAt &&
    Date.now() - new Date(competitionsCache.updatedAt).getTime()
      < COMPETITIONS_CACHE_TTL
  ) {
    return competitionsCache;
  }

  if (competitionsRefreshPromise) {
    return competitionsRefreshPromise;
  }

  competitionsRefreshPromise = (async () => {
    try {
      const response = await apiGet('/competitions');

      const competitions = (response.data.competitions || []).map(c => ({
        id: c.id,
        name: c.name,
        code: c.code,
        type: c.type,
        plan: c.plan,
        area: c.area?.name || null
      }));

      competitionsCache = {
        updatedAt: new Date().toISOString(),
        count: competitions.length,
        competitions
      };

      return competitionsCache;

    } finally {
      competitionsRefreshPromise = null;
    }
  })();

  return competitionsRefreshPromise;
}

// ==========================================
// جلب آخر مباريات الفريق
// ==========================================

async function getTeamStats(teamId) {
  if (!teamId) {
    throw new Error('معرّف الفريق غير متوفر');
  }

  const cached = teamStatsCache.get(teamId);

  if (
    cached &&
    Date.now() - cached.time < TEAM_CACHE_TTL
  ) {
    return cached.data;
  }

  const dateTo = new Date();
  const dateFrom = new Date();

  dateFrom.setDate(dateFrom.getDate() - 365);

  const formatDate = date =>
    date.toISOString().slice(0, 10);

  const response = await apiGet(
    `/teams/${teamId}/matches`,
    {
      dateFrom: formatDate(dateFrom),
      dateTo: formatDate(dateTo),
      status: 'FINISHED',
      limit: 100
    }
  );

  const matches = (response.data.matches || [])
    .filter(match => match.status === 'FINISHED')
    .sort((a, b) =>
      new Date(b.utcDate) - new Date(a.utcDate)
    )
    .slice(0, 10);

  const data = {
    matches,
    sourceCount: response.data.resultSet?.count ?? matches.length
  };

  teamStatsCache.set(teamId, {
    time: Date.now(),
    data
  });

  return data;
}

// ==========================================
// حساب أداء الفريق
// ==========================================

function calculateTeamPerformance(matches, teamId) {
  if (!matches || matches.length === 0) {
    return null;
  }

  let wins = 0;
  let draws = 0;
  let losses = 0;

  let goalsFor = 0;
  let goalsAgainst = 0;

  const form = [];

  for (const match of matches) {
    const isHome = Number(match.homeTeam?.id) === Number(teamId);

    const homeGoals = match.score?.fullTime?.home;
    const awayGoals = match.score?.fullTime?.away;

    if (homeGoals == null || awayGoals == null) {
      continue;
    }

    const scored = isHome ? homeGoals : awayGoals;
    const conceded = isHome ? awayGoals : homeGoals;

    goalsFor += scored;
    goalsAgainst += conceded;

    if (scored > conceded) {
      wins++;
      form.push('W');
    } else if (scored === conceded) {
      draws++;
      form.push('D');
    } else {
      losses++;
      form.push('L');
    }
  }

  const total = wins + draws + losses;

  if (!total) {
    return null;
  }

  return {
    matches: total,

    wins,
    draws,
    losses,

    goalsFor,
    goalsAgainst,

    averageScored: Number((goalsFor / total).toFixed(2)),
    averageConceded: Number((goalsAgainst / total).toFixed(2)),

    points: wins * 3 + draws,

    form: form.slice(0, 5).join(' - '),

    lastFive: {
      wins: form.slice(0, 5).filter(x => x === 'W').length,
      draws: form.slice(0, 5).filter(x => x === 'D').length,
      losses: form.slice(0, 5).filter(x => x === 'L').length
    }
  };
}

// ==========================================
// نموذج بواسون الإحصائي
// ==========================================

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

// ==========================================
// تصنيف المخاطرة
// ==========================================

function classifyRisk(probability) {
  if (probability >= 0.75) return 'منخفضة نسبياً';
  if (probability >= 0.60) return 'متوسطة';
  return 'مرتفعة';
}

// ==========================================
// حساب أسواق المباراة
// ==========================================

function calculateBetMarkets(homeStats, awayStats) {
  if (!homeStats || !awayStats) {
    throw new Error('بيانات الفرق غير كافية للتحليل');
  }

  // تقدير الأهداف المتوقع
  const homeLambda = Math.max(
    0.2,
    (homeStats.averageScored + awayStats.averageConceded) / 2
  );

  const awayLambda = Math.max(
    0.2,
    (awayStats.averageScored + homeStats.averageConceded) / 2
  );

  const maxGoals = 12;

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

      if (h > a) {
        homeWin += probability;
      } else if (h === a) {
        draw += probability;
      } else {
        awayWin += probability;
      }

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

    note: 'تصنيف المخاطرة إرشادي فقط، والاحتمالات تقديرات إحصائية وليست ضماناً للنتيجة أو الربح'
  };
}

// ==========================================
// فحص حالة الخدمة
// ==========================================

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    name: 'صوفرا كوره',
    date: getAmmanDate(),
    updatedAt: dailyCache.updatedAt,
    matchesCount: dailyCache.fixtures.length,
    apiConfigured: Boolean(API_KEY)
  });
});

// ==========================================
// مباريات اليوم
// ==========================================

app.get('/api/daily', async (_req, res) => {
  try {
    const data = await refreshDaily();
    res.json(data);

  } catch (error) {
    res.status(503).json({
      error: getApiError(error),
      date: dailyCache.date,
      updatedAt: dailyCache.updatedAt,
      fixtures: dailyCache.fixtures,
      sourceCount: dailyCache.sourceCount
    });
  }
});

// ==========================================
// المسابقات المتاحة للحساب
// ==========================================

app.get('/api/competitions', async (_req, res) => {
  try {
    res.json(await getCompetitions());

  } catch (error) {
    res.status(503).json({
      error: getApiError(error)
    });
  }
});

// ==========================================
// تشخيص مصدر البيانات
// ==========================================

app.get('/api/diagnostics', async (_req, res) => {
  try {
    const [daily, competitions] = await Promise.all([
      refreshDaily(),
      getCompetitions()
    ]);

    res.json({
      website: 'صوفرا كوره',

      date: getAmmanDate(),

      source: 'football-data.org',

      dailyMatches: {
        count: daily.fixtures.length,
        sourceCount: daily.sourceCount,
        updatedAt: daily.updatedAt,
        warning: daily.warning,
        resultSet: daily.resultSet,
        filters: daily.filters
      },

      availableCompetitions: {
        count: competitions.count,
        updatedAt: competitions.updatedAt,
        list: competitions.competitions
      }
    });

  } catch (error) {
    res.status(503).json({
      error: getApiError(error),
      dailyMatchesCount: dailyCache.fixtures.length
    });
  }
});

// ==========================================
// تحليل مباراة
// ==========================================

async function performAnalysis(matchId) {
  const daily = await refreshDaily();

  const dailyMatch = daily.fixtures.find(
    match => Number(match.fixture.id) === Number(matchId)
  );

  if (!dailyMatch) {
    const error = new Error('المباراة غير موجودة في قائمة مباريات اليوم');
    error.statusCode = 404;
    throw error;
  }

  const homeId = dailyMatch.teams.home.id;
  const awayId = dailyMatch.teams.away.id;

  if (!homeId || !awayId) {
    const error = new Error('معرّفات الفريقين غير متوفرة');
    error.statusCode = 400;
    throw error;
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
    const error = new Error(
      'لا توجد مباريات سابقة كافية لتحليل الفريقين'
    );

    error.statusCode = 422;
    throw error;
  }

  const analysis = calculateBetMarkets(
    homeStats,
    awayStats
  );

  return {
    matchId,

    match: {
      home: dailyMatch.teams.home.name,
      away: dailyMatch.teams.away.name,
      league: dailyMatch.league.name,
      date: dailyMatch.fixture.date,
      status: dailyMatch.fixture.status.long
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
      explanation: 'النموذج لم يخضع بعد لاختبارات تاريخية كافية لقياس دقة توقعاته'
    },

    methodology: {
      model: 'Poisson',
      matchesPerTeam: 10,
      dataSource: 'football-data.org',
      note: 'يعتمد التحليل على متوسط التسجيل والاستقبال في آخر المباريات المتاحة، ولا يتضمن حالياً الإصابات أو التشكيلات أو ظروف المباراة'
    },

    note: 'الاحتمالات تقديرات إحصائية وليست ضماناً لنتائج المباريات أو الأرباح'
  };
}

app.get('/api/analyze/:matchId', async (req, res) => {
  const matchId = Number(req.params.matchId);

  if (!Number.isInteger(matchId) || matchId <= 0) {
    return res.status(400).json({
      error: 'رقم المباراة غير صحيح'
    });
  }

  try {
    // منع تنفيذ نفس التحليل عدة مرات بالتزامن
    if (!analysisInProgress.has(matchId)) {
      const promise = performAnalysis(matchId);

      analysisInProgress.set(matchId, promise);

      promise.finally(() => {
        analysisInProgress.delete(matchId);
      }).catch(() => {});
    }

    const result = await analysisInProgress.get(matchId);

    res.json(result);

  } catch (error) {
    console.error('Analysis error:', getApiError(error));

    res.status(error.statusCode || 503).json({
      error: getApiError(error)
    });
  }
});

// ==========================================
// تحديث يدوي للمباريات
// ==========================================

app.post('/api/refresh', async (_req, res) => {
  try {
    const data = await refreshDaily(true);
    res.json(data);

  } catch (error) {
    res.status(503).json({
      error: getApiError(error)
    });
  }
});

// ==========================================
// تنظيف التخزين المؤقت عند الحاجة
// ==========================================

app.post('/api/clear-cache', (_req, res) => {
  teamStatsCache.clear();

  competitionsCache = {
    updatedAt: null,
    competitions: []
  };

  res.json({
    success: true,
    message: 'تم مسح التخزين المؤقت'
  });
});

// ==========================================
// التحديث التلقائي
// ==========================================

// تحديث المباريات كل 15 دقيقة
cron.schedule(
  '*/15 * * * *',
  () => {
    refreshDaily(true).catch(error =>
      console.error('Scheduled refresh failed:', getApiError(error))
    );
  },
  {
    timezone: TIME_ZONE
  }
);

// ==========================================
// تشغيل الموقع
// ==========================================

app.listen(PORT, () => {
  console.log(`صوفرا كوره يعمل على المنفذ ${PORT}`);

  refreshDaily(true).catch(error =>
    console.error('Initial refresh failed:', getApiError(error))
  );
});
