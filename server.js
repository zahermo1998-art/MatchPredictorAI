
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cron = require('node-cron');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();

app.use(cors());
app.use(express.json());

app.use(express.static(
  path.join(__dirname, 'MatchPredictorAI-Website', 'public')
));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.FOOTBALL_DATA_TOKEN;
const API_BASE = 'https://api.football-data.org/v4';
const TIME_ZONE = 'Asia/Amman';

const DAILY_REFRESH_MINUTES = 15;
const TEAM_CACHE_HOURS = 6;
const PROVIDER = 'football-data.org';

// ==================================================
// الاتصال بقاعدة البيانات
// ==================================================

let supabase = null;

if (process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY) {
  supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SECRET_KEY,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    }
  );
} else {
  console.warn('Supabase غير مهيأ: سيتم تشغيل الموقع دون حفظ البيانات');
}

// ==================================================
// المسابقات الاحتياطية
// ==================================================

const FALLBACK_COMPETITIONS = [
  { id: 2013, name: 'الدوري البرازيلي', code: 'BSA' },
  { id: 2016, name: 'دوري البطولة الإنجليزية', code: 'ELC' },
  { id: 2021, name: 'الدوري الإنجليزي الممتاز', code: 'PL' },
  { id: 2001, name: 'دوري أبطال أوروبا', code: 'CL' },
  { id: 2018, name: 'بطولة أمم أوروبا', code: 'EC' },
  { id: 2015, name: 'الدوري الفرنسي', code: 'FL1' },
  { id: 2002, name: 'الدوري الألماني', code: 'BL1' },
  { id: 2019, name: 'الدوري الإيطالي', code: 'SA' },
  { id: 2003, name: 'الدوري الهولندي', code: 'DED' },
  { id: 2017, name: 'الدوري البرتغالي', code: 'PPL' },
  { id: 2152, name: 'كوبا ليبرتادوريس', code: 'CLI' },
  { id: 2014, name: 'الدوري الإسباني', code: 'PD' },
  { id: 2000, name: 'كأس العالم', code: 'WC' }
];

// ==================================================
// التخزين المؤقت
// ==================================================

let dailyCache = {
  updatedAt: null,
  fixtures: [],
  warning: null,
  source: PROVIDER,
  sourceCount: 0,
  competitionsChecked: 0,
  availableCompetitions: [],
  database: {
    configured: Boolean(supabase),
    saved: false,
    message: supabase ? 'لم تتم المزامنة بعد' : 'قاعدة البيانات غير مهيأة'
  }
};

let competitionsCache = {
  updatedAt: null,
  list: []
};

let refreshPromise = null;
const teamStatsCache = new Map();

// ==================================================
// أدوات مساعدة
// ==================================================

function getAmmanDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function getApiError(error) {
  return (
    error.response?.data?.message ||
    error.response?.data?.error ||
    error.message ||
    'حدث خطأ غير معروف'
  );
}

function requireApiKey() {
  if (!API_KEY) {
    throw new Error('FOOTBALL_DATA_TOKEN غير موجود في إعدادات Render');
  }
}

function apiConfig() {
  return {
    headers: { 'X-Auth-Token': API_KEY },
    timeout: 25000
  };
}

// ==================================================
// جلب المسابقات
// ==================================================

async function getAvailableCompetitions(force = false) {
  requireApiKey();

  const cacheAge = competitionsCache.updatedAt
    ? Date.now() - new Date(competitionsCache.updatedAt).getTime()
    : Infinity;

  if (
    !force &&
    competitionsCache.list.length > 0 &&
    cacheAge < 24 * 60 * 60 * 1000
  ) {
    return competitionsCache.list;
  }

  try {
    const response = await axios.get(
      `${API_BASE}/competitions`,
      apiConfig()
    );

    const competitions = (response.data.competitions || [])
      .filter(item => item.code)
      .map(item => ({
        id: item.id,
        name: item.name,
        code: item.code,
        type: item.type || null,
        area: item.area?.name || null
      }));

    if (!competitions.length) {
      throw new Error('لم يرجع المصدر أي مسابقات');
    }

    competitionsCache = {
      updatedAt: new Date().toISOString(),
      list: competitions
    };

    return competitions;
  } catch (error) {
    console.error('Competitions request failed:', getApiError(error));

    if (competitionsCache.list.length) {
      return competitionsCache.list;
    }

    return FALLBACK_COMPETITIONS;
  }
}

// ==================================================
// تحويل المباراة
// ==================================================

function normalizeMatch(match) {
  return {
    fixture: {
      id: match.id,
      date: match.utcDate,
      status: { long: match.status }
    },
    league: {
      id: match.competition?.id,
      name: match.competition?.name || 'غير محدد',
      code: match.competition?.code || null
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
      home: match.score?.fullTime?.home ?? null,
      away: match.score?.fullTime?.away ?? null
    },
    prediction: null
  };
}

