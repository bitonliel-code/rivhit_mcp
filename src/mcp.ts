/**
 * mcp.ts — the three MCP tools Claude Duet sees.
 *
 * Read-only: find_customer, list_documents.
 * Write (gated by owner approval): create_quote_draft.
 * v1 deliberately has NO tool that issues invoices or receipts.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  DOCUMENT_KINDS,
  DOCUMENT_KIND_LABELS,
  RivhitError,
  sumMoney,
  type RivhitClient,
  type RivhitDocument,
} from './rivhitClient.js';

const SERVER_INSTRUCTIONS = `
שרת זה מחבר את Claude לריווחית, תוכנת הנהלת החשבונות של העסק. כל הסכומים בשקלים (ILS).
- find_customer: חיפוש לקוח. השתמש בו כדי לקבל customer_id.
- list_documents: מסמכים וסכומים. הסכומים מחושבים בשרת, אל תחשב אותם בעצמך.
- create_quote_draft: טיוטת הצעת מחיר, רק אחרי אישור מפורש של בעל העסק.
אין בשרת זה אפשרות להפיק חשבונית מס או קבלה.
אם בתשובה מופיע "data_source": "mock", אלה נתוני דמו ולא נתונים אמיתיים. ציין זאת למשתמש.
`.trim();

// ─── Helpers ─────────────────────────────────────────────────────────────────

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'תאריך בפורמט YYYY-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(s)), 'תאריך לא תקין');

const israelToday = (): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());

function monthsBefore(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1 - months, d!)).toISOString().slice(0, 10);
}

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): CallToolResult {
  let error: { code: string; message: string; details?: Record<string, unknown> };
  if (err instanceof RivhitError) {
    console.warn(`[rivhit] ${err.code}: ${err.message}`);
    error = { code: err.code, message: err.message, details: err.details };
  } else {
    console.error('[rivhit] unexpected error:', err);
    error = { code: 'INTERNAL_ERROR', message: 'שגיאה לא צפויה בשרת. נסה שוב מאוחר יותר.' };
  }
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error }, null, 2) }] };
}

/** Runs a tool body; any thrown error becomes a structured tool error, never a crash. */
async function run(body: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await body());
  } catch (err) {
    return fail(err);
  }
}

/** Groups whose amounts must not be added together (an invoice and its receipt are the same money). */
function sumCategory(d: RivhitDocument): string {
  if (d.document_type === 'tax_invoice' || d.document_type === 'tax_invoice_receipt' || d.document_type === 'credit_invoice') {
    return 'billing';
  }
  return d.document_type; // receipt | quote | other
}

function moneyTotals(docs: RivhitDocument[]) {
  return {
    total_before_vat: sumMoney(docs.map((d) => d.amount_before_vat)),
    total_vat: sumMoney(docs.map((d) => d.vat)),
    total: sumMoney(docs.map((d) => d.total)),
  };
}

// ─── Server factory ──────────────────────────────────────────────────────────

