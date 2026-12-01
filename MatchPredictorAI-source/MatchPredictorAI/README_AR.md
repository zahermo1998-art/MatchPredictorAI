# MatchPredictorAI

مشروع أولي لتطبيق أندرويد يعرض مباريات اليوم من خدمة خلفية.

## مكونات المشروع
- `app/`: تطبيق Android بسيط يعرض استجابة الخدمة.
- `backend/`: خدمة Node.js تجلب مباريات اليوم من API-Football.
- `.github/workflows/`: بناء APK تجريبية عبر GitHub Actions.

## تشغيل الخدمة الخلفية
1. ادخل إلى مجلد `backend`.
2. نفّذ `npm install`.
3. عيّن متغير البيئة `API_FOOTBALL_KEY` بمفتاحك الخاص.
4. نفّذ `npm start`.

## عنوان الخدمة في التطبيق
التطبيق مضبوط حالياً على:
`https://matchpredictorai.onrender.com/api/daily`

## بناء APK
من جذر المشروع نفّذ:
`gradle assembleDebug`

أو شغّل workflow باسم **Build Android APK** من تبويب Actions في GitHub، ثم نزّل artifact باسم `MatchPredictorAI-APK`.

## تنبيه
هذه نسخة مصدرية أولية وليست نظام توقعات احترافياً أو ضماناً لنتائج المباريات. تعرض المباريات وبيانات الخدمة، ولا تنفذ رهانات ولا تتصل بحسابات المراهنة. لا تشارك مفتاح API مع أي شخص.
