'use strict';

/**
 * صوفرا كوره | تحليل المباريات  —  الإصدار 2
 *
 * أهم التغييرات:
 *  - أمان: Helmet + Rate Limit + حماية مسارات الإدارة + إخفاء تفاصيل الأخطاء
 *  - عميل API مع طابور وحد طلبات (10/دقيقة) وإعادة محاولة عند 429
 *  - نموذج Dixon-Coles (هجوم/دفاع مع قوة الخصم ووزن زمني بالتاريخ) + Elo (Ensemble)
 *  - منع الاحتمالات المتطرفة، ومستوى ثقة ونطاق لكل مباراة
 *  - Backtest موحد (Walk-Forward) مع Brier / LogLoss / RPS و Bootstrap CI
 *  - تتبع التوقعات المستقبلية في Supabase (سجل الدقة العلني)
 *  - إصلاح نافذة توقيت عمّان، وموسم افتراضي صحيح، وحدود للكاش
 */

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cron = require('node-cron');
const path = require('path');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');

// ==================================================
// الإعدادات
// ==================================================

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.FOOTBALL_DATA_TOKEN;
const API_BASE = 'https://api.football-data.org/v4';
const TIME_ZONE = 'Asia/Amman';
const PROVIDER = 'football-data.org';
const MODEL_VERSION = 'dc-elo-v2';
const DAY_MS = 86400000;

const envNumber = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const DAILY_REFRESH_MINUTES = 15;
const TEAM_CACHE_HOURS = 6;
const HISTORY_MATCHES = 10;          // لعرض الفورمة فقط
const MAX_GOALS = 12;
const PROB_MIN = 0.03;               // أدنى احتمال معروض لنتيجة المباراة
const PROB_MAX = 0.92;               // أعلى احتمال معروض
const API_REQUESTS_PER_MINUTE = envNumber('API_REQUESTS_PER_MINUTE', 9);
const REFRESH_COOLDOWN_SECONDS = 120;
const POOL_MAX_AGE_HOURS = 18;

// بارامترات النموذج (يمكن ضبطها من متغيرات البيئة بعد التحقق بالـ Backtest)
const MODEL_PARAMS = Object.freeze({
  halfLifeDays: envNumber('HALF_LIFE_DAYS', 150),
  shrinkK: envNumber('SHRINK_K', 4),
  rho: envNumber('DC_RHO', -0.08),
  eloWeight: clamp(envNumber('ELO_WEIGHT', 0.2), 0, 1),
  maxAgeDays: 540,
  iterations: 30,
  minMatches: 3,
  minEffectiveWeight: 1.5
});

const PRODUCTION_TEMPERATURE = clamp(
  envNumber('PRODUCTION_CALIBRATION_TEMPERATURE', 1), 0.5, 2.5
);

// بطولات الملعب المحايد (لا ميزة أرض)
const NEUTRAL_COMPETITIONS = new Set(['WC', 'EC']);
// مسابقات موسمها يطابق السنة الميلادية
const CALENDAR_YEAR_COMPETITIONS = new Set(['BSA', 'CLI', 'WC', 'EC']);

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

// المسابقات التي تُبنى منها قاعدة التقييمات (تكلفتها طلبان لكل مسابقة)
const POOL_CODES = (process.env.POOL_COMPETITIONS
  ? process.env.POOL_COMPETITIONS.split(',').map(s => s.trim().toUpperCase())
  : ['PL', 'ELC', 'PD', 'BL1', 'SA', 'FL1', 'DED', 'PPL', 'BSA', 'CL', 'CLI']
).filter(Boolean);

// ==================================================
// Supabase
// ==================================================

let supabase = null;

if (process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY) {
  supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SECRET_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
} else {
  console.warn('Supabase غير مهيأ: سيعمل الموقع دون حفظ البيانات ودون سجل الدقة');
}

// ==================================================
// أدوات عامة
// ==================================================

class AppError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.publicMessage = message;
    this.status = status;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function roundNumber(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

function ammanDateOf(input) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(input));
}

const getAmmanDate = () => ammanDateOf(Date.now());

// تفاصيل الخطأ للسجلات فقط
function getApiError(error) {
  return (
    error?.response?.data?.message ||
    error?.response?.data?.error ||
    error?.message ||
    'خطأ غير معروف'
  );
}

// رسالة آمنة للمستخدم
function publicErrorMessage(error) {
  if (error instanceof AppError) return error.publicMessage;
  const status = error?.response?.status;
  if (status === 429) return 'تم بلوغ حد الطلبات لدى مصدر البيانات، حاول بعد قليل';
  if (status === 403) return 'مصدر البيانات لا يتيح هذه البيانات ضمن الخطة الحالية';
  if (status === 404) return 'لم يتم العثور على البيانات المطلوبة';
  return 'تعذر جلب البيانات حالياً، حاول لاحقاً';
}

function errorStatus(error) {
  if (error instanceof AppError) return error.status;
  const status = error?.response?.status;
  if (status === 429) return 429;
  return 503;
}

function requireApiKey() {
  if (!API_KEY) {
    console.error('FOOTBALL_DATA_TOKEN غير موجود في متغيرات البيئة');
    throw new AppError('الخدمة غير مهيأة حالياً', 503);
  }
}

const wrap = handler => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(error => {
    console.error(`${req.method} ${req.path} failed:`, getApiError(error));
    if (res.headersSent) return;
    res.status(errorStatus(error)).json({ ok: false, error: publicErrorMessage(error) });
  });

// كاش بحد أعلى وعمر عند القراءة
class TTLCache {
  constructor(max = 200) {
    this.max = max;
    this.map = new Map();
  }
  get(key, ttlMs) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.t > ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return entry.v;
  }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { t: Date.now(), v: value });
    while (this.map.size > this.max) {
      this.map.delete(this.map.keys().next().value);
    }
  }
}

// الموسم الافتراضي (يبدأ الموسم الأوروبي في يوليو/أغسطس)
function defaultSeasonFor(code, now = new Date()) {
  const year = now.getUTCFullYear();
  if (CALENDAR_YEAR_COMPETITIONS.has(code)) return year;
  return now.getUTCMonth() >= 6 ? year : year - 1;
}

function parseCompetition(query) {
  const code = String(query.competition || 'PL').trim().toUpperCase();
  if (!/^[A-Z0-9]{2,5}$/.test(code)) throw new AppError('رمز المسابقة غير صحيح', 400);
  return code;
}

function parseSeasons(raw, { min = 1, max = 6, fallback } = {}) {
  const list = String(raw || fallback || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  const unique = [...new Set(list)];
  if (
    unique.length < min || unique.length > max ||
    unique.some(s => !/^\d{4}$/.test(s))
  ) {
    throw new AppError(`أدخل من ${min} إلى ${max} مواسم بصيغة سنوات مثل 2024,2025`, 400);
  }
  return unique.map(Number).sort((a, b) => a - b);
}

function parseInclude(query, mainCode) {
  const list = String(query.include || '')
    .split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  if (list.length > 3 || list.some(c => !/^[A-Z0-9]{2,5}$/.test(c))) {
    throw new AppError('include يقبل حتى 3 رموز مسابقات صحيحة', 400);
  }
  return list.filter(c => c !== mainCode);
}

// ==================================================
// عميل المصدر: طابور + حد طلبات + إعادة محاولة
// ==================================================

class RateLimitedClient {
  constructor(perMinute) {
    this.interval = Math.ceil(60000 / Math.max(1, perMinute));
    this.nextAt = 0;
    this.queues = { high: [], low: [] };
    this.running = false;
  }

  request(pathname, params = {}, { priority = 'low', retries = 2 } = {}) {
    requireApiKey();
    return new Promise((resolve, reject) => {
      this.queues[priority === 'high' ? 'high' : 'low'].push({
        pathname, params, retries, priority, resolve, reject
      });
      this._pump();
    });
  }

  async _pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queues.high.length || this.queues.low.length) {
        const job = this.queues.high.shift() || this.queues.low.shift();
        const wait = this.nextAt - Date.now();
        if (wait > 0) await sleep(wait);
        this.nextAt = Date.now() + this.interval;

        try {
          const response = await axios.get(`${API_BASE}${job.pathname}`, {
            params: job.params,
            headers: { 'X-Auth-Token': API_KEY },
            timeout: 25000
          });
          job.resolve(response.data);
        } catch (error) {
          const status = error.response?.status;
          if (job.retries > 0 && (status === 429 || !error.response)) {
            const headers = error.response?.headers || {};
            const waitSeconds = clamp(
              Number(headers['retry-after'] || headers['x-requestcounter-reset']) || 20,
              5, 65
            );
            this.nextAt = Date.now() + waitSeconds * 1000;
            job.retries--;
            this.queues[job.priority === 'high' ? 'high' : 'low'].unshift(job);
          } else {
            job.reject(error);
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
}

const footballApi = new RateLimitedClient(API_REQUESTS_PER_MINUTE);

// ==================================================
// الحالة والكاش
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

let competitionsCache = { updatedAt: null, list: [] };
let refreshPromise = null;
let lastManualRefreshAt = 0;

const teamMatchesCache = new TTLCache(300);
const seasonCache = new TTLCache(60);
const backtestCache = new TTLCache(30);
const analysisCache = new TTLCache(300);
const fallbackContextCache = new TTLCache(100);
const trackRecordCache = new TTLCache(5);

// ==================================================
// المسابقات
// ==================================================

async function getAvailableCompetitions(force = false) {
  requireApiKey();

  const cacheAge = competitionsCache.updatedAt
    ? Date.now() - new Date(competitionsCache.updatedAt).getTime()
    : Infinity;

  if (!force && competitionsCache.list.length > 0 && cacheAge < DAY_MS) {
    return competitionsCache.list;
  }

  try {
    const data = await footballApi.request('/competitions', {}, { priority: 'high' });

    const competitions = (data.competitions || [])
      .filter(item => item.code)
      .map(item => ({
        id: item.id,
        name: item.name,
        code: item.code,
        type: item.type || null,
        area: item.area?.name || null
      }));

    if (!competitions.length) throw new Error('لم يرجع المصدر أي مسابقات');

    competitionsCache = { updatedAt: new Date().toISOString(), list: competitions };
    return competitions;
  } catch (error) {
    console.error('Competitions request failed:', getApiError(error));
    if (competitionsCache.list.length) return competitionsCache.list;
    return FALLBACK_COMPETITIONS;
  }
}

// ==================================================
// تحويل المباريات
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
      home: { id: match.homeTeam?.id, name: match.homeTeam?.name || 'غير محدد' },
      away: { id: match.awayTeam?.id, name: match.awayTeam?.name || 'غير محدد' }
    },
    goals: {
      home: match.score?.fullTime?.home ?? null,
      away: match.score?.fullTime?.away ?? null
    },
    prediction: null
  };
}

// نتيجة الوقت الأصلي (90 دقيقة): تتجنب احتساب الأشواط الإضافية وركلات الترجيح
function regularScore(match) {
  const score = match?.score || {};
  const reg = score.regularTime;
  if (
    score.duration && score.duration !== 'REGULAR' &&
    reg && reg.home != null && reg.away != null
  ) {
    return { home: reg.home, away: reg.away };
  }
  const full = score.fullTime || {};
  if (full.home == null || full.away == null) return null;
  return { home: full.home, away: full.away };
}

// صيغة مختصرة للمباراة المنتهية تستخدم في النموذج
function slimMatch(raw, code, season) {
  if (!raw || raw.status !== 'FINISHED' || !raw.utcDate) return null;
  if (!raw.homeTeam?.id || !raw.awayTeam?.id) return null;
  const score = regularScore(raw);
  if (!score) return null;
  const compCode = code || raw.competition?.code || 'UNK';
  return {
    id: raw.id,
    t: Date.parse(raw.utcDate),
    c: compCode,
    s: season ?? null,
    h: String(raw.homeTeam.id),
    a: String(raw.awayTeam.id),
    hn: raw.homeTeam.name || '',
    an: raw.awayTeam.name || '',
    hg: score.home,
    ag: score.away,
    n: NEUTRAL_COMPETITIONS.has(compCode)
  };
}

// ==================================================
// حفظ البيانات اليومية في Supabase
// ==================================================

