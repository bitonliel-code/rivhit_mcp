/**
 * rivhitClient.ts — the ONLY place that talks to Rivhit (ריווחית).
 *
 *   USE_MOCK_DATA=true   → realistic Israeli mock data, no network calls.
 *   USE_MOCK_DATA=false  → Rivhit Online API.
 *
 * The client never reads process.env itself: callers pass a RivhitConfig to
 * createRivhitClient(). server.ts builds that config per request, so a
 * different Rivhit token can later be injected per request when several
 * businesses (several Rivhit accounts) share this server.
 *
 * Search for "TODO(rivhit)" to find every spot to verify against the real API.
 * Official reference: https://api.rivhit.co.il/online/RivhitOnlineAPI.svc/help
 */
import { randomInt } from 'node:crypto';

// ─── Public types ────────────────────────────────────────────────────────────

export const DOCUMENT_KINDS = [
  'tax_invoice',
  'tax_invoice_receipt',
  'receipt',
  'credit_invoice',
  'quote',
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const DOCUMENT_KIND_LABELS: Record<DocumentKind, string> = {
  tax_invoice: 'חשבונית מס',
  tax_invoice_receipt: 'חשבונית מס קבלה',
  receipt: 'קבלה',
  credit_invoice: 'חשבונית זיכוי',
  quote: 'הצעת מחיר',
};

export interface Customer {
  customer_id: number;
  name: string;
  vat_number: string | null; // ח.פ. / ע.מ. / ת.ז.
  phone: string | null;
  email: string | null;
  city: string | null;
  address: string | null;
  balance: number; // ILS; positive = the customer owes the business
}

export interface RivhitDocument {
  document_type: DocumentKind | 'other';
  document_type_name: string;
  document_number: number;
  date: string; // YYYY-MM-DD
  customer_id: number;
  customer_name: string;
  amount_before_vat: number; // ILS
  vat: number; // ILS
  total: number; // ILS incl. VAT; negative for credit invoices
  is_cancelled: boolean;
  link: string | null;
}

export interface DocumentFilters {
  customer_id?: number;
  document_type?: DocumentKind;
  from_date: string; // YYYY-MM-DD, inclusive
  to_date: string; // YYYY-MM-DD, inclusive
}

export interface QuoteItemInput {
  description: string;
  quantity: number;
  unit_price: number; // ILS
}

export interface QuoteDraftInput {
  customer_id: number;
  items: QuoteItemInput[];
  prices_include_vat: boolean;
  valid_until?: string; // YYYY-MM-DD
  notes?: string;
}

export interface QuoteDraft {
  draft_id: string;
  status: 'draft';
  customer: { customer_id: number; name: string };
  items: Array<QuoteItemInput & { line_total: number }>;
  prices_include_vat: boolean;
  amount_before_vat: number;
  vat_rate: number;
  vat: number;
  total: number;
  currency: 'ILS';
  valid_until: string | null;
  notes: string | null;
  link: string | null;
  created_at: string;
}

export interface RivhitClient {
  readonly mode: 'mock' | 'live';
  findCustomers(query: string, limit: number): Promise<Customer[]>;
  listDocuments(filters: DocumentFilters): Promise<RivhitDocument[]>;
  createQuoteDraft(input: QuoteDraftInput): Promise<QuoteDraft>;
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export type RivhitErrorCode =
  | 'CONFIG_MISSING' // required env vars are not set
  | 'NOT_CONFIGURED' // a TODO(rivhit) mapping has not been filled in yet
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'RIVHIT_API_ERROR' // Rivhit answered with error_code != 0 or a bad body
  | 'RIVHIT_HTTP_ERROR' // non-2xx HTTP status
  | 'NETWORK_ERROR'
  | 'TIMEOUT';

/** Error with a stable code; mcp.ts turns it into a structured tool error. */
export class RivhitError extends Error {
  readonly code: RivhitErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: RivhitErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RivhitError';
    this.code = code;
    this.details = details;
  }
}

// ─── Money (integer agorot, so 0.1 + 0.2 never happens to a shekel) ─────────

/** Israeli VAT rate (18% since 2025-01-01). */
export const VAT_RATE = 0.18;

const toAgorot = (ils: number): number => Math.round((ils + Number.EPSILON) * 100);
const fromAgorot = (agorot: number): number => agorot / 100;

/** Exact sum of ILS amounts. */
export function sumMoney(values: number[]): number {
  return fromAgorot(values.reduce((acc, v) => acc + toAgorot(v), 0));
}

function calculateQuote(items: QuoteItemInput[], pricesIncludeVat: boolean) {
  const lines = items.map((item) => {
    const lineAgorot = Math.round(item.quantity * toAgorot(item.unit_price));
    return { item: { ...item, line_total: fromAgorot(lineAgorot) }, lineAgorot };
  });
  const sum = lines.reduce((acc, l) => acc + l.lineAgorot, 0);
  const beforeVat = pricesIncludeVat ? Math.round(sum / (1 + VAT_RATE)) : sum;
  const vat = pricesIncludeVat ? sum - beforeVat : Math.round(sum * VAT_RATE);
  return {
    items: lines.map((l) => l.item),
    amount_before_vat: fromAgorot(beforeVat),
    vat: fromAgorot(vat),
    total: fromAgorot(beforeVat + vat),
  };
}

// ─── Config & factory ────────────────────────────────────────────────────────

export interface RivhitConfig {
  useMock: boolean;
  apiToken?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

/** Reads config from env. Mock mode unless USE_MOCK_DATA is exactly "false". */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): RivhitConfig {
  return {
    useMock: (env.USE_MOCK_DATA ?? 'true').trim().toLowerCase() !== 'false',
    apiToken: env.RIVHIT_API_TOKEN?.trim() || undefined,
    baseUrl: env.RIVHIT_BASE_URL?.trim() || undefined,
  };
}

/** Names of the env vars live mode still needs (empty in mock mode). */
export function missingConfig(config: RivhitConfig): string[] {
  if (config.useMock) return [];
  const missing: string[] = [];
  if (!config.apiToken) missing.push('RIVHIT_API_TOKEN');
  if (!config.baseUrl) missing.push('RIVHIT_BASE_URL');
  return missing;
}

export function createRivhitClient(config: RivhitConfig): RivhitClient {
  return config.useMock ? createMockClient() : createLiveClient(config);
}

// ─── Shared helpers ──────────────────────────────────────────────────────────

const normalizeText = (s: string): string =>
  s.toLowerCase().replace(/["'״׳]/g, '').replace(/\s+/g, ' ').trim();

const normalizeDigits = (s: string): string => s.replace(/\D/g, '').replace(/^972/, '0');

/** Matches by name / email / city, or by digits against id, ח.פ. or phone. */
function matchesQuery(c: Customer, query: string): boolean {
  if (/^[\d\s\-+().]+$/.test(query.trim())) {
    const q = normalizeDigits(query);
    if (!q) return false;
    if (String(c.customer_id) === q) return true;
    return [c.vat_number, c.phone].some((v) => v != null && normalizeDigits(v).includes(q));
  }
  const q = normalizeText(query);
  return [c.name, c.email, c.city].some((v) => v != null && normalizeText(v).includes(q));
}

// ─── Mock client ─────────────────────────────────────────────────────────────

const MOCK_CUSTOMERS: Customer[] = [
  { customer_id: 1001, name: 'א.ב. שיפוצים ובנייה בע״מ', vat_number: '514839271', phone: '03-5612345', email: 'office@ab-build.co.il', city: 'תל אביב-יפו', address: 'דרך מנחם בגין 132', balance: 8496 },
  { customer_id: 1002, name: 'מיכל לוי – עיצוב פנים', vat_number: '038472615', phone: '052-7781234', email: 'michal@levi-design.co.il', city: 'חיפה', address: 'שדרות מוריה 45', balance: 0 },
  { customer_id: 1003, name: 'גרינברג טכנולוגיות בע״מ', vat_number: '515762390', phone: '09-9551200', email: 'accounts@greenberg-tech.co.il', city: 'הרצליה', address: 'רחוב המדע 8', balance: 146320 },
  { customer_id: 1004, name: 'מסעדת זית ולימון בע״מ', vat_number: '516238845', phone: '02-6234567', email: 'info@zayit-limon.co.il', city: 'ירושלים', address: 'רחוב יפו 97', balance: 11623 },
  { customer_id: 1005, name: 'אבי מזרחי – חשמלאי מוסמך', vat_number: '029384756', phone: '054-6123987', email: 'avi.electric@walla.co.il', city: 'באר שבע', address: 'שדרות הנשיאים 12', balance: 0 },
  { customer_id: 1006, name: 'כהן ושות׳ – רואי חשבון', vat_number: '558123456', phone: '03-6091122', email: 'office@cohen-cpa.co.il', city: 'רמת גן', address: 'רחוב ז׳בוטינסקי 7', balance: 0 },
];

function mockDoc(
  kind: DocumentKind,
  document_number: number,
  date: string,
  customer_id: number,
  amountBeforeVat: number,
  opts: { cancelled?: boolean } = {},
): RivhitDocument {
  // Receipts record a payment: no VAT split, the amount is the full sum paid.
  const vatAgorot = kind === 'receipt' ? 0 : Math.round(toAgorot(amountBeforeVat) * VAT_RATE);
  return {
    document_type: kind,
    document_type_name: DOCUMENT_KIND_LABELS[kind],
    document_number,
    date,
    customer_id,
    customer_name: MOCK_CUSTOMERS.find((c) => c.customer_id === customer_id)?.name ?? '',
    amount_before_vat: amountBeforeVat,
    vat: fromAgorot(vatAgorot),
    total: fromAgorot(toAgorot(amountBeforeVat) + vatAgorot),
    is_cancelled: opts.cancelled ?? false,
    link: null,
  };
}

const MOCK_DOCUMENTS: RivhitDocument[] = [
  mockDoc('tax_invoice', 30412, '2026-10-05', 1001, 18500),
  mockDoc('receipt', 50218, '2026-10-20', 1001, 21830),
  mockDoc('tax_invoice', 30431, '2026-11-12', 1001, 7200),
  mockDoc('quote', 70088, '2026-12-01', 1001, 42000),
  mockDoc('tax_invoice_receipt', 40177, '2026-10-14', 1002, 3600),
  mockDoc('tax_invoice_receipt', 40192, '2026-11-28', 1002, 2250),
  mockDoc('tax_invoice', 30418, '2026-10-22', 1003, 64000),
  mockDoc('credit_invoice', 60021, '2026-11-03', 1003, -4000),
  mockDoc('tax_invoice', 30440, '2026-12-08', 1003, 64000),
  mockDoc('tax_invoice', 30426, '2026-11-01', 1004, 9580, { cancelled: true }),
  mockDoc('tax_invoice', 30427, '2026-11-01', 1004, 9850),
  mockDoc('quote', 70091, '2026-12-10', 1005, 12300),
  mockDoc('tax_invoice_receipt', 40201, '2026-12-15', 1006, 5000),
];

function createMockClient(): RivhitClient {
  return {
    mode: 'mock',

    async findCustomers(query, limit) {
      return MOCK_CUSTOMERS.filter((c) => matchesQuery(c, query)).slice(0, limit);
    },

    async listDocuments(f) {
      return MOCK_DOCUMENTS.filter(
        (d) =>
          (f.customer_id === undefined || d.customer_id === f.customer_id) &&
          (f.document_type === undefined || d.document_type === f.document_type) &&
          d.date >= f.from_date &&
          d.date <= f.to_date,
      );
    },

    async createQuoteDraft(input) {
      const customer = MOCK_CUSTOMERS.find((c) => c.customer_id === input.customer_id);
      if (!customer) {
        throw new RivhitError('NOT_FOUND', `לא נמצא לקוח עם מספר ${input.customer_id}`, {
          customer_id: input.customer_id,
        });
      }
      const calc = calculateQuote(input.items, input.prices_include_vat);
      const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
      return {
        draft_id: `MOCK-Q-${today}-${randomInt(1000, 10000)}`,
        status: 'draft',
        customer: { customer_id: customer.customer_id, name: customer.name },
        ...calc,
        prices_include_vat: input.prices_include_vat,
        vat_rate: VAT_RATE,
        currency: 'ILS',
        valid_until: input.valid_until ?? null,
        notes: input.notes ?? null,
        link: null,
        created_at: new Date().toISOString(),
      };
    },
  };
}

// ─── Live client (Rivhit Online API) ─────────────────────────────────────────

/**
 * TODO(rivhit): fill in the numeric document type codes for this account.
 * The docs do not list them. Get them by calling Document.TypeList once
 * (POST {RIVHIT_BASE_URL}/Document.TypeList with {"api_token": "..."}) and
 * copying `document_type` per `document_name` from data.document_type_list.
 *
 * Until `quote` is set, create_quote_draft refuses to run in live mode, so a
 * wrong code can never issue an invoice by accident.
 */
const DOCUMENT_TYPE_CODES: Partial<Record<DocumentKind, number>> = {
  // tax_invoice: ?,
  // tax_invoice_receipt: ?,
  // receipt: ?,
  // credit_invoice: ?,
  // quote: ?,
};

/**
 * The only Rivhit methods this server may call. v1 never issues invoices or
 * receipts. Document.New is allowed only for the quote type (enforced in
 * createQuoteDraft).
 */
const ALLOWED_METHODS = new Set(['Customer.List', 'Customer.Get', 'Document.List', 'Document.New']);

interface RivhitEnvelope<T> {
  error_code: number;
  client_message?: string | null;
  debug_message?: string | null;
  data: T;
}

// Raw shapes, as listed on the official help pages. Only the fields we use.
interface RawCustomer {
  customer_id: number;
  first_name?: string | null;
  last_name?: string | null;
  street?: string | null;
  city?: string | null;
  phone?: string | null;
  phone2?: string | null;
  email?: string | null;
  id_number?: number | null;
  vat_number?: number | null;
  balance?: number | null;
}

interface RawDocument {
  document_type: number;
  document_type_name?: string | null;
  document_number: number;
  document_date: string;
  customer_id: number;
  customer_name?: string | null;
  amount?: number | null;
  total_vat?: number | null;
  is_cancelled?: boolean | null;
  document_link?: string | null;
}

interface RawNewDocument {
  document_type: number;
  document_number: number;
  customer_id: number;
  document_identity?: string | null;
  document_link?: string | null;
  amount?: number | null;
}

function mapCustomer(raw: RawCustomer): Customer {
  const name =
    [raw.first_name, raw.last_name]
      .map((s) => s?.trim())
      .filter(Boolean)
      .join(' ') || `לקוח ${raw.customer_id}`;
  // TODO(rivhit): confirm companies use vat_number (ח.פ.) and individuals id_number (ת.ז.).
  const taxId = raw.vat_number || raw.id_number;
  return {
    customer_id: raw.customer_id,
    name,
    vat_number: taxId ? String(taxId).padStart(9, '0') : null, // ints drop leading zeros
    phone: raw.phone?.trim() || raw.phone2?.trim() || null,
    email: raw.email?.trim() || null,
    city: raw.city?.trim() || null,
    address: raw.street?.trim() || null,
    balance: raw.balance ?? 0,
  };
}

function kindFromCode(code: number): DocumentKind | 'other' {
  const entry = Object.entries(DOCUMENT_TYPE_CODES).find(([, c]) => c === code);
  return (entry?.[0] as DocumentKind | undefined) ?? 'other';
}

function mapDocument(raw: RawDocument): RivhitDocument {
  const kind = kindFromCode(raw.document_type);
  // TODO(rivhit): verify that `amount` INCLUDES VAT and `total_vat` is the VAT
  // part (the docs don't say). Also verify the sign of credit invoices: here
  // they are normalised to negative, so totals net out correctly.
  const sign = kind === 'credit_invoice' && (raw.amount ?? 0) > 0 ? -1 : 1;
  const total = sign * (raw.amount ?? 0);
  const vat = sign * (raw.total_vat ?? 0);
  return {
    document_type: kind,
    document_type_name:
      raw.document_type_name?.trim() || (kind === 'other' ? `סוג ${raw.document_type}` : DOCUMENT_KIND_LABELS[kind]),
    document_number: raw.document_number,
    date: fromRivhitDate(raw.document_date),
    customer_id: raw.customer_id,
    customer_name: raw.customer_name?.trim() ?? '',
    amount_before_vat: sumMoney([total, -vat]),
    vat,
    total,
    is_cancelled: Boolean(raw.is_cancelled),
    link: raw.document_link || null,
  };
}

/** TODO(rivhit): the docs type dates as plain strings without a format. dd/MM/yyyy is assumed. */
function toRivhitDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** Accepts dd/MM/yyyy, ISO, or WCF "/Date(ms)/" and returns YYYY-MM-DD. */
function fromRivhitDate(value: string): string {
  const wcf = /\/Date\((-?\d+)/.exec(value);
  if (wcf?.[1]) return new Date(Number(wcf[1])).toISOString().slice(0, 10);
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(value);
  if (dmy) return `${dmy[3]}-${dmy[2]!.padStart(2, '0')}-${dmy[1]!.padStart(2, '0')}`;
  return value.slice(0, 10);
}

function createLiveClient(config: RivhitConfig): RivhitClient {
  const timeoutMs = config.timeoutMs ?? 15_000;

  async function call<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    if (!ALLOWED_METHODS.has(method)) {
      throw new RivhitError('INVALID_INPUT', `הפעולה ${method} אינה מורשית בשרת זה`, { method });
    }
    const missing = missingConfig(config);
    if (missing.length > 0) {
      throw new RivhitError(
        'CONFIG_MISSING',
        `החיבור לריווחית לא הוגדר: חסרים משתני הסביבה ${missing.join(', ')}`,
        { missing },
      );
    }

    const url = `${config.baseUrl!.replace(/\/+$/, '')}/${method}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ api_token: config.apiToken, ...payload }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new RivhitError('TIMEOUT', `ריווחית לא הגיבה תוך ${timeoutMs / 1000} שניות`, { method });
      }
      throw new RivhitError('NETWORK_ERROR', 'לא ניתן להתחבר לריווחית', {
        method,
        cause: err instanceof Error ? err.message : String(err),
      });
    }

    if (!res.ok) {
      throw new RivhitError('RIVHIT_HTTP_ERROR', `ריווחית החזירה שגיאת HTTP ${res.status}`, {
        method,
        status: res.status,
      });
    }

    let body: RivhitEnvelope<T>;
    try {
      body = (await res.json()) as RivhitEnvelope<T>;
    } catch {
      throw new RivhitError('RIVHIT_API_ERROR', 'ריווחית החזירה תשובה שאינה JSON תקין', { method });
    }

    // TODO(rivhit): the docs don't state the success code; 0 is assumed.
    if (body.error_code !== 0) {
      throw new RivhitError('RIVHIT_API_ERROR', body.client_message || `ריווחית החזירה שגיאה ${body.error_code}`, {
        method,
        error_code: body.error_code,
        debug_message: body.debug_message ?? undefined,
      });
    }
    return body.data;
  }

  async function getCustomer(customerId: number): Promise<Customer> {
    // TODO(rivhit): confirm how Customer.Get reports "not found" (error_code or empty data).
    let raw: RawCustomer | null;
    try {
      raw = await call<RawCustomer | null>('Customer.Get', { customer_id: customerId });
    } catch (err) {
      if (err instanceof RivhitError && err.code === 'RIVHIT_API_ERROR') {
        throw new RivhitError('NOT_FOUND', `לא נמצא לקוח עם מספר ${customerId}`, {
          customer_id: customerId,
          rivhit: err.details,
        });
      }
      throw err;
    }
    if (!raw?.customer_id) {
      throw new RivhitError('NOT_FOUND', `לא נמצא לקוח עם מספר ${customerId}`, { customer_id: customerId });
    }
    return mapCustomer(raw);
  }

  return {
    mode: 'live',

    async findCustomers(query, limit) {
      // Customer.List returns every customer; we filter here, the same way as mock mode.
      // TODO(rivhit): for large accounts, filter on Rivhit's side with
      // `filter_fields: [{ filter_field, filter_value }]` (field names are not documented).
      const data = await call<{ customer_list?: RawCustomer[] | null }>('Customer.List', {});
      return (data?.customer_list ?? [])
        .map(mapCustomer)
        .filter((c) => matchesQuery(c, query))
        .slice(0, limit);
    },

    async listDocuments(f) {
      // Request fields per the docs: from/to pairs for type, customer and date.
      const payload: Record<string, unknown> = {
        from_date: toRivhitDate(f.from_date),
        to_date: toRivhitDate(f.to_date),
      };
      if (f.customer_id !== undefined) {
        payload.from_customer_id = f.customer_id;
        payload.to_customer_id = f.customer_id;
      }
      if (f.document_type !== undefined) {
        const code = DOCUMENT_TYPE_CODES[f.document_type];
        if (code === undefined) {
          throw new RivhitError(
            'NOT_CONFIGURED',
            `סינון לפי "${DOCUMENT_KIND_LABELS[f.document_type]}" עדיין לא הוגדר. אפשר לשלוף בלי סינון לפי סוג מסמך.`,
            { todo: 'DOCUMENT_TYPE_CODES in src/rivhitClient.ts' },
          );
        }
        payload.from_document_type = code;
        payload.to_document_type = code;
      }
      const data = await call<{ document_list?: RawDocument[] | null }>('Document.List', payload);
      return (data?.document_list ?? []).map(mapDocument);
    },

    async createQuoteDraft(input) {
      const quoteType = DOCUMENT_TYPE_CODES.quote;
      if (quoteType === undefined) {
        throw new RivhitError(
          'NOT_CONFIGURED',
          'יצירת הצעת מחיר בריווחית עדיין לא הוגדרה (חסר קוד סוג המסמך "הצעת מחיר").',
          { todo: 'DOCUMENT_TYPE_CODES.quote in src/rivhitClient.ts' },
        );
      }
      // Safety net: never let a misconfigured code turn this into an invoice or receipt.
      const clash = Object.entries(DOCUMENT_TYPE_CODES).find(([k, c]) => k !== 'quote' && c === quoteType);
      if (clash) {
        throw new RivhitError('NOT_CONFIGURED', 'קוד "הצעת מחיר" זהה לקוד של סוג מסמך אחר. הפעולה נחסמה.', {
          clashes_with: clash[0],
        });
      }

      const customer = await getCustomer(input.customer_id);
      const calc = calculateQuote(input.items, input.prices_include_vat);

      // TODO(rivhit): verify the payload against the Document.New help page:
      //  - price_nis vs bruto_price_nis for the unit price
      //  - which field holds a quote's validity date (due_date is a guess)
      //  - Rivhit has no "draft" state. A quote is a non-accounting document and
      //    send_mail:false keeps it from reaching the customer. To validate only,
      //    try `check_only: true` (undocumented, so verify before relying on it).
      const data = await call<RawNewDocument>('Document.New', {
        document_type: quoteType,
        customer_id: customer.customer_id,
        price_include_vat: input.prices_include_vat,
        send_mail: false,
        ...(input.valid_until ? { due_date: toRivhitDate(input.valid_until) } : {}),
        ...(input.notes ? { comments: input.notes } : {}),
        items: input.items.map((i) => ({
          description: i.description,
          quantity: i.quantity,
          price_nis: i.unit_price,
        })),
      });

      return {
        draft_id: String(data.document_number),
        status: 'draft',
        customer: { customer_id: customer.customer_id, name: customer.name },
        ...calc,
        prices_include_vat: input.prices_include_vat,
        vat_rate: VAT_RATE,
        currency: 'ILS',
        valid_until: input.valid_until ?? null,
        notes: input.notes ?? null,
        link: data.document_link || null,
        created_at: new Date().toISOString(),
      };
    },
  };
}