// ==================================================
// حفظ البيانات في Supabase
// ==================================================

async function saveDailyToDatabase(rawMatches, competitions) {
  if (!supabase) {
    return {
      configured: false,
      saved: false,
      message: 'قاعدة البيانات غير مهيأة'
    };
  }

  if (!rawMatches.length) {
    return {
      configured: true,
      saved: true,
      message: 'لا توجد مباريات لحفظها في هذا التحديث',
      matchesSaved: 0
    };
  }

  // حفظ المسابقات
  const competitionRows = competitions.map(item => ({
    provider: PROVIDER,
    external_id: String(item.id),
    name: item.name,
    country: item.area || null,
    competition_type: item.type || null
  }));

  const { data: savedCompetitions, error: competitionError } =
    await supabase
      .from('competitions')
      .upsert(competitionRows, {
        onConflict: 'provider,external_id'
      })
      .select('id,external_id');

  if (competitionError) throw competitionError;

  const competitionIds = new Map(
    (savedCompetitions || []).map(item => [
      String(item.external_id),
      item.id
    ])
  );

  // جمع الفرق دون تكرار
  const teamsMap = new Map();

  for (const match of rawMatches) {
    for (const team of [match.homeTeam, match.awayTeam]) {
      if (!team?.id) continue;

      teamsMap.set(String(team.id), {
        provider: PROVIDER,
        external_id: String(team.id),
        name: team.name || 'غير محدد',
        country: team.area?.name || null,
        logo_url: team.crest || null
      });
    }
  }

  const teamRows = [...teamsMap.values()];
  let savedTeams = [];

  if (teamRows.length) {
    const { data, error } = await supabase
      .from('teams')
      .upsert(teamRows, {
        onConflict: 'provider,external_id'
      })
      .select('id,external_id');

    if (error) throw error;
    savedTeams = data || [];
  }

  const teamIds = new Map(
    savedTeams.map(item => [
      String(item.external_id),
      item.id
    ])
  );

  // تجهيز المباريات وربطها بالمسابقات والفرق
  const matchRows = rawMatches
    .filter(match =>
      match.id &&
      match.homeTeam?.id &&
      match.awayTeam?.id &&
      match.utcDate &&
      competitionIds.has(String(match.competition?.id)) &&
      teamIds.has(String(match.homeTeam.id)) &&
      teamIds.has(String(match.awayTeam.id))
    )
    .map(match => ({
      provider: PROVIDER,
      external_id: String(match.id),
      competition_id: competitionIds.get(String(match.competition.id)),
      home_team_id: teamIds.get(String(match.homeTeam.id)),
      away_team_id: teamIds.get(String(match.awayTeam.id)),
      kickoff_at: match.utcDate,
      status: match.status || 'UNKNOWN',
      home_score: match.score?.fullTime?.home ?? null,
      away_score: match.score?.fullTime?.away ?? null,
      venue: match.venue || null,
      match_data: match
    }));

  if (matchRows.length) {
    const { error } = await supabase
      .from('matches')
      .upsert(matchRows, {
        onConflict: 'provider,external_id'
      });

    if (error) throw error;
  }

  return {
    configured: true,
    saved: true,
    message: 'تمت مزامنة البيانات بنجاح',
    competitionsSaved: competitionRows.length,
    teamsSaved: teamRows.length,
    matchesSaved: matchRows.length
  };
}

// ==================================================
// تحديث مباريات اليوم
// ==================================================

