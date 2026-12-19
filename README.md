# rivhit-mcp: חיבור ריווחית ל-Claude Duet

שרת MCP מרוחק (Remote MCP) שמחבר את ריווחית, תוכנת הנהלת החשבונות, ל-Claude Duet.
בגרסה 1 יש לשרת שלושה כלים בלבד:

| כלי | מה הוא עושה | סוג |
|---|---|---|
| `find_customer` | חיפוש לקוח לפי שם, ח.פ./ע.מ., טלפון, אימייל, עיר או מספר לקוח | קריאה בלבד |
| `list_documents` | רשימת מסמכים (חשבוניות, קבלות, זיכויים, הצעות מחיר) עם סכומים שמחושבים בשרת | קריאה בלבד |
| `create_quote_draft` | יצירת טיוטת הצעת מחיר, **רק אחרי אישור מפורש של בעל העסק** | כתיבה (מוגבלת) |

אין בשרת שום כלי שמפיק חשבונית מס או קבלה. ההחלטה מכוונת.

## מבנה הפרויקט

```
rivhit-mcp/
├── .env.example          תבנית למשתני הסביבה
├── src/
│   ├── rivhitClient.ts   כל התקשורת עם ריווחית: נתוני דמו + API אמיתי (עם TODO)
│   ├── mcp.ts            הגדרת שלושת הכלים והתיאורים בעברית
│   └── server.ts         שרת Express: POST /mcp (מוגן בטוקן) ו-GET /health
├── Dockerfile            לפריסה ב-Cloud Run (אופציונלי ב-Railway וב-Render)
└── README.md
```

## הרצה מקומית

דרוש Node.js 20 ומעלה.

```bash
npm install
cp .env.example .env          # ב-PowerShell:  Copy-Item .env.example .env
```

צרו טוקן אקראי והדביקו אותו בקובץ `.env` בשורה `MCP_AUTH_TOKEN=`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

הפעלה:

```bash
npm run dev                   # פיתוח: טעינה מחדש בכל שינוי
# או
npm run build && npm start    # כמו בפרודקשן
```

השרת עולה על `http://localhost:3000`.

## בדיקה עם נתוני דמו

כשמוגדר `USE_MOCK_DATA=true` (ברירת המחדל), השרת לא פונה לריווחית בכלל ומחזיר נתוני דמו.
כל תשובה מסומנת ב-`"data_source": "mock"`, כדי ש-Claude יידע שאלה לא נתונים אמיתיים.

בנתוני הדמו יש 6 לקוחות (מספרי לקוח 1001 עד 1006), למשל "גרינברג טכנולוגיות בע״מ" (1003) ו"מיכל לוי – עיצוב פנים" (1002, טלפון 052-7781234),
ו-13 מסמכים מאוקטובר עד דצמבר 2026, כולל חשבונית מבוטלת אחת וחשבונית זיכוי אחת.

### בדיקה עם curl (Git Bash, macOS או Linux)

```bash
TOKEN=<הטוקן מקובץ .env>

# 1. בדיקת חיים
curl http://localhost:3000/health
# → {"ok":true}

# 2. רשימת הכלים
curl -X POST http://localhost:3000/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# 3. קריאה לכלי: כל המסמכים של לקוח 1003 עם סכום כולל מהשרת
curl -X POST http://localhost:3000/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_documents","arguments":{"customer_id":1003}}}'
```

### בדיקה ב-PowerShell

```powershell
$h = @{ Authorization = "Bearer <הטוקן>"; Accept = "application/json, text/event-stream" }
$body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"find_customer","arguments":{"query":"052-7781234"}}}'
Invoke-RestMethod -Method Post -Uri http://localhost:3000/mcp -Headers $h -ContentType "application/json" -Body $body |
  ForEach-Object { $_.result.content[0].text }
```

> **שימו לב:** ב-Windows, curl ו-PowerShell 5.1 עלולים לשבש עברית שמוקלדת בשורת הפקודה (היא מגיעה לשרת כ-`???`).
> לבדיקת חיפוש בעברית השתמשו ב-MCP Inspector.

### בדיקה בממשק גרפי: MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

בחרו Transport מסוג **Streamable HTTP**, הזינו את הכתובת `http://localhost:3000/mcp`, הוסיפו כותרת `Authorization` עם הערך `Bearer <הטוקן>`, והתחברו.

## חיבור ל-Claude Duet

Claude Duet משתמש באפליקציות המחוברות של חשבון Claude שלכם, ולכן מוסיפים את השרת כמחבר מותאם אישית (custom connector) ב-claude.ai.

**לפני כן:** השרת חייב להיות פרוס בכתובת HTTPS ציבורית בפורט 443 (ראו "פריסה לענן" למטה).
Claude מתחבר לשרת מהענן של Anthropic ולא מהמחשב שלכם, ולכן `localhost` לא יעבוד.