async function saveDailyToDatabase(rawMatches, competitions) {
  if (!supabase) {
    return { configured: false, saved: false, message: 'قاعدة البيانات غير مهيأة' };
  }

  if (!rawMatches.length) {
    return {
      configured: true, saved: true,
      message: 'لا توجد مباريات لحفظها في هذا التحديث', matchesSaved: 0
    };
  }

  const competitionRows = competitions.map(item => ({
    provider: PROVIDER,
    external_id: String(item.id),
    name: item.name,
    country: item.area || null,
    competition_type: item.type || null
  }));

  const { data: savedCompetitions, error: competitionError } = await supabase
    .from('competitions')
    .upsert(competitionRows, { onConflict: 'provider,external_id' })
    .select('id,external_id');
  if (competitionError) throw competitionError;

  const competitionIds = new Map(
    (savedCompetitions || []).map(item => [String(item.external_id), item.id])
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
      .upsert(teamRows, { onConflict: 'provider,external_id' })
      .select('id,external_id');
    if (error) throw error;
    savedTeams = data || [];
  }

  const teamIds = new Map(savedTeams.map(item => [String(item.external_id), item.id]));

  const matchRows = rawMatches
    .filter(match =>
      match.id && match.homeTeam?.id && match.awayTeam?.id && match.utcDate &&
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
      .upsert(matchRows, { onConflict: 'provider,external_id' });
    if (error) throw error;
  }

  return {
    configured: true, saved: true,
    message: 'تمت مزامنة البيانات بنجاح',
    competitionsSaved: competitionRows.length,
    teamsSaved: teamRows.length,
    matchesSaved: matchRows.length
  };
}

// ==================================================
// تحديث مباريات اليوم (بتوقيت عمّان)
// ==================================================

