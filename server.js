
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

// إعدادات نموذج التحليل
const HISTORY_MATCHES = 10;
const MINIMUM_HISTORY_MATCHES = 3;
const HOME_ADVANTAGE = 1.08;
const AWAY_FACTOR = 0.92;
const GOALS_PRIOR = 1.35;
const PRIOR_WEIGHT = 3;
const MAX_GOALS = 12;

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
  console.warn('Supabase غير مهيأ: سيعمل الموقع دون حفظ البيانات');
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
const backtestCache = new Map();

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

function roundNumber(value, digits = 2) {
  return Number(value.toFixed(digits));
}

function calculateCalibration(predictions) {
  const bins = [
  { min: 0.3, max: 0.4, label: '30-40%' },
  { min: 0.4, max: 0.5, label: '40-50%' },
  { min: 0.5, max: 0.6, label: '50-60%' },
  { min: 0.6, max: 0.7, label: '60-70%' },
  { min: 0.7, max: 0.8, label: '70-80%' },
  { min: 0.8, max: 0.9, label: '80-90%' },
  { min: 0.9, max: 1.001, label: '90-100%' }
];

  const valid = predictions.filter(item =>
    Number.isFinite(item.predictedConfidence) &&
    typeof item.confidenceCorrect === 'boolean'
  );

  if (!valid.length) {
    return {
      available: false,
      reason: 'لا توجد بيانات كافية لحساب المعايرة'
    };
  }

  let weightedCalibrationError = 0;

  const confidenceBins = bins.map(bin => {
    const items = valid.filter(item =>
      item.predictedConfidence >= bin.min &&
      item.predictedConfidence < bin.max
    );

    const count = items.length;

    if (!count) {
      return {
        range: bin.label,
        matches: 0,
        averageConfidence: null,
        actualAccuracy: null,
        calibrationError: null
      };
    }

    const averageConfidence = items.reduce(
      (sum, item) => sum + item.predictedConfidence,
      0
    ) / count;

    const actualAccuracy = items.filter(
      item => item.confidenceCorrect
    ).length / count;

    const error = Math.abs(
      averageConfidence - actualAccuracy
    );

    weightedCalibrationError += (count / valid.length) * error;

    return {
      range: bin.label,
      matches: count,
      averageConfidence: roundNumber(
        averageConfidence * 100,
        2
      ),
      actualAccuracy: roundNumber(
        actualAccuracy * 100,
        2
      ),
      calibrationError: roundNumber(
        error * 100,
        2
      )
    };
  });

  const correct = valid.filter(
    item => item.confidenceCorrect
  );

  const incorrect = valid.filter(
    item => !item.confidenceCorrect
  );

  const averageConfidence = items =>
    items.length
      ? roundNumber(
          items.reduce(
            (sum, item) => sum + item.predictedConfidence,
            0
          ) / items.length * 100,
          2
        )
      : null;

  return {
    available: true,
    testedPredictions: valid.length,

    averageConfidence: averageConfidence(valid),

    correctPredictions: {
      count: correct.length,
      averageConfidence: averageConfidence(correct)
    },

    incorrectPredictions: {
      count: incorrect.length,
      averageConfidence: averageConfidence(incorrect)
    },

    expectedCalibrationError: roundNumber(
      weightedCalibrationError * 100,
      2
    ),

    confidenceBins
  };
}


function calculateConfidenceThresholds(predictions) {
  const thresholds = [0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70];

  return thresholds.map(threshold => {
    const eligible = predictions.filter(item =>
      Number.isFinite(item.predictedConfidence) &&
      typeof item.confidenceCorrect === 'boolean' &&
      item.predictedConfidence >= threshold
    );

    const matches = eligible.length;

    const correct = eligible.filter(
      item => item.confidenceCorrect
    ).length;

    return {
      threshold: roundNumber(threshold * 100, 0),
      matches,
      correct,
      accuracy: matches > 0
        ? roundNumber((correct / matches) * 100, 2)
        : null,
      coverage: predictions.length > 0
        ? roundNumber((matches / predictions.length) * 100, 2)
        : 0
    };
  });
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

  if (!teamId) {
    throw new Error('معرّف الفريق غير متوفر');
  }

  const cacheKey = String(teamId);
  const cached = teamStatsCache.get(cacheKey);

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
    .slice(0, HISTORY_MATCHES);

  const data = { matches };

  teamStatsCache.set(cacheKey, {
    time: Date.now(),
    data
  });

  return data;
}

// ==================================================
// تحليل أداء الفريق مع وزن أكبر للمباريات الحديثة
// ==================================================

function calculateTeamPerformance(matches, teamId) {
  if (!Array.isArray(matches) || !matches.length) {
    return null;
  }

  let wins = 0;
  let draws = 0;
  let losses = 0;

  let goalsFor = 0;
  let goalsAgainst = 0;

  let weightedGoalsFor = 0;
  let weightedGoalsAgainst = 0;
  let totalWeight = 0;
  let weightedPoints = 0;

  const form = [];

  matches.forEach((match, index) => {
    const homeId = String(match.homeTeam?.id);
    const isHome = homeId === String(teamId);

    const scored = isHome
      ? match.score.fullTime.home
      : match.score.fullTime.away;

    const conceded = isHome
      ? match.score.fullTime.away
      : match.score.fullTime.home;

    if (scored == null || conceded == null) return;

    const weight = Math.exp(-index / 5);

    goalsFor += scored;
    goalsAgainst += conceded;

    weightedGoalsFor += scored * weight;
    weightedGoalsAgainst += conceded * weight;
    totalWeight += weight;

    let points = 0;
    let result = 'D';

    if (scored > conceded) {
      wins++;
      points = 3;
      result = 'W';
    } else if (scored === conceded) {
      draws++;
      points = 1;
      result = 'D';
    } else {
      losses++;
      result = 'L';
    }

    weightedPoints += points * weight;
    form.push(result);
  });

  const total = wins + draws + losses;

  if (total < MINIMUM_HISTORY_MATCHES || totalWeight <= 0) {
    return null;
  }

  // تنعيم المعدلات لتقليل أثر العينات الصغيرة
  const averageScored = (
    weightedGoalsFor + GOALS_PRIOR * PRIOR_WEIGHT
  ) / (totalWeight + PRIOR_WEIGHT);

  const averageConceded = (
    weightedGoalsAgainst + GOALS_PRIOR * PRIOR_WEIGHT
  ) / (totalWeight + PRIOR_WEIGHT);

  const averagePoints = weightedPoints / totalWeight;

  return {
    matches: total,
    wins,
    draws,
    losses,
    goalsFor,
    goalsAgainst,
    averageScored: roundNumber(averageScored),
    averageConceded: roundNumber(averageConceded),
    averagePoints: roundNumber(averagePoints),
    points: wins * 3 + draws,
    winRate: roundNumber((wins / total) * 100, 1),
    form: form.slice(0, 5)
  };
}

// ==================================================
// توزيع بواسون
// ==================================================