1. היכנסו ל-<https://claude.ai/customize/connectors>.
2. לחצו **+ Add** ← **Add custom connector**.
3. הזינו את הכתובת `https://<הדומיין-שלכם>/mcp` ולחצו **Continue**.
4. תחת **Sign-in method** בחרו **API key**, הדביקו את הערך של `MCP_AUTH_TOKEN`, ותחת **Send as** בחרו **Authorization: Bearer**.
   האפשרות הזו מוסיפה את המילה `Bearer` בעצמה, לכן הדביקו את הטוקן בלבד.
   (אם בחלון מופיע במקום זה **Request headers**: בחרו את הכותרת `authorization` והזינו `Bearer <הטוקן>`, כולל המילה Bearer.)
5. לחצו **Add** ואז **Connect**.
6. פתחו את Claude Duet ובדקו שהמחבר מופיע, למשל עם הבקשה "חפש את הלקוח גרינברג".

- בתוכנית **Team** רק Owner יכול להוסיף מחבר (Organization settings ← Connectors), וכל חברי הארגון משתמשים באותו טוקן.
- אי אפשר לערוך מחבר קיים. כדי להחליף טוקן או כתובת, מוחקים את המחבר ומוסיפים אותו מחדש.

## פריסה לענן

בכל הפלטפורמות מגדירים את אותם משתני סביבה: `MCP_AUTH_TOKEN`, `USE_MOCK_DATA`, `RIVHIT_API_TOKEN` ו-`RIVHIT_BASE_URL`.
את `PORT` הפלטפורמה מגדירה לבד, אין צורך להגדיר אותו. נתיב בדיקת התקינות (health check) הוא `/health`.

### Railway

1. העלו את הקוד ל-repository פרטי ב-GitHub.
2. ב-Railway: **New Project** ← **Deploy from GitHub repo** ← בחרו את ה-repository.
3. Railway מזהה את ה-`Dockerfile` ובונה איתו.
4. בלשונית **Variables** הוסיפו את משתני הסביבה.
5. ב-**Settings ← Networking** לחצו **Generate Domain**. זו הכתובת שתזינו ב-Claude Duet (עם `/mcp` בסוף).
6. ב-**Settings ← Deploy** הגדירו Healthcheck Path: `/health`.

### Render

1. **New ← Web Service** ← חברו את ה-repository.
2. Runtime: **Node**
   - Build Command: `npm ci && npm run build`
   - Start Command: `npm start`
3. ב-**Environment** הוסיפו את משתני הסביבה.
4. Health Check Path: `/health`.

בתוכנית החינמית של Render השרת נרדם אחרי זמן ללא פעילות, והבקשה הראשונה אחרי זה איטית.

### Google Cloud Run

```bash
gcloud run deploy rivhit-mcp \
  --source . \
  --region me-west1 \
  --allow-unauthenticated \
  --set-env-vars USE_MOCK_DATA=true,MCP_AUTH_TOKEN=<הטוקן>
```

- `me-west1` הוא אזור תל אביב.
- `--allow-unauthenticated` נדרש כי Claude Duet ניגש מבחוץ. ההגנה היא הטוקן ב-`Authorization`, שהשרת עצמו בודק.
- מומלץ לשמור את הטוקנים ב-Secret Manager במקום ב-env רגיל:
  `--set-secrets MCP_AUTH_TOKEN=mcp-auth-token:latest,RIVHIT_API_TOKEN=rivhit-api-token:latest`

## מעבר לנתונים אמיתיים מריווחית

### שלב 1: הוצאת טוקן API מריווחית

בריווחית: **הגדרות ← הגדרות מערכת ← "הצג API"**. העתיקו את הטוקן.

### שלב 2: איפה להדביק את הטוקן והכתובת

בקובץ `.env` להרצה מקומית, או במשתני הסביבה של הפלטפורמה בפרודקשן:

```env
USE_MOCK_DATA=false
RIVHIT_API_TOKEN=<הטוקן מריווחית>
RIVHIT_BASE_URL=https://api.rivhit.co.il/online/RivhitOnlineAPI.svc
```

אל תכניסו את הטוקן לקוד ואל תעשו לו commit. קובץ `.env` כבר מוחרג ב-`.gitignore`.

### שלב 3: מילוי קודי סוגי המסמכים

התיעוד של ריווחית לא מפרט את הקודים המספריים של סוגי המסמכים, ולכן צריך לשלוף אותם פעם אחת מהחשבון שלכם:

```bash
curl -X POST https://api.rivhit.co.il/online/RivhitOnlineAPI.svc/Document.TypeList \
  -H "Content-Type: application/json" \
  -d '{"api_token":"<הטוקן מריווחית>"}'
```

מהתשובה (`data.document_type_list`) העתיקו את הקוד (`document_type`) של כל סוג לפי `document_name`
לאובייקט `DOCUMENT_TYPE_CODES` בקובץ [src/rivhitClient.ts](src/rivhitClient.ts).

כל עוד הקוד של `quote` (הצעת מחיר) לא מולא, הכלי `create_quote_draft` חסום במצב אמיתי. זה מכוון:
כך קוד שגוי לא יכול להפיק חשבונית בטעות. בנוסף, השרת חוסם את הפעולה אם קוד הצעת המחיר זהה לקוד של סוג מסמך אחר.

