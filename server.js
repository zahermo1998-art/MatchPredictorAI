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
const HISTORY_MATCHES = 10;
const MAX_GOALS = 12;
const PROB_MIN = 0.03;
const PROB_MAX = 0.92;
const API_REQUESTS_PER_MINUTE = envNumber('API_REQUESTS_PER_MINUTE', 9);
const REFRESH_COOLDOWN_SECONDS = 120;
const POOL_MAX_AGE_HOURS = 18;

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

const NEUTRAL_COMPETITIONS = new Set(['WC', 'EC']);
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

function getApiError(error) {
  return (
    error?.response?.data?.message ||
    error?.response?.data?.error ||
    error?.message ||
    'خطأ غير معروف'
  );
}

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