function poissonProbability(lambda, goals) {
  if (lambda < 0 || goals < 0) return 0;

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

function classifyRisk(probability) {
  if (probability >= 0.75) return 'منخفضة نسبياً';
  if (probability >= 0.60) return 'متوسطة';
  return 'مرتفعة';
}

// ==================================================
// محرك تحليل المباراة
// ==================================================

function calculateMatchMarkets(homeStats, awayStats) {
  if (!homeStats || !awayStats) {
    throw new Error('بيانات الفرق غير كافية للتحليل');
  }

  // تقدير الأهداف مع مراعاة قوة الهجوم والدفاع
  const homeLambda = Math.max(
    0.2,
    (
      (homeStats.averageScored + awayStats.averageConceded) / 2
    ) * HOME_ADVANTAGE
  );

  const awayLambda = Math.max(
    0.2,
    (
      (awayStats.averageScored + homeStats.averageConceded) / 2
    ) * AWAY_FACTOR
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
  const scorelines = [];

  for (let h = 0; h <= MAX_GOALS; h++) {
    for (let a = 0; a <= MAX_GOALS; a++) {
      const probability =
        poissonProbability(homeLambda, h) *
        poissonProbability(awayLambda, a);

      totalProbability += probability;

      scorelines.push({
        home: h,
        away: a,
        probability
      });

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

  const normalize = value =>
    totalProbability > 0 ? value / totalProbability : 0;

  const pct = value =>
    roundNumber(normalize(value) * 100, 1);

  const markets = {
    result: {
      homeWin: pct(homeWin),
      draw: pct(draw),
      awayWin: pct(awayWin)
    },

    doubleChance: {
      homeOrDraw: pct(homeWin + draw),
      awayOrDraw: pct(awayWin + draw),
      homeOrAway: pct(homeWin + awayWin)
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

  // أعلى خمس نتائج دقيقة حسب الاحتمال
  const mostLikelyScores = scorelines
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 5)
    .map(item => ({
      score: `${item.home}-${item.away}`,
      probability: roundNumber(
        normalize(item.probability) * 100,
        2
      )
    }));

  return {
    expectedGoals: {
      home: roundNumber(homeLambda),
      away: roundNumber(awayLambda),
      total: roundNumber(homeLambda + awayLambda)
    },

    markets,

    mostLikelyScores,

    risk: {
      homeWin: classifyRisk(normalize(homeWin)),
      draw: classifyRisk(normalize(draw)),
      awayWin: classifyRisk(normalize(awayWin)),
      over25: classifyRisk(normalize(over25)),
      under25: classifyRisk(normalize(totalProbability - over25)),
      bothTeamsScore: classifyRisk(normalize(btts))
    },

    modelInfo: {
      name: 'Poisson Statistical Model',
      historyMatches: HISTORY_MATCHES,
      minimumHistoryMatches: MINIMUM_HISTORY_MATCHES,
      recencyWeighting: true,
      homeAdvantage: HOME_ADVANTAGE,
      calibrated: false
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
      connected: false,
      message: 'إعدادات Supabase غير مكتملة'
    });
  }

  try {
    const { data, error } = await supabase
      .from('competitions')
      .select('id')
      .limit(1);

    if (error) throw error;

    return res.json({
      ok: true,
      configured: true,
      connected: true,
      tableAccessible: true,
      message: 'الاتصال بقاعدة البيانات ناجح'
    });

  } catch (error) {
    console.error('Supabase diagnostic:', {
      name: error?.name,
      message: error?.message,
      code: error?.code,
      details: error?.details,
      hint: error?.hint,
      status: error?.status
    });

    return res.status(503).json({
      ok: false,
      configured: true,
      connected: false,
      error: {
        name: error?.name || null,
        message: error?.message || null,
        code: error?.code || null,
        details: error?.details || null,
        hint: error?.hint || null,
        status: error?.status || null
      }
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
    res.status(503).json({
      error: getApiError(error)
    });
  }
});

// ==================================================


// ==================================================
// الاختبار التاريخي للنموذج - إصدار محسّن
// ==================================================

app.get('/api/backtest', async (req, res) => {
  try {
    requireApiKey();

    const competitionCode = String(req.query.competition || 'PL')
      .trim()
      .toUpperCase();

    const season = String(
      req.query.season || new Date().getUTCFullYear()
    ).trim();

    if (!/^[A-Z0-9]{2,5}$/.test(competitionCode)) {
      return res.status(400).json({
        ok: false,
        error: 'رمز المسابقة غير صحيح'
      });
    }

    if (!/^\d{4}$/.test(season)) {
      return res.status(400).json({
        ok: false,
        error: 'السنة غير صحيحة، استخدم صيغة مثل 2026'
      });
    }

    const competitions = await getAvailableCompetitions();

    const selectedCompetition = competitions.find(
      item => item.code === competitionCode
    );

    if (!selectedCompetition) {
      return res.status(400).json({
        ok: false,
        error: 'المسابقة غير متاحة ضمن صلاحيات حساب المصدر',
        availableCompetitions: competitions.map(item => item.code)
      });
    }

    const cacheKey = `${competitionCode}-${season}`;
    const cached = backtestCache.get(cacheKey);

    if (cached && Date.now() - cached.time < 6 * 60 * 60 * 1000) {
      return res.json({
        ...cached.data,
        cached: true
      });
    }

    const response = await axios.get(
      `${API_BASE}/competitions/${competitionCode}/matches`,
      {
        params: {
          season,
          status: 'FINISHED',
          limit: 500
        },
        ...apiConfig()
      }
    );

    const matches = (response.data.matches || [])
      .filter(match =>
        match.status === 'FINISHED' &&
        match.utcDate &&
        match.homeTeam?.id &&
        match.awayTeam?.id &&
        match.score?.fullTime?.home != null &&
        match.score?.fullTime?.away != null
      )
      .sort((a, b) =>
        new Date(a.utcDate) - new Date(b.utcDate)
      );

    if (!matches.length) {
      return res.status(422).json({
        ok: false,
        error: 'لم يعثر المصدر على مباريات مكتملة لهذا الموسم',
        competition: selectedCompetition.name,
        season,
        explanation: 'قد لا تكون بيانات الموسم متاحة ضمن الخطة الحالية'
      });
    }

    // سجل مباريات كل فريق السابقة فقط
    const teamHistory = new Map();

    // سجل نتائج الدوري السابقة لبناء التوقع المرجعي
    const leagueHistory = [];

    function getHistory(teamId) {
      const key = String(teamId);

      if (!teamHistory.has(key)) {
        teamHistory.set(key, []);
      }

      return teamHistory.get(key);
    }

    function getBaselineProbabilities() {
      // توزيع ابتدائي متساوٍ لتجنب القسمة على صفر
      const counts = {
        homeWin: 1,
        draw: 1,
        awayWin: 1
      };

      for (const match of leagueHistory) {
        const home = match.score.fullTime.home;
        const away = match.score.fullTime.away;

        if (home > away) counts.homeWin++;
        else if (home === away) counts.draw++;
        else counts.awayWin++;
      }

      const total =
        counts.homeWin +
        counts.draw +
        counts.awayWin;

      return {
        homeWin: counts.homeWin / total,
        draw: counts.draw / total,
        awayWin: counts.awayWin / total
      };
    }

    let tested = 0;
    let skipped = 0;

    let correctResults = 0;
    let correctBaselineResults = 0;

    let correctOver25 = 0;
    let correctBTTS = 0;

    let brierTotal = 0;
    let baselineBrierTotal = 0;

    let homeGoalsError = 0;
    let awayGoalsError = 0;

    const predictions = [];

    // تجميع كل مباريات اليوم UTC معاً لمنع تسرب النتائج
    let index = 0;

    while (index < matches.length) {
      const matchDay = matches[index].utcDate.slice(0, 10);
      const sameDayMatches = [];

      while (
        index < matches.length &&
        matches[index].utcDate.slice(0, 10) === matchDay
      ) {
        sameDayMatches.push(matches[index]);
        index++;
      }

      // نحسب التوقع المرجعي اعتماداً على الأيام السابقة فقط
      const baselineProbabilities = getBaselineProbabilities();

      const updates = [];

      for (const match of sameDayMatches) {
        const homeId = match.homeTeam.id;
        const awayId = match.awayTeam.id;

        const homePrevious = getHistory(homeId);
        const awayPrevious = getHistory(awayId);

        const homeStats = calculateTeamPerformance(
          homePrevious.slice(0, HISTORY_MATCHES),
          homeId
        );

        const awayStats = calculateTeamPerformance(
          awayPrevious.slice(0, HISTORY_MATCHES),
          awayId
        );

        if (homeStats && awayStats) {
          const analysis = calculateMatchMarkets(
            homeStats,
            awayStats
          );

          const actualHome = match.score.fullTime.home;
          const actualAway = match.score.fullTime.away;

          const actualResult = actualHome > actualAway
            ? 'homeWin'
            : actualHome === actualAway
              ? 'draw'
              : 'awayWin';

          const probabilities = {
            homeWin: analysis.markets.result.homeWin / 100,
            draw: analysis.markets.result.draw / 100,
            awayWin: analysis.markets.result.awayWin / 100
          };

          const predictedResult = Object.entries(probabilities)
            .sort((a, b) => b[1] - a[1])[0][0];

          const baselinePredictedResult =
            Object.entries(baselineProbabilities)
              .sort((a, b) => b[1] - a[1])[0][0];

          if (predictedResult === actualResult) {
            correctResults++;
          }

          if (baselinePredictedResult === actualResult) {
            correctBaselineResults++;
          }

          // Brier Score للنموذج والتوقع المرجعي
          for (const outcome of [
            'homeWin',
            'draw',
            'awayWin'
          ]) {
            const actual = outcome === actualResult ? 1 : 0;

            brierTotal += Math.pow(
              probabilities[outcome] - actual,
              2
            );

            baselineBrierTotal += Math.pow(
              baselineProbabilities[outcome] - actual,
              2
            );
          }

          const actualOver25 = actualHome + actualAway > 2;

          const predictedOver25 =
            analysis.markets.totals.over25 >= 50;

          if (actualOver25 === predictedOver25) {
            correctOver25++;
          }

          const actualBTTS =
            actualHome > 0 && actualAway > 0;

          const predictedBTTS =
            analysis.markets.bothTeamsToScore.yes >= 50;

          if (actualBTTS === predictedBTTS) {
            correctBTTS++;
          }

          homeGoalsError += Math.abs(
            analysis.expectedGoals.home - actualHome
          );

          awayGoalsError += Math.abs(
            analysis.expectedGoals.away - actualAway
          );

          tested++;

         
predictions.push({
  matchId: match.id,
  date: match.utcDate,
  home: match.homeTeam.name,
  away: match.awayTeam.name,
  actualScore: `${actualHome}-${actualAway}`,
  predictedResult,
  baselinePredictedResult,
  actualResult,
  correct: predictedResult === actualResult,
  baselineCorrect: baselinePredictedResult === actualResult,

  // بيانات قياس معايرة الثقة
  predictedConfidence: roundNumber(
    probabilities[predictedResult],
    4
  ),

  confidenceCorrect: predictedResult === actualResult,

  probabilities: {
    homeWin: roundNumber(probabilities.homeWin, 4),
    draw: roundNumber(probabilities.draw, 4),
    awayWin: roundNumber(probabilities.awayWin, 4)
  }
});

        } else {
          skipped++;
        }

        updates.push(match);
      }

      // تحديث سجلات الفرق بعد معالجة جميع مباريات اليوم
      for (const match of updates) {
        const homeHistory = getHistory(match.homeTeam.id);
        const awayHistory = getHistory(match.awayTeam.id);

        homeHistory.unshift(match);
        awayHistory.unshift(match);

        if (homeHistory.length > HISTORY_MATCHES) {
          homeHistory.length = HISTORY_MATCHES;
        }

        if (awayHistory.length > HISTORY_MATCHES) {
          awayHistory.length = HISTORY_MATCHES;
        }

        leagueHistory.push(match);
      }
    }

    if (!tested) {
      return res.status(422).json({
        ok: false,
        error: 'عدد المباريات السابقة غير كافٍ لاختبار النموذج',
        matchesAvailable: matches.length,
        skipped
      });
    }

    const resultAccuracy = (correctResults / tested) * 100;
    const baselineAccuracy =
      (correctBaselineResults / tested) * 100;

    const result = {
      ok: true,
      type: 'historical-backtest',
      competition: {
        name: selectedCompetition.name,
        code: competitionCode
      },
      season,
      generatedAt: new Date().toISOString(),

      methodology: {
        name: 'UTC Daily Walk-Forward',
        historyMatches: HISTORY_MATCHES,
        minimumHistoryMatches: MINIMUM_HISTORY_MATCHES,
        sameDayMatchesProcessedTogether: true,
        sameDayLeakagePrevented: true,
        baseline: 'Historical league outcome frequencies with additive smoothing',
        scope: 'مباريات المسابقة المحددة فقط',
        warning: 'الاختبار يستخدم مباريات المسابقة المحددة فقط، بينما التحليل المباشر يستخدم آخر مباريات الفريق من مسابقات مختلفة؛ لذلك لا يمثل محاكاة كاملة للتحليل المباشر'
      },

      sample: {
        availableFinishedMatches: matches.length,
        testedMatches: tested,
        skippedMatches: skipped
      },

      metrics: {
        resultAccuracy: roundNumber(resultAccuracy, 2),

        baselineAccuracy: roundNumber(
          baselineAccuracy,
          2
        ),

        accuracyDifferencePercentagePoints: roundNumber(
          resultAccuracy - baselineAccuracy,
          2
        ),

        over25Accuracy: roundNumber(
          (correctOver25 / tested) * 100,
          2
        ),

        bttsAccuracy: roundNumber(
          (correctBTTS / tested) * 100,
          2
        ),

        brierScore: roundNumber(
          brierTotal / tested,
          4
        ),

        baselineBrierScore: roundNumber(
          baselineBrierTotal / tested,
          4
        ),

        meanAbsoluteErrorGoals: {
          home: roundNumber(homeGoalsError / tested, 3),
          away: roundNumber(awayGoalsError / tested, 3),
          combined: roundNumber(
            (homeGoalsError + awayGoalsError) / (tested * 2),
            3
          )
        }
      },

      calibration: calculateCalibration(predictions),

      confidenceThresholds: calculateConfidenceThresholds(predictions),

      interpretation: {
        calibrated: false,
        note: 'مقارنة النموذج بالتوقع المرجعي تساعد على تقييم التحسن، لكنها لا تثبت الدقة المستقبلية أو المعايرة الإحصائية'
      },

      predictions
    };

    backtestCache.set(cacheKey, {
      time: Date.now(),
      data: result
    });

    return res.json({
      ...result,
      cached: false
    });

  } catch (error) {
    console.error('Backtest error:', getApiError(error));

    const status = error.response?.status;

    return res.status(status === 429 ? 429 : 503).json({
      ok: false,
      error: status === 403
        ? 'المصدر لا يسمح بالوصول إلى بيانات هذا الموسم ضمن صلاحيات الحساب'
        : status === 429
          ? 'تم بلوغ حد الطلبات، انتظر قليلاً ثم أعد المحاولة'
          : getApiError(error),
      sourceStatus: status || null
    });
  }
});


// ==================================================
// الاختبار التاريخي لعدة مواسم
// ==================================================

app.get('/api/backtest/multi-season', async (req, res) => {
  try {
    requireApiKey();

    const competition = String(req.query.competition || 'PL')
      .trim()
      .toUpperCase();

    const seasonsInput = String(
      req.query.seasons || '2023,2024,2025,2026'
    );

    const seasons = [...new Set(
      seasonsInput.split(',').map(item => item.trim())
    )];

    if (!/^[A-Z0-9]{2,5}$/.test(competition)) {
      return res.status(400).json({
        ok: false,
        error: 'رمز المسابقة غير صحيح'
      });
    }

    if (
      !seasons.length ||
      seasons.length > 8 ||
      seasons.some(season => !/^\d{4}$/.test(season))
    ) {
      return res.status(400).json({
        ok: false,
        error: 'أدخل من موسم واحد إلى 8 مواسم بصيغة السنوات، مثال: 2023,2024,2025,2026'
      });
    }

    const seasonResults = [];
    const failedSeasons = [];

    // اختبار المواسم بالتتابع لتجنب الضغط على المصدر
    for (const season of seasons) {
      try {
        const response = await axios.get(
          `http://127.0.0.1:${PORT}/api/backtest`,
          {
            params: {
              competition,
              season
            },
            timeout: 120000
          }
        );

        const data = response.data;

        if (!data?.ok || !data?.sample?.testedMatches) {
          failedSeasons.push({
            season,
            error: data?.error || 'لم تتوفر نتائج كافية'
          });
          continue;
        }

     seasonResults.push({
  season,
  sample: data.sample,
  metrics: data.metrics,
  calibration: data.calibration || null,
  confidenceThresholds: data.confidenceThresholds || [],
  cached: Boolean(data.cached)
});

      } catch (error) {
        failedSeasons.push({
          season,
          error:
            error.response?.data?.error ||
            error.message ||
            'تعذر اختبار الموسم'
        });
      }
    }

    if (!seasonResults.length) {
      return res.status(422).json({
        ok: false,
        error: 'لم ينجح اختبار أي موسم',
        competition,
        requestedSeasons: seasons,
        failedSeasons
      });
    }

    // حساب المتوسطات الموزونة حسب عدد المباريات المختبرة
    const totalTested = seasonResults.reduce(
      (sum, item) => sum + item.sample.testedMatches,
      0
    );

    const weightedAverage = metric =>
      seasonResults.reduce(
        (sum, item) =>
          sum +
          item.metrics[metric] *
          item.sample.testedMatches,
        0
      ) / totalTested;

    const weightedGoalError = key =>
      seasonResults.reduce(
        (sum, item) =>
          sum +
          item.metrics.meanAbsoluteErrorGoals[key] *
          item.sample.testedMatches,
        0
      ) / totalTested;
    const calibrationResults = seasonResults.filter(item =>
  item.calibration &&
  item.calibration.available === true &&
  Number.isFinite(item.calibration.expectedCalibrationError) &&
  Number.isFinite(item.calibration.testedPredictions) &&
  item.calibration.testedPredictions > 0
);

const totalCalibrationPredictions = calibrationResults.reduce(
  (sum, item) => sum + item.calibration.testedPredictions,
  0
);

const aggregateCalibration = totalCalibrationPredictions > 0
  ? {
      available: true,
      method: 'Weighted average of seasonal calibration errors',
      testedPredictions: totalCalibrationPredictions,
      expectedCalibrationError: roundNumber(
        calibrationResults.reduce(
          (sum, item) =>
            sum +
            item.calibration.expectedCalibrationError *
            item.calibration.testedPredictions,
          0
        ) / totalCalibrationPredictions,
        2
      )
    }
  : {
      available: false,
      reason: 'لا توجد بيانات معايرة كافية'
    };

    
const confidencePerformance = [];

const availableConfidenceSeasons = seasonResults.filter(item =>
  item.calibration &&
  item.calibration.available === true &&
  Array.isArray(item.calibration.confidenceBins)
);

if (availableConfidenceSeasons.length > 0) {
  const binLabels = availableConfidenceSeasons[0]
    .calibration.confidenceBins.map(bin => bin.range);

  for (const label of binLabels) {
    const matchingBins = availableConfidenceSeasons
      .flatMap(item => item.calibration.confidenceBins)
      .filter(bin => bin.range === label && bin.matches > 0);

    const matches = matchingBins.reduce(
      (sum, bin) => sum + bin.matches,
      0
    );

    const averageConfidence = matches > 0
      ? matchingBins.reduce(
          (sum, bin) => sum + bin.averageConfidence * bin.matches,
          0
        ) / matches
      : null;

    const actualAccuracy = matches > 0
      ? matchingBins.reduce(
          (sum, bin) => sum + bin.actualAccuracy * bin.matches,
          0
        ) / matches
      : null;

    confidencePerformance.push({
      range: label,
      matches,
      averageConfidence: averageConfidence === null
        ? null
        : roundNumber(averageConfidence, 2),
      actualAccuracy: actualAccuracy === null
        ? null
        : roundNumber(actualAccuracy, 2),
      calibrationError: averageConfidence === null
        ? null
        : roundNumber(
            Math.abs(averageConfidence - actualAccuracy),
            2
          )
    });
  }
}
    

const confidenceThresholds = [];
const confidenceThresholdStability = [];

const thresholdValues = [40, 45, 50, 55, 60, 65, 70];
const minimumMatchesPerSeason = 30;

for (const threshold of thresholdValues) {
  const seasonalResults = seasonResults.map(item => {
    const result = (item.confidenceThresholds || [])
      .find(entry => entry.threshold === threshold);

    return {
      season: item.season,
      matches: result?.matches || 0,
      correct: result?.correct || 0,
      accuracy: result?.accuracy ?? null,
      coverage: result?.coverage ?? 0,
      sufficientSample:
        (result?.matches || 0) >= minimumMatchesPerSeason
    };
  });

  const matchingResults = seasonalResults.filter(
    item => item.matches > 0
  );

  const matches = matchingResults.reduce(
    (sum, item) => sum + item.matches,
    0
  );

  const correct = matchingResults.reduce(
    (sum, item) => sum + item.correct,
    0
  );

  confidenceThresholds.push({
    threshold,
    matches,
    correct,
    accuracy: matches > 0
      ? roundNumber((correct / matches) * 100, 2)
      : null,
    coverage: totalTested > 0
      ? roundNumber((matches / totalTested) * 100, 2)
      : 0
  });

  const reliableSeasons = seasonalResults.filter(
    item => item.sufficientSample
  );

  const seasonalAccuracies = reliableSeasons.map(
    item => item.accuracy
  );

  const minAccuracy = seasonalAccuracies.length
    ? Math.min(...seasonalAccuracies)
    : null;

  const maxAccuracy = seasonalAccuracies.length
    ? Math.max(...seasonalAccuracies)
    : null;

  confidenceThresholdStability.push({
    threshold,
    minimumMatchesPerSeason,
    seasonsWithData: matchingResults.length,
    reliableSeasons: reliableSeasons.length,
    averageAccuracy: reliableSeasons.length
      ? roundNumber(
          reliableSeasons.reduce(
            (sum, item) => sum + item.accuracy,
            0
          ) / reliableSeasons.length,
          2
        )
      : null,
    minAccuracy,
    maxAccuracy,
    accuracySpread: reliableSeasons.length >= 2
      ? roundNumber(maxAccuracy - minAccuracy, 2)
      : null,
    seasonalResults
  });
}


    const aggregate = {
      testedMatches: totalTested,
      calibration: aggregateCalibration,
      confidencePerformance,

      resultAccuracy: roundNumber(
        weightedAverage('resultAccuracy'),
        2
      ),

      baselineAccuracy: roundNumber(
        weightedAverage('baselineAccuracy'),
        2
      ),

      accuracyDifferencePercentagePoints: roundNumber(
        weightedAverage('accuracyDifferencePercentagePoints'),
        2
      ),

      over25Accuracy: roundNumber(
        weightedAverage('over25Accuracy'),
        2
      ),

      bttsAccuracy: roundNumber(
        weightedAverage('bttsAccuracy'),
        2
      ),

      brierScore: roundNumber(
        weightedAverage('brierScore'),
        4
      ),

      baselineBrierScore: roundNumber(
        weightedAverage('baselineBrierScore'),
        4
      ),

      meanAbsoluteErrorGoals: {
        home: roundNumber(weightedGoalError('home'), 3),
        away: roundNumber(weightedGoalError('away'), 3),
        combined: roundNumber(weightedGoalError('combined'), 3)
      }
    };

    return res.json({
      ok: true,
      type: 'multi-season-historical-backtest',
      competition,
      requestedSeasons: seasons,
      successfulSeasons: seasonResults.length,
      failedSeasonsCount: failedSeasons.length,
      generatedAt: new Date().toISOString(),

      aggregation: {
        method: 'Weighted average by tested matches',
        totalTestedMatches: totalTested
      },

      aggregate,
      confidenceThresholds,
      confidenceThresholdStability,
      seasons: seasonResults,
      failedSeasons,

      interpretation: {
        lowerBrierScoreIsBetter: true,
        calibrated: false,
        note: 'المتوسط الإجمالي موزون بعدد المباريات المختبرة في كل موسم. الاختبار تاريخي ومقيد ببيانات المسابقة المحددة، ولا يمثل محاكاة كاملة للتحليل المباشر.'
      }
    });

  } catch (error) {
    console.error(
      'Multi-season backtest error:',
      getApiError(error)
    );

    return res.status(503).json({
      ok: false,
      error: getApiError(error)
    });
  }
});

// ==================================================
// اختبار خارج العينة - Out of Sample Backtest
// ==================================================

// ==================================================
// اختبار خارج العينة - Out of Sample Backtest
// ==================================================

app.get('/api/backtest/out-of-sample', async (req, res) => {
  try {
    requireApiKey();

    const competition = String(req.query.competition || 'PL')
      .trim()
      .toUpperCase();

    const season = String(req.query.season || '2026').trim();
    const trainRatio = 0.70;

    if (!/^[A-Z0-9]{2,5}$/.test(competition)) {
      return res.status(400).json({
        ok: false,
        error: 'رمز المسابقة غير صحيح'
      });
    }

    if (!/^\d{4}$/.test(season)) {
      return res.status(400).json({
        ok: false,
        error: 'السنة غير صحيحة'
      });
    }

    const response = await axios.get(
      `${API_BASE}/competitions/${competition}/matches`,
      {
        params: {
          season,
          status: 'FINISHED',
          limit: 500
        },
        ...apiConfig()
      }
    );

    const matches = (response.data.matches || [])
      .filter(match =>
        match.status === 'FINISHED' &&
        match.utcDate &&
        match.homeTeam?.id &&
        match.awayTeam?.id &&
        match.score?.fullTime?.home != null &&
        match.score?.fullTime?.away != null
      )
      .sort((a, b) =>
        new Date(a.utcDate) - new Date(b.utcDate)
      );

    if (matches.length < 30) {
      return res.status(422).json({
        ok: false,
        error: 'عدد المباريات غير كافٍ للاختبار'
      });
    }

    // تقسيم زمني حسب أيام المباريات لمنع تسرب النتائج
    const matchDays = [];

    for (const match of matches) {
      const day = match.utcDate.slice(0, 10);
      const lastDay = matchDays[matchDays.length - 1];

      if (!lastDay || lastDay.day !== day) {
        matchDays.push({
          day,
          matches: [match]
        });
      } else {
        lastDay.matches.push(match);
      }
    }

    const splitIndex = Math.floor(
      matchDays.length * trainRatio
    );

    if (
      splitIndex < 3 ||
      matchDays.length - splitIndex < 2
    ) {
      return res.status(422).json({
        ok: false,
        error: 'لا توجد أيام مباريات كافية للتقسيم الزمني'
      });
    }

    const trainingDays = matchDays.slice(0, splitIndex);
    const testingDays = matchDays.slice(splitIndex);

    const teamHistory = new Map();
    const leagueHistory = [];

    function getHistory(teamId) {
      const key = String(teamId);

      if (!teamHistory.has(key)) {
        teamHistory.set(key, []);
      }

      return teamHistory.get(key);
    }

    function addDayToHistory(dayMatches) {
      for (const match of dayMatches) {
        const homeHistory = getHistory(match.homeTeam.id);
        const awayHistory = getHistory(match.awayTeam.id);

        homeHistory.unshift(match);
        awayHistory.unshift(match);

        homeHistory.length = Math.min(
          homeHistory.length,
          HISTORY_MATCHES
        );

        awayHistory.length = Math.min(
          awayHistory.length,
          HISTORY_MATCHES
        );

        leagueHistory.push(match);
      }
    }

    function getBaseline() {
      const counts = {
        homeWin: 1,
        draw: 1,
        awayWin: 1
      };

      for (const match of leagueHistory) {
        const home = match.score.fullTime.home;
        const away = match.score.fullTime.away;

        if (home > away) counts.homeWin++;
        else if (home === away) counts.draw++;
        else counts.awayWin++;
      }

      const total =
        counts.homeWin +
        counts.draw +
        counts.awayWin;

      return {
        homeWin: counts.homeWin / total,
        draw: counts.draw / total,
        awayWin: counts.awayWin / total
      };
    }

    // إدخال بيانات التدريب فقط قبل بدء الاختبار
    for (const day of trainingDays) {
      addDayToHistory(day.matches);
    }

    let tested = 0;
    let skipped = 0;
    let correct = 0;
    let baselineCorrect = 0;
    let over25Correct = 0;
    let bttsCorrect = 0;
    let brierTotal = 0;
    let baselineBrierTotal = 0;
    let goalsError = 0;

    const predictions = [];

    for (const day of testingDays) {
      const baseline = getBaseline();

      // توقع جميع مباريات اليوم قبل إضافة نتائج اليوم
      for (const match of day.matches) {
        const homeId = match.homeTeam.id;
        const awayId = match.awayTeam.id;

        const homeStats = calculateTeamPerformance(
          getHistory(homeId),
          homeId
        );

        const awayStats = calculateTeamPerformance(
          getHistory(awayId),
          awayId
        );

        if (!homeStats || !awayStats) {
          skipped++;
          continue;
        }

        const analysis = calculateMatchMarkets(
          homeStats,
          awayStats
        );

        const actualHome = match.score.fullTime.home;
        const actualAway = match.score.fullTime.away;

        const actualResult = actualHome > actualAway
          ? 'homeWin'
          : actualHome === actualAway
            ? 'draw'
            : 'awayWin';

        const probabilities = {
          homeWin: analysis.markets.result.homeWin / 100,
          draw: analysis.markets.result.draw / 100,
          awayWin: analysis.markets.result.awayWin / 100
        };

        const predictedResult = Object.entries(probabilities)
          .sort((a, b) => b[1] - a[1])[0][0];

        const baselineResult = Object.entries(baseline)
          .sort((a, b) => b[1] - a[1])[0][0];

        const isCorrect = predictedResult === actualResult;
        const isBaselineCorrect = baselineResult === actualResult;

        if (isCorrect) correct++;
        if (isBaselineCorrect) baselineCorrect++;

        for (const outcome of [
          'homeWin',
          'draw',
          'awayWin'
        ]) {
          const actual = outcome === actualResult ? 1 : 0;

          brierTotal += Math.pow(
            probabilities[outcome] - actual,
            2
          );

          baselineBrierTotal += Math.pow(
            baseline[outcome] - actual,
            2
          );
        }

        const actualOver25 = actualHome + actualAway > 2;
        const predictedOver25 =
          analysis.markets.totals.over25 >= 50;

        if (actualOver25 === predictedOver25) {
          over25Correct++;
        }

        const actualBTTS = actualHome > 0 && actualAway > 0;
        const predictedBTTS =
          analysis.markets.bothTeamsToScore.yes >= 50;

        if (actualBTTS === predictedBTTS) {
          bttsCorrect++;
        }

        goalsError +=
          Math.abs(analysis.expectedGoals.home - actualHome) +
          Math.abs(analysis.expectedGoals.away - actualAway);

        tested++;

        predictions.push({
          matchId: match.id,
          date: match.utcDate,
          home: match.homeTeam.name,
          away: match.awayTeam.name,
          actualScore: `${actualHome}-${actualAway}`,
          predictedResult,
          actualResult,
          correct: isCorrect,
          baselineCorrect: isBaselineCorrect,
          predictedConfidence: roundNumber(
            probabilities[predictedResult],
            4
          ),
          confidenceCorrect: isCorrect
        });
      }

      // إضافة نتائج اليوم بعد إنهاء توقعاته
      addDayToHistory(day.matches);
    }

    if (!tested) {
      return res.status(422).json({
        ok: false,
        error: 'لم تتوفر مباريات كافية للاختبار',
        skipped
      });
    }

    const accuracy = correct / tested * 100;
    const baselineAccuracy = baselineCorrect / tested * 100;

    return res.json({
      ok: true,
      type: 'out-of-sample-backtest',
      competition,
      season,
      generatedAt: new Date().toISOString(),

      split: {
        method: 'Chronological holdout',
        trainingPercentage: 70,
        testingPercentage: 30,
        trainingMatches: trainingDays.reduce(
          (sum, day) => sum + day.matches.length,
          0
        ),
        testingMatches: testingDays.reduce(
          (sum, day) => sum + day.matches.length,
          0
        ),
        trainingStart: trainingDays[0].day,
        trainingEnd: trainingDays[trainingDays.length - 1].day,
        testingStart: testingDays[0].day,
        testingEnd: testingDays[testingDays.length - 1].day
      },

      sample: {
        testedMatches: tested,
        skippedMatches: skipped
      },

      metrics: {
        resultAccuracy: roundNumber(accuracy, 2),
        baselineAccuracy: roundNumber(baselineAccuracy, 2),
        accuracyDifference: roundNumber(
          accuracy - baselineAccuracy,
          2
        ),
        over25Accuracy: roundNumber(
          over25Correct / tested * 100,
          2
        ),
        bttsAccuracy: roundNumber(
          bttsCorrect / tested * 100,
          2
        ),
        brierScore: roundNumber(
          brierTotal / tested,
          4
        ),
        baselineBrierScore: roundNumber(
          baselineBrierTotal / tested,
          4
        ),
        meanAbsoluteErrorGoals: roundNumber(
          goalsError / (tested * 2),
          3
        )
      },

      calibration: calculateCalibration(predictions),

      confidenceThresholds:
        calculateConfidenceThresholds(predictions),

      interpretation: {
        independentTestPeriod: true,
        sameDayLeakagePrevented: true,
        calibrated: false,
        note: 'اختبار زمني منفصل؛ لا يستخدم مباريات فترة الاختبار في تدريب توقعات اليوم نفسه.'
      },

      predictions
    });

  } catch (error) {
    console.error(
      'Out-of-sample backtest error:',
      getApiError(error)
    );

    return res.status(503).json({
      ok: false,
      error: getApiError(error),
      sourceStatus: error.response?.status || null
    });
  }
});


// ==================================================
// معايرة احتمالات الفوز والتعادل والخسارة
// Temperature Scaling - Out of Sample
// ==================================================

app.get('/api/backtest/calibration', async (req, res) => {
  try {
    requireApiKey();

    const competition = String(req.query.competition || 'PL')
      .trim()
      .toUpperCase();

    const season = String(req.query.season || '2026').trim();

    if (!/^[A-Z0-9]{2,5}$/.test(competition)) {
      return res.status(400).json({
        ok: false,
        error: 'رمز المسابقة غير صحيح'
      });
    }

    if (!/^\d{4}$/.test(season)) {
      return res.status(400).json({
        ok: false,
        error: 'السنة غير صحيحة'
      });
    }

    const response = await axios.get(
      `${API_BASE}/competitions/${competition}/matches`,
      {
        params: {
          season,
          status: 'FINISHED',
          limit: 500
        },
        ...apiConfig()
      }
    );

    const matches = (response.data.matches || [])
      .filter(match =>
        match.status === 'FINISHED' &&
        match.utcDate &&
        match.homeTeam?.id &&
        match.awayTeam?.id &&
        match.score?.fullTime?.home != null &&
        match.score?.fullTime?.away != null
      )
      .sort((a, b) =>
        new Date(a.utcDate) - new Date(b.utcDate)
      );

    if (matches.length < 30) {
      return res.status(422).json({
        ok: false,
        error: 'عدد المباريات غير كافٍ للمعايرة'
      });
    }

    // تقسيم المباريات حسب اليوم
    const days = [];

    for (const match of matches) {
      const day = match.utcDate.slice(0, 10);
      const last = days[days.length - 1];

      if (!last || last.day !== day) {
        days.push({
          day,
          matches: [match]
        });
      } else {
        last.matches.push(match);
      }
    }

    const splitIndex = Math.floor(days.length * 0.70);
    const trainingDays = days.slice(0, splitIndex);
    const testingDays = days.slice(splitIndex);

    if (
      trainingDays.length < 3 ||
      testingDays.length < 2
    ) {
      return res.status(422).json({
        ok: false,
        error: 'لا توجد أيام مباريات كافية للتقسيم الزمني'
      });
    }

    const teamHistory = new Map();

    function getHistory(teamId) {
      const key = String(teamId);

      if (!teamHistory.has(key)) {
        teamHistory.set(key, []);
      }

      return teamHistory.get(key);
    }

    function addDay(dayMatches) {
      for (const match of dayMatches) {
        const homeHistory = getHistory(match.homeTeam.id);
        const awayHistory = getHistory(match.awayTeam.id);

        homeHistory.unshift(match);
        awayHistory.unshift(match);

        homeHistory.length = Math.min(
          homeHistory.length,
          HISTORY_MATCHES
        );

        awayHistory.length = Math.min(
          awayHistory.length,
          HISTORY_MATCHES
        );
      }
    }

    function getRawProbabilities(match) {
      const homeStats = calculateTeamPerformance(
        getHistory(match.homeTeam.id),
        match.homeTeam.id
      );

      const awayStats = calculateTeamPerformance(
        getHistory(match.awayTeam.id),
        match.awayTeam.id
      );

      if (!homeStats || !awayStats) {
        return null;
      }

      const analysis = calculateMatchMarkets(
        homeStats,
        awayStats
      );

      const raw = [
        analysis.markets.result.homeWin / 100,
        analysis.markets.result.draw / 100,
        analysis.markets.result.awayWin / 100
      ];

      const total = raw.reduce(
        (sum, value) => sum + value,
        0
      );

      if (
        !total ||
        raw.some(value =>
          !Number.isFinite(value) || value < 0
        )
      ) {
        return null;
      }

      return raw.map(value => value / total);
    }

    function actualIndex(match) {
      const home = match.score.fullTime.home;
      const away = match.score.fullTime.away;

      if (home > away) return 0;
      if (home === away) return 1;
      return 2;
    }

    // Temperature Scaling
    function applyTemperature(probabilities, temperature) {
      const values = probabilities.map(value =>
        Math.pow(
          Math.max(value, 0.000001),
          1 / temperature
        )
      );

      const total = values.reduce(
        (sum, value) => sum + value,
        0
      );

      return values.map(value => value / total);
    }

    function calculateLogLoss(items, temperature) {
      if (!items.length) return Infinity;

      let total = 0;

      for (const item of items) {
        const calibrated = applyTemperature(
          item.probabilities,
          temperature
        );

        total -= Math.log(
          Math.max(
            calibrated[item.actual],
            0.000001
          )
        );
      }

      return total / items.length;
    }

    function calculateBrier(items, temperature = null) {
      if (!items.length) return null;

      let total = 0;

      for (const item of items) {
        const probabilities = temperature === null
          ? item.probabilities
          : applyTemperature(
              item.probabilities,
              temperature
            );

        for (let i = 0; i < 3; i++) {
          const actual = i === item.actual ? 1 : 0;

          total += Math.pow(
            probabilities[i] - actual,
            2
          );
        }
      }

      return roundNumber(
        total / items.length,
        4
      );
    }

    function calculateAccuracy(items, temperature = null) {
      if (!items.length) return null;

      let correct = 0;

      for (const item of items) {
        const probabilities = temperature === null
          ? item.probabilities
          : applyTemperature(
              item.probabilities,
              temperature
            );

        const predicted = probabilities.indexOf(
          Math.max(...probabilities)
        );

        if (predicted === item.actual) {
          correct++;
        }
      }

      return roundNumber(
        correct / items.length * 100,
        2
      );
    }

    // أولاً: إنشاء توقعات التدريب
    // لا تدخل نتيجة اليوم في توقع مباراة أخرى من اليوم نفسه
    const trainingPredictions = [];

    for (const day of trainingDays) {
      for (const match of day.matches) {
        const probabilities = getRawProbabilities(match);

        if (!probabilities) continue;

        trainingPredictions.push({
          probabilities,
          actual: actualIndex(match)
        });
      }

      addDay(day.matches);
    }

    if (trainingPredictions.length < 20) {
      return res.status(422).json({
        ok: false,
        error: 'عدد توقعات التدريب غير كافٍ لتعلم المعايرة',
        trainingPredictions: trainingPredictions.length
      });
    }

    // تعلم أفضل درجة حرارة من بيانات التدريب فقط
    let bestTemperature = 1;
    let bestTrainingLoss = Infinity;

    for (let step = 50; step <= 250; step++) {
      const temperature = step / 100;

      const loss = calculateLogLoss(
        trainingPredictions,
        temperature
      );

      if (loss < bestTrainingLoss) {
        bestTrainingLoss = loss;
        bestTemperature = temperature;
      }
    }

    // ثانياً: الاختبار على الفترة المستقلة
    const testingPredictions = [];
    let skipped = 0;

    for (const day of testingDays) {
      for (const match of day.matches) {
        const probabilities = getRawProbabilities(match);

        if (!probabilities) {
          skipped++;
          continue;
        }

        testingPredictions.push({
          matchId: match.id,
          date: match.utcDate,
          home: match.homeTeam.name,
          away: match.awayTeam.name,
          actualScore:
            `${match.score.fullTime.home}-${match.score.fullTime.away}`,
          probabilities,
          actual: actualIndex(match)
        });
      }

      addDay(day.matches);
    }

    if (!testingPredictions.length) {
      return res.status(422).json({
        ok: false,
        error: 'لا توجد توقعات صالحة في فترة الاختبار',
        skipped
      });
    }

    const calibratedItems = testingPredictions.map(item => ({
      ...item,
      calibratedProbabilities: applyTemperature(
        item.probabilities,
        bestTemperature
      )
    }));

    const names = [
      'homeWin',
      'draw',
      'awayWin'
    ];

    const predictions = calibratedItems.map(item => {
      const rawIndex = item.probabilities.indexOf(
        Math.max(...item.probabilities)
      );

      const calibratedIndex =
        item.calibratedProbabilities.indexOf(
          Math.max(...item.calibratedProbabilities)
        );

      return {
        matchId: item.matchId,
        date: item.date,
        home: item.home,
        away: item.away,
        actualScore: item.actualScore,
        actualResult: names[item.actual],

        rawProbabilities: {
          homeWin: roundNumber(
            item.probabilities[0] * 100,
            2
          ),
          draw: roundNumber(
            item.probabilities[1] * 100,
            2
          ),
          awayWin: roundNumber(
            item.probabilities[2] * 100,
            2
          )
        },

        calibratedProbabilities: {
          homeWin: roundNumber(
            item.calibratedProbabilities[0] * 100,
            2
          ),
          draw: roundNumber(
            item.calibratedProbabilities[1] * 100,
            2
          ),
          awayWin: roundNumber(
            item.calibratedProbabilities[2] * 100,
            2
          )
        },

        rawPrediction: names[rawIndex],
        calibratedPrediction: names[calibratedIndex],
        rawCorrect: rawIndex === item.actual,
        calibratedCorrect: calibratedIndex === item.actual
      };
    });

    const rawBrier = calculateBrier(
      testingPredictions
    );

    const calibratedBrier = calculateBrier(
      testingPredictions,
      bestTemperature
    );

    const rawLogLoss = calculateLogLoss(
      testingPredictions,
      1
    );

    const calibratedLogLoss = calculateLogLoss(
      testingPredictions,
      bestTemperature
    );

    return res.json({
      ok: true,
      type: 'probability-calibration-out-of-sample',
      competition,
      season,
      generatedAt: new Date().toISOString(),

      split: {
        method: 'Chronological 70/30 holdout',

        trainingMatches: trainingDays.reduce(
          (sum, day) => sum + day.matches.length,
          0
        ),

        trainingPredictions: trainingPredictions.length,

        testingMatches: testingDays.reduce(
          (sum, day) => sum + day.matches.length,
          0
        ),

        testedPredictions: testingPredictions.length,
        skippedMatches: skipped,

        trainingStart: trainingDays[0].day,
        trainingEnd: trainingDays[trainingDays.length - 1].day,
        testingStart: testingDays[0].day,
        testingEnd: testingDays[testingDays.length - 1].day
      },

      calibration: {
        method: 'Temperature Scaling',
        learnedFrom: 'Training predictions only',
        temperature: bestTemperature,
        trainingLogLoss: roundNumber(
          bestTrainingLoss,
          4
        ),
        appliedToTestingData: true
      },

      comparison: {
        raw: {
          accuracy: calculateAccuracy(
            testingPredictions
          ),
          brierScore: rawBrier,
          logLoss: roundNumber(rawLogLoss, 4)
        },

        calibrated: {
          accuracy: calculateAccuracy(
            testingPredictions,
            bestTemperature
          ),
          brierScore: calibratedBrier,
          logLoss: roundNumber(
            calibratedLogLoss,
            4
          )
        },

        improvement: {
          brierScore: roundNumber(
            rawBrier - calibratedBrier,
            4
          ),
          logLoss: roundNumber(
            rawLogLoss - calibratedLogLoss,
            4
          )
        }
      },

      interpretation: {
        testDataUsedForTraining: false,
        sameDayLeakagePrevented: true,
        productionModelChanged: false,
        note: 'المعايرة تجريبية لهذا الاختبار فقط، ولم يتم تفعيلها في التحليل المباشر.'
      },

      predictions
    });

  } catch (error) {
    console.error(
      'Calibration backtest error:',
      getApiError(error)
    );

    return res.status(503).json({
      ok: false,
      error: getApiError(error),
      sourceStatus: error.response?.status || null
    });
  }
});



// تحليل مباراة
// ==================================================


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
        error: `لا توجد مباريات سابقة كافية. يحتاج كل فريق إلى ${MINIMUM_HISTORY_MATCHES} مباريات مكتملة على الأقل`
      });
    }

    const analysis = calculateMatchMarkets(
      homeStats,
      awayStats
    );

    // المعايرة متوقفة افتراضياً
    // لا تعمل إلا عند تحديد متغير البيئة في Render
    const configuredTemperature = Number(
      process.env.PRODUCTION_CALIBRATION_TEMPERATURE || 1
    );

    const temperature =
      Number.isFinite(configuredTemperature) &&
      configuredTemperature >= 0.5 &&
      configuredTemperature <= 2.5
        ? configuredTemperature
        : 1;

    const calibrationEnabled = temperature !== 1;

    if (
      calibrationEnabled &&
      analysis.markets &&
      analysis.markets.result
    ) {
      const keys = [
        'homeWin',
        'draw',
        'awayWin'
      ];

      const rawProbabilities = keys.map(key =>
        Number(analysis.markets.result[key]) / 100
      );

      const total = rawProbabilities.reduce(
        (sum, value) => sum + value,
        0
      );

      if (
        total > 0 &&
        rawProbabilities.every(value =>
          Number.isFinite(value) && value >= 0
        )
      ) {
        const normalized = rawProbabilities.map(
          value => value / total
        );

        const calibrated = normalized.map(value =>
          Math.pow(
            Math.max(value, 0.000001),
            1 / temperature
          )
        );

        const calibratedTotal = calibrated.reduce(
          (sum, value) => sum + value,
          0
        );

        keys.forEach((key, index) => {
          analysis.markets.result[key] = roundNumber(
            calibrated[index] / calibratedTotal * 100,
            2
          );
        });
      }
    }

    return res.json({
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

      calibration: {
        enabled: calibrationEnabled,
        method: 'Temperature Scaling',
        temperature: roundNumber(temperature, 2)
      },

      confidence: {
        status: calibrationEnabled
          ? 'احتمالات معايرة'
          : 'غير معايرة',

        explanation: calibrationEnabled
          ? 'تم تطبيق معايرة الاحتمالات على نتائج الفوز والتعادل والخسارة.'
          : 'المعايرة غير مفعلة حالياً، ويعمل النموذج بالاحتمالات الأصلية.'
      },

      note: 'الاحتمالات تقديرات إحصائية وليست ضماناً لنتائج المباريات أو الأرباح'
    });

  } catch (error) {
    console.error('Analysis error:', getApiError(error));

    return res.status(503).json({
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
// اختبار المعايرة عبر عدة مواسم
// ==================================================

app.get('/api/backtest/multi-season-calibration', async (req, res) => {
  try {
    requireApiKey();

    const competition = String(req.query.competition || 'PL')
      .trim()
      .toUpperCase();

    const seasons = String(req.query.seasons || '2023,2024,2025,2026')
      .split(',')
      .map(season => season.trim());

    if (!/^[A-Z0-9]{2,5}$/.test(competition)) {
      return res.status(400).json({
        ok: false,
        error: 'رمز المسابقة غير صحيح'
      });
    }

    if (
      !seasons.length ||
      seasons.some(season => !/^\d{4}$/.test(season)) ||
      new Set(seasons).size !== seasons.length
    ) {
      return res.status(400).json({
        ok: false,
        error: 'قائمة المواسم غير صحيحة أو تحتوي على تكرار'
      });
    }

    const results = [];
    const errors = [];

    for (const season of seasons) {
      try {
        const response = await axios.get(
          `http://127.0.0.1:${PORT}/api/backtest/calibration`,
          {
            params: {
              competition,
              season
            },
            timeout: 120000
          }
        );

        const data = response.data;

        if (!data.ok || !data.comparison) {
          throw new Error(data.error || 'نتيجة المعايرة غير مكتملة');
        }

        const raw = data.comparison.raw;
        const calibrated = data.comparison.calibrated;

        results.push({
          season,

          trainingMatches: data.split.trainingMatches,
          trainingPredictions: data.split.trainingPredictions,

          testingMatches: data.split.testingMatches,
          testedPredictions: data.split.testedPredictions,

          temperature: data.calibration.temperature,

          raw: {
            accuracy: raw.accuracy,
            brierScore: raw.brierScore,
            logLoss: raw.logLoss
          },

          calibrated: {
            accuracy: calibrated.accuracy,
            brierScore: calibrated.brierScore,
            logLoss: calibrated.logLoss
          },

          improvement: {
            accuracy: roundNumber(
              calibrated.accuracy - raw.accuracy,
              2
            ),

            brierScore: roundNumber(
              raw.brierScore - calibrated.brierScore,
              4
            ),

            logLoss: roundNumber(
              raw.logLoss - calibrated.logLoss,
              4
            )
          }
        });

      } catch (error) {
        errors.push({
          season,
          error: getApiError(error)
        });
      }
    }

    if (!results.length) {
      return res.status(422).json({
        ok: false,
        error: 'فشل اختبار جميع المواسم',
        errors
      });
    }

    // تجميع موزون بعدد توقعات الاختبار
    const totalTestedMatches = results.reduce(
      (sum, item) => sum + item.testedPredictions,
      0
    );

    function weightedAverage(selector, digits = 4) {
      const total = results.reduce(
        (sum, item) =>
          sum + selector(item) * item.testedPredictions,
        0
      );

      return roundNumber(
        total / totalTestedMatches,
        digits
      );
    }

    const aggregate = {
      testedMatches: totalTestedMatches,

      raw: {
        accuracy: weightedAverage(item => item.raw.accuracy, 2),
        brierScore: weightedAverage(item => item.raw.brierScore),
        logLoss: weightedAverage(item => item.raw.logLoss)
      },

      calibrated: {
        accuracy: weightedAverage(item => item.calibrated.accuracy, 2),
        brierScore: weightedAverage(item => item.calibrated.brierScore),
        logLoss: weightedAverage(item => item.calibrated.logLoss)
      },

      improvement: {
        accuracy: weightedAverage(
          item => item.calibrated.accuracy - item.raw.accuracy,
          2
        ),

        brierScore: weightedAverage(
          item => item.raw.brierScore - item.calibrated.brierScore
        ),

        logLoss: weightedAverage(
          item => item.raw.logLoss - item.calibrated.logLoss
        )
      },

      weightedAverageTemperature: weightedAverage(
        item => item.temperature,
        2
      )
    };

    const improved =
      aggregate.improvement.brierScore > 0 &&
      aggregate.improvement.logLoss > 0;

    return res.json({
      ok: true,
      type: 'multi-season-probability-calibration-backtest',

      competition,
      requestedSeasons: seasons,
      successfulSeasons: results.length,
      failedSeasonsCount: errors.length,

      generatedAt: new Date().toISOString(),

      aggregation: {
        method: 'Weighted average by tested predictions',
        totalTestedMatches
      },

      aggregate,

      conclusion: {
        calibrationImproved: improved,
        productionModelChanged: false,
        testDataUsedForTraining: false,
        note: improved
          ? 'المعايرة حسّنت مقياسي Brier وLogLoss في التجميع العام، ويجب إجراء تقييم إضافي قبل اعتمادها.'
          : 'لم تثبت المعايرة تحسناً متزامناً في مقياسي Brier وLogLoss عبر التجميع العام، ولا ينصح بتفعيلها في الإنتاج.'
      },

      seasons: results,
      errors
    });

  } catch (error) {
    console.error(
      'Multi-season calibration error:',
      getApiError(error)
    );

    return res.status(503).json({
      ok: false,
      error: getApiError(error)
    });
  }
});


 // ==================================================
 // التحقق من ثبات المعايرة بين المواسم
 // ==================================================

app.get('/api/backtest/cross-season-calibration', async (req, res) => {
  try {
    requireApiKey();

    const competition = String(req.query.competition || 'PL')
      .trim()
      .toUpperCase();

    const seasons = String(req.query.seasons || '2023,2024,2025,2026')
      .split(',')
      .map(season => season.trim());

    if (!/^[A-Z0-9]{2,5}$/.test(competition)) {
      return res.status(400).json({
        ok: false,
        error: 'رمز المسابقة غير صحيح'
      });
    }

    if (
      seasons.length < 2 ||
      seasons.some(season => !/^\d{4}$/.test(season)) ||
      new Set(seasons).size !== seasons.length
    ) {
      return res.status(400).json({
        ok: false,
        error: 'يجب إدخال موسمين مختلفين على الأقل'
      });
    }

    const seasonData = [];
    const errors = [];

    // جلب نتائج المعايرة لكل موسم
    for (const season of seasons) {
      try {
        const response = await axios.get(
          `http://127.0.0.1:${PORT}/api/backtest/calibration`,
          {
            params: {
              competition,
              season
            },
            timeout: 120000
          }
        );

        const data = response.data;

        if (
          !data.ok ||
          !data.predictions?.length ||
          !data.calibration ||
          !data.split?.trainingPredictions
        ) {
          throw new Error('بيانات الموسم غير مكتملة');
        }

        seasonData.push({
          season,
          trainingPredictions: data.split.trainingPredictions,
          testingPredictions: data.predictions,
          ownTemperature: data.calibration.temperature
        });

      } catch (error) {
        errors.push({
          season,
          error: getApiError(error)
        });
      }
    }

    if (seasonData.length < 2) {
      return res.status(422).json({
        ok: false,
        error: 'عدد المواسم الناجحة غير كافٍ للتحقق',
        errors
      });
    }

    const resultNames = [
      'homeWin',
      'draw',
      'awayWin'
    ];

    function getProbabilities(item) {
      const raw = [
        item.rawProbabilities.homeWin,
        item.rawProbabilities.draw,
        item.rawProbabilities.awayWin
      ].map(value => Number(value) / 100);

      const total = raw.reduce(
        (sum, value) => sum + value,
        0
      );

      if (
        !total ||
        raw.some(value => !Number.isFinite(value) || value < 0)
      ) {
        return null;
      }

      return raw.map(value => value / total);
    }

    function getActual(item) {
      return resultNames.indexOf(item.actualResult);
    }

    function applyTemperature(probabilities, temperature) {
      const values = probabilities.map(value =>
        Math.pow(
          Math.max(value, 0.000001),
          1 / temperature
        )
      );

      const total = values.reduce(
        (sum, value) => sum + value,
        0
      );

      return values.map(value => value / total);
    }

    function calculateMetrics(items, temperature = null) {
      if (!items.length) return null;

      let correct = 0;
      let brierTotal = 0;
      let logLossTotal = 0;

      for (const item of items) {
        const probabilities = temperature === null
          ? item.probabilities
          : applyTemperature(item.probabilities, temperature);

        const predicted = probabilities.indexOf(
          Math.max(...probabilities)
        );

        if (predicted === item.actual) {
          correct++;
        }

        for (let i = 0; i < 3; i++) {
          const actual = i === item.actual ? 1 : 0;

          brierTotal += Math.pow(
            probabilities[i] - actual,
            2
          );
        }

        logLossTotal -= Math.log(
          Math.max(probabilities[item.actual], 0.000001)
        );
      }

      return {
        accuracy: roundNumber(
          correct / items.length * 100,
          2
        ),

        brierScore: roundNumber(
          brierTotal / items.length,
          4
        ),

        logLoss: roundNumber(
          logLossTotal / items.length,
          4
        )
      };
    }

    // تجهيز توقعات الاختبار لكل موسم
    for (const season of seasonData) {
      season.items = season.testingPredictions
        .map(item => {
          const probabilities = getProbabilities(item);
          const actual = getActual(item);

          if (!probabilities || actual < 0) {
            return null;
          }

          return {
            probabilities,
            actual
          };
        })
        .filter(Boolean);
    }

    // Leave-One-Season-Out:
    // كل موسم يُختبر بدرجة تعلمناها من المواسم الأخرى فقط
    const results = [];

    for (const target of seasonData) {
      const sourceSeasons = seasonData.filter(
        item => item.season !== target.season
      );

      const totalTrainingWeight = sourceSeasons.reduce(
        (sum, item) => sum + item.trainingPredictions,
        0
      );

      if (!totalTrainingWeight || !target.items.length) {
        errors.push({
          season: target.season,
          error: 'لا توجد بيانات تدريب أو اختبار كافية'
        });
        continue;
      }

      const crossSeasonTemperature =
        sourceSeasons.reduce(
          (sum, item) =>
            sum +
            item.ownTemperature * item.trainingPredictions,
          0
        ) / totalTrainingWeight;

      const raw = calculateMetrics(target.items);
      const calibrated = calculateMetrics(
        target.items,
        crossSeasonTemperature
      );

      results.push({
        season: target.season,

        testedPredictions: target.items.length,

        calibrationSources: sourceSeasons.map(item => ({
          season: item.season,
          temperature: item.ownTemperature,
          trainingPredictions: item.trainingPredictions
        })),

        crossSeasonTemperature: roundNumber(
          crossSeasonTemperature,
          4
        ),

        raw,
        calibrated,

        improvement: {
          accuracy: roundNumber(
            calibrated.accuracy - raw.accuracy,
            2
          ),

          brierScore: roundNumber(
            raw.brierScore - calibrated.brierScore,
            4
          ),

          logLoss: roundNumber(
            raw.logLoss - calibrated.logLoss,
            4
          )
        }
      });
    }

    if (!results.length) {
      return res.status(422).json({
        ok: false,
        error: 'لم تنتج عملية التحقق أي نتائج صالحة',
        errors
      });
    }

    // التجميع الموزون بعدد توقعات الاختبار
    const totalTestedPredictions = results.reduce(
      (sum, item) => sum + item.testedPredictions,
      0
    );

    function weightedAverage(selector, digits = 4) {
      const total = results.reduce(
        (sum, item) =>
          sum + selector(item) * item.testedPredictions,
        0
      );

      return roundNumber(
        total / totalTestedPredictions,
        digits
      );
    }

    const aggregate = {
      testedPredictions: totalTestedPredictions,

      raw: {
        accuracy: weightedAverage(item => item.raw.accuracy, 2),
        brierScore: weightedAverage(item => item.raw.brierScore),
        logLoss: weightedAverage(item => item.raw.logLoss)
      },

      calibrated: {
        accuracy: weightedAverage(item => item.calibrated.accuracy, 2),
        brierScore: weightedAverage(item => item.calibrated.brierScore),
        logLoss: weightedAverage(item => item.calibrated.logLoss)
      },

      improvement: {
        accuracy: weightedAverage(
          item => item.improvement.accuracy,
          2
        ),

        brierScore: weightedAverage(
          item => item.improvement.brierScore
        ),

        logLoss: weightedAverage(
          item => item.improvement.logLoss
        )
      }
    };

    const improved =
      aggregate.improvement.brierScore > 0 &&
      aggregate.improvement.logLoss > 0;

    const seasonsImproved = results.filter(
      item =>
        item.improvement.brierScore > 0 &&
        item.improvement.logLoss > 0
    ).length;

    return res.json({
      ok: true,
      type: 'cross-season-calibration-validation',

      competition,
      requestedSeasons: seasons,
      successfulSeasons: results.length,
      failedSeasonsCount: errors.length,

      generatedAt: new Date().toISOString(),

      validation: {
        method: 'Leave-One-Season-Out',
        description: 'كل موسم يُختبر باستخدام درجات معايرة متعلمة من المواسم الأخرى فقط',
        testSeasonExcludedFromCalibrationTraining: true,
        sameSeasonCalibrationUsed: false
      },

      aggregation: {
        method: 'Weighted average by tested predictions',
        totalTestedPredictions
      },

      aggregate,

      stability: {
        seasonsImproved,
        seasonsTested: results.length,
        improvementRate: roundNumber(
          seasonsImproved / results.length * 100,
          2
        ),
        calibrationImprovedOverall: improved
      },

      conclusion: {
        crossSeasonCalibrationPassed: improved && seasonsImproved >= 2,
        productionModelChanged: false,
        note: improved
          ? 'ظهر تحسن إجمالي عند نقل المعايرة بين المواسم، لكن يلزم تقييم إضافي قبل اعتمادها في الإنتاج.'
          : 'لم يثبت الاختبار تحسناً إجمالياً كافياً عند نقل المعايرة بين المواسم.'
      },

      seasons: results,
      errors
    });

  } catch (error) {
    console.error(
      'Cross-season calibration error:',
      getApiError(error)
    );

    return res.status(503).json({
      ok: false,
      error: getApiError(error)
    });
  }
});


 // ==================================================
 // الاختبار النهائي الزمني للمعايرة
 // Walk-Forward Calibration Validation
 // ==================================================

app.get('/api/backtest/walk-forward-calibration', async (req, res) => {
  try {
    requireApiKey();

    const competition = String(req.query.competition || 'PL')
      .trim()
      .toUpperCase();

    const seasons = String(
      req.query.seasons || '2023,2024,2025,2026'
    )
      .split(',')
      .map(item => item.trim())
      .sort((a, b) => Number(a) - Number(b));

    if (!/^[A-Z0-9]{2,5}$/.test(competition)) {
      return res.status(400).json({
        ok: false,
        error: 'رمز المسابقة غير صحيح'
      });
    }

    if (
      seasons.length < 3 ||
      seasons.some(item => !/^\d{4}$/.test(item)) ||
      new Set(seasons).size !== seasons.length
    ) {
      return res.status(400).json({
        ok: false,
        error: 'يجب إدخال ثلاثة مواسم مختلفة على الأقل'
      });
    }

    const seasonData = [];
    const errors = [];

    // جلب نتائج المعايرة التاريخية
    for (const season of seasons) {
      try {
        const response = await axios.get(
          `http://127.0.0.1:${PORT}/api/backtest/calibration`,
          {
            params: {
              competition,
              season
            },
            timeout: 120000
          }
        );

        const data = response.data;

        if (
          !data.ok ||
          !Array.isArray(data.predictions) ||
          !data.predictions.length ||
          !data.split ||
          !data.calibration
        ) {
          throw new Error('بيانات الموسم غير مكتملة');
        }

        seasonData.push({
          season,
          trainingPredictions:
            data.split.trainingPredictions,

          ownTemperature:
            data.calibration.temperature,

          predictions: data.predictions
        });

      } catch (error) {
        errors.push({
          season,
          error: getApiError(error)
        });
      }
    }

    if (seasonData.length < 3) {
      return res.status(422).json({
        ok: false,
        error: 'عدد المواسم الناجحة غير كافٍ للاختبار الزمني',
        errors
      });
    }

    const resultNames = [
      'homeWin',
      'draw',
      'awayWin'
    ];

    function getProbabilities(item) {
      const values = [
        Number(item.rawProbabilities?.homeWin),
        Number(item.rawProbabilities?.draw),
        Number(item.rawProbabilities?.awayWin)
      ].map(value => value / 100);

      if (
        values.some(value =>
          !Number.isFinite(value) || value < 0
        )
      ) {
        return null;
      }

      const total = values.reduce(
        (sum, value) => sum + value,
        0
      );

      if (total <= 0) return null;

      return values.map(value => value / total);
    }

    function getActual(item) {
      return resultNames.indexOf(item.actualResult);
    }

    function applyTemperature(probabilities, temperature) {
      const values = probabilities.map(value =>
        Math.pow(
          Math.max(value, 0.000001),
          1 / temperature
        )
      );

      const total = values.reduce(
        (sum, value) => sum + value,
        0
      );

      return values.map(value => value / total);
    }

    function calculateMetrics(items, temperature = 1) {
      if (!items.length) return null;

      let correct = 0;
      let brierTotal = 0;
      let logLossTotal = 0;

      for (const item of items) {
        const probabilities = applyTemperature(
          item.probabilities,
          temperature
        );

        const predicted = probabilities.indexOf(
          Math.max(...probabilities)
        );

        if (predicted === item.actual) {
          correct++;
        }

        for (let i = 0; i < 3; i++) {
          const actual = i === item.actual ? 1 : 0;

          brierTotal += Math.pow(
            probabilities[i] - actual,
            2
          );
        }

        logLossTotal -= Math.log(
          Math.max(
            probabilities[item.actual],
            0.000001
          )
        );
      }

      return {
        accuracy: roundNumber(
          correct / items.length * 100,
          2
        ),

        brierScore: roundNumber(
          brierTotal / items.length,
          4
        ),

        logLoss: roundNumber(
          logLossTotal / items.length,
          4
        )
      };
    }

    // تجهيز بيانات المواسم
    for (const season of seasonData) {
      season.items = season.predictions
        .map(item => {
          const probabilities = getProbabilities(item);
          const actual = getActual(item);

          if (!probabilities || actual < 0) {
            return null;
          }

          return {
            probabilities,
            actual
          };
        })
        .filter(Boolean);
    }

    const results = [];

    // الاختبار الزمني:
    // كل موسم يستفيد من المواسم السابقة فقط
    for (let i = 1; i < seasonData.length; i++) {
      const target = seasonData[i];

      const previousSeasons = seasonData.filter(
        item =>
          Number(item.season) < Number(target.season)
      );

      if (
        !previousSeasons.length ||
        !target.items.length
      ) {
        errors.push({
          season: target.season,
          error: 'بيانات التدريب أو الاختبار غير كافية'
        });

        continue;
      }

      const totalTrainingPredictions =
        previousSeasons.reduce(
          (sum, item) =>
            sum + item.trainingPredictions,
          0
        );

      if (totalTrainingPredictions <= 0) {
        errors.push({
          season: target.season,
          error: 'عدد توقعات التدريب السابقة غير صالح'
        });

        continue;
      }

      const temperature =
        previousSeasons.reduce(
          (sum, item) =>
            sum +
            item.ownTemperature *
            item.trainingPredictions,
          0
        ) / totalTrainingPredictions;

      const raw = calculateMetrics(
        target.items,
        1
      );

      const calibrated = calculateMetrics(
        target.items,
        temperature
      );

      results.push({
        season: target.season,

        testedPredictions: target.items.length,

        trainingSeasons: previousSeasons.map(item => ({
          season: item.season,
          temperature: item.ownTemperature,
          trainingPredictions: item.trainingPredictions
        })),

        crossSeasonTemperature: roundNumber(
          temperature,
          4
        ),

        raw,
        calibrated,

        improvement: {
          accuracy: roundNumber(
            calibrated.accuracy - raw.accuracy,
            2
          ),

          brierScore: roundNumber(
            raw.brierScore - calibrated.brierScore,
            4
          ),

          logLoss: roundNumber(
            raw.logLoss - calibrated.logLoss,
            4
          )
        }
      });
    }

    if (!results.length) {
      return res.status(422).json({
        ok: false,
        error: 'لم تنتج عملية الاختبار أي نتائج صالحة',
        errors
      });
    }

    // التجميع الموزون
    const totalTestedPredictions = results.reduce(
      (sum, item) => sum + item.testedPredictions,
      0
    );

    function weightedAverage(selector, digits = 4) {
      const total = results.reduce(
        (sum, item) =>
          sum +
          selector(item) * item.testedPredictions,
        0
      );

      return roundNumber(
        total / totalTestedPredictions,
        digits
      );
    }

    const aggregate = {
      testedPredictions: totalTestedPredictions,

      raw: {
        accuracy: weightedAverage(
          item => item.raw.accuracy,
          2
        ),
        brierScore: weightedAverage(
          item => item.raw.brierScore
        ),
        logLoss: weightedAverage(
          item => item.raw.logLoss
        )
      },

      calibrated: {
        accuracy: weightedAverage(
          item => item.calibrated.accuracy,
          2
        ),
        brierScore: weightedAverage(
          item => item.calibrated.brierScore
        ),
        logLoss: weightedAverage(
          item => item.calibrated.logLoss
        )
      },

      improvement: {
        accuracy: weightedAverage(
          item => item.improvement.accuracy,
          2
        ),
        brierScore: weightedAverage(
          item => item.improvement.brierScore
        ),
        logLoss: weightedAverage(
          item => item.improvement.logLoss
        )
      }
    };

    const seasonsImproved = results.filter(
      item =>
        item.improvement.brierScore > 0 &&
        item.improvement.logLoss > 0
    ).length;

    const improvementRate = roundNumber(
      seasonsImproved / results.length * 100,
      2
    );

    // درجة مرشحة للإنتاج من بيانات التدريب التاريخية فقط
    const totalTrainingWeight = seasonData.reduce(
      (sum, item) =>
        sum + item.trainingPredictions,
      0
    );

    const candidateProductionTemperature =
      seasonData.reduce(
        (sum, item) =>
          sum +
          item.ownTemperature *
          item.trainingPredictions,
        0
      ) / totalTrainingWeight;

    // معايير الاعتماد
    const productionEligible =
      results.length >= 3 &&
      totalTestedPredictions >= 200 &&
      aggregate.improvement.brierScore > 0 &&
      aggregate.improvement.logLoss > 0 &&
      improvementRate >= 66.67;

    return res.json({
      ok: true,
      type: 'walk-forward-calibration-validation',

      competition,
      requestedSeasons: seasons,

      successfulSeasons: seasonData.length,
      testedSeasons: results.length,
      failedSeasonsCount: errors.length,

      generatedAt: new Date().toISOString(),

      validation: {
        method: 'Strict Chronological Walk-Forward',
        onlyPreviousSeasonsUsed: true,
        futureSeasonsUsedForTraining: false,
        sameSeasonCalibrationUsed: false,
        testSeasonExcludedFromCalibrationTraining: true
      },

      aggregation: {
        method: 'Weighted average by tested predictions',
        totalTestedPredictions
      },

      aggregate,

      stability: {
        seasonsImproved,
        seasonsTested: results.length,
        improvementRate,
        calibrationImprovedOverall:
          aggregate.improvement.brierScore > 0 &&
          aggregate.improvement.logLoss > 0
      },

      finalDecision: {
        productionEligible,
        productionActivated: false,

        requirements: {
          minimumTestedSeasons: 3,
          actualTestedSeasons: results.length,

          minimumTestedPredictions: 200,
          actualTestedPredictions: totalTestedPredictions,

          minimumImprovementRate: 66.67,
          actualImprovementRate: improvementRate,

          brierImproved:
            aggregate.improvement.brierScore > 0,

          logLossImproved:
            aggregate.improvement.logLoss > 0
        },

        candidateProductionTemperature:
          productionEligible
            ? roundNumber(
                candidateProductionTemperature,
                2
              )
            : null,

        note: productionEligible
          ? 'اجتازت المعايرة شروط الاختبار الزمني الأولية. يمكن الانتقال إلى مراجعة التفعيل في الإنتاج.'
          : 'لم تستوف المعايرة جميع شروط الاعتماد. يجب إبقاؤها متوقفة في الإنتاج.'
      },

      seasons: results,
      errors
    });

  } catch (error) {
    console.error(
      'Walk-forward calibration error:',
      getApiError(error)
    );

    return res.status(503).json({
      ok: false,
      error: getApiError(error)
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