### שלב 4: אימות מול ה-API האמיתי

כל המקומות שדורשים אימות מסומנים בקוד ב-`TODO(rivhit)`. חפשו את המחרוזת הזו בקובץ [src/rivhitClient.ts](src/rivhitClient.ts):

| מה לאמת | איפה בקוד |
|---|---|
| איזה `error_code` מסמן הצלחה (ההנחה: 0) | `call()` |
| פורמט התאריכים (ההנחה: `dd/MM/yyyy`) | `toRivhitDate()`, `fromRivhitDate()` |
| האם `amount` כולל מע״מ, ומה הסימן של חשבונית זיכוי | `mapDocument()` |
| ח.פ. (`vat_number`) מול ת.ז. (`id_number`) | `mapCustomer()` |
| איך `Customer.Get` מדווח על לקוח שלא נמצא | `getCustomer()` |
| `price_nis` מול `bruto_price_nis`, שדה תוקף ההצעה, ו-`check_only` | `createQuoteDraft()` |
| סינון לקוחות בצד ריווחית (`filter_fields`) בחשבונות גדולים | `findCustomers()` |

הכלים ממופים לפעולות ה-API כך:

| כלי | פעולה בריווחית |
|---|---|
| `find_customer` | `Customer.List` |
| `list_documents` | `Document.List` |
| `create_quote_draft` | `Customer.Get` ואז `Document.New` (רק עם קוד הצעת מחיר) |

תיעוד ה-API הרשמי: <https://api.rivhit.co.il/online/RivhitOnlineAPI.svc/help>

**המלצה:** התחילו את המצב האמיתי עם כלי הקריאה בלבד (`find_customer` ו-`list_documents`),
השוו את הסכומים למה שמופיע בממשק של ריווחית, ורק אחרי זה מלאו את קוד הצעת המחיר.

## בטיחות ואבטחה

- **אין הפקת חשבוניות או קבלות.** השרת יכול לקרוא רק לפעולות שברשימה הסגורה `ALLOWED_METHODS`, ו-`Document.New` מותרת רק עם קוד הצעת מחיר.
- **אישור בעל העסק.** תיאור הכלי `create_quote_draft` מחייב את Claude לקבל אישור מפורש לפני הקריאה, והכלי עצמו לא ירוץ בלי `owner_approved: true`. הטיוטה לא נשלחת ללקוח.
- **הסכומים מחושבים בשרת**, באגורות שלמות כדי למנוע שגיאות עיגול. מסמכים מבוטלים לא נכללים בסכום, וחשבוניות זיכוי נספרות בשלילה. אם הרשימה מערבבת סוגי מסמכים שאסור לחבר יחד (למשל חשבונית והקבלה שלה), התשובה כוללת אזהרה ופירוט לפי סוג (`totals_by_type`).
- **הטוקן של ריווחית נשאר בשרת** ולא נשלח ל-Claude אף פעם.
- **`MCP_AUTH_TOKEN`** נבדק בהשוואה בזמן קבוע (constant-time). אם הוא לא הוגדר, `/mcp` מחזיר 503 ולא רץ בלי הגנה. כדי להחליף טוקן, משנים את המשתנה ומפעילים מחדש.
- **שגיאות לא מפילות את השרת.** כל כלי מחזיר שגיאה מובנית:

```json
{ "error": { "code": "CONFIG_MISSING", "message": "…", "details": { "missing": ["RIVHIT_API_TOKEN"] } } }
```

| קוד | משמעות |
|---|---|
| `CONFIG_MISSING` | חסרים משתני הסביבה של ריווחית |
| `NOT_CONFIGURED` | מיפוי `TODO(rivhit)` שעוד לא מולא (למשל קוד הצעת מחיר) |
| `NOT_FOUND` | הלקוח לא נמצא |
| `INVALID_INPUT` | קלט לא תקין (למשל טווח תאריכים הפוך) |
| `RIVHIT_API_ERROR` | ריווחית החזירה שגיאה (כולל טוקן שגוי) |
| `RIVHIT_HTTP_ERROR` | שגיאת HTTP מריווחית |
| `NETWORK_ERROR` / `TIMEOUT` | אין חיבור לריווחית, או שלא התקבלה תשובה תוך 15 שניות |
| `INTERNAL_ERROR` | שגיאה לא צפויה (הפרטים נרשמים בלוג של השרת) |

## בהמשך: כמה עסקים על אותו שרת

`rivhitClient.ts` לא קורא משתני סביבה בעצמו. הוא מקבל את ההגדרות מבחוץ, ו-`server.ts` יוצר לקוח חדש בכל בקשה.
כדי לחבר כמה עסקים, מספיק לשנות שורה אחת ב-`server.ts` ולהזריק את הטוקן של העסק שפנה:

```ts
// server.ts, בתוך app.post('/mcp', ...)
const rivhit = createRivhitClient({ ...configFromEnv(), apiToken: await tokenForCaller(req) });
```

לדוגמה, אפשר לתת לכל עסק `MCP_AUTH_TOKEN` משלו ולמפות כל טוקן לטוקן הריווחית של אותו עסק.