async function refreshDaily() {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    requireApiKey();

    const today = getAmmanDate();
    const competitions = await getAvailableCompetitions();
    const codes = competitions.map(item => item.code).filter(Boolean);
    if (!codes.length) throw new AppError('لم يتم العثور على مسابقات', 503);

    // المصدر يفهم التواريخ بتوقيت UTC، فنجلب يوماً قبل وبعد ثم نفلتر بتوقيت عمّان
    const base = Date.parse(`${today}T00:00:00Z`);
    const data = await footballApi.request('/matches', {
      dateFrom: isoDay(base - DAY_MS),
      dateTo: isoDay(base + DAY_MS),
      competitions: codes.join(','),
      limit: 500
    }, { priority: 'high' });

    const rawMatches = data.matches || [];

    const uniqueMatches = Array.from(
      new Map(rawMatches.map(match => [match.id, match])).values()
    ).filter(match => match.utcDate && ammanDateOf(match.utcDate) === today);

    const fixtures = uniqueMatches
      .map(normalizeMatch)
      .sort((a, b) => new Date(a.fixture.date) - new Date(b.fixture.date));

    dailyCache = {
      ...dailyCache,
      updatedAt: new Date().toISOString(),
      fixtures,
      source: PROVIDER,
      sourceCount: rawMatches.length,
      competitionsChecked: codes.length,
      availableCompetitions: competitions.map(item => ({
        id: item.id, name: item.name, code: item.code, area: item.area
      })),
      warning: fixtures.length === 0 ? `لم يعثر المصدر على مباريات بتاريخ ${today}` : null
    };

    try {
      dailyCache.database = await saveDailyToDatabase(uniqueMatches, competitions);
    } catch (dbError) {
      console.error('Supabase save failed:', getApiError(dbError));
      dailyCache.database = {
        configured: Boolean(supabase),
        saved: false,
        message: 'تعذر حفظ البيانات في قاعدة البيانات'
      };
    }

    console.log(`Daily matches updated: ${fixtures.length}`);
    scheduleHousekeeping();
    return dailyCache;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

// ==================================================
// نموذج الهجوم/الدفاع (Dixon-Coles مبسّط) مع قوة الخصم
// ==================================================

/**
 * تقدير قوة هجوم ودفاع كل فريق بأقصى احتمال (Poisson) مع:
 *  - وزن زمني بالتاريخ الفعلي: 0.5^(days/halfLife)
 *  - انكماش نحو المتوسط (shrinkK) للفرق قليلة البيانات
 *  - متوسط أهداف وميزة أرض خاصان بكل مسابقة
 *  - قوة الخصم محسوبة ضمناً (الأهداف تُقاس مقابل دفاع الخصم)
 *
 * matches يجب أن تكون مرتبة تصاعدياً حسب t.
 * يستخدم مباريات t < asOfMs فقط (لا تسرب للمستقبل).
 */
function fitRatings(matches, asOfMs, params = MODEL_PARAMS, minRows = 20) {
  const rows = [];
  for (const m of matches) {
    if (m.t >= asOfMs) break;
    const days = (asOfMs - m.t) / DAY_MS;
    if (days > params.maxAgeDays) continue;
    rows.push({ m, w: Math.pow(0.5, days / params.halfLifeDays) });
  }

  const empty = {
    teams: new Map(), comps: new Map(),
    defaultComp: { mu: 1.2, hf: 1.25 }, mb: 1.35,
    rowsUsed: rows.length, asOf: asOfMs
  };
  if (rows.length < minRows) return empty;

  const teams = new Map();
  const comps = new Map();
  const getTeam = id => {
    let t = teams.get(id);
    if (!t) {
      t = { att: 1, def: 1, effN: 0, n: 0 };
      teams.set(id, t);
    }
    return t;
  };

  let goalSum = 0;
  let weightSum = 0;
  for (const { m, w } of rows) {
    const th = getTeam(m.h);
    const ta = getTeam(m.a);
    th.effN += w; ta.effN += w;
    th.n++; ta.n++;
    if (!comps.has(m.c)) comps.set(m.c, { mu: 1.2, hf: 1.25, rows: 0 });
    comps.get(m.c).rows++;
    goalSum += w * (m.hg + m.ag);
    weightSum += 2 * w;
  }

  const mb = Math.max(0.5, goalSum / weightSum);   // متوسط أهداف الفريق في المباراة
  for (const c of comps.values()) c.mu = mb * 0.9;

  const K = params.shrinkK;
  const HF_PRIOR = 1.25;
  const HF_MASS = 6;
  const DAMP = 0.7;

  for (let it = 0; it < params.iterations; it++) {
    // 1) متوسط الأهداف وميزة الأرض لكل مسابقة
    const muNum = new Map(), muDen = new Map(), hfNum = new Map(), hfDen = new Map();
    for (const { m, w } of rows) {
      const th = teams.get(m.h), ta = teams.get(m.a);
      muNum.set(m.c, (muNum.get(m.c) || 0) + w * m.ag);
      muDen.set(m.c, (muDen.get(m.c) || 0) + w * ta.att * th.def);
    }
    for (const [code, c] of comps) {
      const den = muDen.get(code);
      if (den > 0) c.mu = clamp(muNum.get(code) / den, 0.3, 3);
    }
    for (const { m, w } of rows) {
      if (m.n) continue;
      const c = comps.get(m.c);
      const th = teams.get(m.h), ta = teams.get(m.a);
      hfNum.set(m.c, (hfNum.get(m.c) || 0) + w * m.hg);
      hfDen.set(m.c, (hfDen.get(m.c) || 0) + w * c.mu * th.att * ta.def);
    }
    for (const [code, c] of comps) {
      c.hf = clamp(
        ((hfNum.get(code) || 0) + HF_MASS * HF_PRIOR * mb) /
        ((hfDen.get(code) || 0) + HF_MASS * mb),
        1.0, 1.6
      );
    }

    // 2) الهجوم والدفاع
    const attNum = new Map(), attDen = new Map(), defNum = new Map(), defDen = new Map();
    for (const id of teams.keys()) {
      attNum.set(id, K * mb); attDen.set(id, K * mb);
      defNum.set(id, K * mb); defDen.set(id, K * mb);
    }
    for (const { m, w } of rows) {
      const c = comps.get(m.c);
      const hf = m.n ? 1 : c.hf;
      const th = teams.get(m.h), ta = teams.get(m.a);

      attNum.set(m.h, attNum.get(m.h) + w * m.hg);
      attDen.set(m.h, attDen.get(m.h) + w * c.mu * hf * ta.def);
      attNum.set(m.a, attNum.get(m.a) + w * m.ag);
      attDen.set(m.a, attDen.get(m.a) + w * c.mu * th.def);

      defNum.set(m.h, defNum.get(m.h) + w * m.ag);
      defDen.set(m.h, defDen.get(m.h) + w * c.mu * ta.att);
      defNum.set(m.a, defNum.get(m.a) + w * m.hg);
      defDen.set(m.a, defDen.get(m.a) + w * c.mu * hf * th.att);
    }

    let attSum = 0, defSum = 0;
    for (const [id, t] of teams) {
      t.att = (1 - DAMP) * t.att + DAMP * (attNum.get(id) / attDen.get(id));
      t.def = (1 - DAMP) * t.def + DAMP * (defNum.get(id) / defDen.get(id));
      attSum += t.att; defSum += t.def;
    }
    const attMean = attSum / teams.size;
    const defMean = defSum / teams.size;
    for (const t of teams.values()) {
      t.att = clamp(t.att / attMean, 0.2, 4);
      t.def = clamp(t.def / defMean, 0.2, 4);
    }
  }

  const compList = [...comps.values()];
  const defaultComp = {
    mu: compList.reduce((s, c) => s + c.mu, 0) / compList.length,
    hf: 1.25
  };

  return { teams, comps, defaultComp, mb, rowsUsed: rows.length, asOf: asOfMs };
}

// ==================================================
// Elo
// ==================================================

const ELO = { initial: 1500, k: 20, homeAdv: 65, drawTheta: 90, scale: 400 / Math.LN10 };

function eloProbabilities(elo, homeId, awayId, neutral) {
  const rh = elo.get(homeId)?.r ?? ELO.initial;
  const ra = elo.get(awayId)?.r ?? ELO.initial;
  const d = rh - ra + (neutral ? 0 : ELO.homeAdv);
  const pH = 1 / (1 + Math.exp(-(d - ELO.drawTheta) / ELO.scale));
  const pA = 1 / (1 + Math.exp((d + ELO.drawTheta) / ELO.scale));
  const pD = Math.max(0, 1 - pH - pA);
  const total = pH + pD + pA;
  return [pH / total, pD / total, pA / total];
}

function eloUpdate(elo, m) {
  const home = elo.get(m.h) || { r: ELO.initial, n: 0 };
  const away = elo.get(m.a) || { r: ELO.initial, n: 0 };
  const d = home.r - away.r + (m.n ? 0 : ELO.homeAdv);
  const expected = 1 / (1 + Math.pow(10, -d / 400));
  const actual = m.hg > m.ag ? 1 : m.hg === m.ag ? 0.5 : 0;
  const gd = Math.abs(m.hg - m.ag);
  const mult = 1 + Math.log(Math.max(1, gd));
  const delta = ELO.k * mult * (actual - expected);
  home.r += delta; away.r -= delta;
  home.n++; away.n++;
  elo.set(m.h, home);
  elo.set(m.a, away);
}

function buildElo(sortedMatches, untilMs = Infinity) {
  const elo = new Map();
  let i = 0;
  while (i < sortedMatches.length && sortedMatches[i].t < untilMs) {
    // مباريات اليوم نفسه تُحدَّث معاً
    const day = isoDay(sortedMatches[i].t);
    const group = [];
    while (i < sortedMatches.length && sortedMatches[i].t < untilMs &&
           isoDay(sortedMatches[i].t) === day) {
      group.push(sortedMatches[i++]);
    }
    for (const m of group) eloUpdate(elo, m);
  }
  return elo;
}

// ==================================================
// الاحتمالات: مصفوفة النتائج مع تصحيح Dixon-Coles
// ==================================================

function poissonPmf(lambda, max) {
  const out = new Array(max + 1);
  out[0] = Math.exp(-lambda);
  for (let k = 1; k <= max; k++) out[k] = out[k - 1] * lambda / k;
  return out;
}

function dcTau(h, a, lh, la, rho) {
  let tau = 1;
  if (h === 0 && a === 0) tau = 1 - lh * la * rho;
  else if (h === 0 && a === 1) tau = 1 + lh * rho;
  else if (h === 1 && a === 0) tau = 1 + la * rho;
  else if (h === 1 && a === 1) tau = 1 - rho;
  return Math.max(0, tau);
}

function scoreMatrix(lh, la, rho, maxGoals = MAX_GOALS) {
  const ph = poissonPmf(lh, maxGoals);
  const pa = poissonPmf(la, maxGoals);

  let total = 0, home = 0, draw = 0, away = 0;
  let o05 = 0, o15 = 0, o25 = 0, o35 = 0, btts = 0, hs = 0, as = 0;
  const lines = [];

  for (let h = 0; h <= maxGoals; h++) {
    for (let a = 0; a <= maxGoals; a++) {
      const p = ph[h] * pa[a] * dcTau(h, a, lh, la, rho);
      total += p;
      lines.push({ h, a, p });
      if (h > a) home += p; else if (h === a) draw += p; else away += p;
      const goals = h + a;
      if (goals >= 1) o05 += p;
      if (goals >= 2) o15 += p;
      if (goals >= 3) o25 += p;
      if (goals >= 4) o35 += p;
      if (h > 0 && a > 0) btts += p;
      if (h > 0) hs += p;
      if (a > 0) as += p;
    }
  }

  const n = v => (total > 0 ? v / total : 0);
  lines.sort((x, y) => y.p - x.p);

  return {
    home: n(home), draw: n(draw), away: n(away),
    over: { o05: n(o05), o15: n(o15), o25: n(o25), o35: n(o35) },
    btts: n(btts), homeScores: n(hs), awayScores: n(as),
    top: lines.slice(0, 5).map(x => ({ score: `${x.h}-${x.a}`, probability: n(x.p) }))
  };
}

// منع الاحتمالات المتطرفة (3% - 92%): القيم المقيّدة تُثبَّت على الحد وتُوزَّع البقية بالتناسب
function softenResult(p, min = PROB_MIN, max = PROB_MAX) {
  const total = p.reduce((s, v) => s + v, 0) || 1;
  let q = p.map(v => v / total);
  const fixed = new Array(q.length).fill(false);

  for (let iter = 0; iter < q.length + 1; iter++) {
    let changed = false;
    q.forEach((v, i) => {
      if (fixed[i]) return;
      if (v < min) { q[i] = min; fixed[i] = true; changed = true; }
      else if (v > max) { q[i] = max; fixed[i] = true; changed = true; }
    });
    const fixedSum = q.reduce((s, v, i) => s + (fixed[i] ? v : 0), 0);
    const freeSum = q.reduce((s, v, i) => s + (fixed[i] ? 0 : v), 0);
    const target = 1 - fixedSum;
    if (freeSum > 0 && target > 0) {
      q = q.map((v, i) => (fixed[i] ? v : v * target / freeSum));
    }
    if (!changed) break;
  }

  // إذا بقي جزء غير موزع (مثلاً 92% + 3% + 3%) نوزعه على النتائج التي ليست عند الحد الأعلى
  const sum = q.reduce((s, v) => s + v, 0);
  if (Math.abs(sum - 1) > 1e-9) {
    const receivers = q.map((v, i) => i).filter(i => q[i] < max - 1e-9);
    if (receivers.length) {
      const add = (1 - sum) / receivers.length;
      receivers.forEach(i => { q[i] += add; });
    }
  }
  return q;
}

function applyTemperature(probabilities, temperature) {
  const values = probabilities.map(v => Math.pow(Math.max(v, 1e-6), 1 / temperature));
  const total = values.reduce((s, v) => s + v, 0);
  return values.map(v => v / total);
}

/**
 * توقع مباراة من سياق {ratings, elo}.
 * تُستخدم الدالة نفسها في الإنتاج وفي الـ Backtest لضمان تطابق الاثنين.
 */
function predictMatch(ctx, homeId, awayId, compCode, neutral, opts = {}) {
  const params = opts.params || MODEL_PARAMS;
  const temperature = opts.temperature || 1;

  const th = ctx.ratings.teams.get(String(homeId));
  const ta = ctx.ratings.teams.get(String(awayId));
  if (!th || !ta) return null;
  if (th.n < params.minMatches || ta.n < params.minMatches) return null;
  if (th.effN < params.minEffectiveWeight || ta.effN < params.minEffectiveWeight) return null;

  const comp = ctx.ratings.comps.get(compCode) || ctx.ratings.defaultComp;
  const hf = neutral ? 1 : comp.hf;
  const lambdaHome = clamp(comp.mu * hf * th.att * ta.def, 0.2, 4.5);
  const lambdaAway = clamp(comp.mu * ta.att * th.def, 0.2, 4.5);

  const matrix = scoreMatrix(lambdaHome, lambdaAway, params.rho);
  const dc = [matrix.home, matrix.draw, matrix.away];
  const eloP = eloProbabilities(ctx.elo, String(homeId), String(awayId), neutral);

  let blended = params.eloWeight > 0
    ? dc.map((v, i) => (1 - params.eloWeight) * v + params.eloWeight * eloP[i])
    : dc;
  if (temperature !== 1) blended = applyTemperature(blended, temperature);

  const final = softenResult(blended);
  const disagreement = Math.max(...dc.map((v, i) => Math.abs(v - eloP[i])));

  return {
    lambdaHome, lambdaAway, matrix, dc, elo: eloP, final, disagreement,
    effHome: th.effN, effAway: ta.effN, nHome: th.n, nAway: ta.n,
    comp: { mu: comp.mu, hf }
  };
}

// ==================================================
// مستوى الثقة والنطاق
// ==================================================

function assessConfidence(pred, { degraded = false, neutral = false } = {}) {
  const minEff = Math.min(pred.effHome, pred.effAway);
  const warnings = [];
  let score = 0;

  if (minEff >= 8) score += 2;
  else if (minEff >= 4) score += 1;
  else warnings.push('بيانات أحد الفريقين قليلة، فالتقدير أقل موثوقية');

  if (!degraded) score += 1;
  else warnings.push('التقدير مبني على مباريات الفريقين فقط دون قاعدة التقييمات الكاملة');

  if (pred.disagreement <= 0.06) score += 1;
  else if (pred.disagreement > 0.12) {
    score -= 1;
    warnings.push('هناك اختلاف ملحوظ بين نموذجي التقدير');
  }

  if (neutral) warnings.push('بطولة مجمّعة/ملعب محايد: ميزة الأرض غير مطبقة');

  const level = score >= 3 ? 'high' : score >= 2 ? 'medium' : 'low';
  const label = { high: 'عالٍ', medium: 'متوسط', low: 'منخفض' }[level];

  // نطاق تقريبي (تقدير إرشادي وليس فاصل ثقة إحصائياً)
  const halfWidth = clamp(
    0.03 + pred.disagreement / 2 + 0.10 / Math.sqrt(Math.max(minEff, 1)),
    0.03, 0.20
  );
  const range = {};
  ['homeWin', 'draw', 'awayWin'].forEach((key, i) => {
    range[key] = {
      low: roundNumber(Math.max(0, pred.final[i] - halfWidth) * 100, 1),
      high: roundNumber(Math.min(1, pred.final[i] + halfWidth) * 100, 1)
    };
  });

  return { level, label, warnings, range, rangeMethod: 'heuristic', halfWidthPoints: roundNumber(halfWidth * 100, 1) };
}

function classifyCertainty(probability) {
  if (probability >= 0.75) return 'منخفضة نسبياً';
  if (probability >= 0.60) return 'متوسطة';
  return 'مرتفعة';
}

// ==================================================
// قاعدة التقييمات (Pool)
// ==================================================

const pool = {
  ready: false,
  building: false,
  buildPromise: null,
  updatedAt: 0,
  matches: [],
  byTeam: new Map(),
  ratings: null,
  elo: null,
  loaded: [],
  failed: [],
  lastError: null
};

async function fetchCompetitionSeason(code, season, priority = 'low') {
  const key = `${code}:${season}`;
  const isPast = season < defaultSeasonFor(code);
  const ttl = isPast ? 7 * DAY_MS : 3 * 3600 * 1000;

  const cached = seasonCache.get(key, ttl);
  if (cached) return cached;

  const data = await footballApi.request(
    `/competitions/${code}/matches`,
    { season, status: 'FINISHED' },
    { priority }
  );

  const matches = (data.matches || [])
    .map(m => slimMatch(m, code, season))
    .filter(Boolean)
    .sort((x, y) => x.t - y.t);

  seasonCache.set(key, matches);
  return matches;
}

function indexByTeam(matches) {
  const byTeam = new Map();
  for (const m of matches) {
    for (const id of [m.h, m.a]) {
      if (!byTeam.has(id)) byTeam.set(id, []);
      byTeam.get(id).push(m);
    }
  }
  for (const list of byTeam.values()) list.sort((x, y) => y.t - x.t);   // الأحدث أولاً
  return byTeam;
}

async function refreshPool() {
  if (pool.building) return pool.buildPromise;

  pool.buildPromise = (async () => {
    pool.building = true;
    try {
      requireApiKey();
      const competitions = await getAvailableCompetitions();
      const available = new Set(competitions.map(c => c.code));
      const codes = POOL_CODES.filter(code => available.has(code));

      const byId = new Map();
      const loaded = [];
      const failed = [];

      for (const code of codes) {
        const current = defaultSeasonFor(code);
        for (const season of [current - 1, current]) {
          try {
            const list = await fetchCompetitionSeason(code, season, 'low');
            list.forEach(m => byId.set(m.id, m));
            loaded.push({ code, season, matches: list.length });
          } catch (error) {
            failed.push({ code, season, status: error.response?.status || null });
            console.error(`Pool fetch ${code} ${season}:`, getApiError(error));
          }
        }
      }

      const matches = [...byId.values()].sort((x, y) => x.t - y.t);
      if (matches.length < 100) {
        throw new Error(`بيانات غير كافية لبناء التقييمات (${matches.length})`);
      }

      const ratings = fitRatings(matches, Date.now() + 1);
      const elo = buildElo(matches);

      pool.matches = matches;
      pool.byTeam = indexByTeam(matches);
      pool.ratings = ratings;
      pool.elo = elo;
      pool.loaded = loaded;
      pool.failed = failed;
      pool.ready = ratings.teams.size > 0;
      pool.updatedAt = Date.now();
      pool.lastError = null;
      analysisCache.map.clear();
      console.log(`Pool ready: ${matches.length} matches, ${ratings.teams.size} teams`);
      scheduleHousekeeping();
    } catch (error) {
      pool.lastError = getApiError(error);
      console.error('Pool refresh failed:', pool.lastError);
    } finally {
      pool.building = false;
    }
  })();

  return pool.buildPromise;
}

function maybeRefreshPool() {
  if (pool.building) return;
  const age = pool.updatedAt ? Date.now() - pool.updatedAt : Infinity;
  if (age > POOL_MAX_AGE_HOURS * 3600 * 1000) {
    refreshPool().catch(e => console.error('Pool refresh error:', getApiError(e)));
  }
}

// ==================================================
// سياق التحليل (قاعدة كاملة أو احتياطي من مباريات الفريقين)
// ==================================================

async function getTeamMatches(teamId) {
  const key = String(teamId);
  const cached = teamMatchesCache.get(key, TEAM_CACHE_HOURS * 3600 * 1000);
  if (cached) return cached;

  const to = new Date();
  const from = new Date(Date.now() - 365 * DAY_MS);

  const data = await footballApi.request(`/teams/${teamId}/matches`, {
    dateFrom: isoDay(from.getTime()),
    dateTo: isoDay(to.getTime()),
    status: 'FINISHED',
    limit: 100
  }, { priority: 'high' });

  const matches = (data.matches || [])
    .map(m => slimMatch(m, m.competition?.code, null))
    .filter(Boolean)
    .sort((x, y) => y.t - x.t);

  teamMatchesCache.set(key, matches);
  return matches;
}

async function buildFallbackContext(homeId, awayId) {
  const key = `${homeId}-${awayId}`;
  const cached = fallbackContextCache.get(key, 3600 * 1000);
  if (cached) return cached;

  const [homeMatches, awayMatches] = await Promise.all([
    getTeamMatches(homeId), getTeamMatches(awayId)
  ]);

  const byId = new Map();
  [...homeMatches, ...awayMatches].forEach(m => byId.set(m.id, m));
  const matches = [...byId.values()].sort((x, y) => x.t - y.t);

  const ctx = {
    ratings: fitRatings(matches, Date.now() + 1, MODEL_PARAMS, 6),
    elo: buildElo(matches),
    teamMatches: id => (String(id) === String(homeId) ? homeMatches : awayMatches),
    degraded: true,
    source: 'team-history'
  };

  fallbackContextCache.set(key, ctx);
  return ctx;
}

async function getModelContext(homeId, awayId) {
  maybeRefreshPool();

  if (pool.ready) {
    const th = pool.ratings.teams.get(homeId);
    const ta = pool.ratings.teams.get(awayId);
    if (th && ta && th.n >= MODEL_PARAMS.minMatches && ta.n >= MODEL_PARAMS.minMatches) {
      return {
        ratings: pool.ratings,
        elo: pool.elo,
        teamMatches: id => pool.byTeam.get(String(id)) || [],
        degraded: false,
        source: 'pool'
      };
    }
  }
  return buildFallbackContext(homeId, awayId);
}

// ==================================================
// إحصائيات فورمة الفريق (للعرض)
// ==================================================

function calculateTeamForm(matchesDesc, teamId) {
  const recent = (matchesDesc || []).slice(0, HISTORY_MATCHES);
  if (!recent.length) return null;

  const GOALS_PRIOR = 1.35;
  const PRIOR_WEIGHT = 3;
  let wins = 0, draws = 0, losses = 0, goalsFor = 0, goalsAgainst = 0;
  let wFor = 0, wAgainst = 0, wTotal = 0, wPoints = 0;
  const form = [];

  recent.forEach((m, index) => {
    const isHome = m.h === String(teamId);
    const scored = isHome ? m.hg : m.ag;
    const conceded = isHome ? m.ag : m.hg;
    const weight = Math.exp(-index / 5);

    goalsFor += scored; goalsAgainst += conceded;
    wFor += scored * weight; wAgainst += conceded * weight; wTotal += weight;

    let points = 0, result = 'D';
    if (scored > conceded) { wins++; points = 3; result = 'W'; }
    else if (scored === conceded) { draws++; points = 1; }
    else { losses++; result = 'L'; }

    wPoints += points * weight;
    form.push(result);
  });

  const total = wins + draws + losses;
  if (total < MODEL_PARAMS.minMatches || wTotal <= 0) return null;

  return {
    matches: total, wins, draws, losses, goalsFor, goalsAgainst,
    averageScored: roundNumber((wFor + GOALS_PRIOR * PRIOR_WEIGHT) / (wTotal + PRIOR_WEIGHT)),
    averageConceded: roundNumber((wAgainst + GOALS_PRIOR * PRIOR_WEIGHT) / (wTotal + PRIOR_WEIGHT)),
    averagePoints: roundNumber(wPoints / wTotal),
    points: wins * 3 + draws,
    winRate: roundNumber((wins / total) * 100, 1),
    form: form.slice(0, 5)
  };
}

// ==================================================
// بناء استجابة التحليل
// ==================================================

function buildAnalysisPayload(fx, pred, ctx, confidence) {
  const pct = (v, d = 1) => roundNumber(v * 100, d);
  const [pH, pD, pA] = pred.final;
  const m = pred.matrix;

  return {
    expectedGoals: {
      home: roundNumber(pred.lambdaHome),
      away: roundNumber(pred.lambdaAway),
      total: roundNumber(pred.lambdaHome + pred.lambdaAway)
    },

    markets: {
      result: { homeWin: pct(pH), draw: pct(pD), awayWin: pct(pA) },
      doubleChance: {
        homeOrDraw: pct(pH + pD),
        awayOrDraw: pct(pA + pD),
        homeOrAway: pct(pH + pA)
      },
      totals: {
        over05: pct(m.over.o05), under05: pct(1 - m.over.o05),
        over15: pct(m.over.o15), under15: pct(1 - m.over.o15),
        over25: pct(m.over.o25), under25: pct(1 - m.over.o25),
        over35: pct(m.over.o35), under35: pct(1 - m.over.o35)
      },
      bothTeamsToScore: { yes: pct(m.btts), no: pct(1 - m.btts) },
      teamToScore: { home: pct(m.homeScores), away: pct(m.awayScores) }
    },

    mostLikelyScores: m.top.map(x => ({
      score: x.score, probability: roundNumber(x.probability * 100, 2)
    })),

    // اسم الحقل قديم للتوافق مع الواجهة، ومعناه: درجة يقين النتيجة
    risk: {
      homeWin: classifyCertainty(pH),
      draw: classifyCertainty(pD),
      awayWin: classifyCertainty(pA),
      over25: classifyCertainty(m.over.o25),
      under25: classifyCertainty(1 - m.over.o25),
      bothTeamsScore: classifyCertainty(m.btts)
    },

    models: {
      dixonColes: { homeWin: pct(pred.dc[0]), draw: pct(pred.dc[1]), awayWin: pct(pred.dc[2]) },
      elo: { homeWin: pct(pred.elo[0]), draw: pct(pred.elo[1]), awayWin: pct(pred.elo[2]) },
      disagreementPoints: pct(pred.disagreement)
    },

    modelInfo: {
      name: 'Dixon-Coles (time-decayed attack/defense) + Elo ensemble',
      version: MODEL_VERSION,
      halfLifeDays: MODEL_PARAMS.halfLifeDays,
      shrinkK: MODEL_PARAMS.shrinkK,
      rho: MODEL_PARAMS.rho,
      eloWeight: MODEL_PARAMS.eloWeight,
      probabilityBounds: [PROB_MIN * 100, PROB_MAX * 100],
      dataSource: ctx.source,
      calibrated: PRODUCTION_TEMPERATURE !== 1
    },

    note: 'هذه احتمالات إحصائية تقديرية وليست ضماناً لنتائج المباريات أو الأرباح'
  };
}

async function analyzeFixture(fx) {
  const homeId = String(fx.teams.home.id);
  const awayId = String(fx.teams.away.id);
  const compCode = fx.league.code;
  const neutral = NEUTRAL_COMPETITIONS.has(compCode);

  const cacheKey = `${fx.fixture.id}:${pool.updatedAt}`;
  const cached = analysisCache.get(cacheKey, 10 * 60 * 1000);
  if (cached) return cached;

  const ctx = await getModelContext(homeId, awayId);
  const pred = predictMatch(ctx, homeId, awayId, compCode, neutral, {
    temperature: PRODUCTION_TEMPERATURE
  });

  if (!pred) {
    throw new AppError(
      `لا توجد مباريات سابقة كافية. يحتاج كل فريق إلى ${MODEL_PARAMS.minMatches} مباريات مكتملة على الأقل`,
      422
    );
  }

  const confidence = assessConfidence(pred, { degraded: ctx.degraded, neutral });
  const analysis = buildAnalysisPayload(fx, pred, ctx, confidence);

  const body = {
    matchId: fx.fixture.id,
    match: {
      home: fx.teams.home.name,
      away: fx.teams.away.name,
      league: fx.league.name,
      date: fx.fixture.date
    },
    home: { name: fx.teams.home.name, stats: calculateTeamForm(ctx.teamMatches(homeId), homeId) },
    away: { name: fx.teams.away.name, stats: calculateTeamForm(ctx.teamMatches(awayId), awayId) },
    analysis,
    calibration: {
      enabled: PRODUCTION_TEMPERATURE !== 1,
      method: 'Temperature Scaling',
      temperature: roundNumber(PRODUCTION_TEMPERATURE, 2)
    },
    confidence: {
      status: PRODUCTION_TEMPERATURE !== 1 ? 'احتمالات معايرة' : 'غير معايرة',
      explanation: PRODUCTION_TEMPERATURE !== 1
        ? 'تم تطبيق معايرة الاحتمالات على نتائج الفوز والتعادل والخسارة.'
        : 'المعايرة غير مفعلة حالياً، ويعمل النموذج بالاحتمالات الأصلية.',
      level: confidence.level,
      label: confidence.label,
      warnings: confidence.warnings,
      range: confidence.range,
      rangeMethod: confidence.rangeMethod
    },
    note: 'الاحتمالات تقديرات إحصائية وليست ضماناً لنتائج المباريات أو الأرباح'
  };

  analysisCache.set(cacheKey, body);
  return body;
}

// ==================================================
// مقاييس التقييم
// ==================================================

const OUTCOMES = ['homeWin', 'draw', 'awayWin'];

const argmax = p => p.indexOf(Math.max(...p));
const outcomeIndex = (hg, ag) => (hg > ag ? 0 : hg === ag ? 1 : 2);
const brier3 = (p, a) => p.reduce((s, v, i) => s + (v - (i === a ? 1 : 0)) ** 2, 0);
const logLoss3 = (p, a) => -Math.log(Math.max(p[a], 1e-6));
function rps3(p, a) {
  const c1 = p[0], c2 = p[0] + p[1];
  const a1 = a === 0 ? 1 : 0, a2 = a <= 1 ? 1 : 0;
  return ((c1 - a1) ** 2 + (c2 - a2) ** 2) / 2;
}

function scoreSet(items, pick) {
  const n = items.length;
  let correct = 0, brier = 0, ll = 0, rps = 0;
  for (const it of items) {
    const p = pick(it);
    if (argmax(p) === it.actual) correct++;
    brier += brier3(p, it.actual);
    ll += logLoss3(p, it.actual);
    rps += rps3(p, it.actual);
  }
  return {
    accuracy: roundNumber(correct / n * 100, 2),
    brierScore: roundNumber(brier / n, 4),
    logLoss: roundNumber(ll / n, 4),
    rps: roundNumber(rps / n, 4)
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// فاصل ثقة Bootstrap لمتوسط الفرق (بذرة ثابتة لإعادة الإنتاج)
function bootstrapMeanDiff(diffs, iterations = 1000, seed = 20260101) {
  const n = diffs.length;
  if (n < 30) return null;
  const rnd = mulberry32(seed);
  const means = new Array(iterations);
  for (let it = 0; it < iterations; it++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += diffs[(rnd() * n) | 0];
    means[it] = s / n;
  }
  means.sort((x, y) => x - y);
  const mean = diffs.reduce((s, v) => s + v, 0) / n;
  const low = means[Math.floor(iterations * 0.025)];
  const high = means[Math.floor(iterations * 0.975)];
  return {
    mean: roundNumber(mean, 4), low: roundNumber(low, 4), high: roundNumber(high, 4),
    significant: low > 0 || high < 0
  };
}

const CALIBRATION_BINS = [
  [0.3, 0.4, '30-40%'], [0.4, 0.5, '40-50%'], [0.5, 0.6, '50-60%'],
  [0.6, 0.7, '60-70%'], [0.7, 0.8, '70-80%'], [0.8, 0.9, '80-90%'], [0.9, 1.001, '90-100%']
];

function calculateCalibration(preds) {
  const valid = preds.map(x => ({
    conf: Math.max(...x.p), ok: argmax(x.p) === x.actual
  }));
  if (!valid.length) return { available: false, reason: 'لا توجد بيانات كافية لحساب المعايرة' };

  let ece = 0;
  const confidenceBins = CALIBRATION_BINS.map(([min, max, label]) => {
    const items = valid.filter(v => v.conf >= min && v.conf < max);
    if (!items.length) {
      return { range: label, matches: 0, averageConfidence: null, actualAccuracy: null, calibrationError: null };
    }
    const avgConf = items.reduce((s, v) => s + v.conf, 0) / items.length;
    const acc = items.filter(v => v.ok).length / items.length;
    ece += (items.length / valid.length) * Math.abs(avgConf - acc);
    return {
      range: label, matches: items.length,
      averageConfidence: roundNumber(avgConf * 100, 2),
      actualAccuracy: roundNumber(acc * 100, 2),
      calibrationError: roundNumber(Math.abs(avgConf - acc) * 100, 2)
    };
  });

  return {
    available: true,
    testedPredictions: valid.length,
    expectedCalibrationError: roundNumber(ece * 100, 2),
    confidenceBins
  };
}

function calculateConfidenceThresholds(preds) {
  return [0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70].map(threshold => {
    const eligible = preds.filter(x => Math.max(...x.p) >= threshold);
    const correct = eligible.filter(x => argmax(x.p) === x.actual).length;
    return {
      threshold: roundNumber(threshold * 100, 0),
      matches: eligible.length,
      correct,
      accuracy: eligible.length ? roundNumber(correct / eligible.length * 100, 2) : null,
      coverage: preds.length ? roundNumber(eligible.length / preds.length * 100, 2) : 0
    };
  });
}

function evaluatePredictions(preds) {
  const n = preds.length;
  if (!n) return null;

  const finalSet = scoreSet(preds, x => x.p);
  const baseSet = scoreSet(preds, x => x.base);
  const dcSet = scoreSet(preds, x => x.dc);
  const eloSet = scoreSet(preds, x => x.elo);

  // فرق الخسارة (موجب = النموذج أفضل من المرجع)
  const llDiffs = preds.map(x => logLoss3(x.base, x.actual) - logLoss3(x.p, x.actual));
  const accDiffs = preds.map(x =>
    (argmax(x.p) === x.actual ? 1 : 0) - (argmax(x.base) === x.actual ? 1 : 0)
  );

  let o25Correct = 0, o25Brier = 0, bttsCorrect = 0, bttsBrier = 0;
  let homeErr = 0, awayErr = 0, drawPred = 0, drawActual = 0;
  for (const x of preds) {
    const actualO25 = x.hg + x.ag > 2 ? 1 : 0;
    const actualBtts = x.hg > 0 && x.ag > 0 ? 1 : 0;
    if ((x.pOver25 >= 0.5 ? 1 : 0) === actualO25) o25Correct++;
    if ((x.pBtts >= 0.5 ? 1 : 0) === actualBtts) bttsCorrect++;
    o25Brier += (x.pOver25 - actualO25) ** 2;
    bttsBrier += (x.pBtts - actualBtts) ** 2;
    homeErr += Math.abs(x.lh - x.hg);
    awayErr += Math.abs(x.la - x.ag);
    drawPred += x.p[1];
    if (x.actual === 1) drawActual++;
  }

  return {
    sample: n,
    models: { ensemble: finalSet, dixonColes: dcSet, elo: eloSet, baseline: baseSet },
    metrics: {
      resultAccuracy: finalSet.accuracy,
      baselineAccuracy: baseSet.accuracy,
      accuracyDifferencePercentagePoints: roundNumber(finalSet.accuracy - baseSet.accuracy, 2),
      brierScore: finalSet.brierScore,
      baselineBrierScore: baseSet.brierScore,
      logLoss: finalSet.logLoss,
      baselineLogLoss: baseSet.logLoss,
      rps: finalSet.rps,
      baselineRps: baseSet.rps,
      over25Accuracy: roundNumber(o25Correct / n * 100, 2),
      over25Brier: roundNumber(o25Brier / n, 4),
      bttsAccuracy: roundNumber(bttsCorrect / n * 100, 2),
      bttsBrier: roundNumber(bttsBrier / n, 4),
      meanAbsoluteErrorGoals: {
        home: roundNumber(homeErr / n, 3),
        away: roundNumber(awayErr / n, 3),
        combined: roundNumber((homeErr + awayErr) / (2 * n), 3)
      }
    },
    confidenceIntervals: {
      method: 'Bootstrap 1000 resamples، 95%',
      logLossImprovementVsBaseline: bootstrapMeanDiff(llDiffs),
      accuracyDifferenceVsBaseline: bootstrapMeanDiff(accDiffs),
      note: 'إذا كان الفاصل يحتوي على الصفر فالفرق قد يكون ضجيجاً إحصائياً'
    },
    drawCheck: {
      averagePredictedDraw: roundNumber(drawPred / n * 100, 2),
      actualDrawRate: roundNumber(drawActual / n * 100, 2)
    },
    calibration: calculateCalibration(preds),
    confidenceThresholds: calculateConfidenceThresholds(preds)
  };
}

// ==================================================
// الاختبار التاريخي (Walk-Forward) — دالة واحدة لكل الاختبارات
// ==================================================

function groupByDay(sortedMatches) {
  const days = [];
  for (const m of sortedMatches) {
    const day = isoDay(m.t);
    const last = days[days.length - 1];
    if (!last || last.day !== day) days.push({ day, matches: [m] });
    else last.matches.push(m);
  }
  return days;
}

/**
 * كل يوم: نبني التقييمات من الماضي فقط (قبل بداية اليوم) ثم نتوقع كل مباريات اليوم،
 * وبعدها فقط نضيف نتائج اليوم. لا يوجد تسرب لنتائج نفس اليوم.
 */
function runWalkForward(all, code, season, params = MODEL_PARAMS) {
  const days = groupByDay(all);
  const elo = new Map();
  const counts = { 0: 1, 1: 1, 2: 1 };   // تنعيم إضافي للمرجع
  const predictions = [];
  let skipped = 0;
  let seasonMatches = 0;

  for (const day of days) {
    const dayStart = Date.parse(`${day.day}T00:00:00Z`);
    const targets = day.matches.filter(m => m.c === code && m.s === season);

    if (targets.length) {
      const ratings = fitRatings(all, dayStart, params);
      const total = counts[0] + counts[1] + counts[2];
      const base = [counts[0] / total, counts[1] / total, counts[2] / total];

      for (const m of targets) {
        seasonMatches++;
        const pred = predictMatch({ ratings, elo }, m.h, m.a, m.c, m.n, { params });
        if (!pred) { skipped++; continue; }

        predictions.push({
          id: m.id,
          date: new Date(m.t).toISOString(),
          home: m.hn, away: m.an,
          score: `${m.hg}-${m.ag}`,
          hg: m.hg, ag: m.ag,
          actual: outcomeIndex(m.hg, m.ag),
          p: pred.final, dc: pred.dc, elo: pred.elo, base,
          lh: pred.lambdaHome, la: pred.lambdaAway,
          pOver25: pred.matrix.over.o25, pBtts: pred.matrix.btts
        });
      }
    }

    for (const m of day.matches) {
      eloUpdate(elo, m);
      if (m.c === code) counts[outcomeIndex(m.hg, m.ag)]++;
    }
  }

  return { predictions, skipped, seasonMatches };
}

async function loadBacktestMatches(code, seasons, include = []) {
  const need = new Set();
  seasons.forEach(s => { need.add(s - 1); need.add(s); });
  const sorted = [...need].sort((a, b) => a - b);

  const byId = new Map();
  const warnings = [];

  for (const c of [code, ...include]) {
    for (const season of sorted) {
      try {
        const list = await fetchCompetitionSeason(c, season, 'low');
        list.forEach(m => byId.set(m.id, m));
      } catch (error) {
        warnings.push({
          code: c, season,
          error: publicErrorMessage(error)
        });
        console.error(`Backtest fetch ${c} ${season}:`, getApiError(error));
      }
    }
  }

  return { matches: [...byId.values()].sort((a, b) => a.t - b.t), warnings };
}

async function runBacktest(code, seasons, include = [], params = MODEL_PARAMS) {
  const key = `${code}|${seasons.join(',')}|${include.join(',')}|${JSON.stringify(params)}`;
  const cached = backtestCache.get(key, 6 * 3600 * 1000);
  if (cached) return { ...cached, cached: true };

  requireApiKey();
  const competitions = await getAvailableCompetitions();
  const competition = competitions.find(c => c.code === code);
  if (!competition) {
    throw new AppError('المسابقة غير متاحة ضمن صلاحيات حساب المصدر', 400);
  }

  const { matches, warnings } = await loadBacktestMatches(code, seasons, include);

  const perSeason = [];
  const allPredictions = [];

  for (const season of seasons) {
    const wf = runWalkForward(matches, code, season, params);
    if (!wf.predictions.length) {
      warnings.push({ code, season, error: 'لا توجد توقعات صالحة لهذا الموسم (بيانات غير متاحة أو غير كافية)' });
      continue;
    }
    perSeason.push({
      season, skipped: wf.skipped, seasonMatches: wf.seasonMatches,
      predictions: wf.predictions
    });
    allPredictions.push(...wf.predictions);
  }

  if (!allPredictions.length) {
    throw new AppError('لم يعثر المصدر على بيانات كافية لهذه المواسم ضمن الخطة الحالية', 422);
  }

  const result = {
    competition: { name: competition.name, code },
    seasons, include, warnings, perSeason, allPredictions, params
  };
  backtestCache.set(key, result);
  return { ...result, cached: false };
}

const methodologyBlock = (params, include) => ({
  name: 'Daily Walk-Forward',
  sameDayLeakagePrevented: true,
  modelRefitEveryMatchday: true,
  warmStart: 'الموسم السابق يُستخدم كبداية للتقييمات',
  baseline: 'ترددات نتائج المسابقة التاريخية مع تنعيم إضافي',
  parameters: { halfLifeDays: params.halfLifeDays, shrinkK: params.shrinkK, rho: params.rho, eloWeight: params.eloWeight },
  scope: include.length
    ? `المسابقة المحددة + ${include.join(', ')}`
    : 'مباريات المسابقة المحددة فقط',
  warning: 'الاختبار يستخدم المسابقة (والمضافة عبر include) فقط، بينما الإنتاج يستخدم قاعدة تقييمات أوسع؛ لذلك الأرقام تقريبية لأداء الإنتاج. المعاملات الافتراضية لم تُضبط على هذه البيانات إلا إذا استخدمت /api/backtest/tune.'
});

const trimPredictions = (preds, full) =>
  (full ? preds : preds.slice(-100)).map(x => ({
    matchId: x.id, date: x.date, home: x.home, away: x.away, actualScore: x.score,
    actualResult: OUTCOMES[x.actual],
    predictedResult: OUTCOMES[argmax(x.p)],
    correct: argmax(x.p) === x.actual,
    probabilities: {
      homeWin: roundNumber(x.p[0], 4), draw: roundNumber(x.p[1], 4), awayWin: roundNumber(x.p[2], 4)
    }
  }));

// ==================================================
// المعايرة (Temperature Scaling) بدون تسرب
// ==================================================

function fitTemperature(items) {
  let best = 1, bestLoss = Infinity;
  for (let step = 50; step <= 250; step++) {
    const T = step / 100;
    let loss = 0;
    for (const it of items) {
      loss -= Math.log(Math.max(applyTemperature(it.p, T)[it.actual], 1e-6));
    }
    loss /= items.length;
    if (loss < bestLoss) { bestLoss = loss; best = T; }
  }
  return { temperature: best, trainingLogLoss: bestLoss };
}

function compareCalibration(testItems, temperature) {
  const calibrated = testItems.map(x => ({ ...x, p: applyTemperature(x.p, temperature) }));
  const raw = scoreSet(testItems, x => x.p);
  const cal = scoreSet(calibrated, x => x.p);
  return {
    raw, calibrated: cal,
    improvement: {
      brierScore: roundNumber(raw.brierScore - cal.brierScore, 4),
      logLoss: roundNumber(raw.logLoss - cal.logLoss, 4)
    }
  };
}

// ==================================================
// تتبع التوقعات المستقبلية (سجل الدقة)
// ==================================================

async function recordPredictions() {
  if (!supabase) return { skipped: 'no-database' };
  if (!pool.ready) return { skipped: 'ratings-not-ready' };

  const now = Date.now();
  const rows = [];

  for (const fx of dailyCache.fixtures) {
    if (!['TIMED', 'SCHEDULED'].includes(fx.fixture.status.long)) continue;
    const kickoff = Date.parse(fx.fixture.date);
    if (!(kickoff > now + 5 * 60 * 1000)) continue;     // نسجل قبل المباراة فقط

    const homeId = String(fx.teams.home.id);
    const awayId = String(fx.teams.away.id);
    const th = pool.ratings.teams.get(homeId);
    const ta = pool.ratings.teams.get(awayId);
    if (!th || !ta) continue;

    const neutral = NEUTRAL_COMPETITIONS.has(fx.league.code);
    const pred = predictMatch(
      { ratings: pool.ratings, elo: pool.elo }, homeId, awayId, fx.league.code, neutral,
      { temperature: PRODUCTION_TEMPERATURE }
    );
    if (!pred) continue;

    const confidence = assessConfidence(pred, { degraded: false, neutral });

    rows.push({
      provider: PROVIDER,
      external_match_id: String(fx.fixture.id),
      model_version: MODEL_VERSION,
      model_params: { ...MODEL_PARAMS, temperature: PRODUCTION_TEMPERATURE },
      competition_code: fx.league.code,
      home_team: fx.teams.home.name,
      away_team: fx.teams.away.name,
      kickoff_at: fx.fixture.date,
      p_home: roundNumber(pred.final[0], 5),
      p_draw: roundNumber(pred.final[1], 5),
      p_away: roundNumber(pred.final[2], 5),
      exp_home: roundNumber(pred.lambdaHome, 3),
      exp_away: roundNumber(pred.lambdaAway, 3),
      p_over25: roundNumber(pred.matrix.over.o25, 5),
      p_btts: roundNumber(pred.matrix.btts, 5),
      confidence_level: confidence.level
    });
  }

  if (!rows.length) return { recorded: 0 };

  // ignoreDuplicates: التوقع الأول لا يُعدَّل أبداً
  const { error } = await supabase
    .from('predictions')
    .upsert(rows, { onConflict: 'provider,external_match_id,model_version', ignoreDuplicates: true });
  if (error) throw error;
  return { recorded: rows.length };
}

async function fetchResultsByIds(ids) {
  const results = new Map();
  try {
    const data = await footballApi.request('/matches', { ids: ids.join(',') }, { priority: 'low' });
    for (const m of data.matches || []) results.set(String(m.id), m);
    return results;
  } catch (error) {
    console.error('Bulk results failed, falling back:', getApiError(error));
  }
  for (const id of ids.slice(0, 8)) {
    try {
      const m = await footballApi.request(`/matches/${id}`, {}, { priority: 'low' });
      if (m?.id) results.set(String(m.id), m);
    } catch (error) {
      console.error(`Result ${id} failed:`, getApiError(error));
    }
  }
  return results;
}

async function settlePredictions() {
  const report = {
    attemptedAt: new Date().toISOString(),
    checked: 0,
    settled: 0,
    finished: 0,
    finishedWithoutScore: 0,
    notReturned: 0,
    postponed: 0,
    cancelled: 0,
    suspended: 0,
    otherStatuses: 0,
    voided: 0,
    updateErrors: 0,
    errors: []
  };
  const saveReport = () => {
    housekeepingState.lastSettlementReport = { ...report, errors: [...report.errors] };
    return housekeepingState.lastSettlementReport;
  };

  if (!supabase) {
    saveReport();
    return { skipped: 'no-database', settled: 0, checked: 0, diagnostics: saveReport() };
  }

  const cutoff = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const { data: pending, error } = await supabase
    .from('predictions')
    .select('id,external_match_id,kickoff_at')
    .is('settled_at', null)
    .lt('kickoff_at', cutoff)
    .order('kickoff_at', { ascending: true })
    .limit(40);
  if (error) {
    report.errors.push({ stage: 'load-pending', message: error.message || 'Database query failed' });
    saveReport();
    throw error;
  }
  if (!pending?.length) {
    saveReport();
    return { settled: 0, checked: 0, diagnostics: saveReport() };
  }

  report.checked = pending.length;
  const results = new Map();
  for (let i = 0; i < pending.length; i += 20) {
    const chunk = pending.slice(i, i + 20).map(r => r.external_match_id);
    const part = await fetchResultsByIds(chunk);
    part.forEach((v, k) => results.set(k, v));
  }

  for (const row of pending) {
    const raw = results.get(String(row.external_match_id));
    const ageDays = (Date.now() - Date.parse(row.kickoff_at)) / DAY_MS;
    let update = null;

    if (raw?.status === 'FINISHED') {
      report.finished++;
      const score = regularScore(raw);
      if (score) {
        update = {
          home_score: score.home,
          away_score: score.away,
          outcome: ['home', 'draw', 'away'][outcomeIndex(score.home, score.away)],
          settled_at: new Date().toISOString()
        };
      } else {
        report.finishedWithoutScore++;
      }
    } else {
      if (!raw) report.notReturned++;
      else if (raw.status === 'POSTPONED') report.postponed++;
      else if (raw.status === 'CANCELLED') report.cancelled++;
      else if (raw.status === 'SUSPENDED') report.suspended++;
      else report.otherStatuses++;

      if (ageDays > 4 && (!raw || ['POSTPONED', 'CANCELLED', 'SUSPENDED'].includes(raw.status))) {
        update = { outcome: 'void', settled_at: new Date().toISOString() };
      }
    }

    if (!update) continue;
    const { error: updateError } = await supabase.from('predictions').update(update).eq('id', row.id);
    if (updateError) {
      report.updateErrors++;
      report.errors.push({
        stage: 'update-prediction',
        externalMatchId: String(row.external_match_id),
        message: updateError.message || 'Database update failed'
      });
      console.error('Settle update failed:', updateError.message);
    } else {
      report.settled++;
      if (update.outcome === 'void') report.voided++;
    }
  }

  trackRecordCache.map.clear();
  const diagnostics = saveReport();
  return { settled: report.settled, checked: report.checked, diagnostics };
}
let housekeepingTimer = null;
const housekeepingState = { lastRecord: 0, lastSettle: 0, running: false, lastSettlementReport: null };

// تُنفّذ في الخلفية وبحد أدنى للفاصل الزمني حتى لا تستهلك حصة الـ API
function scheduleHousekeeping() {
  if (housekeepingTimer) return;
  housekeepingTimer = setTimeout(async () => {
    housekeepingTimer = null;
    if (housekeepingState.running) return;
    housekeepingState.running = true;
    try {
      const now = Date.now();
      if (now - housekeepingState.lastRecord > 30 * 60 * 1000) {
        housekeepingState.lastRecord = now;
        const r = await recordPredictions();
        if (r.recorded) console.log(`Predictions recorded: ${r.recorded}`);
      }
      if (now - housekeepingState.lastSettle > 60 * 60 * 1000) {
        housekeepingState.lastSettle = now;
        const r = await settlePredictions();
        if (r.settled) console.log(`Predictions settled: ${r.settled}`);
      }
    } catch (error) {
      console.error('Housekeeping failed:', getApiError(error));
    } finally {
      housekeepingState.running = false;
    }
  }, 3000);
}

function summarizeTrackRecord(rows) {
  const idx = { home: 0, draw: 1, away: 2 };
  const items = rows
    .filter(r => r.outcome in idx)
    .map(r => ({
      p: [Number(r.p_home), Number(r.p_draw), Number(r.p_away)],
      actual: idx[r.outcome],
      row: r
    }));

  if (!items.length) return null;

  const uniform = items.map(x => ({ ...x, base: [1 / 3, 1 / 3, 1 / 3] }));
  const model = scoreSet(items, x => x.p);
  const reference = scoreSet(uniform, x => x.base);

  const byCompetition = {};
  for (const it of items) {
    const code = it.row.competition_code || 'UNK';
    (byCompetition[code] ||= []).push(it);
  }

  return {
    settledPredictions: items.length,
    model,
    reference: { name: 'توزيع متساوٍ (1/3 لكل نتيجة)', ...reference },
    calibration: calculateCalibration(items),
    byCompetition: Object.fromEntries(
      Object.entries(byCompetition).map(([code, list]) => [
        code, { matches: list.length, ...scoreSet(list, x => x.p) }
      ])
    ),
    recent: items.slice(0, 30).map(it => ({
      date: it.row.kickoff_at,
      home: it.row.home_team,
      away: it.row.away_team,
      score: `${it.row.home_score}-${it.row.away_score}`,
      probabilities: {
        homeWin: roundNumber(it.p[0] * 100, 1),
        draw: roundNumber(it.p[1] * 100, 1),
        awayWin: roundNumber(it.p[2] * 100, 1)
      },
      predicted: OUTCOMES[argmax(it.p)],
      actual: OUTCOMES[it.actual],
      correct: argmax(it.p) === it.actual
    })),
    note: items.length < 100
      ? 'العينة ما زالت صغيرة؛ لا تُعتمد الأرقام للحكم على جودة النموذج.'
      : 'كل التوقعات سُجّلت قبل المباريات ولم تُعدَّل بعدها.'
  };
}

// ==================================================
// تطبيق Express
// ==================================================

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({ contentSecurityPolicy: false }));   // فعّل CSP بعد مراجعة سكربتات الواجهة

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({ origin: allowedOrigins.length ? allowedOrigins : false }));

app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'MatchPredictorAI-Website', 'public')));

