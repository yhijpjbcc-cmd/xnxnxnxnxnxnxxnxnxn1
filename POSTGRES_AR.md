# صدى العراق R29.0 — PostgreSQL بدل Firebase

هذا الإصدار يستبدل Firebase Realtime Database بـ **PostgreSQL على Railway** كمخزن دائم،
ويُبقي SQLite المحلية **كاش قراءة قابل لإعادة البناء** فقط.

- القراءة على مسار الطلب لا تلمس الشبكة: تُخدم من الكاش المحلي في الذاكرة/SQLite.
- كل كتابة تُسجَّل في نفس كتابة SQLite (سجل journal)، ثم تُثبَّت في Postgres داخل معاملة،
  ولا يُعلن نجاح العملية المالية قبل تأكيد الحفظ في Postgres.
- عند إعادة التشغيل يُعاد بناء الكاش من Postgres بالكامل، فلم يبقَ أي اعتماد على volume.

---

## 1) إضافة قاعدة البيانات على Railway

1. من مشروع Railway: **New → Database → Add PostgreSQL**.
2. من خدمة الموقع: **Variables → New Variable → Add Reference → PostgreSQL → DATABASE_URL**.
   (أو انسخ `DATABASE_URL` من صفحة قاعدة البيانات وأضفه يدوياً.)
3. أعد النشر. السيرفر يطبّق الهجرات تلقائياً عند الإقلاع.

اختياري:

| المتغير | الافتراضي | الوظيفة |
|---|---|---|
| `SADA_PG_POOL_MAX` | 12 | أقصى اتصالات في الـ pool (اتصال واحد مشترك، لا اتصال لكل طلب) |
| `SADA_PG_STATEMENT_TIMEOUT_MS` | 15000 | سقف زمن أي استعلام |
| `SADA_PG_IDLE_TIMEOUT_MS` | 30000 | إغلاق الاتصالات الخاملة |
| `SADA_POSTGRES_REQUIRED` | true | في الإنتاج: يمنع الإقلاع على قاعدة غير متاحة بدل العمل على ذاكرة مؤقتة |
| `SADA_BACKUP_ENCRYPTION_KEY` | — | مفتاح تشفير النسخ الاحتياطية (وإلا يُستخدم `SADA_ENCRYPTION_KEY` ثم `SESSION_SECRET`) |

> **مهم:** ثبّت `SADA_BACKUP_ENCRYPTION_KEY` بقيمة عشوائية طويلة واحتفظ بها. بدونها لا يمكن
> فك تشفير النسخ الاحتياطية المشفّرة لاحقاً.

---

## 2) أوامر قاعدة البيانات

```bash
npm run db:migrate      # تطبيق الهجرات (idempotent)
npm run db:status       # عرض المطبَّق والمعلّق
npm run db:seed         # إعدادات أساسية فقط (أسعار/عملة/دعم) — لا يخترع خدمات ولا مستخدمين
node sada-db-import.js --input /path/backup.zip --dry-run
node sada-db-import.js --input /path/backup.zip
node sada-load-check.js -- --base http://127.0.0.1:3000 --concurrency 20 --duration 10
node sada-pg-selftest.js     # يحتاج: npm i --no-save @electric-sql/pglite
```

---

## 3) استيراد بياناتك القديمة

المستورد يقبل أربعة أشكال، ويكتشفها تلقائياً:

| المدخل | الوصف |
|---|---|
| `backup.zip` أو `backup.zip.enc` | نسخة صدى العراق التي تحتوي `database/sadairaq.sqlite` (يفك التشفير تلقائياً إذا كان المفتاح مضبوطاً) |
| `sadairaq.sqlite` | ملف SQLite خام |
| مجلد `data/` | تصدير JSON من `database-backup.js` |
| `catalog.json` | تصدير كتالوج فقط (`services`, `categoryMeta`, ...) |

قواعد الأمان في المستورد:

- **لا يعدّل الملف المصدر إطلاقاً** (يفتح SQLite بوضع read-only).
- **dry-run** يطبع عدد السجلات لكل جدول قبل أي كتابة:
  ```bash
  node sada-db-import.js --input /path/backup.zip --dry-run
  ```
- أي جذر غير معروف لهذا الإصدار **يوقف الاستيراد** ويُسمّى بالاسم، إلا إذا مرّرت
  `--allow-unmapped` عندها يُحفظ كما هو في جدول `documents` دون تفسير.
- بعد الاستيراد يطبع:
  - `[PG_IMPORT_VERIFY]` عدد المتوقع/الفعلي لكل جدول.
  - `[PG_IMPORT_CATALOG_CHECKSUM_BEFORE/AFTER]` بصمة SHA-256 للكتالوج قبل وبعد؛ يجب أن تتطابق.
  - `[PG_IMPORT_ORDER_PROBE]` اختبار أن خدمة مستوردة **قابلة للطلب فعلاً**: يتحقق من
    (نشطة + ظاهرة + لها سعر + حدود الكمية) ثم يُدخل طلباً تجريبياً داخل معاملة ويعمل rollback.
- استيراد الكتالوج فقط عند وصول نسخة قديمة بلا مستخدمين:
  ```bash
  node sada-db-import.js --input /path/catalog.json --only services,categoryMeta,catalogSettings
  ```