/** Builds a fresh MCP server bound to one Rivhit client (one per request). */
export function createMcpServer(rivhit: RivhitClient): McpServer {
  const server = new McpServer(
    { name: 'rivhit-mcp', version: '1.0.0' },
    { instructions: SERVER_INSTRUCTIONS },
  );

  // ── find_customer ──────────────────────────────────────────────────────────
  server.registerTool(
    'find_customer',
    {
      title: 'חיפוש לקוח בריווחית',
      description: [
        'מחפש לקוח בריווחית לפי שם (או חלק ממנו), מספר עוסק / ח.פ. / ת.ז., טלפון, אימייל, עיר או מספר לקוח.',
        'השתמש בכלי זה לפני כל פעולה על לקוח מסוים, כדי לקבל את ה-customer_id שלו.',
        'מחזיר גם את יתרת הלקוח (balance, בשקלים; חיובי = הלקוח חייב לעסק).',
        'אם נמצאו כמה לקוחות מתאימים, שאל את המשתמש למי הכוונה. כלי לקריאה בלבד, אינו משנה דבר בריווחית.',
      ].join('\n'),
      inputSchema: {
        query: z
          .string()
          .trim()
          .min(2, 'יש להזין לפחות 2 תווים')
          .max(100)
          .describe('טקסט חיפוש: שם לקוח, ח.פ./ע.מ., טלפון, אימייל, עיר או מספר לקוח'),
        limit: z.number().int().min(1).max(25).default(10).describe('מספר תוצאות מרבי (ברירת מחדל 10)'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ query, limit }) =>
      run(async () => {
        const customers = await rivhit.findCustomers(query, limit);
        return {
          data_source: rivhit.mode,
          query,
          count: customers.length,
          customers,
          ...(customers.length === 0 && {
            hint: 'לא נמצאו לקוחות. נסה חלק מהשם, מספר ח.פ./ע.מ. או מספר טלפון.',
          }),
        };
      }),
  );

  // ── list_documents ─────────────────────────────────────────────────────────
  server.registerTool(
    'list_documents',
    {
      title: 'רשימת מסמכים מריווחית',
      description: [
        'מחזיר מסמכים מריווחית: חשבוניות מס, חשבוניות מס קבלה, קבלות, חשבוניות זיכוי והצעות מחיר.',
        'אפשר לסנן לפי לקוח (customer_id מ-find_customer), סוג מסמך וטווח תאריכים. בלי טווח תאריכים מוחזרים 6 החודשים האחרונים.',
        'הסכומים המצטברים (total, total_before_vat, total_vat, totals_by_type) מחושבים בשרת. השתמש בהם כמו שהם ואל תחבר סכומים בעצמך.',
        'מסמכים מבוטלים מוצגים ברשימה אך אינם נכללים בסכומים. חשבוניות זיכוי מופיעות בסכום שלילי.',
        'כלי לקריאה בלבד.',
      ].join('\n'),
      inputSchema: {
        customer_id: z.number().int().positive().optional().describe('מספר לקוח בריווחית (מ-find_customer)'),
        document_type: z
          .enum(DOCUMENT_KINDS)
          .optional()
          .describe(
            'סוג מסמך: ' +
              DOCUMENT_KINDS.map((k) => `${k} = ${DOCUMENT_KIND_LABELS[k]}`).join(', '),
          ),
        from_date: isoDate.optional().describe('מתאריך (כולל), YYYY-MM-DD'),
        to_date: isoDate.optional().describe('עד תאריך (כולל), YYYY-MM-DD. ברירת מחדל: היום'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe('מספר מסמכים מרבי ברשימה (ברירת מחדל 50). הסכומים תמיד מחושבים על כל המסמכים שנמצאו.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ customer_id, document_type, from_date, to_date, limit }) =>
      run(async () => {
        const to = to_date ?? israelToday();
        const from = from_date ?? monthsBefore(to, 6);
        if (from > to) {
          throw new RivhitError('INVALID_INPUT', 'from_date מאוחר מ-to_date', { from_date: from, to_date: to });
        }

        const docs = (await rivhit.listDocuments({ customer_id, document_type, from_date: from, to_date: to })).sort(
          (a, b) => b.date.localeCompare(a.date) || b.document_number - a.document_number,
        );

        // Totals are computed here, on the server. Cancelled documents are excluded.
        const active = docs.filter((d) => !d.is_cancelled);
        const byType = new Map<string, RivhitDocument[]>();
        for (const d of active) byType.set(d.document_type_name, [...(byType.get(d.document_type_name) ?? []), d]);

        return {
          data_source: rivhit.mode,
          period: { from, to },
          filters: { customer_id: customer_id ?? null, document_type: document_type ?? null },
          count: docs.length,
          returned: Math.min(limit, docs.length),
          truncated: docs.length > limit,
          currency: 'ILS',
          ...moneyTotals(active),
          cancelled_excluded_from_totals: docs.length - active.length,
          totals_by_type: [...byType].map(([name, group]) => ({
            document_type: group[0]!.document_type,
            document_type_name: name,
            count: group.length,
            ...moneyTotals(group),
          })),
          ...(new Set(active.map(sumCategory)).size > 1 && {
            note: 'הרשימה כוללת סוגי מסמכים שאין לחבר יחד (למשל חשבוניות עם קבלות או עם הצעות מחיר). total מחבר את כולם, ולכן חשבונית והקבלה שלה עלולות להיספר פעמיים, והצעות מחיר אינן הכנסה. לסיכום הכנסות או גבייה השתמש ב-totals_by_type.',
          }),
          documents: docs.slice(0, limit),
        };
      }),
  );

  // ── create_quote_draft ─────────────────────────────────────────────────────
  server.registerTool(
    'create_quote_draft',
    {
      title: 'יצירת טיוטת הצעת מחיר',
      description: [
        'יוצר טיוטת הצעת מחיר ללקוח קיים בריווחית.',
        '⚠️ חובה לקבל אישור מפורש מבעל העסק לפני הקריאה לכלי זה. קודם הצג לו את הלקוח, הפריטים, הכמויות, המחירים והאם המחירים כוללים מע״מ, וקרא לכלי רק אחרי שאישר זאת במפורש. לעולם אל תקרא לכלי ביוזמתך.',
        'הכלי יוצר הצעת מחיר בלבד: הוא אינו מפיק חשבונית מס, חשבונית מס קבלה או קבלה, ואינו שולח דבר ללקוח.',
        'הסכום לפני מע״מ, המע״מ (18%) והסך הכולל מחושבים בשרת. הצג למשתמש את הסכומים שהכלי מחזיר.',
        'אם אין לך customer_id, חפש קודם עם find_customer.',
      ].join('\n'),
      inputSchema: {
        customer_id: z.number().int().positive().describe('מספר לקוח בריווחית (מ-find_customer)'),
        items: z
          .array(
            z.object({
              description: z.string().trim().min(1).max(300).describe('תיאור הפריט או השירות'),
              quantity: z.number().positive().max(1_000_000).describe('כמות'),
              unit_price: z.number().min(0).max(100_000_000).describe('מחיר ליחידה בשקלים'),
            }),
          )
          .min(1, 'יש להזין לפחות פריט אחד')
          .max(100)
          .describe('שורות הצעת המחיר'),
        prices_include_vat: z
          .boolean()
          .default(false)
          .describe('האם unit_price כולל מע״מ. ברירת מחדל: לא (המחיר לפני מע״מ)'),
        valid_until: isoDate.optional().describe('ההצעה בתוקף עד תאריך, YYYY-MM-DD'),
        notes: z.string().trim().max(1000).optional().describe('הערות שיופיעו בהצעה'),
        owner_approved: z
          .literal(true)
          .describe('יש לשלוח true רק אחרי שבעל העסק אישר במפורש את הלקוח, הפריטים והמחירים של ההצעה הזו.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ customer_id, items, prices_include_vat, valid_until, notes }) =>
      run(async () => {
        const draft = await rivhit.createQuoteDraft({ customer_id, items, prices_include_vat, valid_until, notes });
        return {
          data_source: rivhit.mode,
          message: 'טיוטת הצעת המחיר נוצרה. לא הופקה חשבונית ולא נשלח דבר ללקוח.',
          draft,
        };
      }),
  );

  return server;
}