const limiterMessage = { ok: false, error: 'طلبات كثيرة، حاول بعد قليل' };
const makeLimiter = (limit, windowMs = 60000) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false, message: limiterMessage
});

app.use('/api/', makeLimiter(120));

function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) {
    return res.status(503).json({ ok: false, error: 'مسارات الإدارة غير مفعلة: عيّن ADMIN_TOKEN' });
  }
  const provided = req.get('x-admin-token') ||
    (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ ok: false, error: 'غير مصرح' });
  }
  next();
}

const backtestGuard = process.env.PUBLIC_BACKTEST === 'true'
  ? [makeLimiter(6)]
  : [requireAdmin];

// -------- فحص الخدمة --------

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    website: 'صوفرا كوره',
    source: PROVIDER,
    updatedAt: dailyCache.updatedAt,
    matchesCount: dailyCache.fixtures.length,
    competitionsCount: dailyCache.competitionsChecked,
    modelReady: pool.ready,
    modelUpdatedAt: pool.updatedAt ? new Date(pool.updatedAt).toISOString() : null,
    modelVersion: MODEL_VERSION
  });
});

app.get('/api/db-status', requireAdmin, wrap(async (_req, res) => {
  if (!supabase) {
    return res.status(503).json({ ok: false, configured: false, connected: false, message: 'إعدادات Supabase غير مكتملة' });
  }
  const { error } = await supabase.from('competitions').select('id').limit(1);
  if (error) {
    console.error('Supabase diagnostic:', { code: error.code, message: error.message, hint: error.hint });
    return res.status(503).json({ ok: false, configured: true, connected: false, code: error.code || null });
  }
  res.json({ ok: true, configured: true, connected: true, message: 'الاتصال بقاعدة البيانات ناجح' });
}));