async function refreshDaily(force = false) {
  if (refreshPromise && !force) return refreshPromise;

  refreshPromise = (async () => {
    requireApiKey();

    const date = getAmmanDate();
    const competitions = await getAvailableCompetitions();

    const competitionCodes = competitions
      .map(item => item.code)
      .filter(Boolean);

    if (!competitionCodes.length) {
      throw new Error('لم يتم العثور على رموز المسابقات');
    }

    const response = await axios.get(
      `${API_BASE}/matches`,
      {
        params: {
          date,
          competitions: competitionCodes.join(','),
          limit: 500
        },
        ...apiConfig()
      }
    );

    const rawMatches = response.data.matches || [];

    const uniqueMatches = Array.from(
      new Map(rawMatches.map(match => [match.id, match])).values()
    );

    const fixtures = uniqueMatches
      .map(normalizeMatch)
      .sort((a, b) =>
        new Date(a.fixture.date) - new Date(b.fixture.date)
      );

    dailyCache = {
      ...dailyCache,
      updatedAt: new Date().toISOString(),
      fixtures,
      source: PROVIDER,
      sourceCount: rawMatches.length,
      competitionsChecked: competitionCodes.length,
      availableCompetitions: competitions.map(item => ({
        id: item.id,
        name: item.name,
        code: item.code,
        area: item.area
      })),
      resultSet: {
        count: response.data.resultSet?.count ?? rawMatches.length,
        competitions: response.data.resultSet?.competitions || null,
        first: response.data.resultSet?.first || null,
        last: response.data.resultSet?.last || null,
        played: response.data.resultSet?.played ?? null
      },
      filters: response.data.filters || {},
      warning: fixtures.length === 0
        ? `لم يعثر المصدر على مباريات بتاريخ ${date}`
        : null
    };

    // فشل قاعدة البيانات لا يوقف تحديث الموقع
    try {
      dailyCache.database = await saveDailyToDatabase(
        uniqueMatches,
        competitions
      );
    } catch (dbError) {
      console.error('Supabase save failed:', getApiError(dbError));

      dailyCache.database = {
        configured: Boolean(supabase),
        saved: false,
        message: 'تعذر حفظ البيانات في قاعدة البيانات'
      };
    }

    console.log(`Daily matches updated: ${fixtures.length}`);

    return dailyCache;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

// ==================================================
// إحصائيات الفرق
// ==================================================

async function getTeamStats(teamId) {
  requireApiKey();

  if (!teamId) throw new Error('معرّف الفريق غير متوفر');

  const cached = teamStatsCache.get(teamId);

  if (
    cached &&
    Date.now() - cached.time < TEAM_CACHE_HOURS * 60 * 60 * 1000
  ) {
    return cached.data;
  }

  const dateTo = new Date();
  const dateFrom = new Date();
  dateFrom.setDate(dateFrom.getDate() - 365);

  const formatDate = date => date.toISOString().slice(0, 10);

  const response = await axios.get(
    `${API_BASE}/teams/${teamId}/matches`,
    {
      params: {
        dateFrom: formatDate(dateFrom),
        dateTo: formatDate(dateTo),
        status: 'FINISHED',
        limit: 100
      },
      ...apiConfig()
    }
  );

  const matches = (response.data.matches || [])
    .filter(match =>
      match.status === 'FINISHED' &&
      match.score?.fullTime?.home != null &&
      match.score?.fullTime?.away != null
    )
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

function calculateTeamPerformance(matches, teamId) {
  if (!matches?.length) return null;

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

// ==================================================
// نموذج بواسون
// ==================================================

function poissonProbability(lambda, goals) {
  let factorial = 1;

  for (let i = 2; i <= goals; i++) factorial *= i;

  return Math.exp(-lambda) * Math.pow(lambda, goals) / factorial;
}

function classifyRisk(probability) {
  if (probability >= 0.75) return 'منخفضة نسبياً';
  if (probability >= 0.60) return 'متوسطة';
  return 'مرتفعة';
}

function calculateBetMarkets(homeStats, awayStats) {
  if (!homeStats || !awayStats) {
    throw new Error('بيانات الفرق غير كافية للتحليل');
  }

  const homeLambda = Math.max(
    0.2,
    (homeStats.averageScored + awayStats.averageConceded) / 2
  );

  const awayLambda = Math.max(
    0.2,
    (awayStats.averageScored + homeStats.averageConceded) / 2
  );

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
  let totalProbability = 0;

  for (let h = 0; h <= 12; h++) {
    for (let a = 0; a <= 12; a++) {
      const p =
        poissonProbability(homeLambda, h) *
        poissonProbability(awayLambda, a);

      totalProbability += p;

      if (h > a) homeWin += p;
      else if (h === a) draw += p;
      else awayWin += p;

      if (h + a >= 1) over05 += p;
      if (h + a >= 2) over15 += p;
      if (h + a >= 3) over25 += p;
      if (h + a >= 4) over35 += p;

      if (h > 0 && a > 0) btts += p;
      if (h > 0) homeScores += p;
      if (a > 0) awayScores += p;
    }
  }

  const normalize = value =>
    totalProbability > 0 ? value / totalProbability : 0;

  const pct = value =>
    Number((normalize(value) * 100).toFixed(1));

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
      under05: pct(totalProbability - over05),
      over15: pct(over15),
      under15: pct(totalProbability - over15),
      over25: pct(over25),
      under25: pct(totalProbability - over25),
      over35: pct(over35),
      under35: pct(totalProbability - over35)
    },
    bothTeamsToScore: {
      yes: pct(btts),
      no: pct(totalProbability - btts)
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
      homeWin: classifyRisk(normalize(homeWin)),
      draw: classifyRisk(normalize(draw)),
      awayWin: classifyRisk(normalize(awayWin)),
      over25: classifyRisk(normalize(over25)),
      under25: classifyRisk(normalize(totalProbability - over25)),
      bothTeamsScore: classifyRisk(normalize(btts))
    },
    note: 'هذه احتمالات إحصائية تقديرية وليست ضماناً لنتائج المباريات أو الأرباح'
  };
}

// ==================================================
// فحص الخدمة وقاعدة البيانات
// ==================================================

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    website: 'صوفرا كوره',
    source: PROVIDER,
    updatedAt: dailyCache.updatedAt,
    matchesCount: dailyCache.fixtures.length,
    competitionsCount: dailyCache.competitionsChecked
  });
});

