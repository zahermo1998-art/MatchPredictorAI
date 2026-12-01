# MatchPredictorAI Website

هذه واجهة ويب عربية أولية تتصل بالخدمة الحالية:
https://matchpredictorai.onrender.com/api/daily

## النشر المقترح
لجعل الصفحة تعمل على نفس خدمة Render الحالية، أضف مجلد `public` إلى مشروع Node.js، ثم أضف في `backend/server.js` بعد إنشاء تطبيق Express:

```js
const path = require('path');
app.use(express.static(path.join(__dirname, '..', 'public')));
```

إذا كان `server.js` في جذر المشروع وليس داخل `backend`، عدّل المسار إلى `public` حسب مكان الملف.
بعد نشر التغييرات، افتح رابط الخدمة الأساسي:
https://matchpredictorai.onrender.com/

ملاحظة: إذا لم تظهر المباريات، قد يحتاج الخادم إلى إعداد CORS أو تعديل مسار مجلد `public`، كما أن تنسيق JSON الفعلي قد يحتاج مواءمة إضافية.