app.get('/api/admin/status', requireAdmin, (_req, res) => {
  res.json({
    ok: true,
    pool: {
      ready: pool.ready, building: pool.building,
      updatedAt: pool.updatedAt ? new Date(pool.updatedAt).toISOString() : null,
      matches: pool.matches.length,
      teams: pool.ratings?.teams.size || 0,
      loaded: pool.loaded, failed: pool.failed, lastError: pool.lastError
    },
    queue: { high: footballApi.queues.high.length, low: footballApi.queues.low.length },
    params: MODEL_PARAMS,
    temperature: PRODUCTION_TEMPERATURE,
    housekeeping: housekeepingState,
    database: Boolean(supabase)
  });
});

app.post('/api/admin/rebuild-ratings', requireAdmin, (_req, res) => {
  refreshPool().catch(() => {});
  res.json({ ok: true, message: 'بدأ بناء التقييمات في الخلفية' });
});

app.post('/api/admin/record-predictions', requireAdmin, wrap(async (_req, res) => {
  res.json({ ok: true, ...(await recordPredictions()) });
}));

app.post('/api/admin/settle-predictions', requireAdmin, wrap(async (_req, res) => {
  res.json({ ok: true, ...(await settlePredictions()) });
}));

// -------- مباريات اليوم --------