---

## 4) المخطط (Schema)

| الجدول | الغرض | أهم الفهارس |
|---|---|---|
| `users` | الحسابات | `lower(username)` فريد، `lower(email)` فريد، `created_at`, `role`, `banned` |
| `wallets` | الرصيد المعتمد | `username` |
| `wallet_ledger` | حركة الرصيد (append-only) | `(username, created_at)`, `order_id` |
| `catalog_categories` | أقسام الكتالوج | `platform_scope`, `platform`, `lower(name)` |
| `catalog_services` | الخدمات (4 مصادر: services/free/manual/provider) | `category_key`, `platform`, `(active, public_visible)`, `lower(name)`, `(provider_id, provider_service_id)` |
| `orders` | الطلبات | `(username, created_at)`, `(status, created_at)`, `created_at`, `site_order_id`, `(provider_id, provider_order_id)` |
| `payments` | طلبات الدفع | `(username, created_at)`, `(status, created_at)` |
| `refunds` | الاستردادات | `(username, created_at)`, `order_id`, `(status, created_at)` |
| `support_chats` / `support_messages` | الدعم | `(status, last_message_at)`, `(chat_id, created_at)` |
| `notifications` | إشعارات المستخدمين | `(username, created_at)`, فهرس جزئي لغير المقروء |
| `api_keys` | مفاتيح API | `key_hash` فريد، `username`, `status` |
| `providers` | مزودو SMM | `id` |
| `settings` | الإعدادات (key → jsonb) | `key` |
| `audit_logs` | سجل الإدارة | `created_at`, `(actor, created_at)`, `(action, created_at)` |
| `documents` | الجذور الطويلة الذيل (شبكة أمان) | `path` |
| `root_state` | بصمة كل جذر لتفادي إعادة كتابة غير متغيرة | `path` |
| `write_journal` | سجل الكتابات المثبتة | `applied_at` |
| `schema_migrations` | الهجرات | `version` |

كل جدول فيه عمود `extra jsonb` يحمل **السجل الأصلي كاملاً**. الأعمدة للاستعلام والفهرسة،
و`extra` يضمن أن إعادة بناء الكاش تُرجع نفس البيانات بالحرف دون فقدان أي حقل قديم.

---

## 5) ما تغيّر في سلوك التشغيل

- `/healthz` و`/api/admin/database/status` تعرض الآن بلوك `postgres` (جاهز/معلّق/الـ pool).
- `persistentStorageConfigured` تصبح `true` عندما يكون Postgres جاهزاً، لأن الـ volume لم يبقَ ضرورياً للبيانات المنظمة.
- مسارات الإدارة الثقيلة صارت مفهرسة:
  - `GET /api/admin/orders` (بدون فلاتر) قراءة مفهرسة مقسّمة إلى صفحات بدل دمج كل الطلبات.
  - `GET /api/admin/dashboard` أعداد من `count(*)` مباشرة.
  - `GET /api/admin/stats` يقرأ نطاقاً زمنياً مفهرساً (حتى 20,000 صف) ويعيد `truncated:true`
    مع `stats.totalOrdersInRange` إذا كان النطاق أكبر، بدل قراءة الجدول كاملاً بصمت.
- عمليات التعديل (طلب/دفع/رصيد/كتالوج) لا تُعلن النجاح قبل تأكيد الحفظ في Postgres
  (`code: postgres_sync_unconfirmed` عند الفشل، مع `uncertain:true` لمنع التكرار المالي).

---

## 6) النسخ الاحتياطي والاستعادة

- النسخة الآن **مشفّرة AES-256-GCM** بصيغة `SadaIraq_Database_*.zip.enc` عندما يكون المفتاح مضبوطاً.
- **بيانات اعتماد المزودين لا تُكتب في النسخة إطلاقاً**؛ تبقى في متغيرات البيئة فقط.
- الاستعادة تقبل `.zip.enc` (بالمفتاح) و`.zip` القديمة العادية.
- أمر ما قبل النشر لم يعد يوقف النشر: عند فشله يطبع `[PREDEPLOY_BACKUP_SKIPPED]` ويكمل.
  لإعادة السلوك القديم (منع النشر): `SADA_PREDEPLOY_BACKUP_STRICT=1`.

---

## 7) Firebase

مسار Firebase لم يُحذف من الكود، لكنه **لا يبدأ أبداً** عند وجود `DATABASE_URL`،
ويُستخدم فقط كبديل إذا لم تُضبط Postgres. بعد إثبات التشغيل على Postgres يمكن حذف
`firebase-rtdb-mirror.js` وتبعياته في إصدار لاحق.

---

## 8) التحقق بعد النشر

1. `GET /healthz` → `"postgres":{"configured":true,"ready":true,"pendingWrites":0}`.
2. `npm run db:status` → كل الهجرات مطبَّقة.
3. لوحة الإدارة → قاعدة البيانات: اختبار قراءة/كتابة/حذف ناجح.
4. `node sada-load-check.js -- --base https://<domain> --concurrency 20 --duration 15`
   → `[LOAD_CHECK_VERDICT] PASS` (p95 أقل من 400ms وأخطاء أقل من 1%).
5. تأكد أن الكتالوج مستورد: `SELECT count(*) FROM catalog_services;`