app.get('/api/db-status', async (_req, res) => {
  if (!supabase) {
    return res.status(503).json({
      ok: false,
      configured: false,
      message: 'إعدادات Supabase غير مكتملة'
    });
  }

  try {
    const { error } = await supabase
      .from('competitions')
      .select('id', { head: true, count: 'exact' });

    if (error) throw error;

    res.json({
      ok: true,
      configured: true,
      connected: true,
      message: 'الاتصال بقاعدة البيانات ناجح'
    });
  } catch (error) {
    console.error('Database status error details:', {
  type: typeof error,
  value: String(error),
  json: JSON.stringify(
    error,
    Object.getOwnPropertyNames(Object(error))
  ),
  message: error?.message,
  code: error?.code,
  details: error?.details,
  hint: error?.hint,
  stack: error?.stack
});
  }
});

// ==================================================
// مباريات اليوم
// ==================================================

app.get('/api/daily', async (_req, res) => {
  try {
    const cacheAge = dailyCache.updatedAt
      ? Date.now() - new Date(dailyCache.updatedAt).getTime()
      : Infinity;

    if (
      !dailyCache.updatedAt ||
      cacheAge > DAILY_REFRESH_MINUTES * 60 * 1000
    ) {
      await refreshDaily();
    }

    res.json(dailyCache);
  } catch (error) {
    console.error('Daily endpoint error:', getApiError(error));

    res.status(dailyCache.updatedAt ? 200 : 503).json({
      ...dailyCache,
      warning: getApiError(error),
      usingLastSuccessfulData: Boolean(dailyCache.updatedAt)
    });
  }
});

// ==================================================
// المسابقات
// ==================================================

app.get('/api/competitions', async (_req, res) => {
  try {
    const competitions = await getAvailableCompetitions(true);

    res.json({
      count: competitions.length,
      updatedAt: competitionsCache.updatedAt,
      competitions
    });
  } catch (error) {
    res.status(503).json({ error: getApiError(error) });
  }
});

// ==================================================
// تحليل مباراة
// ==================================================

app.get('/api/analyze/:matchId', async (req, res) => {
  try {
    const matchId = Number(req.params.matchId);

    if (!Number.isInteger(matchId) || matchId <= 0) {
      return res.status(400).json({ error: 'رقم المباراة غير صحيح' });
    }

    if (!dailyCache.updatedAt) await refreshDaily();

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

    const homeStats = calculateTeamPerformance(homeData.matches, homeId);
    const awayStats = calculateTeamPerformance(awayData.matches, awayId);

    if (!homeStats || !awayStats) {
      return res.status(422).json({
        error: 'لا توجد مباريات سابقة كافية لتحليل الفريقين'
      });
    }

    const analysis = calculateBetMarkets(homeStats, awayStats);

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
        explanation: 'لا يمكن إعطاء نسبة ثقة علمية قبل اختبار النموذج على نتائج تاريخية مستقلة'
      },
      note: 'الاحتمالات تقديرات إحصائية أولية وليست ضماناً لنتائج المباريات أو الأرباح'
    });
  } catch (error) {
    console.error('Analysis error:', getApiError(error));

    res.status(503).json({
      error: getApiError(error)
    });
  }
});

// ==================================================
// تحديث يدوي
// ==================================================

app.post('/api/refresh', async (_req, res) => {
  try {
    const result = await refreshDaily(true);
    res.json(result);
  } catch (error) {
    console.error('Manual refresh failed:', getApiError(error));

    res.status(503).json({
      error: getApiError(error),
      updatedAt: dailyCache.updatedAt,
      fixtures: dailyCache.fixtures
    });
  }
});

// ==================================================
// التحديث التلقائي
// ==================================================

cron.schedule(
  '*/15 * * * *',
  () => {
    refreshDaily().catch(error => {
      console.error('Scheduled refresh failed:', getApiError(error));
    });
  },
  { timezone: TIME_ZONE }
);

// ==================================================
// تشغيل الخادم
// ==================================================

app.listen(PORT, () => {
  console.log(`صوفرا كوره يعمل على المنفذ ${PORT}`);

  refreshDaily().catch(error => {
    console.error('Initial refresh failed:', getApiError(error));
  });
});