app.get('/api/daily', wrap(async (_req, res) => {
  maybeRefreshPool();
  try {
    const cacheAge = dailyCache.updatedAt
      ? Date.now() - new Date(dailyCache.updatedAt).getTime()
      : Infinity;

    if (!dailyCache.updatedAt || cacheAge > DAILY_REFRESH_MINUTES * 60 * 1000) {
      await refreshDaily();
    }
    res.json(dailyCache);
  } catch (error) {
    console.error('Daily endpoint error:', getApiError(error));
    res.status(dailyCache.updatedAt ? 200 : 503).json({
      ...dailyCache,
      warning: publicErrorMessage(error),
      usingLastSuccessfulData: Boolean(dailyCache.updatedAt)
    });
  }
}));

// الزر في الواجهة يستدعيه: عام لكن بفاصل زمني وحد طلبات صارم
app.post('/api/refresh', makeLimiter(5), wrap(async (_req, res) => {
  const sinceLast = Date.now() - lastManualRefreshAt;
  if (dailyCache.updatedAt && sinceLast < REFRESH_COOLDOWN_SECONDS * 1000) {
    return res.json({
      ...dailyCache,
      throttled: true,
      retryAfterSeconds: Math.ceil((REFRESH_COOLDOWN_SECONDS * 1000 - sinceLast) / 1000)
    });
  }
  lastManualRefreshAt = Date.now();
  try {
    res.json(await refreshDaily());
  } catch (error) {
    console.error('Manual refresh failed:', getApiError(error));
    res.status(503).json({
      error: publicErrorMessage(error),
      updatedAt: dailyCache.updatedAt,
      fixtures: dailyCache.fixtures
    });
  }
}));

app.get('/api/competitions', wrap(async (_req, res) => {
  const competitions = await getAvailableCompetitions(false);
  res.json({ count: competitions.length, updatedAt: competitionsCache.updatedAt, competitions });
}));

// -------- تحليل مباراة --------

app.get('/api/analyze/:matchId', makeLimiter(30), wrap(async (req, res) => {
  const matchId = Number(req.params.matchId);
  if (!Number.isInteger(matchId) || matchId <= 0) {
    return res.status(400).json({ error: 'رقم المباراة غير صحيح' });
  }

  if (!dailyCache.updatedAt) await refreshDaily();

  const fx = dailyCache.fixtures.find(match => match.fixture.id === matchId);
  if (!fx) return res.status(404).json({ error: 'المباراة غير موجودة في قائمة مباريات اليوم' });
  if (!fx.teams.home.id || !fx.teams.away.id) {
    return res.status(400).json({ error: 'معرّفات الفريقين غير متوفرة' });
  }

  try {
    res.set('Cache-Control', 'public, max-age=120');
    res.json(await analyzeFixture(fx));
  } catch (error) {
    console.error('Analysis error:', getApiError(error));
    res.status(errorStatus(error)).json({ error: publicErrorMessage(error) });
  }
}));

// -------- سجل الدقة العلني --------

app.get('/api/track-record', wrap(async (_req, res) => {
  if (!supabase) {
    return res.json({ ok: true, available: false, reason: 'قاعدة البيانات غير مهيأة' });
  }

  const cached = trackRecordCache.get('summary', 5 * 60 * 1000);
  if (cached) return res.json(cached);

  const { data, error } = await supabase
    .from('predictions')
    .select('competition_code,home_team,away_team,kickoff_at,p_home,p_draw,p_away,outcome,home_score,away_score')
    .not('settled_at', 'is', null)
    .order('kickoff_at', { ascending: false })
    .limit(1500);
  if (error) throw error;

  const { count: pendingCount } = await supabase
    .from('predictions')
    .select('id', { count: 'exact', head: true })
    .is('settled_at', null);

  const summary = summarizeTrackRecord(data || []);
  const body = summary
    ? { ok: true, available: true, modelVersion: MODEL_VERSION, pendingPredictions: pendingCount ?? null, ...summary }
    : { ok: true, available: false, reason: 'لا توجد توقعات مسوّاة بعد', pendingPredictions: pendingCount ?? null };

  trackRecordCache.set('summary', body);
  res.json(body);
}));

app.get('/api/methodology', (_req, res) => {
  res.json({
    ok: true,
    version: MODEL_VERSION,
    summary: 'تقدير قوة هجوم ودفاع كل فريق بنموذج بواسون مع وزن زمني وانكماش نحو المتوسط وقياس قوة الخصم، وتصحيح Dixon-Coles للنتائج المنخفضة، ودمجه مع تصنيف Elo.',
    parameters: { ...MODEL_PARAMS },
    probabilityBounds: { min: PROB_MIN * 100, max: PROB_MAX * 100 },
    limitations: [
      'التقديرات إحصائية ولا تأخذ بالاعتبار الإصابات والتشكيلة والحالة النفسية.',
      'الفرق ذات المباريات القليلة تحمل مستوى ثقة منخفضاً.',
      'النطاق المعروض إرشادي وليس فاصل ثقة إحصائياً.',
      'لا يوجد ضمان لأي نتيجة أو ربح.'
    ],
    validation: 'Walk-Forward Backtest + سجل توقعات مسجلة قبل المباريات (/api/track-record)'
  });
});

// -------- الاختبار التاريخي (إدارة) --------

app.get('/api/backtest', ...backtestGuard, wrap(async (req, res) => {
  const code = parseCompetition(req.query);
  const season = parseSeasons(req.query.season, { min: 1, max: 1, fallback: String(defaultSeasonFor(code)) })[0];
  const include = parseInclude(req.query, code);
  const full = req.query.full === '1';

  const bt = await runBacktest(code, [season], include);
  const evaluation = evaluatePredictions(bt.allPredictions);
  const s = bt.perSeason[0];

  res.json({
    ok: true,
    type: 'historical-backtest',
    competition: bt.competition,
    season: String(season),
    generatedAt: new Date().toISOString(),
    cached: bt.cached,
    methodology: methodologyBlock(bt.params, include),
    sample: {
      availableFinishedMatches: s.seasonMatches,
      testedMatches: evaluation.sample,
      skippedMatches: s.skipped
    },
    metrics: evaluation.metrics,
    models: evaluation.models,
    confidenceIntervals: evaluation.confidenceIntervals,
    drawCheck: evaluation.drawCheck,
    calibration: evaluation.calibration,
    confidenceThresholds: evaluation.confidenceThresholds,
    warnings: bt.warnings,
    predictions: trimPredictions(bt.allPredictions, full)
  });
}));

app.get('/api/backtest/multi-season', ...backtestGuard, wrap(async (req, res) => {
  const code = parseCompetition(req.query);
  const fallback = [3, 2, 1, 0].map(d => defaultSeasonFor(code) - d).join(',');
  const seasons = parseSeasons(req.query.seasons, { min: 1, max: 6, fallback });
  const include = parseInclude(req.query, code);

  const bt = await runBacktest(code, seasons, include);
  const pooled = evaluatePredictions(bt.allPredictions);

  res.json({
    ok: true,
    type: 'multi-season-historical-backtest',
    competition: bt.competition.code,
    requestedSeasons: seasons,
    successfulSeasons: bt.perSeason.length,
    generatedAt: new Date().toISOString(),
    cached: bt.cached,
    aggregation: { method: 'Pooled predictions across seasons', totalTestedMatches: pooled.sample },
    methodology: methodologyBlock(bt.params, include),
    aggregate: {
      testedMatches: pooled.sample,
      ...pooled.metrics,
      models: pooled.models,
      calibration: pooled.calibration,
      confidenceIntervals: pooled.confidenceIntervals,
      drawCheck: pooled.drawCheck
    },
    confidenceThresholds: pooled.confidenceThresholds,
    seasons: bt.perSeason.map(s => {
      const ev = evaluatePredictions(s.predictions);
      return {
        season: s.season,
        sample: { testedMatches: ev.sample, skippedMatches: s.skipped },
        metrics: ev.metrics, models: ev.models, calibration: ev.calibration
      };
    }),
    warnings: bt.warnings
  });
}));

// معايرة موسم واحد: تُتعلَّم الدرجة على أول 70% زمنياً وتُختبر على آخر 30%
app.get('/api/backtest/calibration', ...backtestGuard, wrap(async (req, res) => {
  const code = parseCompetition(req.query);
  const season = parseSeasons(req.query.season, { min: 1, max: 1, fallback: String(defaultSeasonFor(code)) })[0];
  const include = parseInclude(req.query, code);

  const bt = await runBacktest(code, [season], include);
  const preds = bt.allPredictions;
  if (preds.length < 60) throw new AppError('عدد التوقعات غير كافٍ للمعايرة', 422);

  const split = Math.floor(preds.length * 0.7);
  const train = preds.slice(0, split);
  const test = preds.slice(split);
  const { temperature, trainingLogLoss } = fitTemperature(train);
  const comparison = compareCalibration(test, temperature);

  res.json({
    ok: true,
    type: 'probability-calibration-out-of-sample',
    competition: bt.competition.code,
    season: String(season),
    generatedAt: new Date().toISOString(),
    split: {
      method: 'Chronological 70/30 over walk-forward predictions',
      trainingPredictions: train.length,
      testedPredictions: test.length
    },
    calibration: {
      method: 'Temperature Scaling',
      learnedFrom: 'Training predictions only',
      temperature,
      trainingLogLoss: roundNumber(trainingLogLoss, 4)
    },
    comparison,
    interpretation: {
      testDataUsedForTraining: false,
      productionModelChanged: false,
      note: 'تجريبية لهذا الموسم فقط؛ التفعيل في الإنتاج يحتاج walk-forward-calibration.'
    }
  });
}));

// اختبار زمني صارم: كل موسم يُختبر بدرجة تعلمناها من المواسم السابقة فقط
app.get('/api/backtest/walk-forward-calibration', ...backtestGuard, wrap(async (req, res) => {
  const code = parseCompetition(req.query);
  const fallback = [3, 2, 1, 0].map(d => defaultSeasonFor(code) - d).join(',');
  const seasons = parseSeasons(req.query.seasons, { min: 3, max: 6, fallback });
  const include = parseInclude(req.query, code);

  const bt = await runBacktest(code, seasons, include);
  const data = bt.perSeason;
  if (data.length < 3) throw new AppError('عدد المواسم الناجحة غير كافٍ للاختبار الزمني', 422);

  const results = [];
  for (let i = 1; i < data.length; i++) {
    const trainPreds = data.slice(0, i).flatMap(s => s.predictions);
    const { temperature } = fitTemperature(trainPreds);
    const comparison = compareCalibration(data[i].predictions, temperature);
    results.push({
      season: data[i].season,
      trainingSeasons: data.slice(0, i).map(s => s.season),
      trainingPredictions: trainPreds.length,
      testedPredictions: data[i].predictions.length,
      temperature,
      ...comparison
    });
  }

  const totalTested = results.reduce((s, r) => s + r.testedPredictions, 0);
  const seasonsImproved = results.filter(r =>
    r.improvement.brierScore > 0 && r.improvement.logLoss > 0).length;
  const improvementRate = roundNumber(seasonsImproved / results.length * 100, 2);
  const wAvg = sel => results.reduce((s, r) => s + sel(r) * r.testedPredictions, 0) / totalTested;

  const aggregateImprovement = {
    brierScore: roundNumber(wAvg(r => r.improvement.brierScore), 4),
    logLoss: roundNumber(wAvg(r => r.improvement.logLoss), 4)
  };

  const eligible =
    results.length >= 2 &&
    totalTested >= 400 &&
    aggregateImprovement.brierScore > 0 &&
    aggregateImprovement.logLoss > 0 &&
    improvementRate >= 66.67;

  const allTrain = data.flatMap(s => s.predictions);
  const candidate = fitTemperature(allTrain).temperature;

  res.json({
    ok: true,
    type: 'walk-forward-calibration-validation',
    competition: bt.competition.code,
    requestedSeasons: seasons,
    testedSeasons: results.length,
    generatedAt: new Date().toISOString(),
    validation: {
      method: 'Strict Chronological Walk-Forward',
      onlyPreviousSeasonsUsed: true,
      futureSeasonsUsedForTraining: false
    },
    aggregate: { testedPredictions: totalTested, improvement: aggregateImprovement },
    stability: { seasonsImproved, seasonsTested: results.length, improvementRate },
    finalDecision: {
      productionEligible: eligible,
      productionActivated: PRODUCTION_TEMPERATURE !== 1,
      candidateProductionTemperature: eligible ? roundNumber(candidate, 2) : null,
      requirements: {
        minimumTestedSeasons: 2, minimumTestedPredictions: 400, minimumImprovementRate: 66.67
      },
      note: eligible
        ? 'اجتازت المعايرة الشروط. لتفعيلها عيّن PRODUCTION_CALIBRATION_TEMPERATURE بالقيمة المرشحة بعد مراجعتك.'
        : 'لم تستوف شروط الاعتماد؛ أبقِ المعايرة متوقفة.'
    },
    seasons: results,
    warnings: bt.warnings
  });
}));


// -------- اختبار معاملات محددة على موسم مستقل --------
app.get('/api/backtest/validate-params', requireAdmin, wrap(async (req, res) => {
  const code = parseCompetition(req.query);

  if (!req.query.season) {
    throw new AppError('يجب تحديد الموسم المراد اختباره', 400);
  }

  const season = parseSeasons(req.query.season, {
    min: 1,
    max: 1,
    fallback: ''
  })[0];

  const halfLifeDays = Number(req.query.halfLifeDays);
  const shrinkK = Number(req.query.shrinkK);
  const rho = Number(req.query.rho);
  const eloWeight = Number(req.query.eloWeight);

  // السماح فقط بالقيم التي يجربها مسار الضبط الحالي
  if (![90, 150, 240].includes(halfLifeDays)) {
    throw new AppError('halfLifeDays غير صالح', 400);
  }

  if (![2, 4, 8].includes(shrinkK)) {
    throw new AppError('shrinkK غير صالح', 400);
  }

  if (![-0.15, -0.10, -0.05, 0, 0.05].includes(rho)) {
    throw new AppError('rho غير صالح', 400);
  }

  if (![0, 0.15, 0.3, 0.5].includes(eloWeight)) {
    throw new AppError('eloWeight غير صالح', 400);
  }

  const include = parseInclude(req.query, code);

  // نعيد بناء التقييمات باستخدام halfLifeDays و shrinkK المحددين
  const params = {
    ...MODEL_PARAMS,
    halfLifeDays,
    shrinkK
  };

  const bt = await runBacktest(code, [season], include, params);

  // نعيد حساب Dixon-Coles ودمجه مع Elo بالقيم المحددة
  const testedPredictions = bt.allPredictions.map(x => {
    const dcMatrix = scoreMatrix(x.lh, x.la, rho);
    const dc = [
      dcMatrix.home,
      dcMatrix.draw,
      dcMatrix.away
    ];

    const blended = dc.map((value, index) =>
      (1 - eloWeight) * value + eloWeight * x.elo[index]
    );

    return {
      ...x,
      dc,
      p: softenResult(blended)
    };
  });

  const evaluation = evaluatePredictions(testedPredictions);

  res.json({
    ok: true,
    type: 'independent-parameter-validation',
    competition: code,
    season,
    generatedAt: new Date().toISOString(),

    testedParameters: {
      halfLifeDays,
      shrinkK,
      rho,
      eloWeight
    },

    sample: {
      testedMatches: evaluation.sample,
      skippedMatches: bt.perSeason.reduce((sum, item) => sum + item.skipped, 0)
    },

    methodology: {
      ...methodologyBlock({
        ...params,
        rho,
        eloWeight
      }, include),
      validation: 'اختبار موسم مستقل باستخدام معاملات محددة مسبقاً',
      productionSettingsChanged: false
    },

    metrics: evaluation.metrics,
    models: evaluation.models,
    confidenceIntervals: evaluation.confidenceIntervals,
    drawCheck: evaluation.drawCheck,
    calibration: evaluation.calibration,
    warnings: bt.warnings
  });
}));


// -------- مقارنة إعدادات الإنتاج بالتركيبة المرشحة --------
app.get('/api/backtest/compare-params', requireAdmin, wrap(async (req, res) => {
  const code = parseCompetition(req.query);
  const seasons = [2025, 2026];
  const include = parseInclude(req.query, code);

  // إعدادات المرشح التي اجتازت الاختبار المستقل
  const candidateParams = {
    ...MODEL_PARAMS,
    halfLifeDays: 240,
    shrinkK: 2,
    rho: -0.1,
    eloWeight: 0.15
  };

  const currentResults = [];
  const candidateResults = [];
  const seasonComparisons = [];
  const warnings = [];

  for (const season of seasons) {
    const [currentBT, candidateBT] = await Promise.all([
      runBacktest(code, [season], include, MODEL_PARAMS),
      runBacktest(code, [season], include, candidateParams)
    ]);

    warnings.push(...currentBT.warnings, ...candidateBT.warnings);

    const currentMap = new Map(
      currentBT.allPredictions.map(x => [String(x.id), x])
    );
    const candidateMap = new Map(
      candidateBT.allPredictions.map(x => [String(x.id), x])
    );

    // نقارن المباريات نفسها فقط لضمان عدالة المقارنة
    const sharedIds = [...currentMap.keys()].filter(id =>
      candidateMap.has(id)
    );

    const currentItems = sharedIds.map(id => currentMap.get(id));
    const candidateItems = sharedIds.map(id => candidateMap.get(id));

    if (!sharedIds.length) {
      throw new AppError(`لا توجد مباريات مشتركة للمقارنة في موسم ${season}`, 422);
    }

    const currentEval = evaluatePredictions(currentItems);
    const candidateEval = evaluatePredictions(candidateItems);

    currentResults.push(...currentItems);
    candidateResults.push(...candidateItems);

    seasonComparisons.push({
      season,
      sharedMatches: sharedIds.length,
      current: {
        resultAccuracy: currentEval.metrics.resultAccuracy,
        brierScore: currentEval.metrics.brierScore,
        logLoss: currentEval.metrics.logLoss,
        rps: currentEval.metrics.rps
      },
      candidate: {
        resultAccuracy: candidateEval.metrics.resultAccuracy,
        brierScore: candidateEval.metrics.brierScore,
        logLoss: candidateEval.metrics.logLoss,
        rps: candidateEval.metrics.rps
      },
      improvement: {
        accuracyPercentagePoints: roundNumber(
          candidateEval.metrics.resultAccuracy -
          currentEval.metrics.resultAccuracy, 2
        ),
        brierScore: roundNumber(
          currentEval.metrics.brierScore -
          candidateEval.metrics.brierScore, 4
        ),
        logLoss: roundNumber(
          currentEval.metrics.logLoss -
          candidateEval.metrics.logLoss, 4
        ),
        rps: roundNumber(
          currentEval.metrics.rps -
          candidateEval.metrics.rps, 4
        )
      }
    });
  }

  const currentAggregate = evaluatePredictions(currentResults);
  const candidateAggregate = evaluatePredictions(candidateResults);

  
  // Bootstrap مزدوج: نفس عينات المباريات للنموذجين
  const pairedDiffs = {
    accuracy: currentResults.map((x, i) =>
      (candidateResults[i].p.indexOf(Math.max(...candidateResults[i].p)) === candidateResults[i].actual ? 1 : 0) -
      (x.p.indexOf(Math.max(...x.p)) === x.actual ? 1 : 0)
    ),

    logLoss: currentResults.map((x, i) =>
      logLoss3(x.p, x.actual) - logLoss3(candidateResults[i].p, candidateResults[i].actual)
    ),

    brierScore: currentResults.map((x, i) =>
      brier3(x.p, x.actual) - brier3(candidateResults[i].p, candidateResults[i].actual)
    ),

    rps: currentResults.map((x, i) =>
      rps3(x.p, x.actual) - rps3(candidateResults[i].p, candidateResults[i].actual)
    )
  };

  const pairedBootstrap = {
    method: 'Paired Bootstrap 1000 resamples، 95%',
    interpretation: 'القيمة الموجبة تعني تفوق المرشح على الإنتاج الحالي',
    accuracy: bootstrapMeanDiff(pairedDiffs.accuracy),
    logLoss: bootstrapMeanDiff(pairedDiffs.logLoss),
    brierScore: bootstrapMeanDiff(pairedDiffs.brierScore),
    rps: bootstrapMeanDiff(pairedDiffs.rps)
  };


  res.json({
    ok: true,
    type: 'production-vs-candidate-comparison',
    competition: code,
    seasons,
    generatedAt: new Date().toISOString(),

    comparisonMethod: {
      sameMatchesOnly: true,
      sharedMatches: currentResults.length,
      productionSettingsChanged: false,
      note: 'مقارنة Walk-Forward على المباريات المشتركة، دون تفعيل أي تغيير إنتاجي.'
    },

    currentProductionParameters: {
      halfLifeDays: MODEL_PARAMS.halfLifeDays,
      shrinkK: MODEL_PARAMS.shrinkK,
      rho: MODEL_PARAMS.rho,
      eloWeight: MODEL_PARAMS.eloWeight
    },

    candidateParameters: {
      halfLifeDays: candidateParams.halfLifeDays,
      shrinkK: candidateParams.shrinkK,
      rho: candidateParams.rho,
      eloWeight: candidateParams.eloWeight
    },

    seasons: seasonComparisons,

    aggregate: {
      current: currentAggregate.metrics,
      candidate: candidateAggregate.metrics,
      improvement: {
        accuracyPercentagePoints: roundNumber(
          candidateAggregate.metrics.resultAccuracy -
          currentAggregate.metrics.resultAccuracy, 2
        ),
        brierScore: roundNumber(
          currentAggregate.metrics.brierScore -
          candidateAggregate.metrics.brierScore, 4
        ),
        logLoss: roundNumber(
          currentAggregate.metrics.logLoss -
          candidateAggregate.metrics.logLoss, 4
        ),
        rps: roundNumber(
          currentAggregate.metrics.rps -
          candidateAggregate.metrics.rps, 4
        )
      }
    },

    pairedBootstrap,

    warnings: [...new Map(
      warnings.map(w => [JSON.stringify(w), w])
    ).values()]
  });
}));


// ضبط البارامترات (إدارة فقط): يعيد التدريب لكل تركيبة ثم يقيّم rho و eloWeight على التوقعات المخزنة
app.get('/api/backtest/tune', requireAdmin, wrap(async (req, res) => {
  const code = parseCompetition(req.query);
  const fallback = [1, 0].map(d => defaultSeasonFor(code) - d).join(',');
  const seasons = parseSeasons(req.query.seasons, { min: 1, max: 3, fallback });
  const include = parseInclude(req.query, code);

  const halfLives = [90, 150, 240];
  const shrinks = [2, 4, 8];
  const rhos = [-0.15, -0.10, -0.05, 0, 0.05];
  const eloWeights = [0, 0.15, 0.3, 0.5];

  const candidates = [];
  for (const halfLifeDays of halfLives) {
    for (const shrinkK of shrinks) {
      const params = { ...MODEL_PARAMS, halfLifeDays, shrinkK };
      const bt = await runBacktest(code, seasons, include, params);
      for (const rho of rhos) {
        for (const eloWeight of eloWeights) {
          const items = bt.allPredictions.map(x => {
            const dcM = scoreMatrix(x.lh, x.la, rho);
            const dc = [dcM.home, dcM.draw, dcM.away];
            const blended = dc.map((v, i) => (1 - eloWeight) * v + eloWeight * x.elo[i]);
            return { actual: x.actual, p: softenResult(blended) };
          });
          const set = scoreSet(items, x => x.p);
          candidates.push({ halfLifeDays, shrinkK, rho, eloWeight, tested: items.length, ...set });
        }
      }
    }
  }

  candidates.sort((a, b) => a.logLoss - b.logLoss);
  const current = candidates.find(c =>
    c.halfLifeDays === MODEL_PARAMS.halfLifeDays && c.shrinkK === MODEL_PARAMS.shrinkK &&
    c.rho === MODEL_PARAMS.rho && c.eloWeight === MODEL_PARAMS.eloWeight) || null;

  res.json({
    ok: true,
    type: 'parameter-tuning',
    competition: code,
    seasons,
    objective: 'أقل Log Loss',
    best: candidates.slice(0, 10),
    currentSettings: current,
    warning: 'الضبط على نفس البيانات يسبب إفراطاً في الملاءمة. اختر قيمة معقولة ثم اختبرها على موسم لم تستخدمه في الضبط، وتجاهل الفروق الصغيرة (<0.002 في LogLoss).'
  });
}));

// ==================================================
// المهام المجدولة والتشغيل
// ==================================================

function startJobs() {
  cron.schedule('*/15 * * * *', () => {
    refreshDaily().catch(e => console.error('Scheduled refresh failed:', getApiError(e)));
  }, { timezone: TIME_ZONE });

  cron.schedule('0 5,17 * * *', () => {
    refreshPool().catch(e => console.error('Scheduled pool refresh failed:', getApiError(e)));
  }, { timezone: TIME_ZONE });
}

function start() {
  const server = app.listen(PORT, () => {
    console.log(`صوفرا كوره يعمل على المنفذ ${PORT}`);
    refreshDaily().catch(e => console.error('Initial refresh failed:', getApiError(e)));
    setTimeout(() => refreshPool().catch(() => {}), 20000);
  });

  startJobs();

  const shutdown = () => {
    console.log('إيقاف الخادم...');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('unhandledRejection', reason => console.error('Unhandled rejection:', reason));
}

if (require.main === module) start();

module.exports = {
  app, fitRatings, scoreMatrix, softenResult, predictMatch, runWalkForward,
  evaluatePredictions, buildElo, eloProbabilities, fitTemperature, compareCalibration,
  slimMatch, regularScore, summarizeTrackRecord, MODEL_PARAMS, defaultSeasonFor
};
