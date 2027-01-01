import "server-only";
import { query, queryOne } from "./db";
import { buildQuote, type Basket } from "./pricing";
import { gbpShort } from "./money";
import { outwardOf, normalisePostcode } from "./postcode";
import { isMobile, toE164 } from "./phone";
import { bookingUrl } from "./auth";
import {
  COMMISSION_ENFORCEMENT,
  COMMISSION_PAUSE_DAYS,
  COMMISSION_TERMS_SHORT,
  formatCommissionDueBy,
} from "./terms";
import { firstName } from "./names";
import { createPaymentLink, squareEnabled } from "./square";
import { summariseEnquiry } from "./summarise";
import { forwardToRinseHQ, rinseHqEnabled } from "./rinsehq";
import { distanceMiles, outcodeCoords } from "./geo";
import { EXIT_DISCOUNT_HOURS, EXIT_DISCOUNT_PCT } from "./offers";
import type {
  Cleaner,
  Job,
  PriceBundle,
  PriceItem,
  Quote,
  QuoteLine,
  QuoteRecord,
  QuoteRequest,
  QuoteResponse,
  Settings,
  SlotWindow,
  ProfitDay,
  AdSpendDay,
} from "./types";

/**
 * Date and timestamp columns are always selected as text via to_char so the two
 * drivers (Neon over HTTP, PGlite locally) hand back the same shapes.
 */
const JOB_COLUMNS = `
  j.id, j.ref, j.customer_name, j.customer_email, j.customer_phone,
  j.address_line, j.town, j.postcode, j.outward,
  to_char(j.slot_date, 'YYYY-MM-DD')            AS slot_date,
  j.slot_window, j.items, j.notes, j.parking,
  j.subtotal_pence, j.total_pence, j.list_total_pence,
  j.commission_pct, j.commission_pence,
  j.commission_on_net,
  j.status, j.cleaner_id,
  j.cancelled_by, j.late_cancellation, j.rescheduled_count,
  j.completion_assumed, j.customer_confirmed, j.cleaner_dispute_reason,
  j.source, j.discount_pence, j.mine,
  j.held_for_cleaner_id,
  to_char(j.held_until AT TIME ZONE 'Europe/London', 'YYYY-MM-DD HH24:MI') AS held_until,
  (j.held_for_cleaner_id IS NOT NULL AND j.held_until > now()) AS hold_active,
  to_char(j.cleaner_disputed_at, 'YYYY-MM-DD HH24:MI') AS cleaner_disputed_at,
  to_char(j.created_at,   'YYYY-MM-DD HH24:MI') AS created_at,
  to_char(j.accepted_at,  'YYYY-MM-DD HH24:MI') AS accepted_at,
  to_char(j.completed_at, 'YYYY-MM-DD HH24:MI') AS completed_at,
  -- Hours until the slot opens, in UK local time so BST is handled correctly.
  EXTRACT(EPOCH FROM (
    ((j.slot_date + CASE WHEN j.slot_window = 'am' THEN time '08:00' ELSE time '12:00' END)
       AT TIME ZONE 'Europe/London') - now()
  )) / 3600 AS hours_until_slot
`;

/**
 * What a cleaner may see about a job they have NOT accepted.
 *
 * Deliberately excludes the customer's name, phone, email and street address —
 * a job is broadcast to everyone covering the postcode, so before someone
 * commits, those details would be handed to cleaners who never take the work.
 * Enforced in the query rather than the template: hiding a field in JSX leaves
 * it one careless edit from being rendered, whereas never selecting it makes
 * that edit a compile error.
 */
const OFFER_COLUMNS = `
  j.id, j.ref, j.outward, j.town,
  to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date,
  -- Parking is shown before accepting: a cleaner who can't get the van near
  -- the door should decline rather than accept and drop it later. It can name
  -- the house, so this is a deliberate trade of a little address detail for
  -- far fewer late drops.
  j.slot_window, j.items, j.notes, j.parking,
  j.total_pence, j.commission_pct, j.commission_pence, j.status
`;

const CLEANER_COLUMNS = `
  c.id, c.name, c.business_name, c.email, c.phone, c.status,
  c.insurance_provider,
  to_char(c.insurance_expiry, 'YYYY-MM-DD') AS insurance_expiry,
  c.years_experience, c.equipment, c.dbs_checked, c.admin_notes,
  c.vat_registered, c.vat_number,
  c.notify_sms, c.notify_email,
  c.first_refusal_hours,
  to_char(c.paused_at, 'YYYY-MM-DD HH24:MI') AS paused_at,
  to_char(c.created_at,  'YYYY-MM-DD HH24:MI') AS created_at,
  to_char(c.reviewed_at, 'YYYY-MM-DD HH24:MI') AS reviewed_at
`;

// ---------------------------------------------------------------- settings --

export async function getSettings(): Promise<Settings> {
  const row = await queryOne<Settings>(
    `SELECT commission_pct, minimum_charge_pence, min_notice_days, booking_email,
            cancellation_notice_hours, protection_pct, protection_enabled,
            payee_name, payee_account, payee_sort_code, payee_address,
            payment_terms_days, legal_footer,
            admin_mobile, admin_sms_enabled,
            auto_offer_enabled, auto_offer_pct, auto_offer_min_pence,
            quote_mode, quote_commission_pct
       FROM settings WHERE id = 1`
  );
  if (!row) throw new Error("Marketplace settings row is missing.");
  return row;
}

/**
 * Raise (or with a negative pct, lower) every list price in one move: items
 * and bundle deals, rounded to the nearest pound. Bundle labels that quote
 * their own price ("Any 3 areas for £99") are rewritten to match. The
 * minimum charge is deliberately left alone — it's a floor, not a price,
 * and it's edited by hand in Platform settings. Existing quotes and booked
 * jobs keep their prices — they're snapshots of what the customer was shown.
 */
export async function raiseAllPrices(
  pct: number
): Promise<{ items: number; bundles: number; minimumPence: number }> {
  const factor = 1 + pct / 100;

  const items = await query<{ code: string }>(
    `UPDATE price_items
        SET unit_price_pence =
              GREATEST(100, (ROUND(unit_price_pence * $1::numeric / 100.0) * 100)::int)
      RETURNING code`,
    [factor]
  );

  // Labels carry the old price in prose, so each bundle is updated
  // individually with a text swap alongside the number change.
  const bundles = await query<{ id: number; price_pence: number; label: string }>(
    `SELECT id, price_pence, label FROM price_bundles`
  );
  for (const bundle of bundles) {
    const oldPounds = Math.round(bundle.price_pence / 100);
    const newPence = Math.max(100, Math.round((bundle.price_pence * factor) / 100) * 100);
    const newPounds = Math.round(newPence / 100);
    const label = bundle.label.replace(`£${oldPounds}`, `£${newPounds}`);
    await query(
      `UPDATE price_bundles SET price_pence = $2, label = $3 WHERE id = $1`,
      [bundle.id, newPence, label]
    );
  }

  const row = await queryOne<{ minimum_charge_pence: number }>(
    `SELECT minimum_charge_pence FROM settings WHERE id = 1`
  );

  return {
    items: items.length,
    bundles: bundles.length,
    minimumPence: row?.minimum_charge_pence ?? 0,
  };
}

export async function updateSettings(input: {
  commissionPct: number;
  minimumChargePence: number;
  minNoticeDays: number;
  bookingEmail: string;
  cancellationNoticeHours: number;
  protectionPct: number;
  protectionEnabled: boolean;
  payeeName: string;
  payeeAccount: string;
  payeeSortCode: string;
  payeeAddress: string;
  paymentTermsDays: number;
  legalFooter: string;
  adminMobile: string;
  adminSmsEnabled: boolean;
  autoOfferEnabled: boolean;
  autoOfferPct: number;
  autoOfferMinPence: number;
  quoteMode: boolean;
  quoteCommissionPct: number;
}): Promise<void> {
  await query(
    `UPDATE settings
        SET commission_pct = $1, minimum_charge_pence = $2,
            min_notice_days = $3, booking_email = $4,
            cancellation_notice_hours = $5,
            protection_pct = $6, protection_enabled = $7,
            payee_name = $8, payee_account = $9, payee_sort_code = $10,
            payee_address = $11, payment_terms_days = $12,
            legal_footer = $13,
            admin_mobile = $14, admin_sms_enabled = $15,
            auto_offer_enabled = $16, auto_offer_pct = $17,
            auto_offer_min_pence = $18,
            quote_mode = $19, quote_commission_pct = $20,
            updated_at = now()
      WHERE id = 1`,
    [
      input.commissionPct,
      input.minimumChargePence,
      input.minNoticeDays,
      input.bookingEmail,
      input.cancellationNoticeHours,
      input.protectionPct,
      input.protectionEnabled,
      input.payeeName,
      input.payeeAccount,
      input.payeeSortCode,
      input.payeeAddress,
      input.paymentTermsDays,
      input.legalFooter,
      input.adminMobile,
      input.adminSmsEnabled,
      input.autoOfferEnabled,
      input.autoOfferPct,
      input.autoOfferMinPence,
      input.quoteMode,
      input.quoteCommissionPct,
    ]
  );
}

// ------------------------------------------------------------- price list --

export async function getPriceItems(activeOnly = false): Promise<PriceItem[]> {
  return query<PriceItem>(
    `SELECT * FROM price_items ${activeOnly ? "WHERE active" : ""} ORDER BY sort, label`
  );
}

export async function getBundles(activeOnly = false): Promise<PriceBundle[]> {
  return query<PriceBundle>(
    `SELECT * FROM price_bundles ${activeOnly ? "WHERE active" : ""} ORDER BY item_code, qty`
  );
}

export async function upsertPriceItem(input: {
  code: string;
  label: string;
  hint: string;
  kind: string;
  unitPricePence: number;
  maxQty: number;
  sort: number;
  active: boolean;
}): Promise<void> {
  await query(
    `INSERT INTO price_items (code, label, hint, kind, unit_price_pence, max_qty, sort, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (code) DO UPDATE SET
       label = EXCLUDED.label, hint = EXCLUDED.hint, kind = EXCLUDED.kind,
       unit_price_pence = EXCLUDED.unit_price_pence, max_qty = EXCLUDED.max_qty,
       sort = EXCLUDED.sort, active = EXCLUDED.active`,
    [
      input.code,
      input.label,
      input.hint,
      input.kind,
      input.unitPricePence,
      input.maxQty,
      input.sort,
      input.active,
    ]
  );
}

export async function deletePriceItem(code: string): Promise<void> {
  await query(`DELETE FROM price_items WHERE code = $1`, [code]);
}

export async function upsertBundle(input: {
  itemCode: string;
  qty: number;
  pricePence: number;
  label: string;
}): Promise<void> {
  await query(
    `INSERT INTO price_bundles (item_code, qty, price_pence, label)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (item_code, qty) DO UPDATE SET
       price_pence = EXCLUDED.price_pence, label = EXCLUDED.label, active = true`,
    [input.itemCode, input.qty, input.pricePence, input.label]
  );
}

export async function deleteBundle(id: number): Promise<void> {
  await query(`DELETE FROM price_bundles WHERE id = $1`, [id]);
}

// ----------------------------------------------------------------- quoting --

/** The instant fixed price for a basket, always computed from live admin prices. */
export async function quoteBasket(
  basket: Basket,
  protection = false
): Promise<Quote> {
  const [settings, items, bundles] = await Promise.all([
    getSettings(),
    getPriceItems(true),
    getBundles(true),
  ]);
  return buildQuote(basket, items, bundles, {
    minimumChargePence: settings.minimum_charge_pence,
    commissionPct: Number(settings.commission_pct),
    protectionPct: Number(settings.protection_pct),
    protection: protection && settings.protection_enabled,
  });
}

// ---------------------------------------------------------------- cleaners --

export async function findCleanerByEmail(email: string): Promise<
  (Cleaner & { password_hash: string }) | null
> {
  return queryOne<Cleaner & { password_hash: string }>(
    `SELECT ${CLEANER_COLUMNS}, c.password_hash
       FROM cleaners c WHERE lower(c.email) = lower($1)`,
    [email]
  );
}

export async function getCleaner(id: number): Promise<Cleaner | null> {
  return queryOne<Cleaner>(
    `SELECT ${CLEANER_COLUMNS} FROM cleaners c WHERE c.id = $1`,
    [id]
  );
}

export async function createCleaner(input: {
  name: string;
  businessName: string;
  email: string;
  phone: string;
  passwordHash: string;
  insuranceProvider: string;
  insuranceExpiry: string | null;
  yearsExperience: number;
  equipment: string;
}): Promise<number> {
  const row = await queryOne<{ id: number }>(
    `INSERT INTO cleaners
       (name, business_name, email, phone, password_hash,
        insurance_provider, insurance_expiry, years_experience, equipment)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING id`,
    [
      input.name,
      input.businessName,
      input.email,
      input.phone,
      input.passwordHash,
      input.insuranceProvider,
      input.insuranceExpiry,
      input.yearsExperience,
      input.equipment,
    ]
  );
  return row!.id;
}

export async function listCleaners(status?: string): Promise<
  (Cleaner & { areas: number; jobs_done: number })[]
> {
  return query(
    `SELECT ${CLEANER_COLUMNS},
            (SELECT count(*)::int FROM cleaner_areas a WHERE a.cleaner_id = c.id) AS areas,
            (SELECT count(*)::int FROM jobs j
               WHERE j.cleaner_id = c.id AND j.status = 'completed')             AS jobs_done
       FROM cleaners c
      ${status ? "WHERE c.status = $1" : ""}
      ORDER BY
        CASE c.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
        c.created_at DESC`,
    status ? [status] : []
  );
}

export async function setCleanerStatus(
  id: number,
  status: string,
  adminNotes?: string
): Promise<void> {
  await query(
    `UPDATE cleaners
        SET status = $2,
            admin_notes = COALESCE($3, admin_notes),
            reviewed_at = now()
      WHERE id = $1`,
    [id, status, adminNotes ?? null]
  );
}

// ------------------------------------------------- coverage & availability --

export async function getCleanerAreas(cleanerId: number): Promise<string[]> {
  const rows = await query<{ outward: string }>(
    `SELECT outward FROM cleaner_areas WHERE cleaner_id = $1 ORDER BY outward`,
    [cleanerId]
  );
  return rows.map((r) => r.outward);
}

/** Every cleaner's coverage in one round trip, for filtering a whole list. */
export async function getAllCleanerAreas(): Promise<Map<number, string[]>> {
  const rows = await query<{ cleaner_id: number; outward: string }>(
    `SELECT cleaner_id, outward FROM cleaner_areas ORDER BY outward`
  );
  const byCleaner = new Map<number, string[]>();
  for (const row of rows) {
    const areas = byCleaner.get(row.cleaner_id);
    if (areas) areas.push(row.outward);
    else byCleaner.set(row.cleaner_id, [row.outward]);
  }
  return byCleaner;
}

/**
 * Replace a cleaner's coverage in two round trips rather than one per postcode.
 *
 * The previous version deleted then inserted row by row: 136 sequential HTTP
 * queries for a realistic patch, which is instant against the embedded local
 * database and slow enough on Neon to hit the serverless timeout. Insert first,
 * then prune, so a failure mid-way can never leave a cleaner covering nothing.
 */
export async function setCleanerAreas(
  cleanerId: number,
  outwards: string[]
): Promise<void> {
  if (outwards.length > 0) {
    await query(
      `INSERT INTO cleaner_areas (cleaner_id, outward)
       SELECT $1, unnest($2::text[])
       ON CONFLICT DO NOTHING`,
      [cleanerId, outwards]
    );
  }
  await query(
    `DELETE FROM cleaner_areas
      WHERE cleaner_id = $1 AND NOT (outward = ANY($2::text[]))`,
    [cleanerId, outwards]
  );
}

export type Availability = { weekday: number; am: boolean; pm: boolean };

export async function getAvailability(
  cleanerId: number
): Promise<Availability[]> {
  return query<Availability>(
    `SELECT weekday, am, pm FROM cleaner_availability
      WHERE cleaner_id = $1 ORDER BY weekday`,
    [cleanerId]
  );
}

export async function setAvailability(
  cleanerId: number,
  rows: Availability[]
): Promise<void> {
  const working = rows.filter((row) => row.am || row.pm);

  // Same batching as coverage — one query per operation, not one per weekday.
  if (working.length > 0) {
    await query(
      `INSERT INTO cleaner_availability (cleaner_id, weekday, am, pm)
       SELECT $1, w.weekday, w.am, w.pm
         FROM unnest($2::int[], $3::boolean[], $4::boolean[])
              AS w(weekday, am, pm)
       ON CONFLICT (cleaner_id, weekday) DO UPDATE
         SET am = EXCLUDED.am, pm = EXCLUDED.pm`,
      [
        cleanerId,
        working.map((row) => row.weekday),
        working.map((row) => row.am),
        working.map((row) => row.pm),
      ]
    );
  }
  await query(
    `DELETE FROM cleaner_availability
      WHERE cleaner_id = $1 AND NOT (weekday = ANY($2::int[]))`,
    [cleanerId, working.map((row) => row.weekday)]
  );
}

export type Blackout = { day: string; am: boolean; pm: boolean };

export async function getBlackouts(cleanerId: number): Promise<Blackout[]> {
  return query<Blackout>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, am, pm
       FROM cleaner_blackouts
      WHERE cleaner_id = $1 AND day >= CURRENT_DATE
      ORDER BY day`,
    [cleanerId]
  );
}

/** Block a half-day, a whole day, or a run of days in one go. */
export async function addBlackout(
  cleanerId: number,
  from: string,
  to: string,
  am: boolean,
  pm: boolean
): Promise<number> {
  if (!am && !pm) return 0;

  const rows = await query<{ day: string }>(
    `INSERT INTO cleaner_blackouts (cleaner_id, day, am, pm)
     SELECT $1, d::date, $4, $5
       FROM generate_series($2::date, $3::date, interval '1 day') AS d
     ON CONFLICT (cleaner_id, day) DO UPDATE
       SET am = cleaner_blackouts.am OR EXCLUDED.am,
           pm = cleaner_blackouts.pm OR EXCLUDED.pm
     RETURNING to_char(day, 'YYYY-MM-DD') AS day`,
    [cleanerId, from, to, am, pm]
  );
  return rows.length;
}

export async function removeBlackout(
  cleanerId: number,
  day: string
): Promise<void> {
  await query(
    `DELETE FROM cleaner_blackouts WHERE cleaner_id = $1 AND day = $2::date`,
    [cleanerId, day]
  );
}

// -------------------------------------------------------------- allocation --

/**
 * Approved cleaners who cover the postcode, work that weekday/half-day, have no
 * blackout on the date and aren't already booked into that same slot.
 */
export async function findMatchingCleaners(
  outward: string,
  slotDate: string,
  slotWindow: SlotWindow
): Promise<Cleaner[]> {
  return query<Cleaner>(
    `SELECT ${CLEANER_COLUMNS}
       FROM cleaners c
       JOIN cleaner_areas a
         ON a.cleaner_id = c.id AND a.outward = $1
       JOIN cleaner_availability av
         ON av.cleaner_id = c.id
        AND av.weekday = EXTRACT(DOW FROM $2::date)
        AND ((av.am AND $3 = 'am') OR (av.pm AND $3 = 'pm'))
      WHERE c.status = 'approved'
        AND c.paused_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM cleaner_blackouts b
           WHERE b.cleaner_id = c.id AND b.day = $2::date
             AND ((b.am AND $3 = 'am') OR (b.pm AND $3 = 'pm'))
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs j
           WHERE j.cleaner_id = c.id
             AND j.slot_date = $2::date
             AND j.slot_window = $3
             AND j.status IN ('accepted','completed')
        )
      ORDER BY c.id`,
    [outward, slotDate, slotWindow]
  );
}

/** Is anyone at all covering this postcode? Used before taking a booking. */
export async function hasCoverage(outward: string): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM cleaner_areas a JOIN cleaners c ON c.id = a.cleaner_id
      WHERE a.outward = $1 AND c.status = 'approved'`,
    [outward]
  );
  return (row?.n ?? 0) > 0;
}

/**
 * The areas Fresh For Less works itself.
 *
 * Everywhere else this is a marketplace and a request goes out to whoever
 * covers that outward. In these areas it does not: we advertised the job, we
 * do the job, and it is never shown to the network.
 */
export async function getOwnAreas(): Promise<string[]> {
  const rows = await query<{ outward: string }>(
    `SELECT outward FROM own_areas ORDER BY outward`
  );
  return rows.map((r) => r.outward);
}

export async function isOwnArea(outward: string): Promise<boolean> {
  if (!outward) return false;
  const row = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM own_areas WHERE outward = $1`,
    [outward.toUpperCase()]
  );
  return (row?.n ?? 0) > 0;
}

/**
 * Replaces the whole list in one go, so the page that edits it can be a plain
 * textarea. Requests already taken keep the side they were given to: `mine` is
 * recorded on each one when it arrives, never recomputed from this list.
 */
export async function setOwnAreas(outwards: string[]): Promise<string[]> {
  const cleaned = Array.from(
    new Set(
      outwards
        .map((o) => String(o || "").toUpperCase().replace(/[^A-Z0-9]/g, ""))
        .filter((o) => /^[A-Z]{1,2}\d[A-Z\d]?$/.test(o))
    )
  ).sort();

  await query(`DELETE FROM own_areas WHERE NOT (outward = ANY($1::text[]))`, [cleaned]);
  if (cleaned.length > 0) {
    await query(
      `INSERT INTO own_areas (outward)
       SELECT unnest($1::text[]) ON CONFLICT (outward) DO NOTHING`,
      [cleaned]
    );
  }
  return cleaned;
}

const REF_ALPHABET = "ACDEFGHJKLMNPQRTUVWXY3479";

function makeRef(prefix: string): string {
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)];
  }
  return `${prefix}-${out}`;
}

export type BookingInput = {
  basket: Basket;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  addressLine: string;
  town: string;
  postcode: string;
  slotDate: string;
  slotWindow: SlotWindow;
  notes: string;
  parking: string;
  protection?: boolean;
  /**
   * Whether the customer ticked to accept the terms. Optional on the type
   * because an office booking taken over the phone is not a distance contract
   * concluded on the website, and the tick would be a fiction there.
   */
  termsAccepted?: boolean;
  /** Referring site, e.g. the Fresh For Less Cleaning Services front door. */
  source?: string;
  /** A leaving-the-page discount code the customer is redeeming. */
  discountCode?: string;
  /**
   * Skip the broadcast — the job is going straight to this cleaner. Used when
   * it was agreed on the phone: offering it to everyone covering the postcode
   * texts cleaners about work that is already spoken for.
   */
  skipBroadcast?: boolean;
  /**
   * A price agreed on the phone, overriding the list price. Applied before the
   * job is written, so the offer to cleaners and the customer's confirmation
   * both quote the figure that was actually agreed.
   */
  agreedPence?: number | null;
  /**
   * A commission rate for this job only — quote-request jobs carry their own
   * rate so the instant-price rate can move without touching them. The job
   * stores whatever rate it was created with, as always.
   */
  commissionPctOverride?: number | null;
};

export type BookingResult = {
  job: Job;
  quote: Quote;
  offered: number;
};

/**
 * Create the job at the quoted fixed price and broadcast it to every matching
 * cleaner. The price is recomputed here from the live price list — the browser's
 * figure is only ever a display value.
 */
export async function createBooking(
  input: BookingInput
): Promise<BookingResult> {
  const postcode = normalisePostcode(input.postcode);
  if (!postcode) throw new Error("That postcode doesn't look right.");
  const outward = outwardOf(postcode)!;

  const quote = await quoteBasket(input.basket, input.protection ?? false);
  if (quote.total_pence <= 0) {
    throw new Error("Choose at least one item to clean.");
  }

  // A price agreed on the phone replaces the list price outright, before
  // anything is written or sent. Commission is recalculated on it, so the
  // cleaner is billed on what they will actually collect. The list price is
  // kept for the office; nobody else ever sees it.
  const agreed =
    input.agreedPence && input.agreedPence > 0 && input.agreedPence !== quote.total_pence
      ? input.agreedPence
      : null;
  const totalPence = agreed ?? quote.total_pence;
  const listPence = agreed ? quote.total_pence : 0;
  const commissionPct =
    input.commissionPctOverride != null && Number.isFinite(input.commissionPctOverride)
      ? Math.round(input.commissionPctOverride * 100) / 100
      : Number(quote.commission_pct);
  const commissionPence =
    agreed || input.commissionPctOverride != null
      ? Math.round((totalPence * commissionPct) / 100)
      : quote.commission_pence;

  // No cleaner covers this postcode yet. Take the booking anyway — a job with
  // a date, an address and a price is far better than a name on a list, both
  // for the customer and as something to recruit against — but hold it as
  // provisional rather than confirming a slot nobody can work.
  // Ours to do. We advertise these districts ourselves, so the job is never
  // put out to the network — and "nobody covers this" is never true of them,
  // whether or not we hold a cleaner record for the area.
  const mine = await isOwnArea(outward);
  const covered = mine || (await hasCoverage(outward));
  const skipBroadcast = Boolean(input.skipBroadcast) || mine;
  const initialStatus = covered ? "offered" : "provisional";

  let job: Job | null = null;
  for (let attempt = 0; attempt < 5 && !job; attempt++) {
    try {
      job = await queryOne<Job>(
        `INSERT INTO jobs
           (ref, customer_name, customer_email, customer_phone, address_line, town,
            postcode, outward, slot_date, slot_window, items, notes, parking,
            subtotal_pence, total_pence, list_total_pence,
            commission_pct, commission_pence, status, terms_accepted_at, source, mine)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,
                 CASE WHEN $20 THEN now() ELSE NULL END, $21, $22)
         RETURNING id, ref`,
        [
          makeRef("FFL"),
          input.customerName,
          input.customerEmail,
          input.customerPhone,
          input.addressLine,
          input.town,
          postcode,
          outward,
          input.slotDate,
          input.slotWindow,
          JSON.stringify(quote.lines),
          input.notes,
          input.parking,
          quote.subtotal_pence,
          totalPence,
          listPence,
          commissionPct,
          commissionPence,
          initialStatus,
          input.termsAccepted ?? false,
          input.source ?? "",
          mine,
        ]
      );
    } catch (error) {
      const message = String((error as Error)?.message ?? "");
      if (!message.includes("jobs_ref_key") && !message.includes("duplicate")) {
        throw error;
      }
    }
  }
  if (!job) throw new Error("Could not create the booking. Please try again.");

  // Automatic first refusal: if one company is preferred for this district
  // and is actually free that slot, the job is held for them alone instead
  // of being broadcast — everyone else hears about it only if the hold
  // lapses. Unavailable or paused, and it broadcasts as normal.
  let offered = 0;
  let heldFirstRefusal: { name: string; until: string } | null = null;
  if (covered && !skipBroadcast) {
    const preferred = await getPreferredCleanerFor(outward);
    const free =
      preferred &&
      (
        await findMatchingCleaners(outward, input.slotDate, input.slotWindow)
      ).some((c) => c.id === preferred.id);
    if (preferred && free) {
      const hold = await holdJobForCleaner(
        job.id,
        preferred.id,
        preferred.first_refusal_hours
      );
      if (hold.ok) {
        offered = 1;
        heldFirstRefusal = { name: preferred.name, until: hold.until! };
      }
    }
    if (!heldFirstRefusal) {
      offered = await broadcastJob(job.id, outward, input.slotDate, input.slotWindow);
    }
  }
  // Before any notification goes out: every message below quotes a price, and
  // they all have to quote the discounted one.
  if (input.discountCode) {
    await redeemDiscountCode(input.discountCode, job.id);
  }

  const saved = (await getJob(job.id))!;

  if (!covered) {
    const settings = await getSettings();
    await notify({
      recipient: settings.booking_email,
      subject: `Provisional booking in ${outward} — ${gbpShort(saved.total_pence)} on ${saved.slot_date}`,
      body:
        `${saved.customer_name} has booked provisionally in ${saved.postcode}, ` +
        `where nobody covers.\n\n` +
        `Wanted: ${saved.slot_date} (${saved.slot_window.toUpperCase()})\n` +
        `Value: ${gbpShort(saved.total_pence)}\n` +
        `Phone: ${saved.customer_phone}\n\n` +
        `They were promised confirmation within 24 hours. Find a cleaner for ` +
        `${outward} or call them back — ${siteUrl()}/admin/jobs?status=provisional`,
      jobId: saved.id,
    });
  }

  await notifyAdmin({
    subject: `New booking ${saved.ref} — ${saved.postcode}`,
    smsBody: covered
      ? `NEW BOOKING ${saved.ref}: ${saved.postcode}, ${saved.slot_date} ` +
        `${saved.slot_window.toUpperCase()}, ${gbpShort(saved.total_pence)}. ` +
        `${mine
          ? "ONE OF OURS — not offered to the network. It's yours to book in."
          : input.skipBroadcast
            ? "Going straight to the cleaner you picked."
            : heldFirstRefusal
              ? `First refusal: held for ${heldFirstRefusal.name} until ${heldFirstRefusal.until}.`
              : `Offered to ${offered} cleaner${offered === 1 ? "" : "s"}.`}`
      : `NEW REQUEST ${saved.ref}: ${saved.postcode}, ${saved.slot_date} ` +
        `${saved.slot_window.toUpperCase()}, ${gbpShort(saved.total_pence)}. ` +
        `NO COVER — promised confirmation within 24h.`,
    jobId: saved.id,
  });

  const manageLink = bookingUrl(saved.ref, siteUrl());
  await notifyCustomer(saved, {
    subject: covered
      ? `Booking received — ${saved.ref}`
      : `Booking requested — ${saved.ref}`,
    body:
      `Thanks ${saved.customer_name}, we've reserved this slot for you.\n\n` +
      `Reference: ${saved.ref}\n` +
      `Date: ${saved.slot_date} (${saved.slot_window === "am" ? "Morning 8am-12pm" : "Afternoon 12pm-5pm"})\n` +
      `Address: ${saved.address_line}, ${saved.postcode}\n` +
      `Fixed price: ${gbpShort(saved.total_pence)}, payable to your cleaner on the day.\n\n` +
      (covered
        ? mine
          ? `We cover ${outward} ourselves, so this one's with us. We'll be in ` +
            `touch to confirm the details.\n\n`
          : input.skipBroadcast
            ? `We'll confirm your cleaner's details in a moment.\n\n`
            : `We're matching you with a vetted cleaner now and will confirm their ` +
              `details as soon as the job is claimed.\n\n`
        : `We don't have a cleaner in ${outward} yet, so this is a request ` +
          `rather than a confirmed booking. We'll confirm within 24 hours, or ` +
          `call you to sort something out. You owe nothing either way.\n\n`) +
      `Need to change or cancel? Use this link any time:\n${manageLink}`,
    smsBody: covered
      ? `Booking ${saved.ref} confirmed for ${saved.slot_date} ` +
        `${saved.slot_window.toUpperCase()}, ${gbpShort(saved.total_pence)}. ` +
        `Change or cancel: ${manageLink}`
      : `Request ${saved.ref} received for ${saved.slot_date} ` +
        `${saved.slot_window.toUpperCase()}, ${gbpShort(saved.total_pence)}. ` +
        `We'll confirm within 24h — nothing to pay. ${manageLink}`,
    jobId: saved.id,
  });

  return { job: saved, quote, offered };
}

export type ReminderJob = Job & { cleaner_name: string | null };

/**
 * Confirmed jobs happening tomorrow, claimed as they're read.
 *
 * Only jobs with a cleaner on them: an unfilled job tomorrow is the office's
 * problem to sort, not something to reassure the customer about. The stamp
 * goes on in the same statement, so a cron retry can't text twice.
 */
export async function claimJobsForReminder(
  daysAhead = 1
): Promise<ReminderJob[]> {
  return query<ReminderJob>(
    `UPDATE jobs j
        SET reminded_at = now()
      WHERE j.id IN (
        SELECT id FROM jobs
         WHERE status = 'accepted'
           AND cleaner_id IS NOT NULL
           AND reminded_at IS NULL
           AND slot_date = CURRENT_DATE + $1::int
      )
      RETURNING ${JOB_COLUMNS.replace(/\n\s+/g, " ").trim()},
                (SELECT c.name FROM cleaners c WHERE c.id = j.cleaner_id) AS cleaner_name`,
    [daysAhead]
  );
}

/**
 * Confirmed jobs a week away that were booked well in advance.
 *
 * A booking made a month out has a long silence in the middle, and that's where
 * plans change without anyone telling us. The 10-day condition means someone
 * who booked nine days ahead doesn't get a text about a job they arranged last
 * week — they get the day-before one and nothing else.
 */
export async function claimJobsForWeekReminder(
  daysAhead = 7,
  bookedAtLeastDaysBefore = 10
): Promise<ReminderJob[]> {
  return query<ReminderJob>(
    `UPDATE jobs j
        SET reminded_week_at = now()
      WHERE j.id IN (
        SELECT id FROM jobs
         WHERE status = 'accepted'
           AND cleaner_id IS NOT NULL
           AND reminded_week_at IS NULL
           AND slot_date = CURRENT_DATE + $1::int
           AND created_at::date <= slot_date - $2::int
      )
      RETURNING ${JOB_COLUMNS.replace(/\n\s+/g, " ").trim()},
                (SELECT c.name FROM cleaners c WHERE c.id = j.cleaner_id) AS cleaner_name`,
    [daysAhead, bookedAtLeastDaysBefore]
  );
}

/** The week-ahead nudge: still coming, still yours, easy to move if not. */
export async function sendWeekReminder(job: ReminderJob): Promise<void> {
  const when =
    job.slot_window === "am" ? "morning, 8am-12pm" : "afternoon, 12pm-5pm";
  const link = bookingUrl(job.ref, siteUrl());
  const who = job.cleaner_name ? firstName(job.cleaner_name) : null;

  await notifyCustomer(job, {
    jobId: job.id,
    subject: `A week to go — your carpet clean on ${job.slot_date}`,
    body:
      `Hello ${firstName(job.customer_name)}, just so it's not a surprise: ` +
      `your carpet clean is a week today.\n\n` +
      `When: ${job.slot_date}, ${when}\n` +
      `Where: ${job.address_line}, ${job.postcode}\n` +
      `${who ? `Cleaner: ${who}, who is keeping that slot free for you\n` : ""}` +
      `To pay on the day: ${gbpShort(job.total_pence)}\n\n` +
      `If that date no longer works, moving it now costs nothing and frees ` +
      `the slot for someone else:\n${link}`,
    smsBody:
      `Fresh For Less: your carpet clean is a week today (${job.slot_date}), ` +
      `${when}${who ? `, with ${who}` : ""}. ` +
      `If that no longer works, move it free: ${link}`,
  });
}

/**
 * Accepted jobs whose day has been and gone with no "mark complete" click.
 * Claimed with a stamp so a cron retry can't nag the same cleaner twice.
 * Runs on yesterday's date, not the slot window, so an AM job gets its nudge
 * the following morning rather than mid-afternoon while they may still be
 * collecting payment.
 */
export async function claimJobsForCompletionNudge(): Promise<ReminderJob[]> {
  return query<ReminderJob>(
    `UPDATE jobs j
        SET completion_nudged_at = now()
      WHERE j.id IN (
        SELECT id FROM jobs
         WHERE status = 'accepted'
           AND cleaner_id IS NOT NULL
           AND completion_nudged_at IS NULL
           AND slot_date < (now() AT TIME ZONE 'Europe/London')::date
      )
      RETURNING ${JOB_COLUMNS.replace(/\n\s+/g, " ").trim()},
                (SELECT c.name FROM cleaners c WHERE c.id = j.cleaner_id) AS cleaner_name`
  );
}

/** Ask the cleaner to mark yesterday's finished job complete. */
export async function sendCompletionNudge(job: ReminderJob): Promise<void> {
  if (!job.cleaner_id) return;
  const cleaner = await getCleaner(job.cleaner_id);
  if (!cleaner) return;

  await notifyCleaner(cleaner, {
    jobId: job.id,
    subject: `All done at ${job.postcode}? Mark ${job.ref} complete`,
    body:
      `${firstName(cleaner.name)}, ${job.ref} at ${job.postcode} was booked ` +
      `for ${job.slot_date} and is still showing as not done.\n\n` +
      `If it's finished and paid, mark it complete on your dashboard — that's ` +
      `what puts it on your invoice correctly.\n\n` +
      `If it didn't happen, reply to this message and the office will sort it.\n\n` +
      `${siteUrl()}/pro/dashboard`,
    smsBody:
      `Fresh For Less: all done at ${job.outward} (${job.ref}, ${job.slot_date})? ` +
      `Mark it complete: ${siteUrl()}/pro/dashboard — ` +
      `if it didn't happen, reply here.`,
  });
}

/**
 * Today's jobs whose customer hasn't been asked whether the cleaner turned up.
 *
 * Both 'accepted' and 'completed' are included: a cleaner who marked the job
 * done is the person being asked about, so their word isn't the end of it.
 * The stamp goes on in the same statement that selects the rows, so a re-fired
 * cron cannot text the same household twice.
 */
export async function claimJobsForCustomerConfirm(): Promise<ReminderJob[]> {
  return query<ReminderJob>(
    `UPDATE jobs j
        SET confirm_asked_at = now()
      WHERE j.id IN (
        SELECT id FROM jobs
         WHERE status IN ('accepted', 'completed')
           AND cleaner_id IS NOT NULL
           AND confirm_asked_at IS NULL
           AND slot_date = (now() AT TIME ZONE 'Europe/London')::date
      )
      RETURNING ${JOB_COLUMNS.replace(/\n\s+/g, " ").trim()},
                (SELECT c.name FROM cleaners c WHERE c.id = j.cleaner_id) AS cleaner_name`
  );
}

/**
 * Ask the customer, by text only, whether the cleaner came.
 *
 * Text only on purpose: the answer is a one-letter reply to this message, and
 * an email saying "reply Y" has nowhere to reply to. A landline-only customer
 * simply isn't asked, which is the position before this existed.
 */
export async function sendCustomerConfirmation(job: ReminderJob): Promise<void> {
  const mobile = toE164(job.customer_phone);
  if (!mobile || !isMobile(job.customer_phone)) return;

  const who = job.cleaner_name ? firstName(job.cleaner_name) : "your cleaner";
  await notify({
    channel: "sms",
    recipient: mobile,
    subject: `Did the cleaner turn up? (${job.ref})`,
    body:
      `Fresh For Less: did ${who} carry out your clean today? ` +
      `Please reply Y if all went ahead, or N if nobody came. ` +
      `It takes a second and it is how we keep our cleaners honest.`,
    jobId: job.id,
  });
}

/** Y or N from a customer's handset, or null when it is anything else. */
export function parseConfirmationReply(body: string): "yes" | "no" | null {
  const word = body.trim().toUpperCase().replace(/[^A-Z]/g, "");
  if (word === "Y" || word === "YES") return "yes";
  if (word === "N" || word === "NO") return "no";
  return null;
}

export type ConfirmationResult = {
  matched: boolean;
  /** The reply arrived but an answer was already on file; the first one stands. */
  alreadyAnswered: boolean;
  jobId?: number;
  ref?: string;
  cleanerName?: string | null;
  slotDate?: string;
  /** Invoice the job was taken off, when an N landed after billing. */
  invoiceRef?: string;
  /** True when an assumed completion was put back to accepted. */
  reopened?: boolean;
};

/**
 * Record a Y or N against the most recent job this number was asked about.
 *
 * An N is treated as "don't bill this yet" rather than "argue about it later":
 * the job comes out of assumed completion and off any unpaid invoice, and
 * admin is told loudly. A wrongly-sent N costs a phone call to put right,
 * where a wrongly-sent bill costs the cleaner's trust.
 */
export async function recordCustomerConfirmation(input: {
  from: string;
  answer: "yes" | "no";
}): Promise<ConfirmationResult> {
  const digits = (toE164(input.from) ?? input.from)
    .replace(/[^0-9]/g, "")
    .slice(-9);
  if (!digits) return { matched: false, alreadyAnswered: false };

  const job = await queryOne<{
    id: number;
    ref: string;
    status: string;
    slot_date: string;
    completion_assumed: boolean;
    customer_confirmed: string;
    cleaner_name: string | null;
  }>(
    `SELECT j.id, j.ref, j.status,
            to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date,
            j.completion_assumed, j.customer_confirmed,
            (SELECT c.name FROM cleaners c WHERE c.id = j.cleaner_id) AS cleaner_name
       FROM jobs j
      WHERE regexp_replace(j.customer_phone, '[^0-9]', '', 'g') LIKE $1
        AND j.confirm_asked_at IS NOT NULL
      ORDER BY j.confirm_asked_at DESC
      LIMIT 1`,
    [`%${digits}`]
  );
  if (!job) return { matched: false, alreadyAnswered: false };

  // Conditional on the answer still being blank, so a second text — or a
  // Twilio redelivery that got past the message-level check — can't flip it.
  const saved = await query<{ id: number }>(
    `UPDATE jobs
        SET customer_confirmed = $2, customer_confirmed_at = now()
      WHERE id = $1 AND customer_confirmed = ''
      RETURNING id`,
    [job.id, input.answer]
  );
  if (saved.length === 0) {
    return {
      matched: true,
      alreadyAnswered: true,
      jobId: job.id,
      ref: job.ref,
      cleanerName: job.cleaner_name,
      slotDate: job.slot_date,
    };
  }

  if (input.answer === "yes") {
    return {
      matched: true,
      alreadyAnswered: false,
      jobId: job.id,
      ref: job.ref,
      cleanerName: job.cleaner_name,
      slotDate: job.slot_date,
    };
  }

  // Only an assumed completion is reopened. If the cleaner marked it done
  // themselves the two accounts genuinely disagree, and that is a call for the
  // office to make, not for this function to settle by rewriting the status.
  const reopened = await query<{ id: number }>(
    `UPDATE jobs
        SET status = 'accepted', completed_at = NULL, completion_assumed = false
      WHERE id = $1 AND status = 'completed' AND completion_assumed = true
      RETURNING id`,
    [job.id]
  );

  const dropped = await dropJobFromInvoices(job.id);

  return {
    matched: true,
    alreadyAnswered: false,
    jobId: job.id,
    ref: job.ref,
    cleanerName: job.cleaner_name,
    slotDate: job.slot_date,
    invoiceRef: dropped.invoiceRef,
    reopened: reopened.length > 0,
  };
}

export type AutoCompleted = {
  id: number;
  ref: string;
  postcode: string;
  slot_date: string;
  commission_pence: number;
  cleaner_name: string | null;
};

/**
 * Complete today's accepted jobs that nobody has said anything against.
 *
 * Without this a cleaner who simply never taps "mark complete" is never
 * billed, which quietly makes the honest ones subsidise everyone else. The
 * completion is stamped as assumed, so an invoice raised on this basis can
 * always be told apart from one the cleaner stood behind.
 *
 * Deliberately only today's slots. Sweeping up every past accepted job would,
 * on the first run, bill a backlog of history in one go — far worse than
 * leaving yesterday's stragglers to the 8am nudge and the admin attention list.
 *
 * Must run after both slot windows have closed (the 8pm job does).
 */
export async function autoCompleteDueJobs(): Promise<AutoCompleted[]> {
  return query<AutoCompleted>(
    `UPDATE jobs j
        SET status = 'completed', completed_at = now(), completion_assumed = true
      WHERE j.id IN (
        SELECT id FROM jobs
         WHERE status = 'accepted'
           AND cleaner_id IS NOT NULL
           AND customer_confirmed <> 'no'
           AND cleaner_disputed_at IS NULL
           AND slot_date = (now() AT TIME ZONE 'Europe/London')::date
      )
      RETURNING j.id, j.ref, j.postcode,
                to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date,
                j.commission_pence,
                (SELECT c.name FROM cleaners c WHERE c.id = j.cleaner_id) AS cleaner_name`
  );
}

export type DisputeResult = {
  ok: boolean;
  reason?: string;
  ref?: string;
  /** Invoice the job came off, when the dispute arrived after billing. */
  invoiceRef?: string;
  invoiceVoided?: boolean;
};

/**
 * A cleaner saying a job never happened.
 *
 * Needed because billing is same-evening: the thing being disputed may already
 * have been invoiced by the time they get to a screen. So this both blocks
 * assumed completion and unwinds the bill if one has gone out.
 */
export async function disputeJobByCleaner(input: {
  jobId: number;
  cleanerId: number;
  reason: string;
}): Promise<DisputeResult> {
  const job = await getJob(input.jobId);
  if (!job || job.cleaner_id !== input.cleanerId) {
    return { ok: false, reason: "That job isn't yours." };
  }
  if (!["accepted", "completed"].includes(job.status)) {
    return {
      ok: false,
      reason: "Only a job in your diary or just completed can be disputed.",
    };
  }

  await query(
    `UPDATE jobs
        SET cleaner_disputed_at = COALESCE(cleaner_disputed_at, now()),
            cleaner_dispute_reason = $2
      WHERE id = $1`,
    [input.jobId, input.reason.slice(0, 300)]
  );

  // Their own "mark complete" is left standing: only a completion this system
  // assumed on their behalf is theirs to take back this way.
  await query(
    `UPDATE jobs
        SET status = 'accepted', completed_at = NULL, completion_assumed = false
      WHERE id = $1 AND status = 'completed' AND completion_assumed = true`,
    [input.jobId]
  );

  const dropped = await dropJobFromInvoices(input.jobId);
  if (dropped.removed && dropped.invoiceRef) {
    const invoice = await queryOne<{ status: string }>(
      `SELECT status FROM commission_invoices WHERE ref = $1`,
      [dropped.invoiceRef]
    );
    await notifyAdmin({
      subject: `Cleaner disputes ${job.ref} — invoice ${dropped.invoiceRef} amended`,
      smsBody:
        `DISPUTED: ${job.ref} (${job.slot_date}, ${job.postcode}) — the cleaner ` +
        `says it didn't happen. Taken off invoice ${dropped.invoiceRef}` +
        `${invoice?.status === "void" ? " (now void)" : ""}. ` +
        `${input.reason ? `Reason: ${input.reason.slice(0, 120)}. ` : ""}` +
        `${siteUrl()}/admin/jobs/${job.ref}`,
      jobId: input.jobId,
    });
    return {
      ok: true,
      ref: job.ref,
      invoiceRef: dropped.invoiceRef,
      invoiceVoided: invoice?.status === "void",
    };
  }

  await notifyAdmin({
    subject: `Cleaner disputes ${job.ref}`,
    smsBody:
      `DISPUTED: ${job.ref} (${job.slot_date}, ${job.postcode}) — the cleaner ` +
      `says it didn't happen. Not invoiced, so nothing to unwind. ` +
      `${input.reason ? `Reason: ${input.reason.slice(0, 120)}. ` : ""}` +
      `${siteUrl()}/admin/jobs/${job.ref}`,
    jobId: input.jobId,
  });
  return { ok: true, ref: job.ref };
}

export type CompletionConcern = {
  id: number;
  ref: string;
  postcode: string;
  slot_date: string;
  status: string;
  customer_name: string;
  customer_phone: string;
  cleaner_name: string | null;
  customer_confirmed: string;
  cleaner_dispute_reason: string;
  cleaner_disputed_at: string | null;
  completion_assumed: boolean;
  invoice_ref: string | null;
  invoice_status: string | null;
};

/** Jobs somebody has said didn't happen — the office's morning read. */
export async function listCompletionConcerns(): Promise<CompletionConcern[]> {
  return query<CompletionConcern>(
    `SELECT j.id, j.ref, j.postcode,
            to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date,
            j.status, j.customer_name, j.customer_phone,
            j.customer_confirmed, j.cleaner_dispute_reason,
            to_char(j.cleaner_disputed_at, 'YYYY-MM-DD HH24:MI') AS cleaner_disputed_at,
            j.completion_assumed,
            c.name AS cleaner_name,
            (SELECT i.ref FROM commission_invoice_lines l
               JOIN commission_invoices i ON i.id = l.invoice_id
              WHERE l.job_id = j.id) AS invoice_ref,
            (SELECT i.status FROM commission_invoice_lines l
               JOIN commission_invoices i ON i.id = l.invoice_id
              WHERE l.job_id = j.id) AS invoice_status
       FROM jobs j
       LEFT JOIN cleaners c ON c.id = j.cleaner_id
      WHERE j.customer_confirmed = 'no' OR j.cleaner_disputed_at IS NOT NULL
      ORDER BY j.slot_date DESC
      LIMIT 100`
  );
}

/**
 * A reminder sent because the office pressed the button, not because the
 * clock did. Same voice as the automatic one, but it names the date rather
 * than saying "tomorrow", and it deliberately leaves reminded_at alone — the
 * day-before text still goes out on schedule.
 */
export async function sendManualReminder(
  jobId: number
): Promise<{ ok: boolean; reason?: string }> {
  const job = await getJob(jobId);
  if (!job) return { ok: false, reason: "Job not found." };
  if (["cancelled", "completed"].includes(job.status)) {
    return { ok: false, reason: "That booking is closed — nothing to remind them of." };
  }

  const cleaner = job.cleaner_id ? await getCleaner(job.cleaner_id) : null;
  const who = cleaner ? firstName(cleaner.name) : null;
  const when =
    job.slot_window === "am" ? "morning, 8am-12pm" : "afternoon, 12pm-5pm";
  const day = longDateLabel(job.slot_date);
  const link = bookingUrl(job.ref, siteUrl());

  await notifyCustomer(job, {
    jobId,
    subject: `A reminder about your carpet clean — ${job.ref}`,
    body:
      `Hello ${firstName(job.customer_name)}, a quick reminder about your ` +
      `carpet clean.\n\n` +
      `When: ${day}, ${when}\n` +
      `Where: ${job.address_line}, ${job.postcode}\n` +
      `${who ? `Cleaner: ${who}\n` : ""}` +
      `To pay on the day: ${gbpShort(job.total_pence)}\n\n` +
      `Need to change or cancel? Use this link:\n${link}`,
    smsBody:
      `Fresh For Less reminder: your carpet clean is ${day}, ${when}` +
      `${who ? `, with ${who}` : ""}. ${gbpShort(job.total_pence)} on the day. ` +
      `Change it: ${link}`,
  });
  return { ok: true };
}

/** "2026-10-21" -> "Tuesday 21 October". */
function longDateLabel(day: string): string {
  return new Date(`${day}T12:00:00`).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

/** Remind one customer their clean is tomorrow, with a way out if it isn't. */
export async function sendBookingReminder(job: ReminderJob): Promise<void> {
  const when =
    job.slot_window === "am" ? "morning, 8am-12pm" : "afternoon, 12pm-5pm";
  const link = bookingUrl(job.ref, siteUrl());
  const first = job.customer_name.split(" ")[0];

  await notifyCustomer(job, {
    jobId: job.id,
    subject: `Your carpet clean is tomorrow — ${job.ref}`,
    body:
      `Hello ${first}, a reminder that your carpet clean is tomorrow.\n\n` +
      `When: ${job.slot_date}, ${when}\n` +
      `Where: ${job.address_line}, ${job.postcode}\n` +
      `${job.cleaner_name ? `Cleaner: ${job.cleaner_name}\n` : ""}` +
      `To pay on the day: ${gbpShort(job.total_pence)}\n\n` +
      `Please make sure the rooms are clear of small furniture and that ` +
      `there's somewhere to park.\n\n` +
      `Need to change or cancel? Use this link:\n${link}`,
    smsBody:
      `Fresh For Less: ${job.cleaner_name ? `${firstName(job.cleaner_name)} is ` : ""}` +
      `coming tomorrow (${job.slot_date}), ${when}. ` +
      `${gbpShort(job.total_pence)} on the day. ` +
      `If tomorrow no longer works, tell us now: ${link}`,
  });
}

/** How much warning the office gets that a job still has nobody on it. */
export const UNFILLED_ALERT_DAYS = 3;

export type UnfilledJob = {
  id: number;
  ref: string;
  status: string;
  postcode: string;
  outward: string;
  slot_date: string;
  slot_window: string;
  total_pence: number;
  customer_name: string;
  customer_phone: string;
  offers: number;
};

/**
 * Jobs landing within the warning window that still have no cleaner.
 *
 * Claims them as it reads them: the stamp goes on in the same statement that
 * selects them, so a cron retry or a second run the same day can't warn twice.
 */
export async function claimUnfilledJobsForAlert(
  daysAhead = UNFILLED_ALERT_DAYS
): Promise<UnfilledJob[]> {
  return query<UnfilledJob>(
    `UPDATE jobs j
        SET unfilled_alerted_at = now()
      WHERE j.id IN (
        SELECT id FROM jobs
         WHERE cleaner_id IS NULL
           AND status IN ('offered', 'unfilled', 'provisional')
           AND unfilled_alerted_at IS NULL
           AND slot_date <= CURRENT_DATE + $1::int
           AND slot_date >= CURRENT_DATE
      )
      RETURNING j.id, j.ref, j.status, j.postcode, j.outward,
                to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date,
                j.slot_window, j.total_pence, j.customer_name, j.customer_phone,
                (SELECT count(*)::int FROM job_offers o WHERE o.job_id = j.id) AS offers`,
    [daysAhead]
  );
}

export type Lead = {
  id: number;
  ref: string;
  name: string;
  phone: string;
  postcode: string;
  outward: string;
  rooms: string;
  status: string;
  source: string;
  referrer: string;
  landing_path: string;
  notes: string;
  summary: string;
  job_id: number | null;
  created_at: string;
  contacted_at: string | null;
};

/** Capture an enquiry from an offer page and tell the office straight away. */
export async function createLead(input: {
  name: string;
  phone: string;
  postcode: string;
  rooms: string;
  source: string;
  referrer: string;
  landingPath: string;
}): Promise<Lead> {
  const postcode = normalisePostcode(input.postcode) ?? input.postcode.toUpperCase();
  const outward = outwardOf(postcode) ?? "";

  const lead = (await queryOne<Lead>(
    `INSERT INTO leads (ref, name, phone, postcode, outward, rooms, source, referrer, landing_path)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      makeRef("LEAD"),
      input.name,
      input.phone,
      postcode,
      outward,
      input.rooms,
      input.source,
      input.referrer,
      input.landingPath,
    ]
  ))!;

  const covered = outward ? await hasCoverage(outward) : false;
  await notifyAdmin({
    subject: `New enquiry ${lead.ref} — ${postcode}`,
    smsBody:
      `NEW ENQUIRY ${lead.ref}: ${input.name}, ${input.phone}\n` +
      `${postcode}${input.rooms ? ` · ${input.rooms}` : ""}` +
      `${outward ? (covered ? " · covered" : " · NO COVER") : ""}\n` +
      `${input.source ? `via ${input.source}\n` : ""}` +
      `${siteUrl()}/admin/leads`,
  });

  return lead;
}

export async function listLeads(status?: string): Promise<Lead[]> {
  // Timestamps formatted in SQL: SELECT * hands back Date objects, which the
  // page (typed to strings, like every other query here) crashed rendering
  // the moment the first real lead arrived.
  return query<Lead>(
    `SELECT id, ref, name, phone, postcode, outward, rooms, status, source,
            referrer, landing_path, notes, summary, job_id,
            to_char(created_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(contacted_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD HH24:MI') AS contacted_at
       FROM leads
      ${status ? "WHERE status = $1" : ""}
      ORDER BY created_at DESC LIMIT 200`,
    status ? [status] : []
  );
}

export async function setLeadStatus(
  id: number,
  status: "new" | "contacted" | "booked" | "dead",
  notes?: string
): Promise<void> {
  await query(
    `UPDATE leads
        SET status = $2,
            notes = COALESCE($3, notes),
            contacted_at = CASE WHEN $2 = 'new' THEN NULL
                                ELSE COALESCE(contacted_at, now()) END
      WHERE id = $1`,
    [id, status, notes ?? null]
  );
}

/**
 * Record a Meta webhook message id, returning false if it was already seen.
 * Meta redelivers events until it gets a 200, so this makes the webhook safe
 * to hit twice with the same message.
 */
export async function markSocialMessageSeen(mid: string): Promise<boolean> {
  const row = await queryOne<{ mid: string }>(
    `INSERT INTO social_events (mid) VALUES ($1)
     ON CONFLICT (mid) DO NOTHING
     RETURNING mid`,
    [mid]
  );
  return row !== null;
}

/**
 * A Facebook or Instagram DM becomes a lead. Follow-up messages from the same
 * sender are appended to their open lead rather than opening a new one per
 * message; the office is only texted when a genuinely new conversation starts.
 * There's no phone number until someone reads the thread and gets one.
 */
export async function createSocialLead(input: {
  platform: "facebook" | "instagram";
  senderId: string;
  senderName: string;
  /** Which business page was messaged — several pages feed this one inbox. */
  pageLabel?: string;
  text: string;
}): Promise<Lead> {
  const source = input.platform === "facebook" ? "facebook-dm" : "instagram-dm";
  // sv-SE formats as "YYYY-MM-DD HH:MM:SS"; sliced to minutes, London time to
  // match every other timestamp the admin pages show.
  const stamp = new Date()
    .toLocaleString("sv-SE", { timeZone: "Europe/London" })
    .slice(0, 16);
  const line = `[${stamp}] ${input.text}`.slice(0, 2000);

  const open = await queryOne<Lead>(
    `UPDATE leads
        SET notes = left(notes || E'\n' || $3, 8000)
      WHERE id = (SELECT id FROM leads
                   WHERE sender_id = $1 AND source = $2
                     AND status IN ('new','contacted')
                   ORDER BY created_at DESC LIMIT 1)
      RETURNING *`,
    [input.senderId, source, line]
  );
  if (open) {
    // Follow-ups change what the customer wants, so re-gist the whole thread.
    await updateLeadSummary(open.id, open.notes);
    return open;
  }

  // The page name rides in landing_path, which the admin page already renders
  // after the source — "via facebook-dm · Wirral Carpet Cleaning".
  const lead = (await queryOne<Lead>(
    `INSERT INTO leads (ref, name, phone, sender_id, source, landing_path, notes)
     VALUES ($1,$2,'',$3,$4,$5,$6)
     RETURNING *`,
    [makeRef("LEAD"), input.senderName, input.senderId, source, input.pageLabel ?? "", line]
  ))!;

  const channel = input.platform === "facebook" ? "Facebook" : "Instagram";
  const where = input.pageLabel ? ` (${input.pageLabel})` : "";
  await notifyAdmin({
    subject: `New ${channel} enquiry ${lead.ref}`,
    smsBody:
      `NEW ${channel.toUpperCase()} DM${where} ${lead.ref}: ${input.senderName}\n` +
      `"${input.text.slice(0, 120)}"\n` +
      `Reply in the ${channel} inbox · ${siteUrl()}/admin/leads`,
  });

  await updateLeadSummary(lead.id, lead.notes);
  return lead;
}

/**
 * Permanently remove an enquiry. If the same person messages again a fresh
 * lead is simply created — nothing else references leads.
 */
export async function deleteLead(id: number): Promise<void> {
  await query(`DELETE FROM leads WHERE id = $1`, [id]);
}

/** Append one line to a lead's notes — used to record auto-replies. */
export async function appendLeadNote(leadId: number, note: string): Promise<void> {
  await query(
    `UPDATE leads SET notes = left(notes || E'\n' || $2, 8000) WHERE id = $1`,
    [leadId, note]
  );
}

// ---------------------------------------------------------------- training --

export type TrainingEnquiry = {
  id: number;
  ref: string;
  name: string;
  phone: string;
  email: string;
  message: string;
  source: string;
  status: string;
  notes: string;
  created_at: string;
  contacted_at: string | null;
};

/** Capture a training course enquiry and tell the office straight away. */
export async function createTrainingEnquiry(input: {
  name: string;
  phone: string;
  email: string;
  message: string;
  source: string;
}): Promise<TrainingEnquiry> {
  const enquiry = (await queryOne<TrainingEnquiry>(
    `INSERT INTO training_enquiries (ref, name, phone, email, message, source)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING *`,
    [makeRef("TRN"), input.name, input.phone, input.email, input.message, input.source]
  ))!;

  // Manual entries come from the office itself — no point texting them back.
  if (input.source !== "admin") {
    await notifyAdmin({
      subject: `Training enquiry ${enquiry.ref} — ${input.name}`,
      smsBody:
        `TRAINING ENQUIRY ${enquiry.ref}: ${input.name}` +
        `${input.phone ? `, ${input.phone}` : ""}${input.email ? `, ${input.email}` : ""}\n` +
        `${input.message ? `${input.message.slice(0, 200)}\n` : ""}` +
        `${siteUrl()}/admin/training`,
    });
  }

  return enquiry;
}

export async function listTrainingEnquiries(status?: string): Promise<TrainingEnquiry[]> {
  // Timestamps formatted in SQL for the same reason as listLeads: the pages
  // are typed to strings, and Date objects crash the render.
  return query<TrainingEnquiry>(
    `SELECT id, ref, name, phone, email, message, source, status, notes,
            to_char(created_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(contacted_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD HH24:MI') AS contacted_at
       FROM training_enquiries
      ${status ? "WHERE status = $1" : ""}
      ORDER BY created_at DESC LIMIT 200`,
    status ? [status] : []
  );
}

export async function setTrainingEnquiryStatus(
  id: number,
  status: "new" | "contacted" | "booked" | "dead",
  notes?: string
): Promise<void> {
  await query(
    `UPDATE training_enquiries
        SET status = $2,
            notes = COALESCE($3, notes),
            contacted_at = CASE WHEN $2 = 'new' THEN NULL
                                ELSE COALESCE(contacted_at, now()) END
      WHERE id = $1`,
    [id, status, notes ?? null]
  );
}

export async function deleteTrainingEnquiry(id: number): Promise<void> {
  await query(`DELETE FROM training_enquiries WHERE id = $1`, [id]);
}

/** Best-effort: a lead with no summary just shows its full messages instead. */
async function updateLeadSummary(leadId: number, notes: string): Promise<void> {
  const summary = await summariseEnquiry(notes);
  if (summary) {
    await query(`UPDATE leads SET summary = $2 WHERE id = $1`, [leadId, summary]);
  }
}

/**
 * One job offer to one cleaner: the offer row and the text that carries it.
 *
 * Shared so a hand-picked offer from the office is word for word the automatic
 * one. A cleaner who can tell the difference starts wondering what else is
 * different about the jobs they are sent by hand.
 */
async function sendJobOffer(job: Job, cleaner: Cleaner): Promise<void> {
  await query(
    `INSERT INTO job_offers (job_id, cleaner_id) VALUES ($1,$2)
     ON CONFLICT (job_id, cleaner_id) DO NOTHING`,
    [job.id, cleaner.id]
  );

  const items = job.items.map((line) => `${line.qty}x ${line.label}`).join(", ");
  const youKeep = gbpShort(job.total_pence - job.commission_pence);

  await notifyCleaner(cleaner, {
    subject: `New job available — ${job.postcode} on ${job.slot_date} (${gbpShort(job.total_pence)})`,
    body:
      `${cleaner.name}, a new job is up for grabs in ${job.outward}.\n\n` +
      `Date: ${job.slot_date} (${job.slot_window.toUpperCase()})\n` +
      `Job: ${items}\n` +
      `Job value: ${gbpShort(job.total_pence)}\n` +
      `Commission: ${gbpShort(job.commission_pence)} — you keep ${youKeep}\n` +
      `${COMMISSION_TERMS_SHORT}\n\n` +
      `First to accept gets it — open your dashboard at ${siteUrl()}/pro/dashboard.`,
    // Kept short and front-loaded: it has to be readable in a lock-screen preview.
    smsBody:
      `New job ${job.outward}, ${job.slot_date} ${job.slot_window.toUpperCase()}. ` +
      `${gbpShort(job.total_pence)}, you keep ${youKeep}. ` +
      `First to accept wins: ${siteUrl()}/pro/dashboard`,
    jobId: job.id,
  });
}

/** Offer the job to every matching cleaner at once — first to accept wins. */
export async function broadcastJob(
  jobId: number,
  outward: string,
  slotDate: string,
  slotWindow: SlotWindow
): Promise<number> {
  const matches = await findMatchingCleaners(outward, slotDate, slotWindow);
  const job = await getJob(jobId);
  if (!job) return 0;

  for (const cleaner of matches) {
    await sendJobOffer(job, cleaner);
  }

  if (matches.length === 0) {
    await query(
      `UPDATE jobs SET status = 'unfilled' WHERE id = $1 AND status = 'offered'`,
      [jobId]
    );
  }

  return matches.length;
}

/**
 * First-to-accept-wins. The conditional UPDATE is the whole race: only one
 * concurrent request can move the job out of 'offered', so a second acceptance
 * updates zero rows and is told the job has gone.
 */
export async function acceptJob(
  jobId: number,
  cleanerId: number
): Promise<{ ok: boolean; reason?: string }> {
  // A job claimed from the open board was never offered to this cleaner, so an
  // offer row is recorded rather than demanded. The guard that matters is the
  // one below: unassigned, and still in a state anyone can take.
  const cleaner = await getCleaner(cleanerId);
  if (!cleaner || cleaner.status !== "approved") {
    return { ok: false, reason: "Your account can't accept jobs at the moment." };
  }
  if (cleaner.paused_at) {
    return {
      ok: false,
      reason: "Your account is paused. Ask the office to switch you back on.",
    };
  }

  await query(
    `INSERT INTO job_offers (job_id, cleaner_id) VALUES ($1,$2)
     ON CONFLICT (job_id, cleaner_id) DO NOTHING`,
    [jobId, cleanerId]
  );

  // A live hold means only the held cleaner can win the race; the time
  // condition keeps this self-expiring, with no job to run.
  const won = await query<{ id: number }>(
    `UPDATE jobs
        SET status = 'accepted', cleaner_id = $2, accepted_at = now(),
            held_for_cleaner_id = NULL, held_until = NULL
      WHERE id = $1 AND cleaner_id IS NULL
        AND status IN ('offered', 'unfilled', 'provisional')
        AND (held_for_cleaner_id IS NULL
             OR held_until <= now()
             OR held_for_cleaner_id = $2)
      RETURNING id`,
    [jobId, cleanerId]
  );

  await applyCommissionBasis(jobId, cleanerId);

  if (won.length === 0) {
    // The update lost the race — but not necessarily to someone else. A double
    // click, or a retry after the dashboard refreshed, lands here too, so work
    // out what actually happened before blaming another cleaner.
    const current = await getJob(jobId);
    if (current?.cleaner_id === cleanerId) {
      return { ok: true };
    }
    if (current?.status === "cancelled") {
      return { ok: false, reason: "That booking has been cancelled." };
    }
    if (current?.hold_active && current.held_for_cleaner_id !== cleanerId) {
      return {
        ok: false,
        reason: `This job is reserved for another company until ${current.held_until} — it opens to everyone after that.`,
      };
    }
    return { ok: false, reason: "Another cleaner accepted this job first." };
  }

  await query(
    `UPDATE job_offers SET response = 'accepted', responded_at = now()
      WHERE job_id = $1 AND cleaner_id = $2`,
    [jobId, cleanerId]
  );

  // Taking a job in an area they had not registered says more than the list
  // does, so the area joins their coverage and the next booking there reaches
  // them automatically. They can take it off again in their own dashboard.
  const accepted = await getJob(jobId);
  if (accepted?.outward) {
    await query(
      `INSERT INTO cleaner_areas (cleaner_id, outward) VALUES ($1,$2)
       ON CONFLICT DO NOTHING`,
      [cleanerId, accepted.outward]
    );
  }

  const job = await getJob(jobId);
  if (job) await confirmCleanerToCustomer(job, cleaner);

  return { ok: true };
}

/** Tell the customer who is coming. Shared by acceptance and assignment. */
async function confirmCleanerToCustomer(
  job: Job,
  cleaner: Cleaner
): Promise<void> {
  // First name only: to the customer this is Fresh For Less sending someone.
  const who = firstName(cleaner.name);
  await notifyCustomer(job, {
    subject: `Your carpet clean is confirmed — ${job.ref}`,
    body:
      `Good news ${job.customer_name} — ${who} is holding ` +
      `${job.slot_date} (${job.slot_window.toUpperCase()}) for you.\n\n` +
      `Your cleaner: ${who}\n` +
      `Their number: ${cleaner.phone}\n` +
      `Fixed price: ${gbpShort(job.total_pence)}, payable to them on the day.\n\n` +
      `${who} is keeping that slot free and won't take other work in it, so if ` +
      `anything changes please tell us as early as you can:\n` +
      `${bookingUrl(job.ref, siteUrl())}`,
    smsBody:
      `${job.ref} confirmed: ${who} (${cleaner.phone}) is holding ` +
      `${job.slot_date} ${job.slot_window.toUpperCase()} for you. ` +
      `${gbpShort(job.total_pence)} on the day. Need to change it? ` +
      `${bookingUrl(job.ref, siteUrl())}`,
    jobId: job.id,
  });
}

/**
 * A cleaner texting back YES: accept the job currently held for them, as the
 * agreement promises ("confirm by text"). Only an unambiguous reply acts —
 * exactly one live hold. Anything else lands in the admin inbox as before,
 * because guessing which job a one-word text means is how the wrong house
 * gets cleaned.
 */
export async function acceptHeldJobBySms(
  cleanerId: number
): Promise<{ acted: boolean; note?: string }> {
  const held = await query<{ id: number }>(
    `SELECT id FROM jobs
      WHERE held_for_cleaner_id = $1 AND held_until > now()
        AND cleaner_id IS NULL AND status = 'offered'`,
    [cleanerId]
  );
  if (held.length !== 1) {
    if (held.length > 1) {
      const cleaner = await getCleaner(cleanerId);
      if (cleaner) {
        await notifyCleaner(cleaner, {
          subject: "More than one job is waiting",
          body:
            `You have ${held.length} jobs waiting for a yes, so a text can't ` +
            `tell us which one you mean. Accept them on your dashboard:\n` +
            `${siteUrl()}/pro/dashboard`,
          smsBody:
            `Fresh For Less: you have ${held.length} jobs waiting, so YES by text ` +
            `can't pick one. Accept on your dashboard: ${siteUrl()}/pro/dashboard`,
        });
        return { acted: true, note: "told them to use the dashboard" };
      }
    }
    return { acted: false };
  }

  const result = await acceptJob(held[0].id, cleanerId);
  const cleaner = await getCleaner(cleanerId);
  if (!cleaner) return { acted: false };

  if (!result.ok) {
    await notifyCleaner(cleaner, {
      jobId: held[0].id,
      subject: "That job couldn't be confirmed",
      body: `${result.reason ?? "The job has gone."}\n\nYour dashboard: ${siteUrl()}/pro/dashboard`,
      smsBody: `Fresh For Less: ${result.reason ?? "that job has gone."} ${siteUrl()}/pro/dashboard`,
    });
    return { acted: true, note: result.reason };
  }

  // Accepted over text, so the full details have to come back the same way —
  // there's no dashboard screen in this flow to show them.
  const job = await getJob(held[0].id);
  if (job) {
    const items = job.items.map((line) => `${line.qty}x ${line.label}`).join(", ");
    await notifyCleaner(cleaner, {
      jobId: job.id,
      subject: `Confirmed — ${job.ref} on ${job.slot_date}`,
      body:
        `${firstName(cleaner.name)}, the job is yours. The customer has been told.\n\n` +
        `Date: ${job.slot_date} (${job.slot_window.toUpperCase()})\n` +
        `Customer: ${job.customer_name}, ${job.customer_phone}\n` +
        `Address: ${job.address_line}, ${job.town} ${job.postcode}\n` +
        `Job: ${items}\n` +
        (job.notes ? `Notes: ${job.notes}\n` : "") +
        (job.parking ? `Parking: ${job.parking}\n` : "") +
        `Collect: ${gbpShort(job.total_pence)} on the day. ` +
        `Commission ${gbpShort(job.commission_pence)} — invoiced the evening you finish.\n\n` +
        `Full details: ${siteUrl()}/pro/dashboard`,
      smsBody:
        `Fresh For Less CONFIRMED ${job.ref}: ${job.slot_date} ${job.slot_window.toUpperCase()}, ` +
        `${job.customer_name}, ${job.address_line}, ${job.postcode}. ` +
        `${job.customer_phone}. Collect ${gbpShort(job.total_pence)}. ` +
        `Details: ${siteUrl()}/pro/dashboard`,
    });
  }
  return { acted: true, note: "accepted by text" };
}

/**
 * A cleaner texting DONE: mark today's job complete, per the agreement
 * ("you text us the same day"). Acts only when exactly one accepted job has
 * its slot today or earlier; two jobs in a day go through the dashboard.
 */
export async function completeJobBySms(
  cleanerId: number
): Promise<{ acted: boolean; note?: string }> {
  const due = await query<{ id: number }>(
    `SELECT id FROM jobs
      WHERE cleaner_id = $1 AND status = 'accepted' AND slot_date <= CURRENT_DATE
      ORDER BY slot_date DESC`,
    [cleanerId]
  );
  if (due.length !== 1) {
    if (due.length > 1) {
      const cleaner = await getCleaner(cleanerId);
      if (cleaner) {
        await notifyCleaner(cleaner, {
          subject: "Which job is done?",
          body:
            `You have ${due.length} open jobs, so DONE by text can't pick one. ` +
            `Mark it complete on your dashboard:\n${siteUrl()}/pro/dashboard`,
          smsBody:
            `Fresh For Less: you have ${due.length} open jobs, so DONE by text can't ` +
            `pick one. Mark it on your dashboard: ${siteUrl()}/pro/dashboard`,
        });
        return { acted: true, note: "told them to use the dashboard" };
      }
    }
    return { acted: false };
  }

  const result = await completeJob(due[0].id, cleanerId);
  if (!result.ok) return { acted: false };

  const cleaner = await getCleaner(cleanerId);
  const job = await getJob(due[0].id);
  if (cleaner && job) {
    await notifyCleaner(cleaner, {
      jobId: job.id,
      subject: `Marked complete — ${job.ref}`,
      body:
        `${job.ref} is marked complete. Commission of ${gbpShort(job.commission_pence)} ` +
        `goes on tonight's 8pm invoice, payable within 48 hours.\n\n` +
        `Your invoices: ${siteUrl()}/pro/invoices`,
      smsBody:
        `Fresh For Less: ${job.ref} marked complete. Commission ` +
        `${gbpShort(job.commission_pence)} invoiced tonight at 8pm, payable in 48h.`,
    });
  }
  return { acted: true, note: "completed by text" };
}

/**
 * Give a job straight to a named cleaner — the "I've just got off the phone
 * with someone who'll take it" case, and how a provisional booking becomes a
 * real one. Deliberately skips the coverage and availability checks: the office
 * has spoken to them and knows better than the rota does.
 */
/**
 * Drop the commission on one job — a free first job for a new cleaner, or
 * making good after something went wrong.
 *
 * Refused once the job is on an invoice: the invoice total is already fixed and
 * the cleaner may have paid it, so zeroing the job behind it would leave the
 * books disagreeing with themselves.
 */
/** UK standard rate. A constant, not a setting — a wrong VAT rate is worse
 *  than an inconvenient one, and it has moved once in twenty years. */
export const VAT_RATE_PCT = 20;

/** The part of a VAT-inclusive price the cleaner actually keeps. */
export function netOfVatPence(grossPence: number): number {
  return Math.round(grossPence / (1 + VAT_RATE_PCT / 100));
}

/**
 * Re-base a job's commission once its cleaner is known.
 *
 * A VAT-registered cleaner hands 1/6 of the customer's payment straight to
 * HMRC, so charging commission on the gross taxes money they never keep. The
 * rate is unchanged — it's the base that moves — so commission_pct stays
 * honest and commission_on_net records which basis was used.
 *
 * Never touches a job whose commission was set by hand, and never one already
 * invoiced.
 */
export async function applyCommissionBasis(
  jobId: number,
  cleanerId: number
): Promise<void> {
  const [job, cleaner] = await Promise.all([getJob(jobId), getCleaner(cleanerId)]);
  if (!job || !cleaner) return;
  if (job.commission_pence === 0) return; // waived — leave it alone

  const invoiced = await queryOne<{ id: number }>(
    `SELECT invoice_id AS id FROM commission_invoice_lines WHERE job_id = $1`,
    [jobId]
  );
  if (invoiced) return;

  const base = cleaner.vat_registered
    ? netOfVatPence(job.total_pence)
    : job.total_pence;
  const pence = Math.round((base * Number(job.commission_pct)) / 100);

  await query(
    `UPDATE jobs SET commission_pence = $2, commission_on_net = $3 WHERE id = $1`,
    [jobId, pence, cleaner.vat_registered]
  );
}

/**
 * Override the commission rate on a single job.
 *
 * Jobs carry their own rate rather than reading the global setting, so a
 * one-off deal never moves when the national rate changes. Recomputed from
 * total_pence with the same rounding as the original quote, so the figure on
 * the invoice always matches the rate shown.
 *
 * Refuses once the job is invoiced — the cleaner has been billed by then.
 */
export async function setJobCommission(
  jobId: number,
  pct: number
): Promise<{ ok: boolean; reason?: string; changed?: boolean }> {
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    return { ok: false, reason: "Commission has to be between 0% and 100%." };
  }
  // numeric(5,2) — anything finer is silently rounded by the column anyway.
  const rate = Math.round(pct * 100) / 100;

  const invoiced = await queryOne<{ id: number }>(
    `SELECT invoice_id AS id FROM commission_invoice_lines WHERE job_id = $1`,
    [jobId]
  );
  if (invoiced) {
    return {
      ok: false,
      reason: "That job is already on an invoice, so its commission can't be changed.",
    };
  }

  const before = await queryOne<{ commission_pence: number }>(
    `SELECT commission_pence FROM jobs WHERE id = $1`,
    [jobId]
  );

  const done = await query<{ id: number; commission_pence: number }>(
    `UPDATE jobs
        SET commission_pct = $2::numeric,
            commission_pence = round(total_pence * $2::numeric / 100.0)
      WHERE id = $1 AND status <> 'cancelled'
      RETURNING id, commission_pence`,
    [jobId, rate]
  );
  if (done.length === 0) {
    return { ok: false, reason: "That job can't be changed." };
  }
  return {
    ok: true,
    changed: before ? before.commission_pence !== done[0].commission_pence : true,
  };
}

export type JobCustomerInput = {
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  addressLine: string;
  town: string;
  postcode: string;
  parking: string;
  notes: string;
};

/**
 * Correct the customer's details on a booking that's already been taken.
 *
 * Postcode changes recompute the outward code, because that's what allocation
 * matches on — a job silently keeping its old area would sit in the wrong
 * cleaner's list. The caller is told whether the assigned cleaner still covers
 * the new area rather than the job being reassigned automatically: moving house
 * mid-booking is rare enough to want a human decision.
 */
export async function updateJobCustomer(
  jobId: number,
  input: JobCustomerInput
): Promise<{
  ok: boolean;
  reason?: string;
  outwardChanged?: boolean;
  cleanerStillCovers?: boolean;
}> {
  const job = await getJob(jobId);
  if (!job) return { ok: false, reason: "That job no longer exists." };
  if (job.status === "cancelled") {
    return { ok: false, reason: "That booking is cancelled." };
  }
  if (input.customerName.trim().length < 2) {
    return { ok: false, reason: "The customer needs a name." };
  }

  const postcode = normalisePostcode(input.postcode);
  if (!postcode) return { ok: false, reason: "That postcode doesn't look right." };
  const outward = outwardOf(postcode)!;
  const outwardChanged = outward !== job.outward;

  await query(
    `UPDATE jobs
        SET customer_name = $2, customer_phone = $3, customer_email = $4,
            address_line = $5, town = $6, postcode = $7, outward = $8,
            parking = $9, notes = $10
      WHERE id = $1`,
    [
      jobId,
      input.customerName.trim(),
      input.customerPhone.trim(),
      input.customerEmail.trim(),
      input.addressLine.trim(),
      input.town.trim(),
      postcode,
      outward,
      input.parking.trim(),
      input.notes.trim(),
    ]
  );

  let cleanerStillCovers: boolean | undefined;
  if (outwardChanged && job.cleaner_id) {
    const areas = await getCleanerAreas(job.cleaner_id);
    cleanerStillCovers = areas.includes(outward);
  }
  return { ok: true, outwardChanged, cleanerStillCovers };
}

/** The invoice a job has landed on, if any — commission is fixed from then on. */
export async function getJobInvoiceRef(jobId: number): Promise<string | null> {
  const row = await queryOne<{ ref: string }>(
    `SELECT i.ref FROM commission_invoice_lines l
       JOIN commission_invoices i ON i.id = l.invoice_id
      WHERE l.job_id = $1`,
    [jobId]
  );
  return row?.ref ?? null;
}

/** Shorthand for the common case: this one's on us. */
export async function waiveCommission(
  jobId: number
): Promise<{ ok: boolean; reason?: string }> {
  return setJobCommission(jobId, 0);
}

export async function assignJob(
  jobId: number,
  cleanerId: number,
  waive = false,
  options: { notifyTheCustomer?: boolean } = {}
): Promise<{ ok: boolean; reason?: string }> {
  const { notifyTheCustomer = true } = options;
  const job = await getJob(jobId);
  const cleaner = await getCleaner(cleanerId);
  if (!job) return { ok: false, reason: "Job not found." };
  if (!cleaner) return { ok: false, reason: "Cleaner not found." };
  if (cleaner.status !== "approved") {
    return { ok: false, reason: `${cleaner.name} isn't approved yet.` };
  }
  if (job.status === "completed") {
    return { ok: false, reason: "That job is already completed." };
  }
  if (job.status === "cancelled") {
    return {
      ok: false,
      reason: "Reinstate the booking first — then assign or re-broadcast.",
    };
  }

  await query(
    `UPDATE jobs
        SET status = 'accepted', cleaner_id = $2, accepted_at = now(),
            held_for_cleaner_id = NULL, held_until = NULL
      WHERE id = $1`,
    [jobId, cleanerId]
  );
  // Logged as an offer they took, so job history reads consistently.
  await query(
    `INSERT INTO job_offers (job_id, cleaner_id, response, responded_at)
     VALUES ($1,$2,'accepted', now())
     ON CONFLICT (job_id, cleaner_id)
     DO UPDATE SET response = 'accepted', responded_at = now()`,
    [jobId, cleanerId]
  );

  await applyCommissionBasis(jobId, cleanerId);
  if (waive) await waiveCommission(jobId);

  const assigned = (await getJob(jobId))!;
  if (notifyTheCustomer) await confirmCleanerToCustomer(assigned, cleaner);

  await notifyCleaner(cleaner, {
    subject: `Job assigned to you — ${job.ref} on ${job.slot_date}`,
    body:
      `${cleaner.name}, we've put ${job.ref} in your diary as agreed.\n\n` +
      `Date: ${job.slot_date} (${job.slot_window.toUpperCase()})\n` +
      `Address: ${job.address_line}${job.town ? `, ${job.town}` : ""}, ${job.postcode}\n` +
      `Customer: ${job.customer_name}, ${job.customer_phone}\n` +
      `${job.parking ? `Parking: ${job.parking}\n` : ""}` +
      `Collect: ${gbpShort(assigned.total_pence)} — you keep ` +
      `${gbpShort(assigned.total_pence - assigned.commission_pence)}\n\n` +
      `${assigned.commission_pence === 0
        ? "No commission on this one — the full amount is yours."
        : COMMISSION_TERMS_SHORT}`,
    smsBody:
      `Job ${assigned.ref} is in your diary: ${assigned.slot_date} ` +
      `${assigned.slot_window.toUpperCase()}, ${assigned.postcode}. Collect ` +
      `${gbpShort(assigned.total_pence)}, you keep ` +
      `${gbpShort(assigned.total_pence - assigned.commission_pence)}` +
      `${assigned.commission_pence === 0 ? " (no commission)" : ""}. ` +
      `${siteUrl()}/pro/dashboard`,
    jobId,
  });

  return { ok: true };
}

export async function declineJob(
  jobId: number,
  cleanerId: number
): Promise<void> {
  await query(
    `UPDATE job_offers SET response = 'declined', responded_at = now()
      WHERE job_id = $1 AND cleaner_id = $2 AND response IS NULL`,
    [jobId, cleanerId]
  );

  // A held cleaner saying no frees the job right now — the customer's clock
  // shouldn't keep running down a hold the holder has already given up on.
  // The backup is next in line; everyone covering otherwise.
  const job = await getJob(jobId);
  if (job && !job.cleaner_id && job.held_for_cleaner_id === cleanerId) {
    await releaseHold(jobId);
    const passed = await passJobOn(jobId, cleanerId);
    await notifyAdmin({
      subject: `First refusal declined — job ${job.ref} in ${job.outward}`,
      smsBody:
        `DECLINED: the area cleaner passed on ${job.ref} (${job.outward}, ` +
        `${job.slot_date} ${job.slot_window.toUpperCase()}). ` +
        (passed.handedTo
          ? `Now held for the backup, ${passed.handedTo}.`
          : `Offered to ${passed.offered} cleaner${passed.offered === 1 ? "" : "s"}.`),
      jobId,
    });
    return;
  }

  // If every cleaner it went to has now declined, flag it for admin.
  const outstanding = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM job_offers
      WHERE job_id = $1 AND response IS NULL`,
    [jobId]
  );
  if ((outstanding?.n ?? 0) === 0) {
    await query(
      `UPDATE jobs SET status = 'unfilled' WHERE id = $1 AND status = 'offered'`,
      [jobId]
    );
  }
}

export async function completeJob(
  jobId: number,
  cleanerId: number
): Promise<{ ok: boolean; reason?: string }> {
  const done = await query<{ id: number }>(
    `UPDATE jobs
        SET status = 'completed', completed_at = now()
      WHERE id = $1 AND cleaner_id = $2 AND status = 'accepted'
      RETURNING id`,
    [jobId, cleanerId]
  );
  if (done.length === 0) {
    const current = await getJob(jobId);
    // Already completed by this cleaner — treat a repeat click as success.
    if (current?.cleaner_id === cleanerId && current.status === "completed") {
      return { ok: true };
    }
    return { ok: false, reason: "That job isn't yours to complete." };
  }
  return { ok: true };
}

/**
 * Cancel from the office. Both sides are told — a customer who hears nothing
 * still expects a cleaner at their door, and a cleaner who hears nothing turns
 * up to one that isn't expecting them.
 */
export async function cancelJob(
  jobId: number,
  reason: string
): Promise<void> {
  const job = await getJob(jobId);
  const cancelled = await query<{ id: number }>(
    `UPDATE jobs
        SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2,
            cancelled_by = 'admin'
      WHERE id = $1 AND status IN ('offered','accepted','unfilled')
      RETURNING id`,
    [jobId, reason]
  );
  if (!job || cancelled.length === 0) return;

  // Belt and braces: cancelling is refused on completed jobs and only those
  // reach an invoice, so this should never fire. If the status rules ever
  // loosen, it stops a cleaner being billed for work that didn't happen.
  await dropJobFromInvoices(jobId);

  const when = `${job.slot_date} (${job.slot_window.toUpperCase()})`;

  await notifyCustomer(job, {
    subject: `Your booking ${job.ref} has been cancelled`,
    body:
      `${job.customer_name}, we've cancelled your carpet clean for ${when}.\n\n` +
      `${reason ? `Reason: ${reason}\n\n` : ""}` +
      `There's nothing to pay. Call 0330 043 4811 and we'll rebook you, or ` +
      `book again at ${siteUrl()}/book.`,
    smsBody:
      `Your Fresh For Less booking ${job.ref} for ${when} has been cancelled. ` +
      `Nothing to pay. Call 0330 043 4811 to rebook.`,
    jobId,
  });

  if (job.cleaner_id) {
    const cleaner = await getCleaner(job.cleaner_id);
    if (cleaner) {
      await notifyCleaner(cleaner, {
        subject: `Cancelled by the office — ${job.ref} on ${job.slot_date}`,
        body:
          `${cleaner.name}, the office has cancelled ${job.ref} for ${when}.\n\n` +
          `${reason ? `Reason: ${reason}\n\n` : ""}` +
          `No commission is due. Your diary has been freed up.`,
        smsBody: `CANCELLED by office: ${job.ref}, ${when}. Slot is free again.`,
        jobId,
      });
    }
  }
}

/**
 * Erase a job completely — no texts, no emails, gone from every list, count
 * and export. For test bookings and stale past jobs; cancelJob is the one
 * that tells people. Two refusals: a live upcoming booking must be cancelled
 * first so neither side turns up to nothing, and a job on a commission
 * invoice must stay — the cascade would silently rewrite an issued bill.
 */
export async function deleteJob(
  jobId: number
): Promise<{ ok: boolean; reason?: string }> {
  const job = await queryOne<{
    status: string;
    upcoming: boolean;
    invoice_ref: string | null;
  }>(
    `SELECT j.status,
            j.slot_date >= CURRENT_DATE AS upcoming,
            (SELECT i.ref FROM commission_invoices i
              JOIN commission_invoice_lines l ON l.invoice_id = i.id
             WHERE l.job_id = j.id LIMIT 1) AS invoice_ref
       FROM jobs j WHERE j.id = $1`,
    [jobId]
  );
  if (!job) return { ok: false, reason: "That job is already gone." };
  if (job.invoice_ref) {
    return {
      ok: false,
      reason: `It's on commission invoice ${job.invoice_ref} — deleting it would change a bill that's already been issued.`,
    };
  }
  if (job.upcoming && ["offered", "accepted"].includes(job.status)) {
    return {
      ok: false,
      reason:
        "That's a live upcoming booking — cancel it first so the customer and cleaner are told.",
    };
  }
  await query(`DELETE FROM jobs WHERE id = $1`, [jobId]);
  return { ok: true };
}

/**
 * Quietly bring a cancelled booking back: the cancellation is wiped and the
 * job sits as unfilled with nobody assigned. Deliberately sends nothing —
 * the office reinstates first, then assigns or re-broadcasts when ready,
 * and only that second step notifies anyone.
 */
export async function reinstateJob(
  jobId: number
): Promise<{ ok: boolean; reason?: string }> {
  const rows = await query<{ id: number }>(
    `UPDATE jobs
        SET status = 'unfilled', cleaner_id = NULL, accepted_at = NULL,
            cancelled_at = NULL, cancel_reason = '', cancelled_by = '',
            late_cancellation = false
      WHERE id = $1 AND status = 'cancelled'
      RETURNING id`,
    [jobId]
  );
  if (rows.length === 0) {
    return { ok: false, reason: "Only a cancelled booking can be reinstated." };
  }
  return { ok: true };
}

/**
 * A live booking at the same postcode for the same slot, made in the last
 * hour. Almost always the same customer booking again — typically after
 * mistyping their phone number, which also slips past the per-contact rate
 * limit because the contact details changed. The online form refuses these;
 * the office can still book whatever it likes by phone.
 */
export async function findRecentDuplicate(
  postcode: string,
  slotDate: string,
  slotWindow: string
): Promise<{ ref: string } | null> {
  return queryOne<{ ref: string }>(
    `SELECT ref FROM jobs
      WHERE postcode = $1 AND slot_date = $2::date AND slot_window = $3
        AND status <> 'cancelled'
        AND created_at > now() - interval '60 minutes'
      ORDER BY created_at DESC LIMIT 1`,
    [postcode, slotDate, slotWindow]
  );
}

/** Put an unfilled job back out to the market. Cancelled ones are reinstated
 *  (quietly) first — that's the step the office chooses to make noise after. */
export async function rebroadcastJob(jobId: number): Promise<number> {
  const job = await getJob(jobId);
  if (!job || job.status === "cancelled" || job.status === "completed") return 0;
  await query(
    `UPDATE jobs
        SET status = 'offered', cleaner_id = NULL, accepted_at = NULL,
            cancelled_at = NULL, cancel_reason = '', cancelled_by = '',
            late_cancellation = false,
            held_for_cleaner_id = NULL, held_until = NULL
      WHERE id = $1`,
    [jobId]
  );
  await query(`DELETE FROM job_offers WHERE job_id = $1`, [jobId]);
  return broadcastJob(jobId, job.outward, job.slot_date, job.slot_window);
}

// -------------------------------------------------------------------- jobs --

export async function getJob(id: number): Promise<Job | null> {
  return queryOne<Job>(`SELECT ${JOB_COLUMNS} FROM jobs j WHERE j.id = $1`, [id]);
}

export async function getJobByRef(ref: string): Promise<Job | null> {
  return queryOne<Job>(`SELECT ${JOB_COLUMNS} FROM jobs j WHERE j.ref = $1`, [
    ref,
  ]);
}

/** Live offers a cleaner can still accept. */
/** A job as it appears to a cleaner deciding whether to accept it. */
export type JobOffer = Pick<
  Job,
  | "id"
  | "ref"
  | "outward"
  | "town"
  | "slot_date"
  | "slot_window"
  | "items"
  | "notes"
  | "parking"
  | "total_pence"
  | "commission_pct"
  | "commission_pence"
  | "status"
>;

export async function listOffersForCleaner(
  cleanerId: number
): Promise<JobOffer[]> {
  return query<JobOffer>(
    `SELECT ${OFFER_COLUMNS}
       FROM jobs j
       JOIN job_offers o ON o.job_id = j.id AND o.cleaner_id = $1
      WHERE j.status = 'offered'
        AND o.response IS NULL
        AND j.slot_date >= CURRENT_DATE
      ORDER BY j.slot_date, j.slot_window`,
    [cleanerId]
  );
}

export async function listJobsForCleaner(
  cleanerId: number,
  statuses: string[]
): Promise<Job[]> {
  return query<Job>(
    `SELECT ${JOB_COLUMNS}
       FROM jobs j
      WHERE j.cleaner_id = $1 AND j.status = ANY($2)
      ORDER BY j.slot_date DESC, j.slot_window`,
    [cleanerId, statuses]
  );
}

export type JobFilters = {
  status?: string;
  /** Inclusive slot-date bounds, YYYY-MM-DD. */
  from?: string;
  to?: string;
  /** Matches reference, customer name, postcode, town or cleaner name. */
  q?: string;
  /** Restrict to one cleaner. Always forced server-side, never from input. */
  cleanerId?: number;
  /**
   * Coarser than status: "outstanding" is anything not finished, "attention"
   * is anything whose slot has passed without being completed or cancelled —
   * the jobs that quietly go wrong because nobody marked them done.
   */
  group?: "outstanding" | "attention";
  /**
   * "soonest"/"latest" order by the slot; "newest" orders by when the booking
   * was taken, which is a different question and the one you ask when
   * something has just come in.
   */
  sort?: "soonest" | "latest" | "newest";
  limit?: number;
};

export type JobRow = Job & { cleaner_name: string | null; offers: number };

/** Build the WHERE clause shared by the list and its totals. */
function jobFilterClause(filters: JobFilters): {
  where: string;
  params: unknown[];
} {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters.status) {
    params.push(filters.status);
    clauses.push(`j.status = $${params.length}`);
  }
  if (filters.from) {
    params.push(filters.from);
    clauses.push(`j.slot_date >= $${params.length}::date`);
  }
  if (filters.to) {
    params.push(filters.to);
    clauses.push(`j.slot_date <= $${params.length}::date`);
  }
  if (filters.group === "outstanding") {
    clauses.push(`j.status NOT IN ('completed', 'cancelled')`);
  }
  if (filters.group === "attention") {
    clauses.push(
      `j.status NOT IN ('completed', 'cancelled') AND j.slot_date < CURRENT_DATE`
    );
  }
  if (filters.cleanerId) {
    params.push(filters.cleanerId);
    clauses.push(`j.cleaner_id = $${params.length}`);
  }
  if (filters.q) {
    params.push(`%${filters.q.toLowerCase()}%`);
    const n = params.length;
    const parts = [
      `lower(j.ref) LIKE $${n}`,
      `lower(j.customer_name) LIKE $${n}`,
      `lower(j.postcode) LIKE $${n}`,
      `lower(j.town) LIKE $${n}`,
      `EXISTS (SELECT 1 FROM cleaners cf
                WHERE cf.id = j.cleaner_id
                  AND (lower(cf.name) LIKE $${n}
                    OR lower(cf.business_name) LIKE $${n}))`,
    ];
    // Phone search, digits-normalised on both sides so "07709", "+44 7709"
    // and "990 749" all find the same customer. "+447..." also matches rows
    // stored as "07..." by comparing against the 44-stripped form too.
    const digits = filters.q.replace(/[^0-9]/g, "");
    if (digits.length >= 4) {
      const stripped = digits.startsWith("44") ? digits.slice(2) : digits;
      params.push(`%${digits}%`);
      parts.push(
        `regexp_replace(j.customer_phone, '[^0-9]', '', 'g') LIKE $${params.length}`
      );
      if (stripped !== digits) {
        params.push(`%${stripped}%`);
        parts.push(
          `regexp_replace(j.customer_phone, '[^0-9]', '', 'g') LIKE $${params.length}`
        );
      }
    }
    clauses.push(`(${parts.join(" OR ")})`);
  }

  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

export async function listJobs(filters: JobFilters = {}): Promise<JobRow[]> {
  const { where, params } = jobFilterClause(filters);
  params.push(Math.min(filters.limit ?? 300, 1000));

  return query<JobRow>(
    `SELECT ${JOB_COLUMNS},
            c.name AS cleaner_name,
            (SELECT count(*)::int FROM job_offers o WHERE o.job_id = j.id) AS offers
       FROM jobs j
       LEFT JOIN cleaners c ON c.id = j.cleaner_id
      ${where}
      ORDER BY ${
        filters.sort === "newest"
          ? "j.created_at DESC"
          : `j.slot_date ${filters.sort === "soonest" ? "ASC" : "DESC"}, j.created_at DESC`
      }
      LIMIT $${params.length}`,
    params
  );
}

/** Totals for whatever the current filter selects. */
export async function jobTotals(
  filters: JobFilters = {}
): Promise<{ jobs: number; value_pence: number; commission_pence: number }> {
  const { where, params } = jobFilterClause(filters);
  const row = await queryOne<{
    jobs: number;
    value_pence: number;
    commission_pence: number;
  }>(
    // Cancelled and unfilled jobs are real history but not real money, and
    // commission is only ever earned on completed work — summing everything
    // showed income that will never arrive.
    `SELECT count(*)::int AS jobs,
            COALESCE(sum(j.total_pence)
              FILTER (WHERE j.status NOT IN ('cancelled', 'unfilled')), 0)::int
              AS value_pence,
            COALESCE(sum(j.commission_pence)
              FILTER (WHERE j.status = 'completed'), 0)::int
              AS commission_pence
       FROM jobs j ${where}`,
    params
  );
  return row ?? { jobs: 0, value_pence: 0, commission_pence: 0 };
}

/** Counts per status for the filter tabs, respecting date and search. */
export async function jobStatusCounts(
  filters: JobFilters = {}
): Promise<Record<string, number>> {
  // Counts ignore status and group so the tabs always show what's behind them,
  // not what's left after the tab you're already on.
  const { where, params } = jobFilterClause({
    ...filters,
    status: undefined,
    group: undefined,
  });
  const rows = await query<{
    status: string;
    n: number;
    overdue: number;
  }>(
    `SELECT j.status, count(*)::int AS n,
            count(*) FILTER (
              WHERE j.status NOT IN ('completed','cancelled')
                AND j.slot_date < CURRENT_DATE
            )::int AS overdue
       FROM jobs j ${where} GROUP BY j.status`,
    params
  );

  const counts = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  counts.__outstanding = rows
    .filter((r) => !["completed", "cancelled"].includes(r.status))
    .reduce((sum, r) => sum + r.n, 0);
  counts.__attention = rows.reduce((sum, r) => sum + r.overdue, 0);
  counts.__all = rows.reduce((sum, r) => sum + r.n, 0);
  return counts;
}

// ------------------------------------------------------------- commissions --

/** Completed jobs not yet on any commission invoice. */
export async function listUninvoicedCommission(): Promise<
  { cleaner_id: number; cleaner_name: string; jobs: number; total_pence: number }[]
> {
  return query(
    `SELECT j.cleaner_id,
            c.name AS cleaner_name,
            count(*)::int AS jobs,
            sum(j.commission_pence)::int AS total_pence
       FROM jobs j
       JOIN cleaners c ON c.id = j.cleaner_id
      WHERE j.status = 'completed'
        AND j.commission_pence > 0
        AND NOT EXISTS (
          SELECT 1 FROM commission_invoice_lines l WHERE l.job_id = j.id
        )
      GROUP BY j.cleaner_id, c.name
      ORDER BY sum(j.commission_pence) DESC`
  );
}

/**
 * Raise one commission invoice per cleaner covering every completed job that
 * isn't already invoiced. The unique index on lines.job_id makes double-billing
 * impossible even if this is run twice.
 */
export type RaisedInvoice = {
  id: number;
  ref: string;
  cleanerId: number;
  totalPence: number;
  jobs: number;
  /** Square checkout link, when one could be created. */
  paymentUrl?: string;
  /** Why there is no link, for the morning's admin alert. */
  linkError?: string;
};

export async function generateCommissionInvoices(
  periodStart: string,
  periodEnd: string
): Promise<RaisedInvoice[]> {
  const pending = await listUninvoicedCommission();
  const created: RaisedInvoice[] = [];

  for (const group of pending) {
    // Three queries per cleaner regardless of how many jobs they completed.
    // This previously inserted one line at a time, so a busy week meant a
    // query per job and the weekly run grew with volume until it would
    // eventually outlast the serverless timeout.
    const invoice = await queryOne<{ id: number }>(
      `INSERT INTO commission_invoices
         (ref, cleaner_id, period_start, period_end, total_pence)
       VALUES ($1,$2,$3::date,$4::date,0) RETURNING id`,
      [makeRef("CI"), group.cleaner_id, periodStart, periodEnd]
    );
    if (!invoice) continue;

    // Selected straight from jobs rather than round-tripped through the app.
    // The unique index on job_id means a job can never land on two invoices,
    // even if this runs twice.
    const lines = await query<{ amount_pence: number }>(
      `INSERT INTO commission_invoice_lines (invoice_id, job_id, amount_pence)
       SELECT $1, j.id, j.commission_pence
         FROM jobs j
        WHERE j.status = 'completed'
          AND j.cleaner_id = $2
          AND j.commission_pence > 0
          AND NOT EXISTS (
            SELECT 1 FROM commission_invoice_lines l WHERE l.job_id = j.id
          )
       ON CONFLICT (job_id) DO NOTHING
       RETURNING amount_pence`,
      [invoice.id, group.cleaner_id]
    );

    // Another run may have claimed the jobs in between — don't leave an empty
    // invoice behind.
    if (lines.length === 0) {
      await query(`DELETE FROM commission_invoices WHERE id = $1`, [invoice.id]);
      continue;
    }

    const total = lines.reduce((sum, line) => sum + line.amount_pence, 0);
    const saved = await queryOne<{ ref: string }>(
      `UPDATE commission_invoices SET total_pence = $2 WHERE id = $1
       RETURNING ref`,
      [invoice.id, total]
    );

    const link = await attachPaymentLink({
      invoiceId: invoice.id,
      ref: saved!.ref,
      totalPence: total,
      cleanerName: group.cleaner_name,
    });

    created.push({
      id: invoice.id,
      ref: saved!.ref,
      cleanerId: group.cleaner_id,
      totalPence: total,
      jobs: lines.length,
      paymentUrl: link.url,
      linkError: link.error,
    });
  }

  return created;
}

/**
 * Give one invoice a Square checkout link, if Square is switched on.
 *
 * A link that can't be created must never cost the cleaner their invoice: the
 * bill stands, the reason is written to the row, and the message falls back to
 * the invoice page and bank transfer exactly as it did before Square existed.
 */
async function attachPaymentLink(input: {
  invoiceId: number;
  ref: string;
  totalPence: number;
  cleanerName: string;
}): Promise<{ url?: string; error?: string }> {
  if (!squareEnabled()) return {};

  try {
    const link = await createPaymentLink({
      invoiceRef: input.ref,
      amountPence: input.totalPence,
      description: `commission, ${input.cleanerName}`,
    });
    await query(
      `UPDATE commission_invoices
          SET payment_url = $2, square_order_id = $3, payment_link_error = ''
        WHERE id = $1`,
      [input.invoiceId, link.url, link.orderId]
    );
    return { url: link.url };
  } catch (error) {
    const message = String((error as Error)?.message ?? error).slice(0, 300);
    await query(
      `UPDATE commission_invoices SET payment_link_error = $2 WHERE id = $1`,
      [input.invoiceId, message]
    );
    console.error(`Square payment link failed for ${input.ref}`, error);
    return { error: message };
  }
}

/**
 * Raise an invoice by hand, for an amount that isn't the sum of job lines.
 *
 * Needed for the things the nightly run cannot know about: a correction, a
 * one-off charge, or a small test payment. It carries no lines, which is why
 * the reason is mandatory — a cleaner receiving a bare amount with no job list
 * and no explanation will reasonably assume it is a mistake.
 *
 * `recalcInvoice` only ever runs when a line is removed, and this invoice has
 * none, so nothing can later recalculate its total down to zero.
 */
export async function createManualInvoice(input: {
  cleanerId: number;
  amountPence: number;
  reason: string;
}): Promise<{ ok: boolean; reason?: string; ref?: string; paymentUrl?: string }> {
  const amount = Math.round(Number(input.amountPence));
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, reason: "Enter an amount greater than zero." };
  }
  if (!input.reason.trim()) {
    return { ok: false, reason: "Say what the invoice is for." };
  }

  const cleaner = await getCleaner(input.cleanerId);
  if (!cleaner) return { ok: false, reason: "Cleaner not found." };

  const today = new Date().toISOString().slice(0, 10);
  const invoice = await queryOne<{ id: number; ref: string }>(
    `INSERT INTO commission_invoices
       (ref, cleaner_id, period_start, period_end, total_pence, manual_reason)
     VALUES ($1,$2,$3::date,$3::date,$4,$5) RETURNING id, ref`,
    [makeRef("CI"), input.cleanerId, today, amount, input.reason.trim()]
  );
  if (!invoice) return { ok: false, reason: "Couldn't create that invoice." };

  const link = await attachPaymentLink({
    invoiceId: invoice.id,
    ref: invoice.ref,
    totalPence: amount,
    cleanerName: cleaner.name,
  });

  await notifyInvoiceRaised(
    {
      id: invoice.id,
      ref: invoice.ref,
      cleanerId: input.cleanerId,
      totalPence: amount,
      jobs: 0,
      paymentUrl: link.url,
    },
    formatCommissionDueBy()
  );

  return { ok: true, ref: invoice.ref, paymentUrl: link.url };
}

/**
 * Give an invoice that hasn't got one a Square link, after the event.
 *
 * Invoices raised before Square was switched on have no link, and chasing or
 * reissuing one would otherwise send a cleaner to bank details when a card
 * link is now perfectly possible. Safe to call repeatedly: the invoice
 * reference is the idempotency key, so Square hands back the same link rather
 * than opening a second way to pay the same bill.
 */
export async function ensurePaymentLink(
  invoiceId: number
): Promise<{ url?: string; error?: string }> {
  if (!squareEnabled()) return {};

  const invoice = await queryOne<{
    id: number;
    ref: string;
    total_pence: number;
    status: string;
    payment_url: string;
    cleaner_name: string;
  }>(
    `SELECT i.id, i.ref, i.total_pence, i.status, i.payment_url,
            c.name AS cleaner_name
       FROM commission_invoices i
       JOIN cleaners c ON c.id = i.cleaner_id
      WHERE i.id = $1`,
    [invoiceId]
  );
  if (!invoice) return { error: "Invoice not found." };
  // Only an unpaid invoice should ever grow a way to pay it.
  if (invoice.status !== "issued") return {};
  if (invoice.payment_url.trim()) return { url: invoice.payment_url };

  return attachPaymentLink({
    invoiceId: invoice.id,
    ref: invoice.ref,
    totalPence: invoice.total_pence,
    cleanerName: invoice.cleaner_name,
  });
}

/**
 * Mark an invoice paid from a Square payment, matched on the order id Square
 * gave us when the link was made.
 *
 * Matching on the order id rather than anything in the payment note is the
 * point: a note is free text a payer controls, so trusting it would let anyone
 * clear anyone's commission by typing a reference.
 *
 * Idempotent — a redelivered or repeated payment event finds the invoice
 * already paid and writes nothing.
 */
export async function markInvoicePaidBySquare(input: {
  orderId: string;
  paymentId: string;
}): Promise<{
  found: boolean;
  alreadyPaid: boolean;
  ref?: string;
  cleanerId?: number;
  totalPence?: number;
}> {
  const invoice = await queryOne<{
    id: number;
    ref: string;
    cleaner_id: number;
    total_pence: number;
    status: string;
  }>(
    `SELECT id, ref, cleaner_id, total_pence, status
       FROM commission_invoices WHERE square_order_id = $1`,
    [input.orderId]
  );
  if (!invoice) return { found: false, alreadyPaid: false };

  const paid = await query<{ id: number }>(
    `UPDATE commission_invoices
        SET status = 'paid', paid_at = now(), square_payment_id = $2
      WHERE id = $1 AND status <> 'paid'
      RETURNING id`,
    [invoice.id, input.paymentId]
  );

  // A card payment that clears the last overdue invoice lifts an automatic
  // pause on the spot — the cleaner shouldn't wait for the office to notice.
  if (paid.length > 0) {
    await unpauseIfSettled(invoice.cleaner_id);
  }

  return {
    found: true,
    alreadyPaid: paid.length === 0,
    ref: invoice.ref,
    cleanerId: invoice.cleaner_id,
    totalPence: invoice.total_pence,
  };
}

/**
 * Claim a Square webhook event id. False means it has been seen before, so
 * the caller must do nothing: Square retries until it gets a 2xx.
 */
export async function recordSquareEvent(eventId: string): Promise<boolean> {
  const row = await queryOne<{ event_id: string }>(
    `INSERT INTO square_events (event_id) VALUES ($1)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [eventId]
  );
  return row !== null;
}

/**
 * Give an event id back after a failure, so Square's retry is treated as new.
 *
 * Without this, a claimed event whose processing then threw would be dropped
 * on every redelivery and the payment would sit unrecorded forever. Safe to
 * pair with the claim because marking an invoice paid is itself idempotent.
 */
export async function releaseSquareEvent(eventId: string): Promise<void> {
  await query(`DELETE FROM square_events WHERE event_id = $1`, [eventId]);
}

/** Invoices raised today that never got a payment link — one morning glance. */
export async function listInvoicesWithoutLink(): Promise<
  { ref: string; cleaner_name: string; total_pence: number; payment_link_error: string }[]
> {
  return query(
    `SELECT i.ref, c.name AS cleaner_name, i.total_pence, i.payment_link_error
       FROM commission_invoices i
       JOIN cleaners c ON c.id = i.cleaner_id
      WHERE i.payment_link_error <> ''
        AND i.status = 'issued'
      ORDER BY i.issued_at DESC
      LIMIT 50`
  );
}

/** Tell a cleaner their commission invoice has been raised. */
export async function notifyInvoiceRaised(
  invoice: RaisedInvoice,
  dueBy: string
): Promise<void> {
  const cleaner = await getCleaner(invoice.cleanerId);
  if (!cleaner) return;

  // Read back rather than trusting the caller: a reissue builds a RaisedInvoice
  // by hand and would otherwise send a cleaner to the invoice page when a card
  // link already exists. With Square off this is always empty, so the message
  // is byte-for-byte what it was before.
  const stored = await queryOne<{ payment_url: string }>(
    `SELECT payment_url FROM commission_invoices WHERE id = $1`,
    [invoice.id]
  );
  const invoicePage = `${siteUrl()}/pro/invoices/${invoice.ref}`;
  const payLink = stored?.payment_url?.trim() || invoice.paymentUrl?.trim() || "";

  // The consequence rides along with the invoice rather than living only in
  // the terms somebody read once at sign-up.
  await notifyCleaner(cleaner, {
    subject: `Commission ${invoice.ref} — ${gbpShort(invoice.totalPence)}, due ${dueBy}`,
    body:
      `${cleaner.name}, here is today's commission.\n\n` +
      `Invoice: ${invoice.ref}\n` +
      `Jobs completed: ${invoice.jobs}\n` +
      `Commission due: ${gbpShort(invoice.totalPence)}\n` +
      `Payable by: ${dueBy} (48 hours from the clean)\n\n` +
      (payLink
        ? `Pay by card here:\n${payLink}\n\n` +
          `Or view the invoice and bank details:\n${invoicePage}\n\n`
        : `View or pay it here:\n${invoicePage}\n\n`) +
      `${COMMISSION_ENFORCEMENT}`,
    smsBody:
      `Commission ${invoice.ref}: ${gbpShort(invoice.totalPence)} for ` +
      `${invoice.jobs} job${invoice.jobs === 1 ? "" : "s"} today, due ${dueBy}. ` +
      `${payLink ? `Pay by card: ${payLink}` : invoicePage}`,
  });
}

export type InvoiceRow = {
  id: number;
  ref: string;
  cleaner_id: number;
  cleaner_name: string;
  period_start: string;
  period_end: string;
  total_pence: number;
  status: string;
  issued_at: string;
  paid_at: string | null;
  chased_at: string | null;
  days_old: number;
  jobs: number;
  payment_url: string;
  square_payment_id: string | null;
  payment_link_error: string;
  /** Set only on an invoice raised by hand, which has no job lines. */
  manual_reason: string;
};

export async function listInvoices(cleanerId?: number): Promise<InvoiceRow[]> {
  return query<InvoiceRow>(
    `SELECT i.id, i.ref, i.cleaner_id, c.name AS cleaner_name,
            to_char(i.period_start, 'YYYY-MM-DD') AS period_start,
            to_char(i.period_end,   'YYYY-MM-DD') AS period_end,
            i.total_pence, i.status,
            to_char(i.issued_at, 'YYYY-MM-DD') AS issued_at,
            to_char(i.paid_at,   'YYYY-MM-DD') AS paid_at,
            to_char(i.chased_at, 'YYYY-MM-DD') AS chased_at,
            i.payment_url, i.square_payment_id, i.payment_link_error,
            i.manual_reason,
            (current_date - i.issued_at::date)::int AS days_old,
            (SELECT count(*)::int FROM commission_invoice_lines l
              WHERE l.invoice_id = i.id) AS jobs
       FROM commission_invoices i
       JOIN cleaners c ON c.id = i.cleaner_id
      ${cleanerId ? "WHERE i.cleaner_id = $1" : ""}
      ORDER BY i.issued_at DESC`,
    cleanerId ? [cleanerId] : []
  );
}

export async function setInvoiceStatus(
  id: number,
  status: "issued" | "paid" | "void"
): Promise<void> {
  const row = await queryOne<{ cleaner_id: number }>(
    `UPDATE commission_invoices
        SET status = $2, paid_at = CASE WHEN $2 = 'paid' THEN now() ELSE NULL END
      WHERE id = $1
      RETURNING cleaner_id`,
    [id, status]
  );
  // Settling the last overdue invoice lifts an automatic pause on its own.
  if (row && status !== "issued") {
    await unpauseIfSettled(row.cleaner_id);
  }
}

/**
 * Text the cleaner a payment reminder for one unpaid invoice, and stamp when
 * so the office can see it's been chased and when.
 */
export async function chaseInvoice(
  invoiceId: number
): Promise<{ ok: boolean; reason?: string }> {
  const invoice = await queryOne<{
    id: number;
    ref: string;
    cleaner_id: number;
    total_pence: number;
    status: string;
    issued_at: string;
  }>(
    `SELECT id, ref, cleaner_id, total_pence, status,
            to_char(issued_at, 'DD Mon') AS issued_at
       FROM commission_invoices WHERE id = $1`,
    [invoiceId]
  );
  if (!invoice) return { ok: false, reason: "Invoice not found." };
  if (invoice.status !== "issued") {
    return { ok: false, reason: "Only an unpaid invoice can be chased." };
  }
  const cleaner = await getCleaner(invoice.cleaner_id);
  if (!cleaner) return { ok: false, reason: "Cleaner not found." };

  // An invoice raised before Square was switched on has no link yet. Making
  // one now is the difference between a chase they can act on in ten seconds
  // and a chase that asks them to go and find their banking app.
  const link = await ensurePaymentLink(invoice.id);
  const invoicePage = `${siteUrl()}/pro/invoices/${invoice.ref}`;

  await notifyCleaner(cleaner, {
    subject: `Reminder — commission invoice ${invoice.ref} is unpaid`,
    body:
      `${firstName(cleaner.name)}, a reminder that commission invoice ` +
      `${invoice.ref} for ${gbpShort(invoice.total_pence)} (issued ${invoice.issued_at}) ` +
      `is still unpaid.\n\n` +
      (link.url
        ? `Pay by card here:\n${link.url}\n\nOr see the job list and bank details:\n${invoicePage}\n\n`
        : `The details and job list are on your dashboard:\n${invoicePage}\n\n`) +
      `If you've already paid, ignore this — it can take a day to be marked.`,
    smsBody: link.url
      ? `Fresh For Less: commission ${invoice.ref} (${gbpShort(invoice.total_pence)}) ` +
        `is still unpaid. Pay by card: ${link.url}`
      : `Fresh For Less: commission invoice ${invoice.ref} ` +
        `(${gbpShort(invoice.total_pence)}, issued ${invoice.issued_at}) is still ` +
        `unpaid. Details: ${invoicePage}`,
  });
  await query(`UPDATE commission_invoices SET chased_at = now() WHERE id = $1`, [
    invoiceId,
  ]);
  return { ok: true };
}

/** Keep an invoice's total equal to the lines it actually has. */
async function recalcInvoice(invoiceId: number): Promise<number> {
  const row = await queryOne<{ total: number; lines: number }>(
    `SELECT COALESCE(sum(amount_pence), 0)::int AS total, count(*)::int AS lines
       FROM commission_invoice_lines WHERE invoice_id = $1`,
    [invoiceId]
  );
  const total = row?.total ?? 0;
  await query(
    `UPDATE commission_invoices
        SET total_pence = $2,
            status = CASE WHEN $3 = 0 THEN 'void' ELSE status END
      WHERE id = $1`,
    [invoiceId, total, row?.lines ?? 0]
  );
  return total;
}

/**
 * Take one job off an invoice and re-total it.
 *
 * Used when a job shouldn't have been billed — most often a cancellation that
 * arrived after the Monday run. Removing the line frees the job to be invoiced
 * again later if it turns out it was done after all, because the unique index
 * that prevents double-billing is on the line, not the job.
 *
 * An invoice with nothing left on it becomes void rather than a £0 bill.
 */
export async function removeInvoiceLine(
  invoiceId: number,
  jobRef: string
): Promise<{ ok: boolean; reason?: string; total?: number; voided?: boolean }> {
  const invoice = await queryOne<{ status: string }>(
    `SELECT status FROM commission_invoices WHERE id = $1`,
    [invoiceId]
  );
  if (!invoice) return { ok: false, reason: "That invoice no longer exists." };
  if (invoice.status === "paid") {
    return {
      ok: false,
      reason: "That invoice is marked paid — mark it unpaid first if it needs changing.",
    };
  }

  const removed = await query<{ job_id: number }>(
    `DELETE FROM commission_invoice_lines l
      USING jobs j
      WHERE l.invoice_id = $1 AND l.job_id = j.id AND j.ref = $2
      RETURNING l.job_id`,
    [invoiceId, jobRef.toUpperCase()]
  );
  if (removed.length === 0) {
    return { ok: false, reason: "That job isn't on this invoice." };
  }

  const total = await recalcInvoice(invoiceId);
  return { ok: true, total, voided: total === 0 };
}

/**
 * Drop a job from any unpaid invoice it sits on.
 *
 * Cancellations normally arrive before the Monday run and never reach an
 * invoice at all. When one arrives after, the cleaner would otherwise be
 * billed commission on work that never happened.
 */
export async function dropJobFromInvoices(
  jobId: number
): Promise<{ removed: boolean; invoiceRef?: string }> {
  const line = await queryOne<{ invoice_id: number; ref: string; status: string }>(
    `SELECT l.invoice_id, i.ref, i.status
       FROM commission_invoice_lines l
       JOIN commission_invoices i ON i.id = l.invoice_id
      WHERE l.job_id = $1`,
    [jobId]
  );
  if (!line || line.status === "paid") return { removed: false };

  await query(`DELETE FROM commission_invoice_lines WHERE job_id = $1`, [jobId]);
  await recalcInvoice(line.invoice_id);
  return { removed: true, invoiceRef: line.ref };
}

// ----------------------------------------------------------- notifications --

/**
 * Send a free-text message to one cleaner and record it in the thread.
 *
 * Deliberately ignores the cleaner's notify_sms preference: that flag governs
 * automated job broadcasts, not a direct reply from a human who is mid-
 * conversation with them.
 */
export async function textCleaner(
  cleanerId: number,
  body: string
): Promise<{ ok: boolean; reason?: string }> {
  const cleaner = await getCleaner(cleanerId);
  if (!cleaner) return { ok: false, reason: "That cleaner no longer exists." };

  const mobile = toE164(cleaner.phone);
  if (!mobile || !isMobile(cleaner.phone)) {
    return {
      ok: false,
      reason: `${cleaner.name} has no mobile number on file, so they can't be texted.`,
    };
  }

  await notify({
    channel: "sms",
    recipient: mobile,
    subject: `Message to ${cleaner.name}`,
    body,
  });
  return { ok: true };
}

/** Approved cleaners covering any of the given outward codes, for a broadcast. */
export async function approvedCleanersCovering(
  outwards: string[]
): Promise<{ id: number; name: string }[]> {
  if (outwards.length === 0) return [];
  return query<{ id: number; name: string }>(
    `SELECT DISTINCT c.id, c.name
       FROM cleaners c
       JOIN cleaner_areas a ON a.cleaner_id = c.id
      WHERE c.status = 'approved' AND a.outward = ANY($1::text[])
      ORDER BY c.name`,
    [outwards]
  );
}

/**
 * Text the customer on a job.
 *
 * Keyed on the job rather than the person: there is no customer account, and
 * the same household booking twice is two separate jobs with their own detail.
 */
export async function textCustomer(
  jobId: number,
  body: string
): Promise<{ ok: boolean; reason?: string }> {
  const job = await getJob(jobId);
  if (!job) return { ok: false, reason: "That job no longer exists." };

  const mobile = toE164(job.customer_phone);
  if (!mobile || !isMobile(job.customer_phone)) {
    return {
      ok: false,
      reason: `${job.customer_name} has a landline on file, so they can't be texted.`,
    };
  }

  await notify({
    channel: "sms",
    recipient: mobile,
    subject: `Message to ${job.customer_name} (${job.ref})`,
    body,
    jobId,
  });
  return { ok: true };
}

/** A free-hand text to someone who priced up but hasn't booked. */
export async function textQuoteCustomer(
  quoteId: number,
  body: string
): Promise<{ ok: boolean; reason?: string; name?: string }> {
  const quote = await queryOne<{ customer_name: string; customer_phone: string }>(
    `SELECT customer_name, customer_phone FROM quotes WHERE id = $1`,
    [quoteId]
  );
  if (!quote) return { ok: false, reason: "That quote no longer exists." };

  const mobile = toE164(quote.customer_phone);
  if (!mobile || !isMobile(quote.customer_phone)) {
    return { ok: false, reason: "No textable mobile on this quote." };
  }

  await notify({
    channel: "sms",
    recipient: mobile,
    subject: `Message to ${quote.customer_name || "quote lead"} (quote)`,
    body,
  });
  return { ok: true, name: quote.customer_name };
}

/** Every message to or from one job's customer, oldest first. */
export async function getCustomerThread(jobId: number): Promise<
  {
    id: number;
    direction: string;
    body: string;
    created_at: string;
    sent_at: string | null;
    error: string | null;
  }[]
> {
  const job = await getJob(jobId);
  if (!job) return [];
  const digits = job.customer_phone.replace(/[^0-9]/g, "").slice(-9);
  if (!digits) return [];
  return query(
    `SELECT id, direction, body, created_at, sent_at, error
       FROM notifications
      WHERE channel = 'sms'
        AND regexp_replace(recipient, '[^0-9]', '', 'g') LIKE $1
      ORDER BY created_at ASC
      LIMIT 200`,
    [`%${digits}`]
  );
}

/** Customers worth showing in the message list — most recent booking first. */
export async function listCustomerThreads(limit = 40): Promise<
  { job_id: number; ref: string; customer_name: string; customer_phone: string;
    slot_date: string; status: string; replies: number }[]
> {
  return query(
    `SELECT DISTINCT ON (regexp_replace(j.customer_phone, '[^0-9]', '', 'g'))
            j.id AS job_id, j.ref, j.customer_name, j.customer_phone,
            to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date, j.status,
            (SELECT count(*)::int FROM notifications n
              WHERE n.direction = 'in'
                AND regexp_replace(n.recipient, '[^0-9]', '', 'g')
                    LIKE '%' || right(regexp_replace(j.customer_phone, '[^0-9]', '', 'g'), 9)
            ) AS replies
       FROM jobs j
      WHERE j.status <> 'cancelled'
      ORDER BY regexp_replace(j.customer_phone, '[^0-9]', '', 'g'), j.created_at DESC
      LIMIT $1`,
    [limit]
  );
}

/** Record a reply that arrived from a cleaner's handset. */
export async function recordInboundSms(input: {
  from: string;
  body: string;
  providerId: string;
}): Promise<{ cleanerId: number | null; jobId: number | null; duplicate: boolean }> {
  const from = toE164(input.from) ?? input.from;
  const cleaner = await queryOne<{ id: number; name: string }>(
    `SELECT id, name FROM cleaners
      WHERE regexp_replace(phone, '[^0-9]', '', 'g') LIKE $1
      ORDER BY id LIMIT 1`,
    // Match on the last 9 digits: stored numbers vary between 07…, +447… and
    // spaced formats, but the trailing digits are the same either way.
    [`%${from.replace(/[^0-9]/g, "").slice(-9)}`]
  );

  // Not a cleaner? It may be a customer replying about their booking.
  const job = cleaner
    ? // A cleaner's reply is almost always about the job they're holding:
      // the next accepted slot, falling back to their most recent job.
      await queryOne<{ id: number; ref: string; customer_name: string }>(
        `SELECT id, ref, customer_name FROM jobs
          WHERE cleaner_id = $1
          ORDER BY (status = 'accepted') DESC,
                   CASE WHEN status = 'accepted' THEN slot_date END ASC,
                   created_at DESC
          LIMIT 1`,
        [cleaner.id]
      )
    : await queryOne<{ id: number; ref: string; customer_name: string }>(
        `SELECT id, ref, customer_name FROM jobs
          WHERE regexp_replace(customer_phone, '[^0-9]', '', 'g') LIKE $1
          ORDER BY created_at DESC LIMIT 1`,
        [`%${from.replace(/[^0-9]/g, "").slice(-9)}`]
      );

  const subject = cleaner
    ? `Reply from ${cleaner.name}${job ? ` (${job.ref})` : ""}`
    : job
      ? `Reply from ${job.customer_name} (${job.ref})`
      : "Reply from an unknown number";

  const row = await queryOne<{ id: number }>(
    `INSERT INTO notifications
       (channel, direction, recipient, subject, body, provider_id, job_id)
     VALUES ('sms', 'in', $1, $2, $3, $4, $5)
     ON CONFLICT (provider_id) WHERE provider_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [from, subject, input.body, input.providerId, job?.id ?? null]
  );

  return {
    cleanerId: cleaner?.id ?? null,
    jobId: job?.id ?? null,
    duplicate: row === null,
  };
}

/**
 * Everything said about one booking, in one thread: messages tagged with
 * the job plus anything to or from the customer's number, with cleaner
 * traffic named. This is "the conversation under the booking reference".
 */
export async function getJobConversation(jobId: number): Promise<
  {
    id: number;
    direction: string;
    body: string;
    created_at: string;
    sent_at: string | null;
    error: string | null;
    party: string;
    is_customer: boolean;
  }[]
> {
  return query(
    `WITH job AS (SELECT * FROM jobs WHERE id = $1)
     SELECT n.id, n.direction, n.body,
            n.created_at::text AS created_at,
            n.sent_at::text AS sent_at, n.error,
            CASE
              WHEN right(regexp_replace(n.recipient, '[^0-9]', '', 'g'), 9)
                 = right(regexp_replace(job.customer_phone, '[^0-9]', '', 'g'), 9)
                THEN 'Customer'
              ELSE COALESCE(c.name, n.recipient)
            END AS party,
            right(regexp_replace(n.recipient, '[^0-9]', '', 'g'), 9)
              = right(regexp_replace(job.customer_phone, '[^0-9]', '', 'g'), 9)
              AS is_customer
       FROM notifications n
      CROSS JOIN job
       LEFT JOIN LATERAL (
         SELECT c.name FROM cleaners c
          WHERE right(regexp_replace(c.phone, '[^0-9]', '', 'g'), 9)
              = right(regexp_replace(n.recipient, '[^0-9]', '', 'g'), 9)
          LIMIT 1
       ) c ON true
      WHERE n.channel = 'sms'
        AND (n.job_id = job.id
             OR right(regexp_replace(n.recipient, '[^0-9]', '', 'g'), 9)
              = right(regexp_replace(job.customer_phone, '[^0-9]', '', 'g'), 9))
      ORDER BY n.created_at, n.id`,
    [jobId]
  );
}

/** One cleaner's full message history, oldest first. */
export async function getCleanerThread(cleanerId: number): Promise<
  {
    id: number;
    direction: string;
    body: string;
    created_at: string;
    sent_at: string | null;
    error: string | null;
  }[]
> {
  const cleaner = await getCleaner(cleanerId);
  if (!cleaner) return [];
  const digits = cleaner.phone.replace(/[^0-9]/g, "").slice(-9);
  if (!digits) return [];
  return query(
    `SELECT id, direction, body, created_at, sent_at, error
       FROM notifications
      WHERE channel = 'sms'
        AND regexp_replace(recipient, '[^0-9]', '', 'g') LIKE $1
      ORDER BY created_at ASC
      LIMIT 200`,
    [`%${digits}`]
  );
}

/** Replies waiting to be read, newest first — the admin inbox. */
export async function listInboundSms(limit = 50): Promise<
  { id: number; recipient: string; subject: string; body: string; created_at: string }[]
> {
  return query(
    `SELECT id, recipient, subject, body, created_at
       FROM notifications
      WHERE direction = 'in'
      ORDER BY created_at DESC
      LIMIT $1`,
    [limit]
  );
}

/**
 * Inbound texts with the sender worked out, so the inbox reads "Dave
 * (cleaner)" or "Sarah — FFL-ABC123" instead of a bare phone number.
 * Matching is by the last nine digits, same trick the threads use.
 */
export async function listInboundSmsResolved(limit = 30): Promise<
  {
    id: number;
    recipient: string;
    body: string;
    created_at: string;
    cleaner_id: number | null;
    cleaner_name: string | null;
    job_id: number | null;
    job_ref: string | null;
    customer_name: string | null;
  }[]
> {
  return query(
    `SELECT n.id, n.recipient, n.body, n.created_at,
            c.id AS cleaner_id, c.name AS cleaner_name,
            j.id AS job_id, j.ref AS job_ref, j.customer_name
       FROM notifications n
       LEFT JOIN LATERAL (
         SELECT c.id, c.name FROM cleaners c
          WHERE right(regexp_replace(c.phone, '[^0-9]', '', 'g'), 9)
              = right(regexp_replace(n.recipient, '[^0-9]', '', 'g'), 9)
          LIMIT 1
       ) c ON true
       LEFT JOIN LATERAL (
         SELECT j.id, j.ref, j.customer_name FROM jobs j
          WHERE right(regexp_replace(j.customer_phone, '[^0-9]', '', 'g'), 9)
              = right(regexp_replace(n.recipient, '[^0-9]', '', 'g'), 9)
          ORDER BY j.created_at DESC
          LIMIT 1
       ) j ON true
      WHERE n.direction = 'in'
      ORDER BY n.created_at DESC
      LIMIT $1`,
    [limit]
  );
}

/** Last message each way per cleaner, for ordering the sidebar by life. */
export async function listCleanerActivity(): Promise<
  Map<number, { last_at: string; last_direction: string; inbound: number }>
> {
  const rows = await query<{
    cleaner_id: number;
    last_at: string;
    last_direction: string;
    inbound: number;
  }>(
    `SELECT c.id AS cleaner_id,
            max(n.created_at)::text AS last_at,
            (ARRAY_AGG(n.direction ORDER BY n.created_at DESC))[1] AS last_direction,
            count(*) FILTER (WHERE n.direction = 'in'
              AND n.created_at > now() - interval '7 days')::int AS inbound
       FROM cleaners c
       JOIN notifications n
         ON right(regexp_replace(n.recipient, '[^0-9]', '', 'g'), 9)
          = right(regexp_replace(c.phone, '[^0-9]', '', 'g'), 9)
      WHERE n.channel = 'sms'
      GROUP BY c.id`
  );
  return new Map(rows.map((r) => [r.cleaner_id, r]));
}

/** The jobs a cleaner currently holds, to pin above their thread. */
export async function listCleanerActiveJobs(cleanerId: number): Promise<
  { ref: string; slot_date: string; slot_window: string; postcode: string }[]
> {
  return query(
    `SELECT ref, to_char(slot_date, 'YYYY-MM-DD') AS slot_date,
            slot_window, postcode
       FROM jobs
      WHERE cleaner_id = $1 AND status = 'accepted'
      ORDER BY slot_date
      LIMIT 6`,
    [cleanerId]
  );
}

/** Public base URL, used to build tappable links inside SMS. */
const CANONICAL_URL = "https://www.freshforlesscarpetcleaning.co.uk";

/**
 * The base every outgoing link and the Square webhook check is built from.
 *
 * VERCEL_URL is deliberately only consulted off production. It is set on every
 * Vercel deployment, including production, where it holds the one-off
 * deployment hostname rather than the custom domain — so preferring it would
 * quietly build links on a *.vercel.app address and, worse, make the Square
 * webhook hash a URL that cannot match the one registered with Square. Every
 * payment would then fail verification, silently, with the money already
 * taken.
 *
 * So production uses the canonical domain unless MARKETPLACE_BASE_URL
 * overrides it, and only a preview build falls back to its own hostname —
 * which is what previews need, or testers would be sent to the live site.
 */
export function siteUrl(): string {
  const explicit = process.env.MARKETPLACE_BASE_URL;
  if (explicit) return explicit.replace(/\/$/, "");
  if (process.env.VERCEL_ENV === "production") return CANONICAL_URL;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return CANONICAL_URL;
}

/**
 * Every message the platform sends is written here first, then delivered if the
 * relevant provider is configured. With no provider it's still a complete audit
 * trail in /admin, so nothing is silently lost.
 */
export async function notify(input: {
  recipient: string;
  subject: string;
  body: string;
  jobId?: number;
  channel?: "email" | "sms";
}): Promise<void> {
  const channel = input.channel ?? "email";
  const row = await queryOne<{ id: number }>(
    `INSERT INTO notifications (channel, recipient, subject, body, job_id)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [channel, input.recipient, input.subject, input.body, input.jobId ?? null]
  );
  if (!row) return;

  try {
    const delivered =
      channel === "sms"
        ? await sendSms(input.recipient, input.body)
        : await sendEmail(input.recipient, input.subject, input.body);
    if (delivered) {
      await query(`UPDATE notifications SET sent_at = now() WHERE id = $1`, [
        row.id,
      ]);
    }
  } catch (error) {
    await query(`UPDATE notifications SET error = $2 WHERE id = $1`, [
      row.id,
      String((error as Error)?.message ?? error).slice(0, 500),
    ]);
  }
}

/** Returns false (not an error) when no mail provider is configured. */
async function sendEmail(
  to: string,
  subject: string,
  body: string
): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  // RESEND_FROM is the name used elsewhere in Simon's projects — accept either
  // so existing credentials can be copied across without renaming.
  const from = process.env.MARKETPLACE_FROM_EMAIL ?? process.env.RESEND_FROM;
  if (!apiKey || !from) return false;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from, to, subject, text: body }),
  });
  if (!response.ok) throw new Error(await response.text());
  return true;
}

/** Returns false (not an error) when Twilio isn't configured. */
async function sendSms(to: string, body: string): Promise<boolean> {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  // TWILIO_SMS_FROM / TWILIO_PHONE_NUMBER are the names used elsewhere in
  // Simon's projects — accept any of them.
  const from =
    process.env.TWILIO_FROM_NUMBER ??
    process.env.TWILIO_SMS_FROM ??
    process.env.TWILIO_PHONE_NUMBER;
  if (!sid || !token || !from) return false;

  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ From: from, To: to, Body: body }),
    }
  );
  if (!response.ok) throw new Error(await response.text());
  return true;
}

/**
 * Send to one cleaner across whichever channels they've opted into. SMS is the
 * channel that matters for job offers — first-to-accept means delivery speed
 * decides who gets the work — so it goes first and email backs it up.
 */
export async function notifyCleaner(
  cleaner: Pick<Cleaner, "id" | "email" | "phone" | "notify_sms" | "notify_email">,
  input: { subject: string; body: string; smsBody?: string; jobId?: number }
): Promise<void> {
  const mobile = toE164(cleaner.phone);
  if (cleaner.notify_sms && mobile && isMobile(cleaner.phone)) {
    await notify({
      channel: "sms",
      recipient: mobile,
      subject: input.subject,
      body: input.smsBody ?? input.body,
      jobId: input.jobId,
    });
  }
  if (cleaner.notify_email) {
    await notify({
      channel: "email",
      recipient: cleaner.email,
      subject: input.subject,
      body: input.body,
      jobId: input.jobId,
    });
  }
}

/**
 * Transactional messages to a customer about their own booking. Always sent —
 * these are the receipt and the manage link, not marketing.
 */
export async function notifyCustomer(
  job: Pick<Job, "customer_email" | "customer_phone">,
  input: { subject: string; body: string; smsBody?: string; jobId?: number }
): Promise<void> {
  const mobile = toE164(job.customer_phone);
  if (mobile && isMobile(job.customer_phone) && input.smsBody) {
    await notify({
      channel: "sms",
      recipient: mobile,
      subject: input.subject,
      body: input.smsBody,
      jobId: input.jobId,
    });
  }
  // A phone booking may have no email at all; don't queue a message to nowhere.
  if (job.customer_email.trim()) {
    await notify({
      channel: "email",
      recipient: job.customer_email,
      subject: input.subject,
      body: input.body,
      jobId: input.jobId,
    });
  }
}

/**
 * Text the office. Separate from the cleaner broadcast on purpose: the office
 * wants to know a booking landed and whether anyone can take it, which is a
 * different question from "do you want this job".
 */
export async function notifyAdmin(input: {
  subject: string;
  smsBody: string;
  jobId?: number;
}): Promise<void> {
  const settings = await getSettings();
  const mobile = toE164(settings.admin_mobile);
  if (!settings.admin_sms_enabled || !mobile) return;

  await notify({
    channel: "sms",
    recipient: mobile,
    subject: input.subject,
    body: input.smsBody,
    jobId: input.jobId,
  });
}

export async function setNotificationPrefs(
  cleanerId: number,
  prefs: { sms: boolean; email: boolean }
): Promise<void> {
  await query(
    `UPDATE cleaners SET notify_sms = $2, notify_email = $3 WHERE id = $1`,
    [cleanerId, prefs.sms, prefs.email]
  );
}

export async function listNotifications(limit = 50) {
  return query<{
    id: number;
    channel: string;
    recipient: string;
    subject: string;
    created_at: string;
    sent_at: string | null;
    error: string | null;
  }>(
    `SELECT id, channel, recipient, subject,
            to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(sent_at,    'YYYY-MM-DD HH24:MI') AS sent_at,
            error
       FROM notifications ORDER BY id DESC LIMIT $1`,
    [limit]
  );
}

// -------------------------------------------------------------- open slots --

export type OpenSlot = { day: string; am: boolean; pm: boolean };

/**
 * Which half-days in the booking window actually have a cleaner free in this
 * postcode. One query over generate_series rather than a request per date, so
 * the customer is never offered a slot nobody can fill.
 */
export async function getOpenSlots(
  outward: string,
  fromDays: number,
  toDays: number,
  excludeJobId?: number
): Promise<OpenSlot[]> {
  // Where a district has an area cleaner, the calendar is their diary (plus
  // the backup's): a slot another company happens to be free for is not
  // offered, because the job would never be theirs to take. Districts without
  // an area cleaner keep the old rule — anyone covering counts.
  const available = (window: "am" | "pm") => `
    EXISTS (
      SELECT 1
        FROM cleaners c
        JOIN cleaner_areas a  ON a.cleaner_id = c.id AND a.outward = $1
        JOIN cleaner_availability av
          ON av.cleaner_id = c.id
         AND av.weekday = EXTRACT(DOW FROM d.day)
         AND av.${window}
       WHERE c.status = 'approved'
         AND (
           NOT EXISTS (SELECT 1 FROM cleaner_areas p
                        WHERE p.outward = $1 AND p.preferred)
           OR a.preferred OR a.backup
         )
         AND NOT EXISTS (
           SELECT 1 FROM cleaner_blackouts b
            WHERE b.cleaner_id = c.id AND b.day = d.day AND b.${window}
         )
         AND NOT EXISTS (
           SELECT 1 FROM jobs j
            WHERE j.cleaner_id = c.id AND j.slot_date = d.day
              AND j.slot_window = '${window}'
              AND j.status IN ('accepted','completed')
              AND ($4::int IS NULL OR j.id <> $4::int)
         )
    ) AS ${window}`;

  return query<OpenSlot>(
    `WITH days AS (
       SELECT generate_series(
         CURRENT_DATE + ($2::int),
         CURRENT_DATE + ($3::int),
         interval '1 day'
       )::date AS day
     )
     SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
            ${available("am")},
            ${available("pm")}
       FROM days d
      ORDER BY d.day`,
    [outward, fromDays, toDays, excludeJobId ?? null]
  );
}

// ------------------------------------------------------------ admin stats --

export type AdminStats = {
  cleaners_pending: number;
  cleaners_approved: number;
  jobs_live: number;
  jobs_unfilled: number;
  jobs_completed: number;
  gmv_pence: number;
  commission_pence: number;
  commission_unpaid_pence: number;
};

/**
 * The dashboard's "what needs me right now" panel, in four lists:
 * provisional bookings (the 24-hour confirmation promise is ticking), jobs
 * inside 48 hours with nobody assigned, finished jobs never marked complete,
 * and messages that failed to send in the last day. Everything here is a
 * phone call or a click the office should make today.
 */
export async function getAttentionItems(): Promise<{
  provisional: {
    id: number;
    ref: string;
    postcode: string;
    slot_date: string;
    customer_name: string;
    customer_phone: string;
    hours_waiting: number;
  }[];
  uncovered_soon: {
    id: number;
    ref: string;
    postcode: string;
    slot_date: string;
    slot_window: string;
    status: string;
    offers: number;
  }[];
  awaiting_completion: {
    id: number;
    ref: string;
    postcode: string;
    slot_date: string;
    cleaner_name: string | null;
  }[];
  failed_messages: {
    id: number;
    channel: string;
    recipient: string;
    subject: string;
    error: string;
    created_at: string;
  }[];
}> {
  const [provisional, uncoveredSoon, awaitingCompletion, failedMessages] =
    await Promise.all([
      query<{
        id: number;
        ref: string;
        postcode: string;
        slot_date: string;
        customer_name: string;
        customer_phone: string;
        hours_waiting: number;
      }>(
        `SELECT id, ref, postcode, to_char(slot_date, 'YYYY-MM-DD') AS slot_date,
                customer_name, customer_phone,
                floor(extract(epoch FROM (now() - created_at)) / 3600)::int AS hours_waiting
           FROM jobs WHERE status = 'provisional'
          ORDER BY created_at`
      ),
      query<{
        id: number;
        ref: string;
        postcode: string;
        slot_date: string;
        slot_window: string;
        status: string;
        offers: number;
      }>(
        `SELECT j.id, j.ref, j.postcode,
                to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date,
                j.slot_window, j.status,
                (SELECT count(*)::int FROM job_offers o WHERE o.job_id = j.id) AS offers
           FROM jobs j
          WHERE j.status IN ('offered', 'unfilled')
            AND j.slot_date >= (now() AT TIME ZONE 'Europe/London')::date
            AND j.slot_date <= (now() AT TIME ZONE 'Europe/London')::date + 2
          ORDER BY j.slot_date, j.slot_window`
      ),
      query<{
        id: number;
        ref: string;
        postcode: string;
        slot_date: string;
        cleaner_name: string | null;
      }>(
        `SELECT j.id, j.ref, j.postcode,
                to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date,
                c.name AS cleaner_name
           FROM jobs j LEFT JOIN cleaners c ON c.id = j.cleaner_id
          WHERE j.status = 'accepted'
            AND j.slot_date < (now() AT TIME ZONE 'Europe/London')::date
          ORDER BY j.slot_date`
      ),
      query<{
        id: number;
        channel: string;
        recipient: string;
        subject: string;
        error: string;
        created_at: string;
      }>(
        `SELECT id, channel, recipient, subject, error,
                to_char(created_at AT TIME ZONE 'Europe/London', 'HH24:MI') AS created_at
           FROM notifications
          WHERE error IS NOT NULL AND created_at > now() - interval '24 hours'
          ORDER BY created_at DESC LIMIT 20`
      ),
    ]);
  return {
    provisional,
    uncovered_soon: uncoveredSoon,
    awaiting_completion: awaitingCompletion,
    failed_messages: failedMessages,
  };
}

/**
 * Try a failed notification again with the same channel, recipient and body.
 * Success clears the error and stamps sent_at; another failure records the
 * fresh error so the dashboard stays honest about what's still stuck.
 */
export async function retryNotification(
  id: number
): Promise<{ ok: boolean; reason?: string }> {
  const row = await queryOne<{
    id: number;
    channel: string;
    recipient: string;
    subject: string;
    body: string;
    sent_at: string | null;
  }>(
    `SELECT id, channel, recipient, subject, body,
            to_char(sent_at, 'YYYY-MM-DD') AS sent_at
       FROM notifications WHERE id = $1`,
    [id]
  );
  if (!row) return { ok: false, reason: "That message no longer exists." };
  if (row.sent_at) return { ok: true };

  try {
    const delivered =
      row.channel === "sms"
        ? await sendSms(row.recipient, row.body)
        : await sendEmail(row.recipient, row.subject, row.body);
    if (!delivered) {
      return {
        ok: false,
        reason:
          row.channel === "sms"
            ? "Texts aren't configured — the TWILIO_* variables are missing."
            : "Email isn't configured — RESEND_API_KEY is missing.",
      };
    }
    await query(
      `UPDATE notifications SET sent_at = now(), error = NULL WHERE id = $1`,
      [id]
    );
    return { ok: true };
  } catch (error) {
    const message = String((error as Error)?.message ?? error).slice(0, 500);
    await query(`UPDATE notifications SET error = $2 WHERE id = $1`, [
      id,
      message,
    ]);
    return { ok: false, reason: message.slice(0, 160) };
  }
}

export async function getAdminStats(): Promise<AdminStats> {
  const row = await queryOne<AdminStats>(
    `SELECT
       (SELECT count(*)::int FROM cleaners WHERE status = 'pending')   AS cleaners_pending,
       (SELECT count(*)::int FROM cleaners WHERE status = 'approved')  AS cleaners_approved,
       (SELECT count(*)::int FROM jobs WHERE status IN ('offered','accepted')) AS jobs_live,
       (SELECT count(*)::int FROM jobs WHERE status = 'unfilled')      AS jobs_unfilled,
       (SELECT count(*)::int FROM jobs WHERE status = 'completed')     AS jobs_completed,
       (SELECT COALESCE(sum(total_pence),0)::int      FROM jobs WHERE status = 'completed') AS gmv_pence,
       (SELECT COALESCE(sum(commission_pence),0)::int FROM jobs WHERE status = 'completed') AS commission_pence,
       (SELECT COALESCE(sum(total_pence),0)::int      FROM commission_invoices WHERE status = 'issued') AS commission_unpaid_pence`
  );
  return row!;
}

// ----------------------------------------------------------- the books -----

/**
 * Every figure on /admin/finances, in one round trip.
 *
 * Two different questions get mixed up when people read these numbers, so the
 * page keeps them apart deliberately:
 *
 *   What is sold      — accepted and offered work, not yet done. Money coming.
 *   What is earned    — completed work. Commission exists from this moment.
 *   Where that sits   — accrued, billed, or banked.
 *
 * The last three reconcile: a completed job's commission is either not yet on
 * an invoice, on an unpaid one, or on a paid one. The page shows that adding
 * up, because a total you can't check is a total you can't trust.
 *
 * Months are bucketed in London time, not UTC, or a job finished at 00:30 on
 * the 1st lands in the previous month's books.
 */
export type FinanceSummary = {
  accepted_jobs: number;
  accepted_value_pence: number;
  accepted_commission_pence: number;
  offered_jobs: number;
  offered_value_pence: number;
  offered_commission_pence: number;
  completed_jobs: number;
  completed_value_pence: number;
  completed_commission_pence: number;
  accrued_pence: number;
  invoiced_unpaid_pence: number;
  paid_pence: number;
  month_jobs: number;
  month_value_pence: number;
  month_commission_pence: number;
  last_month_jobs: number;
  last_month_value_pence: number;
  last_month_commission_pence: number;
  cancelled_jobs: number;
  cancelled_value_pence: number;
  overdue_jobs: number;
  overdue_value_pence: number;
  overdue_commission_pence: number;
};

export async function getFinanceSummary(): Promise<FinanceSummary> {
  const row = await queryOne<FinanceSummary>(
    `WITH done AS (
       SELECT total_pence, commission_pence,
              date_trunc('month', completed_at AT TIME ZONE 'Europe/London') AS month
         FROM jobs
        WHERE status = 'completed' AND completed_at IS NOT NULL
     ),
     this_month AS (
       SELECT date_trunc('month', now() AT TIME ZONE 'Europe/London') AS start
     )
     SELECT
       (SELECT count(*)::int                          FROM jobs WHERE status = 'accepted') AS accepted_jobs,
       (SELECT COALESCE(sum(total_pence),0)::int      FROM jobs WHERE status = 'accepted') AS accepted_value_pence,
       (SELECT COALESCE(sum(commission_pence),0)::int FROM jobs WHERE status = 'accepted') AS accepted_commission_pence,

       (SELECT count(*)::int                          FROM jobs WHERE status = 'offered')  AS offered_jobs,
       (SELECT COALESCE(sum(total_pence),0)::int      FROM jobs WHERE status = 'offered')  AS offered_value_pence,
       (SELECT COALESCE(sum(commission_pence),0)::int FROM jobs WHERE status = 'offered')  AS offered_commission_pence,

       (SELECT count(*)::int                          FROM jobs WHERE status = 'completed') AS completed_jobs,
       (SELECT COALESCE(sum(total_pence),0)::int      FROM jobs WHERE status = 'completed') AS completed_value_pence,
       (SELECT COALESCE(sum(commission_pence),0)::int FROM jobs WHERE status = 'completed') AS completed_commission_pence,

       -- Earned but not yet billed: the weekly run hasn't picked these up.
       (SELECT COALESCE(sum(j.commission_pence),0)::int
          FROM jobs j
         WHERE j.status = 'completed' AND j.commission_pence > 0
           AND NOT EXISTS (
             SELECT 1 FROM commission_invoice_lines l WHERE l.job_id = j.id
           )) AS accrued_pence,
       (SELECT COALESCE(sum(total_pence),0)::int FROM commission_invoices WHERE status = 'issued') AS invoiced_unpaid_pence,
       (SELECT COALESCE(sum(total_pence),0)::int FROM commission_invoices WHERE status = 'paid')   AS paid_pence,

       (SELECT count(*)::int                          FROM done, this_month WHERE month = start) AS month_jobs,
       (SELECT COALESCE(sum(total_pence),0)::int      FROM done, this_month WHERE month = start) AS month_value_pence,
       (SELECT COALESCE(sum(commission_pence),0)::int FROM done, this_month WHERE month = start) AS month_commission_pence,

       (SELECT count(*)::int                          FROM done, this_month WHERE month = start - interval '1 month') AS last_month_jobs,
       (SELECT COALESCE(sum(total_pence),0)::int      FROM done, this_month WHERE month = start - interval '1 month') AS last_month_value_pence,
       (SELECT COALESCE(sum(commission_pence),0)::int FROM done, this_month WHERE month = start - interval '1 month') AS last_month_commission_pence,

       (SELECT count(*)::int                     FROM jobs WHERE status = 'cancelled') AS cancelled_jobs,
       (SELECT COALESCE(sum(total_pence),0)::int FROM jobs WHERE status = 'cancelled') AS cancelled_value_pence,

       -- Accepted, the day has been and gone, still not marked complete. That
       -- commission can't be invoiced until someone closes the job off.
       (SELECT count(*)::int                          FROM jobs WHERE status = 'accepted' AND slot_date < current_date) AS overdue_jobs,
       (SELECT COALESCE(sum(total_pence),0)::int      FROM jobs WHERE status = 'accepted' AND slot_date < current_date) AS overdue_value_pence,
       (SELECT COALESCE(sum(commission_pence),0)::int FROM jobs WHERE status = 'accepted' AND slot_date < current_date) AS overdue_commission_pence`
  );
  return row!;
}

export type UpcomingWeek = {
  week_start: string;
  jobs: number;
  unallocated: number;
  value_pence: number;
  commission_pence: number;
};

/**
 * Booked work by the week it lands, so the pipeline has a shape rather than
 * being one number. Grouped on slot_date, which is a plain date, so there is no
 * timezone to get wrong here.
 *
 * Weeks already past still appear: an accepted job whose day has gone but which
 * nobody marked complete is exactly the thing worth chasing.
 */
export async function listUpcomingWeeks(limit = 12): Promise<UpcomingWeek[]> {
  return query<UpcomingWeek>(
    `SELECT to_char(date_trunc('week', slot_date), 'YYYY-MM-DD')       AS week_start,
            count(*)::int                                             AS jobs,
            count(*) FILTER (WHERE status = 'offered')::int           AS unallocated,
            COALESCE(sum(total_pence),0)::int                         AS value_pence,
            COALESCE(sum(commission_pence),0)::int                    AS commission_pence
       FROM jobs
      WHERE status IN ('offered','accepted')
      GROUP BY 1
      ORDER BY 1
      LIMIT $1`,
    [limit]
  );
}

export type FinanceMonth = {
  month: string;
  jobs: number;
  value_pence: number;
  commission_pence: number;
};

/** Completed work month by month, newest first. Dated by when it was finished. */
export async function listMonthlyFinance(limit = 18): Promise<FinanceMonth[]> {
  return query<FinanceMonth>(
    `SELECT to_char(date_trunc('month', completed_at AT TIME ZONE 'Europe/London'), 'YYYY-MM') AS month,
            count(*)::int                          AS jobs,
            COALESCE(sum(total_pence),0)::int      AS value_pence,
            COALESCE(sum(commission_pence),0)::int AS commission_pence
       FROM jobs
      WHERE status = 'completed' AND completed_at IS NOT NULL
      GROUP BY 1
      ORDER BY 1 DESC
      LIMIT $1`,
    [limit]
  );
}

export type CleanerFinance = {
  id: number;
  name: string;
  business_name: string;
  vat_registered: boolean;
  jobs: number;
  value_pence: number;
  commission_pence: number;
  accrued_pence: number;
  unpaid_pence: number;
  paid_pence: number;
  upcoming_jobs: number;
  upcoming_value_pence: number;
  upcoming_commission_pence: number;
};

/**
 * One row per cleaner covering both halves of the relationship: the work they
 * have already done and what they still owe on it, and the work they have taken
 * that hasn't happened yet.
 *
 * Offered jobs are missing from this on purpose — they have been broadcast but
 * nobody has accepted, so there is no cleaner to attribute them to. The page
 * shows them as their own unallocated row so the totals still reconcile.
 */
export async function listCleanerFinance(): Promise<CleanerFinance[]> {
  return query<CleanerFinance>(
    `SELECT c.id, c.name, c.business_name, c.vat_registered,
            count(j.id)::int                         AS jobs,
            COALESCE(sum(j.total_pence),0)::int      AS value_pence,
            COALESCE(sum(j.commission_pence),0)::int AS commission_pence,
            COALESCE((SELECT count(*) FROM jobs u
                       WHERE u.cleaner_id = c.id AND u.status = 'accepted'),0)::int
                                                     AS upcoming_jobs,
            COALESCE((SELECT sum(u.total_pence) FROM jobs u
                       WHERE u.cleaner_id = c.id AND u.status = 'accepted'),0)::int
                                                     AS upcoming_value_pence,
            COALESCE((SELECT sum(u.commission_pence) FROM jobs u
                       WHERE u.cleaner_id = c.id AND u.status = 'accepted'),0)::int
                                                     AS upcoming_commission_pence,
            COALESCE((SELECT sum(j2.commission_pence) FROM jobs j2
                       WHERE j2.cleaner_id = c.id AND j2.status = 'completed'
                         AND j2.commission_pence > 0
                         AND NOT EXISTS (SELECT 1 FROM commission_invoice_lines l
                                          WHERE l.job_id = j2.id)),0)::int AS accrued_pence,
            COALESCE((SELECT sum(i.total_pence) FROM commission_invoices i
                       WHERE i.cleaner_id = c.id AND i.status = 'issued'),0)::int AS unpaid_pence,
            COALESCE((SELECT sum(i.total_pence) FROM commission_invoices i
                       WHERE i.cleaner_id = c.id AND i.status = 'paid'),0)::int AS paid_pence
       FROM cleaners c
       LEFT JOIN jobs j ON j.cleaner_id = c.id AND j.status = 'completed'
      GROUP BY c.id, c.name, c.business_name, c.vat_registered
     HAVING count(j.id) > 0
         OR EXISTS (SELECT 1 FROM commission_invoices i WHERE i.cleaner_id = c.id)
         OR EXISTS (SELECT 1 FROM jobs u
                     WHERE u.cleaner_id = c.id AND u.status = 'accepted')
      ORDER BY commission_pence DESC, upcoming_commission_pence DESC, c.name`
  );
}

// -------------------------------------------- customer self-service --------

/** Is this cleaner free to take that half-day, ignoring one job if given? */
export async function isCleanerFreeAt(
  cleanerId: number,
  slotDate: string,
  slotWindow: SlotWindow,
  excludeJobId?: number
): Promise<boolean> {
  const row = await queryOne<{ free: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM cleaners c
         JOIN cleaner_availability av
           ON av.cleaner_id = c.id
          AND av.weekday = EXTRACT(DOW FROM $2::date)
          AND ((av.am AND $3 = 'am') OR (av.pm AND $3 = 'pm'))
        WHERE c.id = $1
          AND c.status = 'approved'
          AND NOT EXISTS (
            SELECT 1 FROM cleaner_blackouts b
             WHERE b.cleaner_id = c.id AND b.day = $2::date
               AND ((b.am AND $3 = 'am') OR (b.pm AND $3 = 'pm'))
          )
          AND NOT EXISTS (
            SELECT 1 FROM jobs j
             WHERE j.cleaner_id = c.id
               AND j.slot_date = $2::date
               AND j.slot_window = $3
               AND j.status IN ('accepted','completed')
               AND ($4::int IS NULL OR j.id <> $4::int)
          )
     ) AS free`,
    [cleanerId, slotDate, slotWindow, excludeJobId ?? null]
  );
  return row?.free ?? false;
}

export type RescheduleResult = {
  ok: boolean;
  reason?: string;
  keptCleaner: boolean;
  offered: number;
};

/**
 * Move a booking to a new half-day.
 *
 * The assigned cleaner keeps the job when they're free at the new time —
 * continuity is better for both sides. If they can't make it, the job is
 * released back to the market and re-broadcast rather than silently dropped.
 */
export async function rescheduleJob(
  jobId: number,
  slotDate: string,
  slotWindow: SlotWindow
): Promise<RescheduleResult> {
  const job = await getJob(jobId);
  if (!job) return { ok: false, reason: "Booking not found.", keptCleaner: false, offered: 0 };
  if (job.status === "completed" || job.status === "cancelled") {
    return {
      ok: false,
      reason: "This booking can no longer be changed.",
      keptCleaner: false,
      offered: 0,
    };
  }
  if (job.slot_date === slotDate && job.slot_window === slotWindow) {
    return { ok: false, reason: "That's already your slot.", keptCleaner: false, offered: 0 };
  }

  const previousCleanerId = job.cleaner_id;
  const keepCleaner =
    previousCleanerId !== null &&
    (await isCleanerFreeAt(previousCleanerId, slotDate, slotWindow, jobId));

  await query(
    `UPDATE jobs
        SET slot_date = $2::date,
            slot_window = $3,
            rescheduled_count = rescheduled_count + 1
      WHERE id = $1`,
    [jobId, slotDate, slotWindow]
  );

  const moved = (await getJob(jobId))!;
  const when = `${moved.slot_date} (${slotWindow.toUpperCase()})`;

  if (keepCleaner && previousCleanerId !== null) {
    const cleaner = await getCleaner(previousCleanerId);
    if (cleaner) {
      await notifyCleaner(cleaner, {
        subject: `Job moved — ${moved.ref} is now ${when}`,
        body:
          `${cleaner.name}, ${moved.customer_name} has moved booking ${moved.ref}.\n\n` +
          `New date: ${when}\n` +
          `Address: ${moved.address_line}, ${moved.postcode}\n` +
          `Value: ${gbpShort(moved.total_pence)}\n\n` +
          `You were free, so the job is still yours. Your diary is already updated.`,
        smsBody: `Job ${moved.ref} moved to ${when}. Still yours — diary updated.`,
        jobId,
      });
    }
    return { ok: true, keptCleaner: true, offered: 0 };
  }

  // The assigned cleaner can't make the new slot — release and re-broadcast.
  if (previousCleanerId !== null) {
    const cleaner = await getCleaner(previousCleanerId);
    if (cleaner) {
      await notifyCleaner(cleaner, {
        subject: `Job released — ${moved.ref} moved to a time you're not free`,
        body:
          `${cleaner.name}, ${moved.customer_name} has moved booking ${moved.ref} to ${when}.\n\n` +
          `You're not available then, so the job has gone back out to other cleaners ` +
          `and has been removed from your diary.`,
        smsBody: `Job ${moved.ref} moved to ${when} — you're not free, so it's back out to other cleaners.`,
        jobId,
      });
    }
  }

  await query(
    `UPDATE jobs
        SET status = 'offered', cleaner_id = NULL, accepted_at = NULL
      WHERE id = $1`,
    [jobId]
  );
  await query(`DELETE FROM job_offers WHERE job_id = $1`, [jobId]);

  const offered = await broadcastJob(jobId, moved.outward, slotDate, slotWindow);
  return { ok: true, keptCleaner: false, offered };
}

/**
 * Customer-initiated cancellation. Always allowed — refusing to let someone
 * cancel online just moves the call to the office — but anything inside the
 * admin-set notice period is flagged as late so it can be seen and dealt with.
 */
export async function cancelJobByCustomer(
  jobId: number,
  reason: string
): Promise<{ ok: boolean; reason?: string; late: boolean }> {
  const job = await getJob(jobId);
  if (!job) return { ok: false, reason: "Booking not found.", late: false };
  if (job.status === "completed") {
    return { ok: false, reason: "This job has already been done.", late: false };
  }
  if (job.status === "cancelled") {
    return { ok: false, reason: "This booking is already cancelled.", late: false };
  }

  const settings = await getSettings();
  const late = Number(job.hours_until_slot) < settings.cancellation_notice_hours;

  await query(
    `UPDATE jobs
        SET status = 'cancelled', cancelled_at = now(),
            cancel_reason = $2, cancelled_by = 'customer',
            late_cancellation = $3
      WHERE id = $1`,
    [jobId, reason.slice(0, 200) || "Cancelled by customer", late]
  );

  if (job.cleaner_id) {
    const cleaner = await getCleaner(job.cleaner_id);
    if (cleaner) {
      const notice = late
        ? `This is short notice — under ${settings.cancellation_notice_hours} hours before the slot.`
        : `You have the slot back with plenty of notice.`;
      await notifyCleaner(cleaner, {
        subject: `Cancelled — ${job.ref} on ${job.slot_date} (${job.slot_window.toUpperCase()})`,
        body:
          `${cleaner.name}, ${job.customer_name} has cancelled booking ${job.ref} ` +
          `for ${job.slot_date} (${job.slot_window.toUpperCase()}).\n\n` +
          `${notice}\n` +
          `${reason ? `Reason given: ${reason}\n` : ""}` +
          `\nNo commission is due on a cancelled job. Your diary is already updated.`,
        smsBody:
          `CANCELLED: ${job.ref}, ${job.slot_date} ${job.slot_window.toUpperCase()}. ` +
          `${late ? "Short notice. " : ""}Slot is free again.`,
        jobId,
      });
    }
  }

  return { ok: true, late };
}

// -------------------------------------------------- demand in dead zones --

/**
 * Someone wanted a clean somewhere we don't cover. Keep the lead and the
 * postcode: it's a customer to call back and a recruitment target.
 */
export async function recordCoverageRequest(input: {
  name: string;
  email: string;
  phone: string;
  postcode: string;
}): Promise<void> {
  const postcode = normalisePostcode(input.postcode) ?? input.postcode.toUpperCase();
  const outward = outwardOf(postcode);
  if (!outward) throw new Error("That postcode doesn't look right.");

  await query(
    `INSERT INTO coverage_requests (name, email, phone, postcode, outward)
     VALUES ($1,$2,$3,$4,$5)`,
    [input.name, input.email, input.phone, postcode, outward]
  );

  const settings = await getSettings();
  await notify({
    recipient: settings.booking_email,
    subject: `Wanted: a cleaner in ${outward}`,
    body:
      `${input.name || "Someone"} tried to book in ${postcode} but no cleaner ` +
      `covers ${outward}.\n\n` +
      `Email: ${input.email}\nPhone: ${input.phone || "not given"}\n\n` +
      `Either recruit in ${outward} or call them back and cover it yourself.`,
  });
}

export type CoverageDemand = {
  outward: string;
  requests: number;
  latest: string;
};

/** Uncovered postcode areas ranked by how many customers asked for them. */
export async function listCoverageDemand(limit = 20): Promise<CoverageDemand[]> {
  return query<CoverageDemand>(
    `SELECT r.outward,
            count(*)::int AS requests,
            to_char(max(r.created_at), 'YYYY-MM-DD') AS latest
       FROM coverage_requests r
      WHERE NOT EXISTS (
        SELECT 1 FROM cleaner_areas a
          JOIN cleaners c ON c.id = a.cleaner_id
         WHERE a.outward = r.outward AND c.status = 'approved'
      )
      GROUP BY r.outward
      ORDER BY count(*) DESC, max(r.created_at) DESC
      LIMIT $1`,
    [limit]
  );
}

// ------------------------------------------------- cleaner profile edits --

/** The stored password hash — needed to sign and verify reset links. */
export async function getCleanerPasswordHash(
  id: number
): Promise<string | null> {
  const row = await queryOne<{ password_hash: string }>(
    `SELECT password_hash FROM cleaners WHERE id = $1`,
    [id]
  );
  return row?.password_hash ?? null;
}

export async function setCleanerPassword(
  id: number,
  passwordHash: string
): Promise<void> {
  await query(`UPDATE cleaners SET password_hash = $2 WHERE id = $1`, [
    id,
    passwordHash,
  ]);
}

export type CleanerProfileInput = {
  name: string;
  businessName: string;
  email: string;
  phone: string;
  insuranceProvider?: string;
  insuranceExpiry?: string | null;
  yearsExperience?: number;
  equipment?: string;
  /** Admin-only: it changes what the cleaner pays, so it can't be self-declared. */
  vatRegistered?: boolean;
  vatNumber?: string;
};

/**
 * Update a cleaner's own details. Vetting fields are optional so the cleaner
 * can edit their contact details without being able to rewrite their own
 * insurance record — only admin passes those.
 */
export async function updateCleanerProfile(
  id: number,
  input: CleanerProfileInput
): Promise<{ ok: boolean; reason?: string }> {
  const clash = await queryOne<{ id: number }>(
    `SELECT id FROM cleaners WHERE lower(email) = lower($1) AND id <> $2`,
    [input.email, id]
  );
  if (clash) {
    return { ok: false, reason: "Another cleaner already uses that email." };
  }

  await query(
    `UPDATE cleaners
        SET name = $2, business_name = $3, email = $4, phone = $5,
            insurance_provider = COALESCE($6, insurance_provider),
            insurance_expiry   = COALESCE($7::date, insurance_expiry),
            years_experience   = COALESCE($8, years_experience),
            equipment          = COALESCE($9, equipment),
            vat_registered     = COALESCE($10, vat_registered),
            vat_number         = COALESCE($11, vat_number)
      WHERE id = $1`,
    [
      id,
      input.name,
      input.businessName,
      input.email,
      input.phone,
      input.insuranceProvider ?? null,
      input.insuranceExpiry ?? null,
      input.yearsExperience ?? null,
      input.equipment ?? null,
      input.vatRegistered ?? null,
      input.vatNumber ?? null,
    ]
  );
  return { ok: true };
}

/** How many messages went to this recipient recently — cheap abuse guard. */
export async function countRecentNotifications(
  recipient: string,
  minutes: number,
  subjectLike: string
): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM notifications
      WHERE recipient = $1
        AND subject LIKE $3
        AND created_at > now() - ($2 || ' minutes')::interval`,
    [recipient, String(minutes), subjectLike]
  );
  return row?.n ?? 0;
}

// ------------------------------------------------------- dropped jobs -----

/** Notice below this counts as a late drop when judging reliability. */
export const LATE_DROP_HOURS = 24;
/** Late drops inside this window before a cleaner is flagged for review. */
export const DROP_REVIEW_DAYS = 90;
export const DROP_REVIEW_LIMIT = 3;

export type ReleaseResult = {
  ok: boolean;
  reason?: string;
  offered: number;
  late: boolean;
};

/**
 * Take an accepted job off a cleaner and put it straight back to the market.
 *
 * Deliberately available to the cleaner as well as the office: a cleaner who
 * releases the night before is far better than one who no-shows on the day,
 * because the job goes back out while there's still time to fill it. Every
 * release is recorded against them either way.
 */
export async function releaseJob(input: {
  jobId: number;
  by: "cleaner" | "admin";
  reason: string;
  expectCleanerId?: number;
  /**
   * Take the job off the cleaner without telling anybody and without offering
   * it back out. For a transfer the office is handling by hand: the texts that
   * normally go out would contradict the conversation they are about to have.
   */
  quiet?: boolean;
  /**
   * With quiet: still offer the job back out to the network, but say nothing
   * to the customer or the cleaner who lost it. For the case the quiet
   * transfer doesn't cover — a cleaner who has messed the office about, where
   * the job must move but nobody needs telling it ever wobbled. To the other
   * cleaners it reads as an ordinary job coming up.
   */
  offerOut?: boolean;
}): Promise<ReleaseResult> {
  const job = await getJob(input.jobId);
  if (!job || job.cleaner_id === null) {
    return { ok: false, reason: "That job isn't assigned to anyone.", offered: 0, late: false };
  }
  if (job.status !== "accepted") {
    return { ok: false, reason: "Only an accepted job can be reassigned.", offered: 0, late: false };
  }
  if (input.expectCleanerId && job.cleaner_id !== input.expectCleanerId) {
    return { ok: false, reason: "That job isn't yours.", offered: 0, late: false };
  }

  const hoursNotice = Math.max(0, Number(job.hours_until_slot));
  const late = hoursNotice < LATE_DROP_HOURS;
  const droppedBy = job.cleaner_id;

  await query(
    `INSERT INTO job_drops (job_id, cleaner_id, dropped_by, hours_notice, reason)
     VALUES ($1,$2,$3,$4,$5)`,
    [input.jobId, droppedBy, input.by, hoursNotice, input.reason.slice(0, 300)]
  );

  await query(
    `UPDATE jobs SET status = 'offered', cleaner_id = NULL, accepted_at = NULL
      WHERE id = $1`,
    [input.jobId]
  );
  await query(`DELETE FROM job_offers WHERE job_id = $1`, [input.jobId]);

  const offered =
    input.quiet && !input.offerOut
      ? 0
      : await broadcastJob(
          input.jobId,
          job.outward,
          job.slot_date,
          job.slot_window
        );

  if (input.quiet) {
    // The drop is still recorded above: history has to be true even when
    // nobody is told. Only the messages are suppressed.
    return { ok: true, offered, late };
  }

  const when = `${job.slot_date} (${job.slot_window.toUpperCase()})`;

  // The customer is not being cancelled on — their slot and price stand.
  await notifyCustomer(job, {
    subject: `We're arranging another cleaner for ${job.ref}`,
    body:
      `${job.customer_name}, the cleaner booked for ${when} can no longer make ` +
      `it, so we're arranging someone else.\\n\\n` +
      `Your time slot and your ${gbpShort(job.total_pence)} price are unchanged` +
      `${offered > 0 ? ", and we'll confirm your new cleaner shortly" : ""}.\\n\\n` +
      `${offered === 0 ? "Our team will call you to confirm.\\n\\n" : ""}` +
      `Anything you need: 0330 043 4811.`,
    smsBody:
      `${job.ref}: your cleaner for ${when} can't make it, so we're arranging ` +
      `another. Same slot, same ${gbpShort(job.total_pence)} price` +
      `${offered === 0 ? " — we'll call you to confirm." : "."}`,
    jobId: input.jobId,
  });

  const cleaner = await getCleaner(droppedBy);
  if (cleaner) {
    await notifyCleaner(cleaner, {
      subject: `Released — ${job.ref} on ${job.slot_date}`,
      body:
        `${cleaner.name}, ${job.ref} for ${when} has been taken off your diary ` +
        `and offered to other cleaners. No commission is due.\\n\\n` +
        (late
          ? `This was inside ${LATE_DROP_HOURS} hours of the slot, so it's ` +
            `recorded as a late drop. Repeated late drops are reviewed.`
          : `Thanks for letting us know in good time.`),
      smsBody:
        `${job.ref} (${when}) released from your diary${late ? " — logged as a late drop." : "."}`,
      jobId: input.jobId,
    });
  }

  return { ok: true, offered, late };
}

export type CleanerReliability = {
  completed: number;
  drops: number;
  late_drops: number;
  recent_late_drops: number;
};

export async function cleanerReliability(
  cleanerId: number
): Promise<CleanerReliability> {
  const row = await queryOne<CleanerReliability>(
    `SELECT
       (SELECT count(*)::int FROM jobs j
         WHERE j.cleaner_id = $1 AND j.status = 'completed')        AS completed,
       (SELECT count(*)::int FROM job_drops d WHERE d.cleaner_id = $1) AS drops,
       (SELECT count(*)::int FROM job_drops d
         WHERE d.cleaner_id = $1 AND d.hours_notice < $2)           AS late_drops,
       (SELECT count(*)::int FROM job_drops d
         WHERE d.cleaner_id = $1 AND d.hours_notice < $2
           AND d.dropped_at > now() - ($3 || ' days')::interval)    AS recent_late_drops`,
    [cleanerId, LATE_DROP_HOURS, String(DROP_REVIEW_DAYS)]
  );
  return row ?? { completed: 0, drops: 0, late_drops: 0, recent_late_drops: 0 };
}

// ------------------------------------------------- area-cleaner service levels

/** The standards the area-cleaner agreement sets, stated once. */
export const SLA_ACCEPT_PCT = 90;
export const SLA_RESPONSE_HOURS = 2;
export const SLA_MAX_DROPS_PER_MONTH = 1;
export const SLA_DROP_NOTICE_HOURS = 48;

export type SlaMonth = {
  cleaner_id: number;
  name: string;
  phone: string;
  areas: string | null;
  offered: number;
  accepted: number;
  declined: number;
  expired: number;
  avg_response_mins: number | null;
  drops: number;
  late_drops: number;
  no_shows: number;
  warnings_3m: number;
};

/**
 * One month of each area cleaner against the agreement's standards: share of
 * offers accepted, how fast they say yes, cancellations (and short-notice
 * ones), and no-shows the customer reported. Only cleaners who hold a patch
 * appear — the standards are the price of exclusivity, not a general league
 * table.
 */
export async function slaForMonth(month: string): Promise<SlaMonth[]> {
  const monthStart = `${month}-01`;
  return query<SlaMonth>(
    `SELECT c.id AS cleaner_id, c.name, c.phone,
            (SELECT string_agg(a.outward, ', ' ORDER BY a.outward)
               FROM cleaner_areas a
              WHERE a.cleaner_id = c.id AND a.preferred)                 AS areas,
            (SELECT count(*)::int FROM job_offers o
              WHERE o.cleaner_id = c.id
                AND o.sent_at >= $1::date
                AND o.sent_at <  $1::date + interval '1 month')          AS offered,
            (SELECT count(*)::int FROM job_offers o
              WHERE o.cleaner_id = c.id AND o.response = 'accepted'
                AND o.sent_at >= $1::date
                AND o.sent_at <  $1::date + interval '1 month')          AS accepted,
            (SELECT count(*)::int FROM job_offers o
              WHERE o.cleaner_id = c.id AND o.response = 'declined'
                AND o.sent_at >= $1::date
                AND o.sent_at <  $1::date + interval '1 month')          AS declined,
            (SELECT count(*)::int FROM job_offers o
              WHERE o.cleaner_id = c.id AND o.response = 'expired'
                AND o.sent_at >= $1::date
                AND o.sent_at <  $1::date + interval '1 month')          AS expired,
            (SELECT round(avg(EXTRACT(EPOCH FROM (o.responded_at - o.sent_at)) / 60))::int
               FROM job_offers o
              WHERE o.cleaner_id = c.id AND o.response = 'accepted'
                AND o.responded_at IS NOT NULL
                AND o.sent_at >= $1::date
                AND o.sent_at <  $1::date + interval '1 month')          AS avg_response_mins,
            (SELECT count(*)::int FROM job_drops d
              WHERE d.cleaner_id = c.id AND d.dropped_by = 'cleaner'
                AND d.dropped_at >= $1::date
                AND d.dropped_at <  $1::date + interval '1 month')       AS drops,
            (SELECT count(*)::int FROM job_drops d
              WHERE d.cleaner_id = c.id AND d.dropped_by = 'cleaner'
                AND d.hours_notice < ${SLA_DROP_NOTICE_HOURS}
                AND d.dropped_at >= $1::date
                AND d.dropped_at <  $1::date + interval '1 month')       AS late_drops,
            (SELECT count(*)::int FROM jobs j
              WHERE j.cleaner_id = c.id AND j.customer_confirmed = 'no'
                AND j.slot_date >= $1::date
                AND j.slot_date <  $1::date + interval '1 month')        AS no_shows,
            (SELECT count(*)::int FROM sla_warnings w
              WHERE w.cleaner_id = c.id
                AND w.created_at > now() - interval '3 months')          AS warnings_3m
       FROM cleaners c
      WHERE c.status = 'approved'
        AND EXISTS (SELECT 1 FROM cleaner_areas a
                     WHERE a.cleaner_id = c.id AND a.preferred)
      ORDER BY c.name`,
    [monthStart]
  );
}

/**
 * Put a service-level miss in writing — the agreement's formal step. The
 * record is what makes a second warning within three months count, so it is
 * stored before it is sent.
 */
export async function recordSlaWarning(
  cleanerId: number,
  month: string,
  body: string
): Promise<{ ok: boolean; reason?: string; warnings_3m?: number }> {
  const cleaner = await getCleaner(cleanerId);
  if (!cleaner) return { ok: false, reason: "Cleaner not found." };

  await query(
    `INSERT INTO sla_warnings (cleaner_id, month, body) VALUES ($1,$2,$3)`,
    [cleanerId, month, body]
  );
  const count = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM sla_warnings
      WHERE cleaner_id = $1 AND created_at > now() - interval '3 months'`,
    [cleanerId]
  );

  await notifyCleaner(cleaner, {
    subject: `Service level notice — ${month}`,
    body:
      `${firstName(cleaner.name)}, this is a written notice under your area ` +
      `cleaner agreement.\n\n${body}\n\n` +
      `A second notice within three months means we can end exclusivity on ` +
      `your patch or reassign it. If any of this is wrong, reply and we'll ` +
      `look at it together.`,
    smsBody:
      `Fresh For Less: a written service-level notice for ${month} has been ` +
      `emailed to you. Please read it — a second within 3 months affects your patch.`,
  });

  return { ok: true, warnings_3m: count?.n ?? 1 };
}

export type SlaWarningRow = {
  id: number;
  cleaner_id: number;
  cleaner_name: string;
  month: string;
  body: string;
  created_at: string;
};

/** Recent written notices, newest first, for the service-levels page. */
export async function listSlaWarnings(limit = 20): Promise<SlaWarningRow[]> {
  return query<SlaWarningRow>(
    `SELECT w.id, w.cleaner_id, c.name AS cleaner_name, w.month, w.body,
            to_char(w.created_at, 'YYYY-MM-DD HH24:MI') AS created_at
       FROM sla_warnings w JOIN cleaners c ON c.id = w.cleaner_id
      ORDER BY w.created_at DESC
      LIMIT $1`,
    [limit]
  );
}

export type LeaderRow = {
  cleaner_id: number;
  name: string;
  completed: number;
  offered: number;
  accepted: number;
  answered: number;
  avg_response_mins: number | null;
  late_drops: number;
  no_shows: number;
  coverage: string[];
  preferred: string[];
  backup: string[];
};

/**
 * Every approved cleaner ranked by how they've actually performed — the
 * shortlist for handing out patches. The window is recent (default 90 days)
 * so an old lapse doesn't bury someone who has sharpened up, except completed
 * jobs, which count for all time because experience doesn't expire.
 *
 * Ordered best first: share of answered offers accepted, then no-shows and
 * short-notice drops against them, then completed jobs, then speed of the yes.
 */
export async function cleanerLeaderboard(days = 90): Promise<LeaderRow[]> {
  const rows = await query<
    Omit<LeaderRow, "coverage" | "preferred" | "backup"> & {
      coverage: string | null;
      preferred: string | null;
      backup: string | null;
    }
  >(
    `SELECT c.id AS cleaner_id, c.name,
            (SELECT count(*)::int FROM jobs j
              WHERE j.cleaner_id = c.id AND j.status = 'completed')   AS completed,
            (SELECT count(*)::int FROM job_offers o
              WHERE o.cleaner_id = c.id
                AND o.sent_at > now() - ($1 || ' days')::interval)    AS offered,
            (SELECT count(*)::int FROM job_offers o
              WHERE o.cleaner_id = c.id AND o.response = 'accepted'
                AND o.sent_at > now() - ($1 || ' days')::interval)    AS accepted,
            (SELECT count(*)::int FROM job_offers o
              WHERE o.cleaner_id = c.id AND o.response IS NOT NULL
                AND o.sent_at > now() - ($1 || ' days')::interval)    AS answered,
            (SELECT round(avg(EXTRACT(EPOCH FROM (o.responded_at - o.sent_at)) / 60))::int
               FROM job_offers o
              WHERE o.cleaner_id = c.id AND o.response = 'accepted'
                AND o.responded_at IS NOT NULL
                AND o.sent_at > now() - ($1 || ' days')::interval)    AS avg_response_mins,
            (SELECT count(*)::int FROM job_drops d
              WHERE d.cleaner_id = c.id AND d.dropped_by = 'cleaner'
                AND d.hours_notice < ${SLA_DROP_NOTICE_HOURS}
                AND d.dropped_at > now() - ($1 || ' days')::interval) AS late_drops,
            (SELECT count(*)::int FROM jobs j
              WHERE j.cleaner_id = c.id AND j.customer_confirmed = 'no'
                AND j.slot_date > current_date - ($1 || ' days')::interval) AS no_shows,
            (SELECT string_agg(a.outward, ',' ORDER BY a.outward)
               FROM cleaner_areas a WHERE a.cleaner_id = c.id)        AS coverage,
            (SELECT string_agg(a.outward, ',' ORDER BY a.outward)
               FROM cleaner_areas a
              WHERE a.cleaner_id = c.id AND a.preferred)              AS preferred,
            (SELECT string_agg(a.outward, ',' ORDER BY a.outward)
               FROM cleaner_areas a
              WHERE a.cleaner_id = c.id AND a.backup)                 AS backup
       FROM cleaners c
      WHERE c.status = 'approved'
      ORDER BY c.name`,
    [String(days)]
  );

  const split = (value: string | null) => (value ? value.split(",") : []);
  const scored = rows.map((row) => ({
    ...row,
    coverage: split(row.coverage),
    preferred: split(row.preferred),
    backup: split(row.backup),
  }));

  const acceptShare = (row: LeaderRow) =>
    row.answered > 0 ? row.accepted / row.answered : -1;
  scored.sort(
    (a, b) =>
      acceptShare(b) - acceptShare(a) ||
      a.no_shows + a.late_drops - (b.no_shows + b.late_drops) ||
      b.completed - a.completed ||
      (a.avg_response_mins ?? Infinity) - (b.avg_response_mins ?? Infinity)
  );
  return scored;
}

/**
 * The one-click promotion: hand a cleaner first refusal on everything they
 * cover, skipping districts that are already someone else's patch rather than
 * refusing the lot — the office is picking a winner, not drafting a treaty.
 * Districts they already hold are kept.
 */
export async function promoteToAreaCleaner(
  cleanerId: number
): Promise<{
  ok: boolean;
  reason?: string;
  assigned: string[];
  skipped: { outward: string; name: string }[];
}> {
  const coverage = await getCleanerAreas(cleanerId);
  if (coverage.length === 0) {
    return {
      ok: false,
      reason: "They have no coverage set — add their postcode areas first.",
      assigned: [],
      skipped: [],
    };
  }

  const taken = await query<{ outward: string; name: string }>(
    `SELECT a.outward, c.name
       FROM cleaner_areas a JOIN cleaners c ON c.id = a.cleaner_id
      WHERE a.preferred AND a.cleaner_id <> $1 AND a.outward = ANY($2::text[])
      ORDER BY a.outward`,
    [cleanerId, coverage]
  );
  const takenSet = new Set(taken.map((t) => t.outward));
  const mine = await getPreferredAreas(cleanerId);
  const codes = [
    ...new Set([...mine, ...coverage.filter((o) => !takenSet.has(o))]),
  ];
  if (codes.length === 0) {
    return {
      ok: false,
      reason: `Everything they cover is already someone else's patch: ${taken
        .slice(0, 6)
        .map((t) => `${t.outward} (${t.name})`)
        .join(", ")}${taken.length > 6 ? "…" : ""}.`,
      assigned: [],
      skipped: taken,
    };
  }

  const cleaner = await getCleaner(cleanerId);
  const result = await setPreferredAreas(
    cleanerId,
    codes,
    cleaner?.first_refusal_hours || 2
  );
  if (!result.ok) {
    return { ok: false, reason: result.reason, assigned: [], skipped: taken };
  }
  // Second in line somewhere they're now first would be a loop — drop those.
  await query(
    `UPDATE cleaner_areas SET backup = false
      WHERE cleaner_id = $1 AND backup AND outward = ANY($2::text[])`,
    [cleanerId, codes]
  );
  return { ok: true, assigned: codes, skipped: taken };
}


// ------------------------------------------------------ invoice detail ----

export type InvoiceLine = {
  ref: string;
  slot_date: string;
  postcode: string;
  customer_name: string;
  total_pence: number;
  commission_pct: string | number;
  amount_pence: number;
};

/** One invoice with the jobs behind it, for the printable version. */
export async function getInvoice(
  ref: string
): Promise<{ invoice: InvoiceRow; lines: InvoiceLine[] } | null> {
  const invoice = await queryOne<InvoiceRow>(
    `SELECT i.id, i.ref, i.cleaner_id, c.name AS cleaner_name,
            to_char(i.period_start, 'YYYY-MM-DD') AS period_start,
            to_char(i.period_end,   'YYYY-MM-DD') AS period_end,
            i.total_pence, i.status,
            to_char(i.issued_at, 'YYYY-MM-DD') AS issued_at,
            to_char(i.paid_at,   'YYYY-MM-DD') AS paid_at,
            to_char(i.chased_at, 'YYYY-MM-DD') AS chased_at,
            i.payment_url, i.square_payment_id, i.payment_link_error,
            i.manual_reason,
            (current_date - i.issued_at::date)::int AS days_old,
            (SELECT count(*)::int FROM commission_invoice_lines l
              WHERE l.invoice_id = i.id) AS jobs
       FROM commission_invoices i
       JOIN cleaners c ON c.id = i.cleaner_id
      WHERE i.ref = $1`,
    [ref]
  );
  if (!invoice) return null;

  const lines = await query<InvoiceLine>(
    `SELECT j.ref,
            to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date,
            j.postcode, j.customer_name, j.total_pence, j.commission_pct,
            l.amount_pence
       FROM commission_invoice_lines l
       JOIN jobs j ON j.id = l.job_id
      WHERE l.invoice_id = $1
      ORDER BY j.slot_date`,
    [invoice.id]
  );

  return { invoice, lines };
}

// -------------------------------------- activating provisional bookings ---

/**
 * Release provisional bookings that a newly-covered area can now service.
 *
 * A provisional booking carries a promise to confirm within 24 hours. Approving
 * a cleaner, or a cleaner widening their patch, is exactly the moment that
 * promise becomes keepable — leaving those jobs sitting in the queue until
 * someone notices is how the promise gets broken.
 */
export async function activateProvisionalJobs(
  cleanerId: number
): Promise<number> {
  const areas = await getCleanerAreas(cleanerId);
  if (areas.length === 0) return 0;

  const waiting = await query<Job>(
    `SELECT ${JOB_COLUMNS}
       FROM jobs j
      WHERE j.status = 'provisional'
        AND j.outward = ANY($1)
        AND j.slot_date >= CURRENT_DATE
      ORDER BY j.slot_date`,
    [areas]
  );

  let activated = 0;
  for (const job of waiting) {
    // Covering the postcode isn't enough — they have to be free that half-day.
    const matches = await findMatchingCleaners(
      job.outward,
      job.slot_date,
      job.slot_window
    );
    if (matches.length === 0) continue;

    const moved = await query<{ id: number }>(
      `UPDATE jobs SET status = 'offered'
        WHERE id = $1 AND status = 'provisional'
        RETURNING id`,
      [job.id]
    );
    if (moved.length === 0) continue;

    await broadcastJob(job.id, job.outward, job.slot_date, job.slot_window);

    await notifyCustomer(job, {
      subject: `Good news — we can cover ${job.outward} for ${job.ref}`,
      body:
        `${job.customer_name}, we've got a cleaner covering ${job.outward} now, ` +
        `so your request for ${job.slot_date} ` +
        `(${job.slot_window.toUpperCase()}) is going out to them.\n\n` +
        `Your ${gbpShort(job.total_pence)} price is unchanged and there's still ` +
        `nothing to pay until the day. We'll confirm who's coming shortly.`,
      smsBody:
        `${job.ref}: good news, we now cover ${job.outward}. Your ` +
        `${job.slot_date} ${job.slot_window.toUpperCase()} booking is with ` +
        `cleaners now — we'll confirm shortly. ${gbpShort(job.total_pence)}, ` +
        `nothing to pay until the day.`,
      jobId: job.id,
    });

    activated += 1;
  }

  return activated;
}

// ------------------------------------------------------- job detail -------

export type JobOfferRow = {
  cleaner_id: number;
  cleaner_name: string;
  business_name: string;
  phone: string;
  sent_at: string;
  response: string | null;
  responded_at: string | null;
};

/** Who a job went to and what they did about it. */
export async function getJobOffers(jobId: number): Promise<JobOfferRow[]> {
  return query<JobOfferRow>(
    `SELECT o.cleaner_id, c.name AS cleaner_name, c.business_name, c.phone,
            to_char(o.sent_at,      'YYYY-MM-DD HH24:MI') AS sent_at,
            o.response,
            to_char(o.responded_at, 'YYYY-MM-DD HH24:MI') AS responded_at
       FROM job_offers o
       JOIN cleaners c ON c.id = o.cleaner_id
      WHERE o.job_id = $1
      ORDER BY o.sent_at`,
    [jobId]
  );
}

export type JobDropRow = {
  cleaner_name: string;
  dropped_by: string;
  hours_notice: string | number;
  reason: string;
  dropped_at: string;
};

/** Anyone who took this job and then handed it back. */
export async function getJobDrops(jobId: number): Promise<JobDropRow[]> {
  return query<JobDropRow>(
    `SELECT c.name AS cleaner_name, d.dropped_by, d.hours_notice, d.reason,
            to_char(d.dropped_at, 'YYYY-MM-DD HH24:MI') AS dropped_at
       FROM job_drops d
       JOIN cleaners c ON c.id = d.cleaner_id
      WHERE d.job_id = $1
      ORDER BY d.dropped_at`,
    [jobId]
  );
}

export type JobMessage = {
  id: number;
  channel: string;
  recipient: string;
  subject: string;
  created_at: string;
  sent_at: string | null;
  error: string | null;
};

/**
 * Every message generated for one job.
 *
 * Being on the offer list only means a job was *addressed* to a cleaner — the
 * text may have bounced, or their number may not be a mobile. Without this,
 * a cleaner who never received the offer looks identical to one ignoring it.
 */
export async function getJobMessages(jobId: number): Promise<JobMessage[]> {
  return query<JobMessage>(
    `SELECT id, channel, recipient, subject,
            to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(sent_at,    'HH24:MI')            AS sent_at,
            error
       FROM notifications
      WHERE job_id = $1
      ORDER BY id`,
    [jobId]
  );
}


/**
 * Change a job's price after it has been booked.
 *
 * Sets the price outright rather than bolting an adjustment line onto the
 * itemisation, the same way a price agreed on the original call does.
 *
 * Everyone who was told the old price gets told the new one, because a price
 * changing silently underneath someone is the actual harm here:
 *
 *   - The customer, always. It is their money.
 *   - The cleaner who accepted it, because their take just moved and they may
 *     want to hand the job back rather than work it at the new figure.
 *   - Everyone still holding an unanswered offer, because the figure they are
 *     deciding on is now wrong.
 *
 * Refuses once the job is on a commission invoice: the money has been billed
 * by then, and moving the price would leave the invoice disagreeing with the
 * job. Waived commission stays waived.
 */
export async function setAgreedPrice(
  jobId: number,
  agreedPence: number
): Promise<{ ok: boolean; reason?: string; customerTold?: boolean }> {
  const job = await getJob(jobId);
  if (!job) return { ok: false, reason: "That job no longer exists." };
  if (agreedPence <= 0) return { ok: false, reason: "Enter a price above zero." };
  if (job.status === "cancelled") {
    return { ok: false, reason: "That booking was cancelled." };
  }
  if (agreedPence === job.total_pence) return { ok: true };

  const invoiced = await queryOne<{ invoice_id: number }>(
    `SELECT invoice_id FROM commission_invoice_lines WHERE job_id = $1`,
    [jobId]
  );
  if (invoiced) {
    return {
      ok: false,
      reason:
        "That job is already on a commission invoice, so its price can't be changed.",
    };
  }

  // Keep the first list price recorded. Re-pricing twice shouldn't make the
  // second agreed price look like the original list price.
  const listPence =
    job.list_total_pence > 0 ? job.list_total_pence : job.total_pence;
  const base = job.commission_on_net ? netOfVatPence(agreedPence) : agreedPence;
  const commission =
    job.commission_pence === 0
      ? 0
      : Math.round((base * Number(job.commission_pct)) / 100);

  await query(
    `UPDATE jobs
        SET total_pence = $2, list_total_pence = $3, commission_pence = $4
      WHERE id = $1`,
    [jobId, agreedPence, listPence, commission]
  );

  const updated = (await getJob(jobId))!;
  const was = gbpShort(job.total_pence);
  const now = gbpShort(updated.total_pence);

  const customerTold =
    isMobile(updated.customer_phone) || updated.customer_email.trim() !== "";

  await notifyCustomer(updated, {
    subject: `Your price has changed — ${updated.ref}`,
    body:
      `${updated.customer_name}, the price for your clean on ${updated.slot_date} ` +
      `has been updated from ${was} to ${now}, as agreed.\n\n` +
      `Reference: ${updated.ref}\n` +
      `New price: ${now}, payable to your cleaner on the day.\n\n` +
      `Everything else about your booking is unchanged. If this isn't what you ` +
      `expected, reply or call us before the day.\n\n` +
      `${bookingUrl(updated.ref, siteUrl())}`,
    smsBody:
      `${updated.ref}: price updated from ${was} to ${now} for ${updated.slot_date}. ` +
      `Questions? Just reply.`,
    jobId,
  });

  const keeps = gbpShort(updated.total_pence - updated.commission_pence);

  if (updated.cleaner_id) {
    const cleaner = await getCleaner(updated.cleaner_id);
    if (cleaner) {
      await notifyCleaner(cleaner, {
        subject: `Price changed on ${updated.ref} — now ${now}`,
        body:
          `${cleaner.name}, the price on ${updated.ref} (${updated.outward}, ` +
          `${updated.slot_date}) has changed from ${was} to ${now}.\n\n` +
          `Job value: ${now}\n` +
          `Commission: ${gbpShort(updated.commission_pence)} — you keep ${keeps}\n\n` +
          `If that doesn't work for you, tell us before the day rather than on it.`,
        smsBody:
          `${updated.ref} price changed: ${was} to ${now}. You keep ${keeps}. ` +
          `Not happy? Tell us before the day.`,
        jobId,
      });
    }
  } else if (updated.status === "offered") {
    // Nobody has taken it, but the offers already sent quoted the old figure.
    const offers = await getJobOffers(jobId);
    for (const offer of offers) {
      if (offer.response) continue; // they already declined — leave them alone
      const cleaner = await getCleaner(offer.cleaner_id);
      if (!cleaner) continue;
      await notifyCleaner(cleaner, {
        subject: `Price updated on the ${updated.outward} job — now ${now}`,
        body:
          `${cleaner.name}, the ${updated.outward} job on ${updated.slot_date} ` +
          `you were offered is now ${now}, not ${was}.\n\n` +
          `Job value: ${now}\n` +
          `Commission: ${gbpShort(updated.commission_pence)} — you keep ${keeps}\n\n` +
          `Still first to accept: ${siteUrl()}/pro/dashboard`,
        smsBody:
          `${updated.outward} ${updated.slot_date} now ${now} (was ${was}), ` +
          `you keep ${keeps}. First to accept: ${siteUrl()}/pro/dashboard`,
        jobId,
      });
    }
  }

  return { ok: true, customerTold };
}

// ------------------------------------------------------------ social proof --

export type RecentBooking = {
  name: string;
  place: string;
  age_seconds: number;
};

/**
 * Recent real bookings, for the "someone just booked" notice on the site.
 *
 * Only ever built from bookings that actually happened. Inventing these is a
 * misleading commercial practice under the Consumer Protection from Unfair
 * Trading Regulations, and it is the sort of thing customers notice — the same
 * three names cycling forever reads as fake because it is.
 *
 * Deliberately narrow: a first name and a town. No surname, no address, no
 * postcode, no price, and nothing that ties a person to a job reference. Titles
 * are stripped so a "Mrs Smith" doesn't surface as "Mrs".
 *
 * Cancelled bookings are excluded, and the caller sets a short window — an old
 * booking dressed up as recent activity is the same lie told slowly.
 */
export async function listRecentBookings(
  withinDays = 2,
  limit = 10
): Promise<RecentBooking[]> {
  const rows = await query<{
    customer_name: string;
    place: string;
    age_seconds: number;
  }>(
    `SELECT customer_name,
            COALESCE(NULLIF(town, ''), outward)              AS place,
            EXTRACT(EPOCH FROM (now() - created_at))::int    AS age_seconds
       FROM jobs
      WHERE status <> 'cancelled'
        AND created_at > now() - ($1 || ' days')::interval
      ORDER BY created_at DESC
      LIMIT $2`,
    [String(withinDays), limit]
  );

  const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "sir"]);

  return rows
    .map((row) => {
      const parts = String(row.customer_name ?? "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      // Skip a leading title so "Mrs Jane Smith" shows as Jane, not Mrs.
      const first =
        parts.find((p) => !TITLES.has(p.toLowerCase().replace(/\./g, ""))) ?? "";
      return {
        name: first.charAt(0).toUpperCase() + first.slice(1).toLowerCase(),
        place: String(row.place ?? "").trim(),
        age_seconds: Math.max(0, Number(row.age_seconds) || 0),
      };
    })
    .filter((row) => row.name.length > 1 && row.place.length > 0);
}

// ---------------------------------------------------------- coverage map --

export type CoverageArea = {
  outward: string;
  cleaners: string;
  cleaner_count: number;
  jobs: number;
  requests: number;
};

/**
 * Every postcode a cleaner claims, with who claims it and what it has actually
 * produced. Claiming an area and it being worth covering are different things —
 * a district with cover but no jobs is wasted reach, and one with jobs but no
 * cover is lost work.
 */
export type CleanerCoverage = {
  id: number;
  name: string;
  business_name: string;
  status: string;
  areas: number;
  sample: string;
};

/** Who claims how much. Coverage problems are per cleaner, so look per cleaner. */
export async function listCoverageByCleaner(): Promise<CleanerCoverage[]> {
  return query<CleanerCoverage>(
    `SELECT c.id, c.name, c.business_name, c.status,
            count(a.outward)::int AS areas,
            COALESCE(
              string_agg(a.outward, ' ' ORDER BY a.outward),
              ''
            ) AS sample
       FROM cleaners c
       LEFT JOIN cleaner_areas a ON a.cleaner_id = c.id
      GROUP BY c.id, c.name, c.business_name, c.status
      ORDER BY count(a.outward) DESC, c.name`
  );
}

export type MetaPin = {
  lat: number;
  lng: number;
  radius_miles: number;
  districts: string[];
};

/**
 * Covered districts folded into a handful of pin-plus-radius circles, which
 * is the shape Meta's location targeting actually accepts (it won't take UK
 * postcode districts). Greedy clustering is plenty: ad radii are blunt
 * instruments and Meta fuzzes them further anyway.
 */
export async function metaPinClusters(): Promise<{
  pins: MetaPin[];
  unplaced: string[];
}> {
  const covered = await query<{ outward: string }>(
    `SELECT DISTINCT a.outward
       FROM cleaner_areas a
       JOIN cleaners c ON c.id = a.cleaner_id AND c.status = 'approved'
      ORDER BY a.outward`
  );
  const outwards = covered.map((row) => row.outward);
  const coords = await outcodeCoords(outwards);

  const placed = outwards.filter((o) => coords.has(o.toUpperCase()));
  const unplaced = outwards.filter((o) => !coords.has(o.toUpperCase()));

  const CLUSTER_MILES = 12;
  const remaining = new Set(placed);
  const pins: MetaPin[] = [];

  while (remaining.size > 0) {
    // Seed with whichever point has the most neighbours still unclustered,
    // so dense patches become one sensible circle rather than several.
    let seed = "";
    let seedCount = -1;
    for (const a of remaining) {
      const pa = coords.get(a.toUpperCase())!;
      let count = 0;
      for (const b of remaining) {
        if (distanceMiles(pa, coords.get(b.toUpperCase())!) <= CLUSTER_MILES) count += 1;
      }
      if (count > seedCount) {
        seedCount = count;
        seed = a;
      }
    }

    const centreSeed = coords.get(seed.toUpperCase())!;
    const members = [...remaining].filter(
      (o) => distanceMiles(centreSeed, coords.get(o.toUpperCase())!) <= CLUSTER_MILES
    );
    members.forEach((o) => remaining.delete(o));

    const lat =
      members.reduce((total, o) => total + coords.get(o.toUpperCase())!.lat, 0) /
      members.length;
    const lng =
      members.reduce((total, o) => total + coords.get(o.toUpperCase())!.lng, 0) /
      members.length;
    const spread = Math.max(
      ...members.map((o) => distanceMiles({ lat, lng }, coords.get(o.toUpperCase())!))
    );
    pins.push({
      lat: Number(lat.toFixed(4)),
      lng: Number(lng.toFixed(4)),
      // A couple of miles of slack so district edges aren't clipped; Meta's
      // pin radius runs 1-50 miles.
      radius_miles: Math.min(50, Math.max(5, Math.ceil(spread + 2))),
      districts: members.sort(),
    });
  }

  pins.sort((a, b) => b.districts.length - a.districts.length);
  return { pins, unplaced };
}

export async function listCoverage(): Promise<CoverageArea[]> {
  return query<CoverageArea>(
    `SELECT a.outward,
            string_agg(DISTINCT c.name, ', ') AS cleaners,
            count(DISTINCT c.id)::int         AS cleaner_count,
            (SELECT count(*)::int FROM jobs j
              WHERE j.outward = a.outward
                AND j.status <> 'cancelled')  AS jobs,
            (SELECT count(*)::int FROM coverage_requests r
              WHERE r.outward = a.outward)    AS requests
       FROM cleaner_areas a
       JOIN cleaners c ON c.id = a.cleaner_id AND c.status = 'approved'
      GROUP BY a.outward
      ORDER BY a.outward`
  );
}

/**
 * Map positions for postcode districts, cached in outcode_geo. Unknown ones
 * are fetched from postcodes.io once (failures cached as NULL so a typo'd
 * district doesn't hit the API on every page view). Returns only districts
 * with a real position.
 */
export async function getOutcodeGeo(
  outwards: string[]
): Promise<Map<string, { lat: number; lng: number }>> {
  const result = new Map<string, { lat: number; lng: number }>();
  const wanted = [...new Set(outwards.map((o) => o.toUpperCase()))].filter(
    (o) => /^[A-Z]{1,2}[0-9][A-Z0-9]?$/.test(o)
  );
  if (wanted.length === 0) return result;

  const cached = await query<{ outward: string; lat: number | null; lng: number | null }>(
    `SELECT outward, lat, lng FROM outcode_geo WHERE outward = ANY($1)`,
    [wanted]
  );
  const seen = new Set<string>();
  for (const row of cached) {
    seen.add(row.outward);
    if (row.lat !== null && row.lng !== null) {
      result.set(row.outward, { lat: Number(row.lat), lng: Number(row.lng) });
    }
  }

  // First visit after new coverage: look the stragglers up. One parallel
  // round, hard-capped — every lookup carries its own 4s timeout, so this
  // whole block is bounded at ~4s however many districts are new. Anything
  // past the cap fills in on later visits.
  const missing = wanted.filter((o) => !seen.has(o)).slice(0, 60);
  {
    await Promise.all(
      missing.map(async (outward) => {
        let lat: number | null = null;
        let lng: number | null = null;
        try {
          const res = await fetch(
            `https://api.postcodes.io/outcodes/${encodeURIComponent(outward)}`,
            { signal: AbortSignal.timeout(4000) }
          );
          if (res.ok) {
            const json = await res.json();
            if (
              typeof json?.result?.latitude === "number" &&
              typeof json?.result?.longitude === "number"
            ) {
              lat = json.result.latitude;
              lng = json.result.longitude;
            }
          } else if (res.status !== 404) {
            return; // API wobble — leave uncached so a later view retries
          }
        } catch {
          return; // timeout/network — retry on a later view
        }
        await query(
          `INSERT INTO outcode_geo (outward, lat, lng) VALUES ($1, $2, $3)
           ON CONFLICT (outward) DO NOTHING`,
          [outward, lat, lng]
        );
        if (lat !== null && lng !== null) result.set(outward, { lat, lng });
      })
    );
  }
  return result;
}

/** Postcodes that have produced work or enquiries but nobody covers. */
export async function listUncoveredDemand(): Promise<
  { outward: string; jobs: number; requests: number }[]
> {
  return query(
    `SELECT d.outward,
            (SELECT count(*)::int FROM jobs j
              WHERE j.outward = d.outward AND j.status <> 'cancelled') AS jobs,
            (SELECT count(*)::int FROM coverage_requests r
              WHERE r.outward = d.outward)                             AS requests
       FROM (
         SELECT outward FROM jobs
         UNION
         SELECT outward FROM coverage_requests
       ) d
      WHERE NOT EXISTS (
        SELECT 1 FROM cleaner_areas a
          JOIN cleaners c ON c.id = a.cleaner_id AND c.status = 'approved'
         WHERE a.outward = d.outward
      )
      ORDER BY d.outward`
  );
}


// ---------------------------------------------------------------------------
// Quotes
//
// A record of everyone who got as far as a price. The point is the ones who
// did not book: they are the only evidence of what the form loses, and without
// them a quiet week is indistinguishable from a broken booking button.
// ---------------------------------------------------------------------------

/**
 * Store or update one visitor's priced basket.
 *
 * Keyed on a session key the browser generates, so changing the basket updates
 * the same row instead of filling the table with every intermediate state. A
 * quote that has already converted is left alone — the booking is the fact that
 * matters, and a late keystroke must not overwrite it.
 */
export async function recordQuote(input: {
  sessionKey: string;
  postcode: string;
  outward: string;
  covered: boolean;
  items: QuoteLine[];
  subtotalPence: number;
  totalPence: number;
  source: string;
  /** Left by the customer so the office can follow the quote up. */
  customerName?: string;
  customerPhone?: string;
}): Promise<void> {
  await query(
    `INSERT INTO quotes
       (session_key, postcode, outward, covered, items,
        subtotal_pence, total_pence, source, customer_name, customer_phone)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10)
     ON CONFLICT (session_key) DO UPDATE SET
       postcode       = EXCLUDED.postcode,
       outward        = EXCLUDED.outward,
       covered        = EXCLUDED.covered,
       items          = EXCLUDED.items,
       subtotal_pence = EXCLUDED.subtotal_pence,
       total_pence    = EXCLUDED.total_pence,
       source         = CASE WHEN quotes.source = '' THEN EXCLUDED.source ELSE quotes.source END,
       customer_name  = CASE WHEN EXCLUDED.customer_name  <> '' THEN EXCLUDED.customer_name  ELSE quotes.customer_name  END,
       customer_phone = CASE WHEN EXCLUDED.customer_phone <> '' THEN EXCLUDED.customer_phone ELSE quotes.customer_phone END,
       updated_at     = now()
     WHERE quotes.booked_ref = ''`,
    [
      input.sessionKey,
      input.postcode,
      input.outward,
      input.covered,
      JSON.stringify(input.items),
      input.subtotalPence,
      input.totalPence,
      input.source,
      input.customerName ?? "",
      input.customerPhone ?? "",
    ]
  );
}

/** Mark the quote that became this booking, so the list can show conversion. */
export async function markQuoteBooked(
  sessionKey: string,
  ref: string
): Promise<void> {
  if (!sessionKey) return;
  // Matched by token too: a customer returning through a texted quote link
  // carries the token, not the browser session that first built the basket.
  await query(
    `UPDATE quotes SET booked_ref = $2, updated_at = now()
      WHERE (session_key = $1 OR token = $1) AND booked_ref = ''`,
    [sessionKey, ref]
  );
}

/**
 * Give a web quote a shareable token if it doesn't have one, so a texted
 * link can drop the customer back into /book with their basket rebuilt.
 */
export async function ensureQuoteToken(sessionKey: string): Promise<string | null> {
  const fresh = makeRef("Q").toLowerCase().replace("-", "");
  const row = await queryOne<{ token: string }>(
    `UPDATE quotes SET token = COALESCE(token, $2)
      WHERE session_key = $1
      RETURNING token`,
    [sessionKey, fresh]
  );
  return row?.token ?? null;
}

export async function listQuotes(limit = 100): Promise<QuoteRecord[]> {
  return query<QuoteRecord>(
    `SELECT id, session_key, postcode, outward, covered, items,
            subtotal_pence, total_pence, source, booked_ref,
            token, customer_name, customer_phone, customer_email, override_pence,
            offer_pct,
            to_char(offer_sent_at, 'YYYY-MM-DD HH24:MI') AS offer_sent_at,
            lead_price_pence, lead_sold_to,
            to_char(lead_listed_at, 'YYYY-MM-DD HH24:MI') AS lead_listed_at,
            to_char(lead_sold_at,   'YYYY-MM-DD HH24:MI') AS lead_sold_at,
            to_char(lead_credited_at, 'YYYY-MM-DD') AS lead_credited_at,
            to_char(lead_settled_at,  'YYYY-MM-DD') AS lead_settled_at,
            (SELECT c.name FROM cleaners c WHERE c.id = lead_sold_to) AS lead_sold_to_name,
            lead_credit_reason,
            to_char(lead_credit_requested_at, 'DD Mon HH24:MI') AS lead_credit_requested_at,
            to_char(expires_at, 'YYYY-MM-DD') AS expires_at,
            to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
       FROM quotes
      ORDER BY updated_at DESC
      LIMIT $1`,
    [Math.min(Math.max(limit, 1), 500)]
  );
}

/**
 * Put an un-booked quote up for sale as an exclusive lead. Every approved
 * cleaner covering the area is texted a redacted description — first to buy
 * gets the contact details, and the listing also takes the quote out of the
 * automatic discount chase for good.
 */
export async function listQuoteAsLead(
  quoteId: number,
  pricePence: number
): Promise<{ ok: boolean; reason?: string; alerted?: number }> {
  const quote = await queryOne<QuoteRecord>(
    `SELECT * FROM quotes WHERE id = $1`,
    [quoteId]
  );
  if (!quote) return { ok: false, reason: "Quote not found." };
  if (quote.booked_ref) return { ok: false, reason: "They already booked." };
  if (!quote.customer_phone) {
    return { ok: false, reason: "No phone number — nothing to sell." };
  }
  if (quote.lead_listed_at) return { ok: false, reason: "Already listed." };
  if (pricePence < 500 || pricePence > 5000) {
    return { ok: false, reason: "Price a lead between £5 and £50." };
  }

  await query(
    `UPDATE quotes SET lead_price_pence = $2, lead_listed_at = now()
      WHERE id = $1`,
    [quoteId, pricePence]
  );

  const items = (quote.items ?? [])
    .map((line) => `${line.qty}x ${line.label}`)
    .join(", ");

  // "quoted 2h ago" sells the lead's freshness — the single strongest line
  // in the pitch. Based on when the basket was last touched.
  const ageMs = Date.now() - new Date(quote.updated_at).getTime();
  const ageMinutes = Math.max(1, Math.round(ageMs / 60000));
  const age = Number.isNaN(ageMs)
    ? "today"
    : ageMinutes < 60
      ? `${ageMinutes}min ago`
      : ageMinutes < 48 * 60
        ? `${Math.round(ageMinutes / 60)}h ago`
        : `${Math.round(ageMinutes / 1440)} days ago`;

  const covering = await approvedCleanersCovering([quote.outward]);
  let alerted = 0;
  for (const row of covering) {
    const cleaner = await getCleaner(row.id);
    if (!cleaner || cleaner.paused_at) continue;
    await notifyCleaner(cleaner, {
      subject: `Lead for sale in ${quote.outward} — ${gbpShort(pricePence)}`,
      body:
        `${firstName(cleaner.name)}, a customer in ${quote.outward} priced up ` +
        `${items || "a clean"} at ${gbpShort(quote.total_pence)} just ${age} ` +
        `and hasn't booked.\n\n` +
        `Their name and number are for sale at ${gbpShort(pricePence)} — ` +
        `exclusive, first to buy gets it, credited if the number's dead.\n\n` +
        `Buy it on your dashboard: ${siteUrl()}/pro/dashboard`,
      smsBody:
        `Fresh For Less: lead for sale, ${quote.outward} — ${items || "clean"}, ` +
        `quoted ${gbpShort(quote.total_pence)} ${age}. ${gbpShort(pricePence)}, ` +
        `exclusive, first to buy: ${siteUrl()}/pro/dashboard`,
    });
    alerted += 1;
  }
  return { ok: true, alerted };
}

/** Unsold leads in this cleaner's patch, redacted until bought. */
export async function leadsForCleaner(cleanerId: number): Promise<
  {
    id: number;
    outward: string;
    items: QuoteLine[];
    total_pence: number;
    lead_price_pence: number;
    listed_at: string;
  }[]
> {
  return query(
    `SELECT q.id, q.outward, q.items, q.total_pence, q.lead_price_pence,
            to_char(q.lead_listed_at, 'DD Mon HH24:MI') AS listed_at
       FROM quotes q
      WHERE q.lead_listed_at IS NOT NULL
        AND q.lead_sold_to IS NULL
        AND q.booked_ref = ''
        AND q.lead_listed_at > now() - interval '7 days'
        AND q.outward IN (SELECT outward FROM cleaner_areas WHERE cleaner_id = $1)
      ORDER BY q.lead_listed_at DESC`,
    [cleanerId]
  );
}

/** Leads this cleaner bought, contact details included. */
export async function boughtLeadsForCleaner(cleanerId: number): Promise<
  {
    id: number;
    outward: string;
    customer_name: string;
    customer_phone: string;
    items: QuoteLine[];
    total_pence: number;
    lead_price_pence: number;
    sold_at: string;
    credited: boolean;
    credit_requested: boolean;
    lead_credit_reason: string;
  }[]
> {
  return query(
    `SELECT id, outward, customer_name, customer_phone, items, total_pence,
            lead_price_pence, lead_credit_reason,
            to_char(lead_sold_at, 'DD Mon HH24:MI') AS sold_at,
            (lead_credited_at IS NOT NULL) AS credited,
            (lead_credit_requested_at IS NOT NULL) AS credit_requested
       FROM quotes
      WHERE lead_sold_to = $1
        AND lead_sold_at > now() - interval '30 days'
      ORDER BY lead_sold_at DESC`,
    [cleanerId]
  );
}

/**
 * First to buy wins — the conditional UPDATE is the race, exactly like
 * accepting a job. The buyer is texted the contact details so the lead
 * survives a closed browser tab; the fee goes on their next invoice by
 * hand, which the admin's lead-fees list keeps track of.
 */
export async function buyLead(
  quoteId: number,
  cleanerId: number
): Promise<{ ok: boolean; reason?: string }> {
  const cleaner = await getCleaner(cleanerId);
  if (!cleaner || cleaner.status !== "approved") {
    return { ok: false, reason: "Your account can't buy leads at the moment." };
  }
  if (cleaner.paused_at) {
    return { ok: false, reason: "Your account is paused." };
  }

  const won = await query<{ id: number }>(
    `UPDATE quotes
        SET lead_sold_to = $2, lead_sold_at = now()
      WHERE id = $1 AND lead_listed_at IS NOT NULL
        AND lead_sold_to IS NULL AND booked_ref = ''
      RETURNING id`,
    [quoteId, cleanerId]
  );
  if (won.length === 0) {
    return { ok: false, reason: "Another cleaner bought this lead first." };
  }

  const quote = await queryOne<QuoteRecord>(`SELECT * FROM quotes WHERE id = $1`, [
    quoteId,
  ]);
  if (quote) {
    const items = (quote.items ?? [])
      .map((line) => `${line.qty}x ${line.label}`)
      .join(", ");
    await notifyCleaner(cleaner, {
      subject: `Your lead in ${quote.outward} — ${quote.customer_name}`,
      body:
        `${firstName(cleaner.name)}, this lead is yours alone.\n\n` +
        `Name: ${quote.customer_name || "Not given"}\n` +
        `Mobile: ${quote.customer_phone}\n` +
        `Wants: ${items}\n` +
        `Quoted online: ${gbpShort(quote.total_pence)}\n\n` +
        `Call while it's warm. ${gbpShort(quote.lead_price_pence)} goes on your ` +
        `next invoice — credited if the number's dead.`,
      smsBody:
        `Your FFL lead: ${quote.customer_name || "Customer"} ${quote.customer_phone}, ` +
        `${quote.outward} — ${items}, quoted ${gbpShort(quote.total_pence)}. ` +
        `Call while it's warm.`,
    });

    // The office hears about every sale as it happens — revenue shouldn't
    // need a page refresh to notice.
    await notifyAdmin({
      subject: `Lead sold — ${quote.outward} for ${gbpShort(quote.lead_price_pence)}`,
      smsBody:
        `LEAD SOLD: ${quote.outward} (${items || "clean"}, quoted ${gbpShort(quote.total_pence)}) ` +
        `bought by ${cleaner.business_name || cleaner.name} for ${gbpShort(quote.lead_price_pence)}. ` +
        `Fee on their next invoice.`,
    });
  }
  return { ok: true };
}

/**
 * The only reasons a lead credit can be asked for. Deliberately precise:
 * every one describes a defect in the LEAD, not a failure to convert it.
 * "Spoke to them but they didn't book" is not on the list on purpose.
 */
export const LEAD_CREDIT_REASONS: Record<string, string> = {
  "dead-number": "Number dead or unreachable — tried at least 3 times over 24 hours",
  "wrong-person": "Wrong person — the number belongs to somebody else",
  "never-asked": "Customer says they never asked for a quote",
  "already-mine": "Already my customer — I had quoted or booked them before buying",
};

/**
 * A buyer asks for their money back, with a reason off the fixed list. The
 * office is texted and decides; nothing is credited automatically.
 */
export async function requestLeadCredit(
  quoteId: number,
  cleanerId: number,
  reason: string
): Promise<{ ok: boolean; reason?: string }> {
  const label = LEAD_CREDIT_REASONS[reason];
  if (!label) return { ok: false, reason: "Pick a reason from the list." };

  const quote = await queryOne<QuoteRecord>(`SELECT * FROM quotes WHERE id = $1`, [
    quoteId,
  ]);
  if (!quote || quote.lead_sold_to !== cleanerId) {
    return { ok: false, reason: "That lead isn't yours." };
  }
  if (quote.lead_credited_at) return { ok: true };
  if (quote.lead_credit_requested_at) {
    return { ok: false, reason: "Already requested — the office is on it." };
  }
  const soldMs = Date.now() - new Date(quote.lead_sold_at ?? 0).getTime();
  if (soldMs > 7 * 24 * 60 * 60 * 1000) {
    return {
      ok: false,
      reason: "Credits need requesting within 7 days of buying the lead.",
    };
  }

  await query(
    `UPDATE quotes
        SET lead_credit_requested_at = now(), lead_credit_reason = $2
      WHERE id = $1`,
    [quoteId, reason]
  );

  const cleaner = await getCleaner(cleanerId);
  await notifyAdmin({
    subject: `Lead credit requested — ${quote.outward}`,
    smsBody:
      `CREDIT REQUEST: ${gbpShort(quote.lead_price_pence)} lead in ${quote.outward} ` +
      `(${quote.customer_name || "customer"}) from ${cleaner?.business_name || cleaner?.name}. ` +
      `Reason: ${label}. Approve or reject: ${siteUrl()}/admin/quotes`,
  });
  return { ok: true };
}

/** The office disagrees: the lead stands, the buyer is told politely. */
export async function rejectLeadCredit(
  quoteId: number
): Promise<{ ok: boolean; reason?: string }> {
  const quote = await queryOne<QuoteRecord>(`SELECT * FROM quotes WHERE id = $1`, [
    quoteId,
  ]);
  if (!quote?.lead_credit_requested_at) {
    return { ok: false, reason: "No credit request on that lead." };
  }
  await query(
    `UPDATE quotes SET lead_credit_requested_at = NULL WHERE id = $1`,
    [quoteId]
  );
  if (quote.lead_sold_to) {
    const cleaner = await getCleaner(quote.lead_sold_to);
    if (cleaner) {
      await notifyCleaner(cleaner, {
        subject: `Lead credit — ${quote.outward}`,
        body:
          `${firstName(cleaner.name)}, we've looked at the credit request on the ` +
          `${quote.outward} lead and the fee stands this time. If there's more to ` +
          `it, reply here and we'll talk it through.`,
        smsBody:
          `Fresh For Less: we've reviewed the ${quote.outward} lead credit request ` +
          `— the fee stands this time. Reply here if there's more to it.`,
      });
    }
  }
  return { ok: true };
}

/** A dud lead: fee wiped, buyer told. The office's one-button guarantee. */
export async function creditLead(
  quoteId: number
): Promise<{ ok: boolean; reason?: string }> {
  const quote = await queryOne<QuoteRecord>(`SELECT * FROM quotes WHERE id = $1`, [
    quoteId,
  ]);
  if (!quote?.lead_sold_to) return { ok: false, reason: "That lead wasn't sold." };
  if (quote.lead_credited_at) return { ok: true };

  await query(`UPDATE quotes SET lead_credited_at = now() WHERE id = $1`, [quoteId]);
  const cleaner = await getCleaner(quote.lead_sold_to);
  if (cleaner) {
    await notifyCleaner(cleaner, {
      subject: `Lead credited — ${quote.outward}`,
      body:
        `${firstName(cleaner.name)}, the ${gbpShort(quote.lead_price_pence)} lead in ` +
        `${quote.outward} has been credited — nothing to pay on it.`,
      smsBody:
        `Fresh For Less: the ${gbpShort(quote.lead_price_pence)} lead in ` +
        `${quote.outward} is credited — nothing to pay on it.`,
    });
  }
  return { ok: true };
}

/**
 * Lead fees due an invoice text: sold over an hour ago, not credited, not
 * yet texted. Claimed by stamping before sending, so a cron retry can't
 * bill anyone twice. The hour's delay is deliberate — the purchase moment
 * belongs to calling the customer, not to money.
 */
export async function claimLeadFeesForText(limit = 20): Promise<
  {
    id: number;
    outward: string;
    customer_name: string;
    lead_price_pence: number;
    lead_sold_to: number;
  }[]
> {
  return query(
    `UPDATE quotes SET lead_fee_texted_at = now()
      WHERE id IN (
        SELECT id FROM quotes
         WHERE lead_sold_to IS NOT NULL
           AND lead_credited_at IS NULL
           AND lead_credit_requested_at IS NULL
           AND lead_fee_texted_at IS NULL
           AND lead_sold_at <= now() - interval '1 hour'
           AND lead_sold_at > now() - interval '7 days'
         ORDER BY lead_sold_at
         LIMIT $1
      )
      RETURNING id, outward, customer_name, lead_price_pence, lead_sold_to`,
    [limit]
  );
}

/** Text the buyer the fee with the bank details, invoice-style. */
export async function sendLeadFeeText(lead: {
  id: number;
  outward: string;
  customer_name: string;
  lead_price_pence: number;
  lead_sold_to: number;
}): Promise<void> {
  const cleaner = await getCleaner(lead.lead_sold_to);
  if (!cleaner) return;
  const settings = await getSettings();
  const ref = `LEAD-${lead.id}`;
  const bank =
    settings.payee_account && settings.payee_sort_code
      ? `Pay by transfer to ${settings.payee_name || "Fresh For Less"}, ` +
        `sort ${settings.payee_sort_code}, account ${settings.payee_account}, ref ${ref} — ` +
        `or leave it and it goes on your next invoice.`
      : `It will be added to your next commission invoice.`;

  await notifyCleaner(cleaner, {
    subject: `Lead fee ${gbpShort(lead.lead_price_pence)} — ${ref}`,
    body:
      `${firstName(cleaner.name)}, the lead fee for ${lead.customer_name || "the customer"} ` +
      `in ${lead.outward} is ${gbpShort(lead.lead_price_pence)} (ref ${ref}).\n\n${bank}\n\n` +
      `If the number was dead, reply here and we'll credit it.`,
    smsBody:
      `Fresh For Less: lead fee ${gbpShort(lead.lead_price_pence)} for your ` +
      `${lead.outward} lead (${ref}). ${bank}`,
  });
}

/** The lead-sales scoreboard: volume and revenue, last 30 days and ever. */
export async function leadSalesStats(): Promise<{
  sold_30d: number;
  revenue_30d_pence: number;
  sold_all: number;
  revenue_all_pence: number;
  credited_all: number;
}> {
  const row = await queryOne<{
    sold_30d: number;
    revenue_30d_pence: number;
    sold_all: number;
    revenue_all_pence: number;
    credited_all: number;
  }>(
    `SELECT
       count(*) FILTER (WHERE lead_sold_at > now() - interval '30 days'
                          AND lead_credited_at IS NULL)::int AS sold_30d,
       COALESCE(sum(lead_price_pence) FILTER (
         WHERE lead_sold_at > now() - interval '30 days'
           AND lead_credited_at IS NULL), 0)::int AS revenue_30d_pence,
       count(*) FILTER (WHERE lead_credited_at IS NULL)::int AS sold_all,
       COALESCE(sum(lead_price_pence) FILTER (
         WHERE lead_credited_at IS NULL), 0)::int AS revenue_all_pence,
       count(*) FILTER (WHERE lead_credited_at IS NOT NULL)::int AS credited_all
       FROM quotes
      WHERE lead_sold_to IS NOT NULL`
  );
  return (
    row ?? {
      sold_30d: 0,
      revenue_30d_pence: 0,
      sold_all: 0,
      revenue_all_pence: 0,
      credited_all: 0,
    }
  );
}

/** Everything sold and not yet settled or credited, grouped per cleaner. */
export async function leadFeesOwed(): Promise<
  { cleaner_id: number; cleaner_name: string; leads: number; owed_pence: number }[]
> {
  return query(
    `SELECT c.id AS cleaner_id, c.name AS cleaner_name,
            count(*)::int AS leads,
            COALESCE(sum(q.lead_price_pence), 0)::int AS owed_pence
       FROM quotes q JOIN cleaners c ON c.id = q.lead_sold_to
      WHERE q.lead_sold_to IS NOT NULL
        AND q.lead_credited_at IS NULL
        AND q.lead_credit_requested_at IS NULL
        AND q.lead_settled_at IS NULL
      GROUP BY c.id, c.name
      ORDER BY owed_pence DESC`
  );
}

/** Called once the fees have been put on an invoice by hand. */
export async function settleLeadFees(cleanerId: number): Promise<number> {
  const rows = await query<{ id: number }>(
    `UPDATE quotes SET lead_settled_at = now()
      WHERE lead_sold_to = $1 AND lead_credited_at IS NULL
        AND lead_settled_at IS NULL
      RETURNING id`,
    [cleanerId]
  );
  return rows.length;
}

/** Headline figures for the last `days` days. */
export async function quoteStats(days = 7): Promise<{
  quotes: number;
  booked: number;
  quoted_pence: number;
  booked_pence: number;
}> {
  const row = await queryOne<{
    quotes: number;
    booked: number;
    quoted_pence: number;
    booked_pence: number;
  }>(
    `SELECT count(*)::int                                            AS quotes,
            count(*) FILTER (WHERE booked_ref <> '')::int            AS booked,
            coalesce(sum(total_pence), 0)::int                       AS quoted_pence,
            coalesce(sum(total_pence) FILTER (WHERE booked_ref <> ''), 0)::int AS booked_pence
       FROM quotes
      WHERE updated_at > now() - ($1 || ' days')::interval`,
    [String(Math.min(Math.max(days, 1), 365))]
  );
  return row ?? { quotes: 0, booked: 0, quoted_pence: 0, booked_pence: 0 };
}

/**
 * Conversion for one window, offset back in time, keyed on when the quote was
 * CREATED — so "this week vs last week" compares the quotes each price level
 * actually produced, unlike quoteStats, whose updated_at window moves
 * whenever a quote books or is edited.
 */
export async function quoteConversion(
  days = 7,
  offsetDays = 0
): Promise<{ quotes: number; booked: number }> {
  const span = String(Math.min(Math.max(days, 1), 365));
  const offset = String(Math.min(Math.max(offsetDays, 0), 365));
  const row = await queryOne<{ quotes: number; booked: number }>(
    `SELECT count(*)::int                                 AS quotes,
            count(*) FILTER (WHERE booked_ref <> '')::int AS booked
       FROM quotes
      WHERE created_at >  now() - (($1::int + $2::int) || ' days')::interval
        AND created_at <= now() - ($2 || ' days')::interval`,
    [span, offset]
  );
  return row ?? { quotes: 0, booked: 0 };
}


/**
 * Ask the whole network whether they know anyone covering an area we don't.
 *
 * A provisional job is a customer with a date, an address and a price that
 * nobody can work — the strongest recruiting argument there is, and it goes
 * stale the day the slot passes. This sends it to every approved cleaner,
 * including the ones nowhere near it: a carpet cleaner in Leeds doesn't want
 * the job, but they know who does.
 *
 * The real figures go in deliberately. "Do you know anyone in CH43" gets
 * shrugged at; "there's £99 sitting in CH43 on Tuesday, £79 of it theirs" gets
 * forwarded.
 */
export async function requestReferrals(
  jobId: number
): Promise<{ sent: number; total: number; unreachable: string[] }> {
  const job = await getJob(jobId);
  if (!job) return { sent: 0, total: 0, unreachable: [] };

  const items = job.items.map((line) => `${line.qty}x ${line.label}`).join(", ");
  const youKeep = gbpShort(job.total_pence - job.commission_pence);
  const join = `${siteUrl()}/pro`;

  const everyone = (await listCleaners("approved")).filter((c) => !c.paused_at);
  const unreachable: string[] = [];
  let sent = 0;

  for (const cleaner of everyone) {
    // Someone with texts off and email off would be counted as messaged while
    // nothing left the building, so decide reachability before sending.
    const reachableBySms =
      cleaner.notify_sms && isMobile(cleaner.phone) && Boolean(toE164(cleaner.phone));
    const reachable = reachableBySms || (cleaner.notify_email && Boolean(cleaner.email));
    if (!reachable) {
      unreachable.push(cleaner.name);
      continue;
    }

    await notifyCleaner(cleaner, {
      subject: `Know anyone in ${job.outward}? There's a ${gbpShort(job.total_pence)} job waiting`,
      body:
        `${cleaner.name}, we've taken a booking in ${job.outward} and nobody ` +
        `covers it yet, so the customer is waiting.\n\n` +
        `Area: ${job.outward}\n` +
        `Date: ${job.slot_date} (${job.slot_window.toUpperCase()})\n` +
        `Job: ${items}\n` +
        `Job value: ${gbpShort(job.total_pence)} — the cleaner keeps ${youKeep}\n\n` +
        `If you know a carpet cleaner working that area, send them to ${join}. ` +
        `Approved before the slot and the job is theirs — and so is everything ` +
        `else we take there.\n\n` +
        `If you can cover it yourself, add the area in your dashboard and it ` +
        `will come straight to you.`,
      smsBody:
        `${gbpShort(job.total_pence)} job in ${job.outward} on ${job.slot_date} ` +
        `(${job.slot_window.toUpperCase()}) and nobody covers it. ` +
        `Know a carpet cleaner there? Send them ${join} — approved before the ` +
        `slot and it's theirs.`,
    });

    sent += 1;
  }

  return { sent, total: everyone.length, unreachable };
}


/**
 * Pause or resume a cleaner.
 *
 * Deliberately not a status change: suspending somebody for a fortnight's
 * holiday loses their place in every list and reads, to them, like a sanction.
 * A pause stops offers and the texts that carry them, and leaves the account,
 * the areas and the history exactly as they are. Work they have already
 * accepted is untouched — a pause must never abandon a customer on Thursday.
 */
export async function setCleanerPaused(
  id: number,
  paused: boolean
): Promise<void> {
  // A manual pause has no reason code, so paying an invoice never undoes it.
  await query(
    `UPDATE cleaners SET paused_at = ${paused ? "now()" : "NULL"}, pause_reason = '' WHERE id = $1`,
    [id]
  );
}

/**
 * Pause every approved cleaner with commission unpaid past the grace period —
 * the agreement's "commission unpaid after 7 days pauses new jobs". MANUAL
 * ONLY: this ran from the nightly invoice cron until 2026-11-23, when it
 * paused and texted cleaners whose old invoices had never been marked settled.
 * It is now a button on /admin/invoices and nothing else calls it. The pause
 * is tagged 'overdue' so settling the bill lifts it automatically, and a pause
 * the office chose by hand is never touched.
 */
export async function pauseOverdueCleaners(): Promise<
  { id: number; name: string; owed_pence: number }[]
> {
  const paused = await query<{ id: number; name: string; owed_pence: number }>(
    `UPDATE cleaners c
        SET paused_at = now(), pause_reason = 'overdue'
      WHERE c.status = 'approved' AND c.paused_at IS NULL
        AND EXISTS (
          SELECT 1 FROM commission_invoices i
           WHERE i.cleaner_id = c.id AND i.status = 'issued'
             AND i.issued_at <= now() - ($1 || ' days')::interval
        )
      RETURNING c.id, c.name,
                (SELECT COALESCE(sum(total_pence),0)::int FROM commission_invoices
                  WHERE cleaner_id = c.id AND status = 'issued') AS owed_pence`,
    [String(COMMISSION_PAUSE_DAYS)]
  );

  for (const row of paused) {
    const cleaner = await getCleaner(row.id);
    if (!cleaner) continue;
    await notifyCleaner(cleaner, {
      subject: "New jobs paused — commission overdue",
      body:
        `${firstName(cleaner.name)}, commission of ${gbpShort(row.owed_pence)} has been ` +
        `unpaid for more than ${COMMISSION_PAUSE_DAYS} days, so new jobs are paused ` +
        `for you from today.\n\n` +
        `The moment it's settled you're back in — automatically, nothing to ask for.\n` +
        `Pay here: ${siteUrl()}/pro/invoices\n\n` +
        `Already paid? Bank transfers can take a day to be marked — reply to this ` +
        `and we'll check.`,
      smsBody:
        `Fresh For Less: commission ${gbpShort(row.owed_pence)} is over ` +
        `${COMMISSION_PAUSE_DAYS} days unpaid, so new jobs are paused. Settle it and ` +
        `you're back on automatically: ${siteUrl()}/pro/invoices`,
    });
  }

  if (paused.length > 0) {
    await notifyAdmin({
      subject: `${paused.length} cleaner${paused.length === 1 ? "" : "s"} paused for overdue commission`,
      smsBody:
        `AUTO-PAUSED for overdue commission:\n` +
        paused.map((p) => `${p.name} — ${gbpShort(p.owed_pence)}`).join("\n") +
        `\n${siteUrl()}/admin/invoices`,
    });
  }
  return paused;
}

const PAUSE_NOTICE_SUBJECT = "New jobs paused — commission overdue";
const PAUSE_CORRECTION_SUBJECT = "Please ignore our last message — sent in error";

/**
 * Cleaners who were actually sent the overdue-pause notice (2026-11-23, in
 * error), matched from the notifications log by phone/email, with whether each
 * has already had the correction. Drives the apology card on /admin.
 */
export async function listPauseNoticeRecipients(): Promise<
  { id: number; name: string; corrected: boolean; still_paused: boolean }[]
> {
  const sentTo = await query<{ recipient: string }>(
    `SELECT DISTINCT recipient FROM notifications
      WHERE direction = 'out' AND subject = $1 AND sent_at IS NOT NULL`,
    [PAUSE_NOTICE_SUBJECT]
  );
  if (sentTo.length === 0) return [];

  // Any logged correction row counts, sent or not — a failed send shows in the
  // admin log for retry rather than being silently re-fired here.
  const correctedTo = await query<{ recipient: string }>(
    `SELECT DISTINCT recipient FROM notifications
      WHERE direction = 'out' AND subject = $1`,
    [PAUSE_CORRECTION_SUBJECT]
  );
  const got = new Set(sentTo.map((r) => r.recipient.toLowerCase()));
  const fixed = new Set(correctedTo.map((r) => r.recipient.toLowerCase()));

  const cleaners = await query<{
    id: number;
    name: string;
    email: string;
    phone: string;
    paused_at: string | null;
    pause_reason: string;
  }>(`SELECT id, name, email, phone, paused_at, pause_reason FROM cleaners`);

  const out: { id: number; name: string; corrected: boolean; still_paused: boolean }[] = [];
  for (const c of cleaners) {
    const addresses = [c.email.toLowerCase(), (toE164(c.phone) ?? "").toLowerCase()].filter(
      Boolean
    );
    if (!addresses.some((a) => got.has(a))) continue;
    out.push({
      id: c.id,
      name: c.name,
      corrected: addresses.some((a) => fixed.has(a)),
      still_paused: c.paused_at !== null && c.pause_reason === "overdue",
    });
  }
  return out;
}

/**
 * Put right the erroneous overdue-pause messages of 2026-11-23: lift every
 * automatic pause, then text (and email) each cleaner who received the notice
 * to say it was sent in error and to disregard it. Safe to run twice — anyone
 * already sent the correction is skipped.
 */
export async function sendPauseCorrection(): Promise<{ sent: number; unpaused: number }> {
  // The pause itself was the error, so lift it before anything else.
  const unpaused = await query<{ id: number }>(
    `UPDATE cleaners SET paused_at = NULL, pause_reason = ''
      WHERE pause_reason = 'overdue' RETURNING id`
  );

  let sent = 0;
  for (const r of await listPauseNoticeRecipients()) {
    if (r.corrected) continue;
    const cleaner = await getCleaner(r.id);
    if (!cleaner) continue;
    await notifyCleaner(cleaner, {
      subject: PAUSE_CORRECTION_SUBJECT,
      body:
        `${firstName(cleaner.name)}, please disregard the message we sent about new ` +
        `jobs being paused for overdue commission — it went out in error and does ` +
        `not apply to you.\n\n` +
        `You are not paused and nothing has changed on your account. Jobs keep ` +
        `coming through as normal, and there's nothing you need to do.\n\n` +
        `Sorry for the confusion.`,
      smsBody:
        `Fresh For Less: please IGNORE our earlier text about new jobs being ` +
        `paused for overdue commission — it was sent in error. You are not paused ` +
        `and nothing has changed. Sorry for the confusion.`,
    });
    sent++;
  }
  return { sent, unpaused: unpaused.length };
}

/**
 * Lift an automatic overdue pause once nothing is left overdue. Called after
 * any invoice is settled; a hand-applied pause (no reason code) stays put.
 */
export async function unpauseIfSettled(cleanerId: number): Promise<void> {
  const lifted = await query<{ id: number }>(
    `UPDATE cleaners c
        SET paused_at = NULL, pause_reason = ''
      WHERE c.id = $1 AND c.pause_reason = 'overdue'
        AND NOT EXISTS (
          SELECT 1 FROM commission_invoices i
           WHERE i.cleaner_id = c.id AND i.status = 'issued'
             AND i.issued_at <= now() - ($2 || ' days')::interval
        )
      RETURNING c.id`,
    [cleanerId, String(COMMISSION_PAUSE_DAYS)]
  );
  if (lifted.length === 0) return;

  const cleaner = await getCleaner(cleanerId);
  if (cleaner) {
    await notifyCleaner(cleaner, {
      subject: "You're back on",
      body:
        `${firstName(cleaner.name)}, that commission is settled and new jobs are ` +
        `switched back on for you. Thanks for sorting it.`,
      smsBody: `Fresh For Less: commission settled — new jobs are back on for you.`,
    });
  }
}

/**
 * Every unassigned job, for the board on the cleaner dashboard.
 *
 * A text can be missed, deleted or arrive while someone is up a ladder, and a
 * job nobody sees goes unfilled while cleaners sit idle. This deliberately
 * ignores registered areas: a cleaner who would travel for a £200 job is a
 * better outcome than an empty slot, and they can see the area before deciding.
 * Provisional jobs are included — those are the ones with nobody at all.
 */
export async function listOpenJobs(): Promise<Job[]> {
  // A job held for one cleaner stays off everyone's board until the hold
  // lapses; the held cleaner sees it in their own offers list instead.
  return query<Job>(
    `SELECT ${JOB_COLUMNS}
       FROM jobs j
      WHERE j.cleaner_id IS NULL
        AND j.status IN ('offered', 'unfilled', 'provisional')
        AND j.slot_date >= CURRENT_DATE
        AND (j.held_for_cleaner_id IS NULL OR j.held_until <= now())
      ORDER BY j.slot_date, j.slot_window
      LIMIT 50`
  );
}


export type NearbyCleaner = {
  id: number;
  name: string;
  business_name: string;
  phone: string;
  email: string;
  paused: boolean;
  /** True when the job's own area is already on their coverage list. */
  covers: boolean;
  /** The area of theirs the distance was measured from. */
  nearest_outward: string;
  miles: number | null;
};

/**
 * Who is nearest to a job, for the office deciding who to ring.
 *
 * Distance is measured from the closest area a cleaner has registered, because
 * that is the only location we hold — nobody is asked for a home address when
 * they sign up, and a yard or a van's overnight parking is a better proxy for
 * where they start anyway.
 *
 * Cleaners who already cover the job's own area come first whatever the
 * arithmetic says: they have told us they work there, which beats a
 * calculation. Anyone we cannot place sorts last rather than disappearing.
 */
export async function nearestCleaners(
  jobOutward: string,
  limit = 8
): Promise<NearbyCleaner[]> {
  const cleaners = await listCleaners("approved");
  if (cleaners.length === 0) return [];

  const areaRows = await query<{ cleaner_id: number; outward: string }>(
    `SELECT cleaner_id, outward FROM cleaner_areas`
  );
  const byCleaner = new Map<number, string[]>();
  for (const row of areaRows) {
    byCleaner.set(row.cleaner_id, [...(byCleaner.get(row.cleaner_id) ?? []), row.outward]);
  }

  const coords = await outcodeCoords([
    jobOutward,
    ...areaRows.map((row) => row.outward),
  ]);
  const origin = coords.get(jobOutward.trim().toUpperCase()) ?? null;

  const ranked: NearbyCleaner[] = cleaners.map((cleaner) => {
    const areas = byCleaner.get(cleaner.id) ?? [];
    let miles: number | null = null;
    let nearest = "";

    if (origin) {
      for (const outward of areas) {
        const point = coords.get(outward.toUpperCase());
        if (!point) continue;
        const distance = distanceMiles(origin, point);
        if (miles === null || distance < miles) {
          miles = distance;
          nearest = outward;
        }
      }
    }

    return {
      id: cleaner.id,
      name: cleaner.name,
      business_name: cleaner.business_name,
      phone: cleaner.phone,
      email: cleaner.email,
      paused: Boolean(cleaner.paused_at),
      covers: areas.some(
        (outward) => outward.toUpperCase() === jobOutward.trim().toUpperCase()
      ),
      nearest_outward: nearest,
      miles,
    };
  });

  ranked.sort((a, b) => {
    if (a.covers !== b.covers) return a.covers ? -1 : 1;
    if (a.paused !== b.paused) return a.paused ? 1 : -1;
    if (a.miles === null) return 1;
    if (b.miles === null) return -1;
    return a.miles - b.miles;
  });

  return ranked.slice(0, limit);
}


/**
 * Offer a job by hand to cleaners the office has picked.
 *
 * Exactly the same text and the same first-to-accept race as the automatic
 * broadcast — the only difference is who it goes to. Used on jobs in areas
 * nobody has registered, where the automatic match finds nobody at all.
 *
 * The job moves to 'offered' so the dashboard, the unfilled chaser and the
 * accept path all treat it as live work rather than something still waiting on
 * the office.
 */
export async function offerJobToCleaners(
  jobId: number,
  cleanerIds: number[]
): Promise<{ sent: number; skipped: string[] }> {
  const job = await getJob(jobId);
  if (!job || job.cleaner_id) return { sent: 0, skipped: [] };

  const skipped: string[] = [];
  let sent = 0;

  for (const cleanerId of cleanerIds) {
    const cleaner = await getCleaner(cleanerId);
    if (!cleaner) continue;
    if (cleaner.status !== "approved") {
      skipped.push(`${cleaner.name} (not approved)`);
      continue;
    }
    if (cleaner.paused_at) {
      skipped.push(`${cleaner.name} (paused)`);
      continue;
    }
    await sendJobOffer(job, cleaner);
    sent += 1;
  }

  if (sent > 0) {
    await query(
      `UPDATE jobs SET status = 'offered'
        WHERE id = $1 AND cleaner_id IS NULL
          AND status IN ('provisional', 'unfilled')`,
      [jobId]
    );
  }

  return { sent, skipped };
}

/**
 * First refusal: hold a job for one cleaner until a deadline. While the hold
 * is live the job is off the open board and nobody else can accept it; the
 * cleaner is texted that it's theirs alone until then. The hold lapses by
 * time, so acceptance opens up the second it expires even if nothing runs —
 * the daily cron then re-broadcasts anything that lapsed untaken.
 */
export async function holdJobForCleaner(
  jobId: number,
  cleanerId: number,
  hours: number
): Promise<{ ok: boolean; reason?: string; until?: string }> {
  const job = await getJob(jobId);
  if (!job) return { ok: false, reason: "Job not found." };
  if (job.cleaner_id || !["provisional", "unfilled", "offered"].includes(job.status)) {
    return { ok: false, reason: "Only an unassigned job can be held." };
  }
  const cleaner = await getCleaner(cleanerId);
  if (!cleaner || cleaner.status !== "approved") {
    return { ok: false, reason: "Pick an approved cleaner to hold it for." };
  }
  if (cleaner.paused_at) {
    return { ok: false, reason: `${cleaner.name} is paused — unpause them first.` };
  }

  const window = Math.max(1, Math.min(72, Math.round(hours)));
  // The clock only runs 8am-8pm UK time: a cleaner texted at 11pm shouldn't
  // lose first refusal while asleep. A deadline that would land overnight
  // moves to the next morning at 8am plus the full window.
  const updated = await query<{ held_until: string }>(
    `UPDATE jobs
        SET held_for_cleaner_id = $2,
            held_until = (
              SELECT CASE
                WHEN EXTRACT(HOUR FROM t AT TIME ZONE 'Europe/London') >= 20
                  THEN ((date_trunc('day', t AT TIME ZONE 'Europe/London')
                          + interval '1 day 8 hours') AT TIME ZONE 'Europe/London')
                       + ($3 || ' hours')::interval
                WHEN EXTRACT(HOUR FROM t AT TIME ZONE 'Europe/London') < 8
                  THEN ((date_trunc('day', t AT TIME ZONE 'Europe/London')
                          + interval '8 hours') AT TIME ZONE 'Europe/London')
                       + ($3 || ' hours')::interval
                ELSE t
              END
              FROM (SELECT now() + ($3 || ' hours')::interval AS t) raw
            ),
            status = CASE WHEN status IN ('provisional','unfilled') THEN 'offered' ELSE status END
      WHERE id = $1 AND cleaner_id IS NULL
      RETURNING to_char(held_until AT TIME ZONE 'Europe/London', 'HH24:MI on DD Mon') AS held_until`,
    [jobId, cleanerId, String(window)]
  );
  if (updated.length === 0) return { ok: false, reason: "That job has just been taken." };
  const until = updated[0].held_until;

  await query(
    `INSERT INTO job_offers (job_id, cleaner_id) VALUES ($1,$2)
     ON CONFLICT (job_id, cleaner_id) DO NOTHING`,
    [jobId, cleanerId]
  );

  const items = job.items.map((line) => `${line.qty}x ${line.label}`).join(", ");
  const youKeep = gbpShort(job.total_pence - job.commission_pence);
  await notifyCleaner(cleaner, {
    jobId,
    subject: `First refusal — ${job.outward} on ${job.slot_date}, yours until ${until}`,
    body:
      `${firstName(cleaner.name)}, this job is held for you alone until ${until} ` +
      `— nobody else can take it before then.\n\n` +
      `Date: ${job.slot_date} (${job.slot_window.toUpperCase()})\n` +
      `Job: ${items}\n` +
      `Job value: ${gbpShort(job.total_pence)}\n` +
      `Commission: ${gbpShort(job.commission_pence)} — you keep ${youKeep}\n\n` +
      `Reply YES to this text to take it, or accept on your dashboard: ` +
      `${siteUrl()}/pro/dashboard\n` +
      `After ${until} it's passed on.`,
    smsBody:
      `Fresh For Less: first refusal on ${job.outward}, ${job.slot_date} ` +
      `${job.slot_window.toUpperCase()}, ${gbpShort(job.total_pence)} (you keep ${youKeep}). ` +
      `Yours alone until ${until}. Reply YES to take it, or: ${siteUrl()}/pro/dashboard`,
  });

  return { ok: true, until };
}

/** The company with automatic first refusal in an area, if fit to take work. */
export async function getPreferredCleanerFor(
  outward: string
): Promise<{ id: number; name: string; first_refusal_hours: number } | null> {
  return queryOne<{ id: number; name: string; first_refusal_hours: number }>(
    `SELECT c.id, c.name, c.first_refusal_hours
       FROM cleaner_areas a
       JOIN cleaners c ON c.id = a.cleaner_id
      WHERE a.outward = $1 AND a.preferred
        AND c.status = 'approved' AND c.paused_at IS NULL`,
    [outward]
  );
}

/** The backup company for an area — hears about a job only when the area
 *  cleaner declines it or lets the hold lapse. */
export async function getBackupCleanerFor(
  outward: string
): Promise<{ id: number; name: string; first_refusal_hours: number } | null> {
  return queryOne<{ id: number; name: string; first_refusal_hours: number }>(
    `SELECT c.id, c.name, c.first_refusal_hours
       FROM cleaner_areas a
       JOIN cleaners c ON c.id = a.cleaner_id
      WHERE a.outward = $1 AND a.backup
        AND c.status = 'approved' AND c.paused_at IS NULL`,
    [outward]
  );
}

/**
 * Hand a job on after the held cleaner is out of it (declined, or the hold
 * lapsed). The area's backup gets their own hold if they're free, haven't
 * already said no, and aren't the one who just dropped it; failing that the
 * job goes out to everyone covering. Returns what happened, for the admin text.
 */
export async function passJobOn(
  jobId: number,
  excludeCleanerId?: number
): Promise<{ handedTo: string | null; offered: number }> {
  const job = await getJob(jobId);
  if (!job || job.cleaner_id || !["offered", "unfilled", "provisional"].includes(job.status)) {
    return { handedTo: null, offered: 0 };
  }

  const backup = await getBackupCleanerFor(job.outward);
  if (backup && backup.id !== excludeCleanerId) {
    const alreadyAnswered = await queryOne<{ n: number }>(
      `SELECT count(*)::int AS n FROM job_offers
        WHERE job_id = $1 AND cleaner_id = $2 AND response IS NOT NULL`,
      [jobId, backup.id]
    );
    const free =
      (alreadyAnswered?.n ?? 0) === 0 &&
      (
        await findMatchingCleaners(job.outward, job.slot_date, job.slot_window)
      ).some((c) => c.id === backup.id);
    if (free) {
      const hold = await holdJobForCleaner(jobId, backup.id, backup.first_refusal_hours);
      if (hold.ok) return { handedTo: backup.name, offered: 1 };
    }
  }

  const offered = await broadcastJob(jobId, job.outward, job.slot_date, job.slot_window);
  return { handedTo: null, offered };
}

/**
 * Mark the districts where this company gets automatic first refusal, and
 * how long their head start lasts. One preferred company per district — a
 * clash is refused by name so the office resolves it deliberately rather
 * than one cleaner silently stealing another's patch.
 */
export async function setPreferredAreas(
  cleanerId: number,
  outwards: string[],
  hours: number
): Promise<{ ok: boolean; reason?: string }> {
  if (outwards.length > 0) {
    const clashes = await query<{ outward: string; name: string }>(
      `SELECT a.outward, c.name
         FROM cleaner_areas a JOIN cleaners c ON c.id = a.cleaner_id
        WHERE a.preferred AND a.cleaner_id <> $1 AND a.outward = ANY($2::text[])
        ORDER BY a.outward`,
      [cleanerId, outwards]
    );
    if (clashes.length > 0) {
      const listed = clashes
        .slice(0, 5)
        .map((c) => `${c.outward} (${c.name})`)
        .join(", ");
      return {
        ok: false,
        reason: `Already someone's patch: ${listed}${clashes.length > 5 ? ` and ${clashes.length - 5} more` : ""}. Take it off them first.`,
      };
    }
  }

  await query(
    `UPDATE cleaner_areas SET preferred = false WHERE cleaner_id = $1`,
    [cleanerId]
  );
  for (const outward of outwards) {
    // Preferred implies covered — add the district if they don't claim it yet.
    await query(
      `INSERT INTO cleaner_areas (cleaner_id, outward) VALUES ($1,$2)
       ON CONFLICT (cleaner_id, outward) DO NOTHING`,
      [cleanerId, outward]
    );
  }
  if (outwards.length > 0) {
    await query(
      `UPDATE cleaner_areas SET preferred = true
        WHERE cleaner_id = $1 AND outward = ANY($2::text[])`,
      [cleanerId, outwards]
    );
  }
  await query(
    `UPDATE cleaners SET first_refusal_hours = $2 WHERE id = $1`,
    [cleanerId, Math.max(1, Math.min(72, Math.round(hours)))]
  );
  return { ok: true };
}

/** A cleaner's districts with automatic first refusal, for their card. */
export async function getPreferredAreas(cleanerId: number): Promise<string[]> {
  const rows = await query<{ outward: string }>(
    `SELECT outward FROM cleaner_areas
      WHERE cleaner_id = $1 AND preferred ORDER BY outward`,
    [cleanerId]
  );
  return rows.map((r) => r.outward);
}

/**
 * Mark the districts where this company is the backup — second in line when
 * the area cleaner declines or lets a hold lapse. One backup per district,
 * clashes refused by name, exactly like the preferred patch.
 */
export async function setBackupAreas(
  cleanerId: number,
  outwards: string[]
): Promise<{ ok: boolean; reason?: string }> {
  if (outwards.length > 0) {
    const clashes = await query<{ outward: string; name: string }>(
      `SELECT a.outward, c.name
         FROM cleaner_areas a JOIN cleaners c ON c.id = a.cleaner_id
        WHERE a.backup AND a.cleaner_id <> $1 AND a.outward = ANY($2::text[])
        ORDER BY a.outward`,
      [cleanerId, outwards]
    );
    if (clashes.length > 0) {
      const listed = clashes
        .slice(0, 5)
        .map((c) => `${c.outward} (${c.name})`)
        .join(", ");
      return {
        ok: false,
        reason: `Already someone's backup patch: ${listed}${clashes.length > 5 ? ` and ${clashes.length - 5} more` : ""}. Take it off them first.`,
      };
    }
    // Being first and second in line in the same district is a loop, not a
    // safety net — refuse it rather than quietly double-booking one company.
    const own = await query<{ outward: string }>(
      `SELECT outward FROM cleaner_areas
        WHERE cleaner_id = $1 AND preferred AND outward = ANY($2::text[])
        ORDER BY outward`,
      [cleanerId, outwards]
    );
    if (own.length > 0) {
      return {
        ok: false,
        reason: `They already hold ${own.map((r) => r.outward).join(", ")} as the area cleaner — a company can't be its own backup.`,
      };
    }
  }

  await query(`UPDATE cleaner_areas SET backup = false WHERE cleaner_id = $1`, [
    cleanerId,
  ]);
  for (const outward of outwards) {
    // Backup implies covered — add the district if they don't claim it yet.
    await query(
      `INSERT INTO cleaner_areas (cleaner_id, outward) VALUES ($1,$2)
       ON CONFLICT (cleaner_id, outward) DO NOTHING`,
      [cleanerId, outward]
    );
  }
  if (outwards.length > 0) {
    await query(
      `UPDATE cleaner_areas SET backup = true
        WHERE cleaner_id = $1 AND outward = ANY($2::text[])`,
      [cleanerId, outwards]
    );
  }
  return { ok: true };
}

/** A cleaner's districts where they stand backup, for their card. */
export async function getBackupAreas(cleanerId: number): Promise<string[]> {
  const rows = await query<{ outward: string }>(
    `SELECT outward FROM cleaner_areas
      WHERE cleaner_id = $1 AND backup ORDER BY outward`,
    [cleanerId]
  );
  return rows.map((r) => r.outward);
}

/** Take the hold off a job early. Quiet — nobody is texted. */
export async function releaseHold(jobId: number): Promise<void> {
  await query(
    `UPDATE jobs SET held_for_cleaner_id = NULL, held_until = NULL WHERE id = $1`,
    [jobId]
  );
}

/**
 * Holds that lapsed with the job still untaken: clear them, mark the silence
 * against the holder's service record, and pass the job on — the area's
 * backup first, everyone covering otherwise. Runs hourly through the day;
 * acceptance was already open to all from the moment each hold expired.
 */
export async function releaseExpiredHolds(): Promise<number> {
  const lapsed = await query<{
    id: number;
    was_held_for: number;
    outward: string;
    slot_date: string;
    slot_window: SlotWindow;
  }>(
    `WITH lapsed AS (
       SELECT id, held_for_cleaner_id AS was_held_for
         FROM jobs
        WHERE cleaner_id IS NULL
          AND held_for_cleaner_id IS NOT NULL
          AND held_until <= now()
          AND status IN ('offered', 'unfilled')
     )
     UPDATE jobs j
        SET held_for_cleaner_id = NULL, held_until = NULL
       FROM lapsed l
      WHERE j.id = l.id
      RETURNING j.id, l.was_held_for, j.outward,
                to_char(j.slot_date, 'YYYY-MM-DD') AS slot_date, j.slot_window`
  );
  for (const job of lapsed) {
    // A hold that ran out unanswered counts against the acceptance rate the
    // same way a decline does — silence is how most jobs are actually lost.
    await query(
      `UPDATE job_offers SET response = 'expired', responded_at = now()
        WHERE job_id = $1 AND cleaner_id = $2 AND response IS NULL`,
      [job.id, job.was_held_for]
    );
    const passed = await passJobOn(job.id, job.was_held_for);
    await notifyAdmin({
      subject: `First refusal lapsed — job ${job.id} in ${job.outward}`,
      smsBody:
        `HOLD LAPSED: ${job.outward} on ${job.slot_date} ${job.slot_window.toUpperCase()} ` +
        `went unanswered. ` +
        (passed.handedTo
          ? `Now held for the backup, ${passed.handedTo}.`
          : `Offered to ${passed.offered} cleaner${passed.offered === 1 ? "" : "s"}.`),
      jobId: job.id,
    });
  }
  return lapsed.length;
}


export type BookedDay = {
  day: string;
  jobs: number;
  value_pence: number;
  commission_pence: number;
  cancelled_jobs: number;
  cancelled_pence: number;
};

/**
 * What was booked each day — by the day the booking was taken, not the day of
 * the clean.
 *
 * This is the number that answers "is the website working this week", and it
 * has to be separate from the completed-work figures further down the page:
 * a busy Tuesday for bookings is a busy Thursday for cleaning, and mixing them
 * hides both.
 *
 * Cancellations are counted beside the day they were booked rather than
 * deducted, so a day that took £400 and lost one booking still shows the £400
 * the site earned and the loss next to it.
 */
export async function upsertAdSpend(input: {
  day: string;
  metaPence: number;
  googlePence: number;
  otherPence: number;
  notes: string;
}): Promise<void> {
  await query(
    `INSERT INTO ad_spend (day, meta_pence, google_pence, other_pence, notes)
     VALUES ($1::date, $2, $3, $4, $5)
     ON CONFLICT (day) DO UPDATE SET
       meta_pence = EXCLUDED.meta_pence,
       google_pence = EXCLUDED.google_pence,
       other_pence = EXCLUDED.other_pence,
       notes = EXCLUDED.notes,
       updated_at = now()`,
    [input.day, input.metaPence, input.googlePence, input.otherPence, input.notes]
  );
}

/**
 * The profit picture, one row per calendar day whether anything happened or
 * not — a day of spend with no bookings is exactly the row that matters.
 *
 * Bookings are counted on the day they were MADE (not cleaned), because
 * that's the day the ad money that won them was spent. Commission is already
 * net of any discount code, which by policy comes out of commission.
 */
export async function profitByDay(days = 30): Promise<ProfitDay[]> {
  const n = Math.min(Math.max(days, 1), 180);
  return query<ProfitDay>(
    `WITH span AS (
       SELECT generate_series(
                (now() AT TIME ZONE 'Europe/London')::date - ($1::int - 1),
                (now() AT TIME ZONE 'Europe/London')::date,
                interval '1 day'
              )::date AS day
     ),
     q AS (
       SELECT (updated_at AT TIME ZONE 'Europe/London')::date AS day,
              count(*)::int AS quotes,
              count(*) FILTER (WHERE customer_phone <> '')::int AS leads
         FROM quotes
        GROUP BY 1
     ),
     b AS (
       SELECT (created_at AT TIME ZONE 'Europe/London')::date AS day,
              count(*)::int AS jobs,
              COALESCE(sum(total_pence),0)::int AS value_pence,
              COALESCE(sum(commission_pence),0)::int AS commission_pence
         FROM jobs
        WHERE status <> 'cancelled'
        GROUP BY 1
     )
     SELECT to_char(span.day, 'YYYY-MM-DD') AS day,
            COALESCE(q.quotes, 0) AS quotes,
            COALESCE(q.leads, 0) AS leads,
            COALESCE(b.jobs, 0) AS jobs,
            COALESCE(b.value_pence, 0) AS value_pence,
            COALESCE(b.commission_pence, 0) AS commission_pence,
            COALESCE(a.meta_pence + a.google_pence + a.other_pence, 0) AS spend_pence
       FROM span
       LEFT JOIN q ON q.day = span.day
       LEFT JOIN b ON b.day = span.day
       LEFT JOIN ad_spend a ON a.day = span.day
      ORDER BY span.day DESC`,
    [String(n)]
  );
}

/**
 * Set just the Meta figure for a day, leaving Google/other alone — the
 * quick-entry grid is Meta-only because that's where the daily budget lives.
 */
export async function setMetaSpend(day: string, metaPence: number): Promise<void> {
  await query(
    `INSERT INTO ad_spend (day, meta_pence)
     VALUES ($1::date, $2)
     ON CONFLICT (day) DO UPDATE SET
       meta_pence = EXCLUDED.meta_pence,
       updated_at = now()`,
    [day, metaPence]
  );
}

export async function listAdSpend(days = 30): Promise<AdSpendDay[]> {
  return query<AdSpendDay>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day,
            meta_pence, google_pence, other_pence, notes
       FROM ad_spend
      WHERE day > (now() AT TIME ZONE 'Europe/London')::date - $1::int
      ORDER BY day DESC`,
    [String(Math.min(Math.max(days, 1), 180))]
  );
}

export async function listBookedByDay(days = 30): Promise<BookedDay[]> {
  return query<BookedDay>(
    `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'Europe/London'), 'YYYY-MM-DD') AS day,
            count(*) FILTER (WHERE status <> 'cancelled')::int                             AS jobs,
            COALESCE(sum(total_pence) FILTER (WHERE status <> 'cancelled'), 0)::int        AS value_pence,
            COALESCE(sum(commission_pence) FILTER (WHERE status <> 'cancelled'), 0)::int   AS commission_pence,
            count(*) FILTER (WHERE status = 'cancelled')::int                              AS cancelled_jobs,
            COALESCE(sum(total_pence) FILTER (WHERE status = 'cancelled'), 0)::int         AS cancelled_pence
       FROM jobs
      WHERE created_at > now() - ($1 || ' days')::interval
      GROUP BY 1
      ORDER BY 1 DESC`,
    [String(Math.min(Math.max(days, 1), 365))]
  );
}


/**
 * Move a job from the cleaner holding it to another one, quietly.
 *
 * Only the cleaner picking it up hears from the system. The one losing it and
 * the customer are left to the office, because a transfer is usually the
 * tail end of a phone call and an automatic "your cleaner can no longer make
 * it" text arriving mid-conversation makes the office look like it does not
 * know what its own system is doing.
 *
 * The drop is still recorded against the outgoing cleaner: reliability history
 * has to stay true whether or not anyone was texted about it.
 */
export async function transferJob(
  jobId: number,
  toCleanerId: number,
  reason = "Transferred by the office"
): Promise<{ ok: boolean; reason?: string; from?: string }> {
  const job = await getJob(jobId);
  if (!job) return { ok: false, reason: "Job not found." };
  if (!job.cleaner_id) {
    return { ok: false, reason: "Nobody is holding that job — just assign it." };
  }
  if (job.cleaner_id === toCleanerId) {
    return { ok: false, reason: "That cleaner already has this job." };
  }

  const outgoing = await getCleaner(job.cleaner_id);

  const released = await releaseJob({
    jobId,
    by: "admin",
    reason,
    quiet: true,
  });
  if (!released.ok) return { ok: false, reason: released.reason };

  const assigned = await assignJob(jobId, toCleanerId, false, {
    notifyTheCustomer: false,
  });
  if (!assigned.ok) {
    // The job is sitting unassigned rather than back with the original
    // cleaner, which the office needs to know about plainly.
    return {
      ok: false,
      reason: `${assigned.reason ?? "Couldn't assign it."} The job is now unassigned — assign it to somebody before leaving this page.`,
    };
  }

  return { ok: true, from: outgoing?.name };
}


/** How long a phoned-through quote holds its price. */
export const QUOTE_VALID_DAYS = 14;

/**
 * Price a job over the phone and keep it, ready to send as a link.
 *
 * Priced here rather than in the browser for the same reason a booking is: the
 * figure the customer is shown has to be one the booking form will honour when
 * they click through, or the call was a waste of everybody's time.
 */
export async function createOfficeQuote(input: {
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  postcode: string;
  basket: Basket;
  protection?: boolean;
  /** A figure agreed on the call instead of the list price. */
  overridePence?: number;
}): Promise<{ token: string; quote: Quote; outward: string } | { error: string }> {
  // Optional: a price does not depend on where the job is, and on a call you
  // often have a name and a number long before a postcode. Without one, the
  // customer simply gives it on the booking page.
  const typed = input.postcode.trim();
  const postcode = typed ? normalisePostcode(typed) : "";
  if (typed && !postcode) return { error: "That postcode doesn't look right." };
  const outward = postcode ? outwardOf(postcode) ?? "" : "";

  const [items, bundles, settings] = await Promise.all([
    getPriceItems(true),
    getBundles(true),
    getSettings(),
  ]);

  const quote = buildQuote(input.basket, items, bundles, {
    minimumChargePence: settings.minimum_charge_pence,
    commissionPct: Number(settings.commission_pct),
    protectionPct: Number(settings.protection_pct),
    protection: input.protection === true && settings.protection_enabled,
  });
  if (quote.total_pence <= 0) return { error: "Add at least one item to quote." };

  const token = makeRef("Q").toLowerCase().replace("-", "");
  const covered = outward ? await hasCoverage(outward) : false;

  const override = Math.max(0, Math.floor(input.overridePence ?? 0));
  const charged = override > 0 ? override : quote.total_pence;

  await query(
    `INSERT INTO quotes
       (session_key, token, postcode, outward, covered, items,
        subtotal_pence, total_pence, override_pence, source,
        customer_name, customer_phone, customer_email, expires_at)
     VALUES ($1,$1,$2,$3,$4,$5::jsonb,$6,$7,$8,'office',$9,$10,$11,
             now() + ($12 || ' days')::interval)`,
    [
      token,
      postcode,
      outward,
      covered,
      JSON.stringify(quote.lines),
      quote.subtotal_pence,
      charged,
      override,
      input.customerName,
      input.customerPhone,
      input.customerEmail,
      String(QUOTE_VALID_DAYS),
    ]
  );

  return { token, quote: { ...quote, total_pence: charged }, outward };
}

export async function getQuoteByToken(
  token: string
): Promise<QuoteRecord | null> {
  return queryOne<QuoteRecord>(
    `SELECT id, session_key, postcode, outward, covered, items,
            subtotal_pence, total_pence, source, booked_ref,
            token, customer_name, customer_phone, customer_email, override_pence,
            offer_pct,
            to_char(offer_sent_at, 'YYYY-MM-DD HH24:MI') AS offer_sent_at,
            to_char(expires_at, 'YYYY-MM-DD') AS expires_at,
            to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
       FROM quotes
      WHERE token = $1`,
    [token.trim().toLowerCase()]
  );
}

/** Text the customer their quote link. Email too when we have an address. */
export async function sendQuoteLink(token: string): Promise<{ ok: boolean; reason?: string }> {
  const quote = await getQuoteByToken(token);
  if (!quote) return { ok: false, reason: "That quote no longer exists." };

  const link = `${siteUrl()}/quote/${quote.token}`;
  const summary = quote.items
    .map((line) => `${line.qty}x ${line.label}`)
    .join(", ");

  const mobile = toE164(quote.customer_phone);
  if (mobile && isMobile(quote.customer_phone)) {
    await notify({
      channel: "sms",
      recipient: mobile,
      subject: `Quote for ${quote.customer_name}`,
      body:
        `${firstName(quote.customer_name)}, your quote from Fresh For Less: ` +
        `${summary} — ${gbpShort(quote.total_pence)} fixed. ` +
        `Pick a date and book it here: ${link}`,
    });
  } else {
    return { ok: false, reason: "That isn't a mobile number, so it can't be texted." };
  }

  if (quote.customer_email) {
    await notify({
      channel: "email",
      recipient: quote.customer_email,
      subject: `Your quote — ${gbpShort(quote.total_pence)}`,
      body:
        `${firstName(quote.customer_name)}, here's the quote we talked about.\n\n` +
        `${summary}\n` +
        `Fixed price: ${gbpShort(quote.total_pence)}, payable to your cleaner on the day.\n\n` +
        `Pick a date and confirm it here: ${link}\n\n` +
        `The price holds for ${QUOTE_VALID_DAYS} days.`,
    });
  }

  return { ok: true };
}


/** The basket behind a stored quote, ready to re-price or book. */
export function basketFromQuote(quote: QuoteRecord): {
  basket: Basket;
  protection: boolean;
} {
  const basket: Basket = {};
  let protection = false;
  for (const line of quote.items) {
    if (line.code === "protection") {
      protection = true;
      continue;
    }
    basket[line.code] = line.qty;
  }
  return { basket, protection };
}

/**
 * Re-price a quote the office is amending.
 *
 * The token survives, so a link already texted now shows the new price rather
 * than a dead page — which is what the customer expects after a call that
 * changed the job. A quote that has already been booked is left alone: the job
 * carries the price, and rewriting the quote behind it would make the two
 * disagree.
 */
export async function updateOfficeQuote(
  token: string,
  input: {
    customerName: string;
    customerPhone: string;
    customerEmail: string;
    postcode: string;
    basket: Basket;
    protection?: boolean;
    overridePence?: number;
  }
): Promise<{ ok: boolean; reason?: string }> {
  const existing = await getQuoteByToken(token);
  if (!existing) return { ok: false, reason: "That quote no longer exists." };
  if (existing.booked_ref) {
    return { ok: false, reason: "That quote is already booked — change the job instead." };
  }

  const typed = input.postcode.trim();
  const postcode = typed ? normalisePostcode(typed) : "";
  if (typed && !postcode) return { ok: false, reason: "That postcode doesn't look right." };
  const outward = postcode ? outwardOf(postcode) ?? "" : "";

  const [items, bundles, settings] = await Promise.all([
    getPriceItems(true),
    getBundles(true),
    getSettings(),
  ]);
  const quote = buildQuote(input.basket, items, bundles, {
    minimumChargePence: settings.minimum_charge_pence,
    commissionPct: Number(settings.commission_pct),
    protectionPct: Number(settings.protection_pct),
    protection: input.protection === true && settings.protection_enabled,
  });
  if (quote.total_pence <= 0) return { ok: false, reason: "Add at least one item." };

  const override = Math.max(0, Math.floor(input.overridePence ?? 0));

  await query(
    `UPDATE quotes
        SET postcode = $2, outward = $3, covered = $4, items = $5::jsonb,
            subtotal_pence = $6, total_pence = $7, override_pence = $11,
            customer_name = $8, customer_phone = $9, customer_email = $10,
            updated_at = now()
      WHERE token = $1 AND booked_ref = ''`,
    [
      token,
      postcode,
      outward,
      outward ? await hasCoverage(outward) : false,
      JSON.stringify(quote.lines),
      quote.subtotal_pence,
      override > 0 ? override : quote.total_pence,
      input.customerName,
      input.customerPhone,
      input.customerEmail,
      override,
    ]
  );

  return { ok: true };
}

/**
 * Book a quote for the customer, from the office.
 *
 * The same path as a web booking — the job goes out to cleaners, the customer
 * gets their confirmation and manage link — so nothing downstream has to know
 * it was taken on the phone. termsAccepted is not set: a tick the customer
 * never made is a fiction, and the office agreeing the terms verbally is
 * recorded in the note instead.
 */
export async function bookQuote(
  token: string,
  input: {
    addressLine: string;
    town: string;
    postcode: string;
    slotDate: string;
    slotWindow: SlotWindow;
    parking: string;
    notes: string;
  }
): Promise<{ ok: boolean; reason?: string; ref?: string }> {
  const quote = await getQuoteByToken(token);
  if (!quote) return { ok: false, reason: "That quote no longer exists." };
  if (quote.booked_ref) {
    return { ok: false, reason: `Already booked as ${quote.booked_ref}.` };
  }

  const { basket, protection } = basketFromQuote(quote);

  try {
    const { job } = await createBooking({
      basket,
      customerName: quote.customer_name,
      customerEmail: quote.customer_email,
      customerPhone: quote.customer_phone,
      addressLine: input.addressLine,
      town: input.town,
      postcode: input.postcode || quote.postcode,
      slotDate: input.slotDate,
      slotWindow: input.slotWindow,
      notes: [input.notes, "Booked by the office over the phone."]
        .filter(Boolean)
        .join(" — "),
      parking: input.parking,
      protection,
      source: "phone-quote",
    });

    // The customer agreed a figure, not a price list, so the job has to carry
    // it — a booking that silently reverts to the list price is the argument
    // this whole flow exists to avoid.
    if (quote.override_pence > 0 && quote.override_pence !== job.total_pence) {
      await setAgreedPrice(job.id, quote.override_pence);
    }

    await markQuoteBooked(token, job.ref);
    return { ok: true, ref: job.ref };
  } catch (error) {
    return {
      ok: false,
      reason: String((error as Error)?.message ?? "Couldn't take that booking."),
    };
  }
}


// ---------------------------------------------------------------------------
// Discount codes
// ---------------------------------------------------------------------------

export type DiscountOffer = {
  code: string;
  pct: number;
  expiresAt: string;
};

/**
 * Issue a one-time code to somebody leaving with a price on screen.
 *
 * Tied to the basket session, so the code cannot be forwarded or kept for a
 * bigger job later, and one per session: a visitor who closes and reopens the
 * tab gets the same code back rather than a fresh 24 hours each time, which
 * would make the deadline meaningless.
 */
export async function issueDiscountCode(
  sessionKey: string
): Promise<DiscountOffer | null> {
  if (sessionKey.trim().length < 8) return null;

  const existing = await queryOne<{
    code: string;
    pct: number;
    expires_at: string;
  }>(
    `SELECT code, pct, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires_at
       FROM discount_codes
      WHERE session_key = $1 AND used_at IS NULL AND expires_at > now()
      ORDER BY issued_at DESC
      LIMIT 1`,
    [sessionKey]
  );
  if (existing) {
    return { code: existing.code, pct: existing.pct, expiresAt: existing.expires_at };
  }

  const code = `FFL${makeRef("").replace("-", "").slice(0, 5)}`;
  const row = await queryOne<{ expires_at: string }>(
    `INSERT INTO discount_codes (code, session_key, pct, expires_at)
     VALUES ($1, $2, $3, now() + ($4 || ' hours')::interval)
     RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires_at`,
    [code, sessionKey, EXIT_DISCOUNT_PCT, String(EXIT_DISCOUNT_HOURS)]
  );

  return { code, pct: EXIT_DISCOUNT_PCT, expiresAt: row!.expires_at };
}

/**
 * Text a quoted-only lead a discount code to win the booking.
 *
 * The code is issued against the quote's own basket session, so if they come
 * back through /book the exit-offer plumbing recognises it like any other
 * code. 48 hours keeps the nudge urgent without feeling like a trick.
 */
/**
 * Pull an unsold lead off the market — the texted cleaners' buy buttons stop
 * working the instant this lands (buying checks lead_listed_at). A sold lead
 * can't be cancelled; that's the buyer's contact now.
 */
export async function cancelLeadListing(
  quoteId: number
): Promise<{ ok: boolean; reason?: string }> {
  const rows = await query<{ id: number }>(
    `UPDATE quotes SET lead_price_pence = 0, lead_listed_at = NULL
      WHERE id = $1 AND lead_listed_at IS NOT NULL AND lead_sold_to IS NULL
      RETURNING id`,
    [quoteId]
  );
  if (rows.length === 0) {
    return { ok: false, reason: "That lead is already sold, or wasn't listed." };
  }
  return { ok: true };
}

export async function offerDiscountToQuote(
  quoteId: number,
  pct: number
): Promise<{ ok: boolean; reason?: string }> {
  if (![5, 10, 15, 20].includes(pct)) {
    return { ok: false, reason: "Pick 5, 10, 15 or 20 percent." };
  }

  const quote = await queryOne<{
    id: number;
    session_key: string;
    postcode: string;
    total_pence: number;
    booked_ref: string;
    customer_name: string;
    customer_phone: string;
  }>(
    `SELECT id, session_key, postcode, total_pence, booked_ref,
            customer_name, customer_phone
       FROM quotes WHERE id = $1`,
    [quoteId]
  );
  if (!quote) return { ok: false, reason: "That quote no longer exists." };
  if (quote.booked_ref) {
    return { ok: false, reason: "They already booked — nothing to chase." };
  }

  // A sold lead belongs to its buyer — undercutting them with a discount
  // text is exactly what the exclusivity promise rules out. An unsold
  // listing just comes off the market and the discount goes instead.
  const lead = await queryOne<{ lead_listed_at: string | null; lead_sold_to: number | null }>(
    `SELECT lead_listed_at, lead_sold_to FROM quotes WHERE id = $1`,
    [quoteId]
  );
  if (lead?.lead_sold_to) {
    return {
      ok: false,
      reason: "This lead was sold — it's the buyer's customer now. Credit the lead first if it's a dud.",
    };
  }
  if (lead?.lead_listed_at) await cancelLeadListing(quoteId);

  const mobile = toE164(quote.customer_phone);
  if (!mobile || !isMobile(quote.customer_phone)) {
    return { ok: false, reason: "No mobile number on this quote." };
  }

  const code = `FFL${makeRef("").replace("-", "").slice(0, 5)}`;
  await query(
    `INSERT INTO discount_codes (code, session_key, pct, expires_at)
     VALUES ($1, $2, $3, now() + interval '48 hours')`,
    [code, quote.session_key, pct]
  );

  const total = quote.total_pence;
  const discounted = total - Math.round((total * pct) / 100);
  const first = quote.customer_name.trim().split(" ")[0];
  // The link rebuilds their exact basket — one tap back to the date picker.
  const token = await ensureQuoteToken(quote.session_key);
  const link = token
    ? `${siteUrl()}/book?quote=${token}`
    : `${siteUrl()}/book?postcode=${encodeURIComponent(quote.postcode)}`;
  await notify({
    channel: "sms",
    recipient: mobile,
    subject: `${pct}% offer on quote (${quote.postcode})`,
    body:
      `${first ? `Hi ${first}, your` : "Your"} Fresh For Less quote for ` +
      `${quote.postcode} came to ${gbpShort(total)}. Book in the next 48 hours ` +
      `with code ${code} and pay ${gbpShort(discounted)} — ${pct}% off. ` +
      `Everything's saved — one tap to finish: ${link} ` +
      `or call 0330 043 4811.`,
  });

  await query(
    `UPDATE quotes SET offer_pct = $2, offer_sent_at = now() WHERE id = $1`,
    [quoteId, pct]
  );
  return { ok: true };
}

/**
 * The daily automatic version of offerDiscountToQuote.
 *
 * Quotes are claimed as they are read, so a re-fired cron cannot text the
 * same lead twice. The 7-day lower bound stops the first-ever run (or the
 * switch being flipped on after a quiet month) from texting every stale quote
 * in the table at once.
 */
export async function autoOfferQuotes(): Promise<{
  claimed: number;
  sent: number;
}> {
  const settings = await getSettings();
  if (!settings.auto_offer_enabled) return { claimed: 0, sent: 0 };

  const pct = [5, 10, 15, 20].includes(Number(settings.auto_offer_pct))
    ? Number(settings.auto_offer_pct)
    : 10;
  const minPence = Math.max(0, Number(settings.auto_offer_min_pence) || 0);

  const rows = await query<{ id: number }>(
    `UPDATE quotes SET offer_pct = $1, offer_sent_at = now()
      WHERE id IN (
        SELECT id FROM quotes
         WHERE booked_ref = '' AND offer_sent_at IS NULL
           AND lead_listed_at IS NULL
           AND customer_phone <> ''
           AND total_pence >= $2
           AND updated_at < now() - interval '24 hours'
           AND updated_at > now() - interval '7 days'
         ORDER BY updated_at DESC
         LIMIT 25
      )
      RETURNING id`,
    [pct, minPence]
  );

  let sent = 0;
  for (const row of rows) {
    try {
      const result = await offerDiscountToQuote(row.id, pct);
      if (result.ok) {
        sent += 1;
      } else {
        // A dud number shouldn't show as "offer texted" in the list.
        await query(
          `UPDATE quotes SET offer_pct = 0, offer_sent_at = NULL WHERE id = $1`,
          [row.id]
        );
      }
    } catch (error) {
      console.error(`auto offer failed for quote ${row.id}`, error);
    }
  }
  return { claimed: rows.length, sent };
}

/** A code's percentage if it is still good, otherwise null. */
export async function checkDiscountCode(code: string): Promise<number | null> {
  const row = await queryOne<{ pct: number }>(
    `SELECT pct FROM discount_codes
      WHERE code = $1 AND used_at IS NULL AND expires_at > now()`,
    [code.trim().toUpperCase()]
  );
  return row?.pct ?? null;
}

/**
 * Take the discount off a booked job.
 *
 * The cleaner's share is untouched: the whole discount comes out of commission,
 * because the cleaner did the same work either way and a quietly smaller
 * payment is how you lose people. Which also means the office can see exactly
 * what discounting costs — it is the commission line, not the price list.
 */
export async function redeemDiscountCode(
  code: string,
  jobId: number
): Promise<{ ok: boolean; discountPence?: number }> {
  const row = await queryOne<{ pct: number; reusable: boolean }>(
    `SELECT pct, reusable FROM discount_codes
      WHERE code = $1 AND used_at IS NULL AND expires_at > now()`,
    [code.trim().toUpperCase()]
  );
  if (!row) return { ok: false };

  const job = await getJob(jobId);
  if (!job) return { ok: false };

  const discount = Math.round((job.total_pence * row.pct) / 100);
  if (discount <= 0) return { ok: false };

  // A personal code burns on use; a campaign code (reusable) lives on until
  // it expires, so the claim-by-stamping step only applies to the former.
  if (!row.reusable) {
    const claimed = await query<{ code: string }>(
      `UPDATE discount_codes SET used_at = now(), job_id = $2
        WHERE code = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING code`,
      [code.trim().toUpperCase(), jobId]
    );
    if (claimed.length === 0) return { ok: false };
  }

  await query(
    `UPDATE jobs
        SET total_pence = total_pence - $2,
            discount_pence = $2,
            commission_pence = GREATEST(0, commission_pence - $2)
      WHERE id = $1`,
    [jobId, discount]
  );

  return { ok: true, discountPence: discount };
}


/**
 * The quote a job came from, if it came from one.
 *
 * Lets the job page point back at what the customer was shown and what it was
 * priced at — the first question whenever somebody rings up saying the figure
 * is wrong.
 */
export async function getQuoteForJob(ref: string): Promise<QuoteRecord | null> {
  return queryOne<QuoteRecord>(
    `SELECT id, session_key, postcode, outward, covered, items,
            subtotal_pence, total_pence, source, booked_ref,
            token, customer_name, customer_phone, customer_email, override_pence,
            to_char(expires_at, 'YYYY-MM-DD') AS expires_at,
            to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
       FROM quotes
      WHERE booked_ref = $1
      ORDER BY updated_at DESC
      LIMIT 1`,
    [ref.toUpperCase()]
  );
}

// ---------------------------------------------------------- quote requests --
//
// Quote-request mode: the customer says what needs cleaning without seeing a
// price; up to three covering cleaners reply with their own figure; the
// customer picks one and the request locks. The accepted price books through
// createBooking with the quote-request commission rate, so invoicing works
// exactly as it does for every other job.

export const MAX_QUOTE_RESPONSES = 3;

/** How long cleaners can respond before a request stops being shown. */
const QUOTE_REQUEST_OPEN_DAYS = 14;

function describeRequestItems(items: QuoteRequest["items"]): string {
  return items.map((l) => `${l.qty}x ${l.label}`).join(", ") || "a clean";
}

export async function createQuoteRequest(input: {
  postcode: string;
  basket: Basket;
  notes: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  source?: string;
}): Promise<{ ok: true; token: string } | { ok: false; reason: string }> {
  const postcode = normalisePostcode(input.postcode);
  if (!postcode) return { ok: false, reason: "That postcode doesn't look right." };
  const outward = outwardOf(postcode)!;

  if (!isMobile(input.customerPhone)) {
    return { ok: false, reason: "We need a mobile number to text your quotes to." };
  }

  // Snapshot the items from the live list: labels on the request stay readable
  // even if the office renames something later.
  const priceItems = await getPriceItems(true);
  const lines: QuoteRequest["items"] = [];
  for (const item of priceItems) {
    const qty = Math.floor(Number(input.basket[item.code] ?? 0));
    if (qty > 0) lines.push({ code: item.code, qty: Math.min(qty, item.max_qty), label: item.label });
  }
  if (lines.length === 0) {
    return { ok: false, reason: "Choose at least one item to clean." };
  }

  const covered = await hasCoverage(outward);
  // Ours to do, not the network's. Settled here and stored, so the request
  // keeps the side it was given to even if the area list changes later.
  const mine = await isOwnArea(outward);
  const token = makeRef("R").toLowerCase().replace("-", "");

  const row = await queryOne<{ id: number }>(
    `INSERT INTO quote_requests
       (token, postcode, outward, covered, items, notes,
        customer_name, customer_phone, customer_email, source, mine)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)
     RETURNING id`,
    [
      token,
      postcode,
      outward,
      covered,
      JSON.stringify(lines),
      input.notes,
      input.customerName,
      input.customerPhone,
      input.customerEmail,
      input.source ?? "",
      mine,
    ]
  );
  if (!row) return { ok: false, reason: "Something went wrong — please try again." };

  const items = describeRequestItems(lines);

  // Our own area: hand it to RinseHQ and tell nobody else. The network never
  // sees it, so there is no bidding, no commission and no cleaner to pick.
  let relayed = false;
  if (mine) {
    if (rinseHqEnabled()) {
      relayed = await forwardToRinseHQ({
        kind: "quote",
        name: input.customerName,
        phone: input.customerPhone,
        email: input.customerEmail,
        postcode,
        items,
      });
      if (relayed) {
        await query(`UPDATE quote_requests SET relayed_at = now() WHERE id = $1`, [
          row.id,
        ]);
      }
    }
  } else if (covered) {
    // Fan out to everyone covering the outward. The description names the
    // work and the area but never the customer's contact details — those
    // belong to whichever cleaner the customer picks.
    const covering = await approvedCleanersCovering([outward]);
    for (const c of covering) {
      const cleaner = await getCleaner(c.id);
      if (!cleaner || cleaner.paused_at) continue;
      await notifyCleaner(cleaner, {
        subject: `Quote request in ${outward} — first ${MAX_QUOTE_RESPONSES} prices in`,
        body:
          `${firstName(cleaner.name)}, a customer in ${outward} wants a price for ` +
          `${items}.\n\n` +
          `Send yours from the dashboard — only the first ${MAX_QUOTE_RESPONSES} ` +
          `cleaners to price it are shown to the customer, and they book the one ` +
          `they like.\n\n${siteUrl()}/pro/dashboard`,
        smsBody:
          `FFL quote request: ${outward} — ${items}. First ` +
          `${MAX_QUOTE_RESPONSES} prices in get shown. Quote it: ` +
          `${siteUrl()}/pro/dashboard`,
      });
    }
  }

  // One alert per request, not two. When the handover worked, RinseHQ texts us
  // as it always does for a website enquiry, so a second text from here would
  // say the same thing twice. When it failed, this is the only warning there
  // is, so it has to be loud.
  if (!mine || !relayed) {
    await notifyAdmin({
      subject: `Quote request — ${outward} (${items})`,
      smsBody:
        `QUOTE REQUEST: ${outward} — ${items} from ${input.customerName}. ` +
        (mine
          ? // Never set up and tried-but-failed are different problems. Crying
            // wolf about RinseHQ being down, when it was simply never switched
            // on, teaches us to ignore the one alert that matters.
            rinseHqEnabled()
            ? `OUR AREA but it did NOT reach RinseHQ — handle from /admin/quotes.`
            : `OUR AREA — handle from /admin/quotes.`
          : covered
            ? `Cleaners covering the area have been told.`
            : `NO COVERAGE — handle from /admin/quotes.`),
    });
  }

  // Only promise what is actually going to happen. The comparison page is worth
  // sending to somebody who will have prices to compare; to anyone else it is a
  // link to an empty screen and a wait for texts that are not coming.
  const greeting = firstName(input.customerName, "there");
  await notifyCustomer(
    { customer_email: input.customerEmail, customer_phone: input.customerPhone },
    mine
      ? {
          subject: "We've got your request",
          body:
            `Thanks ${greeting} — we've got your request for ${items} in ` +
            `${postcode}. We cover this area ourselves, so we'll text you our ` +
            `price shortly. No obligation, and nothing to pay until the work ` +
            `is done.`,
          smsBody:
            `Fresh For Less: thanks ${greeting}! We cover ${outward} ourselves ` +
            `— we'll text you our price for ${items} shortly.`,
        }
      : covered
        ? {
            subject: "Your quote request is with local cleaners",
            body:
              `Thanks ${greeting} — your request for ${items} ` +
              `is with vetted local cleaners now. Up to ${MAX_QUOTE_RESPONSES} will send ` +
              `you their price by text; compare them and book the one you like:\n\n` +
              `${siteUrl()}/quotes/${token}`,
            smsBody:
              `Fresh For Less: thanks ${greeting}! Up to ` +
              `${MAX_QUOTE_RESPONSES} local cleaners will text you their price for ` +
              `${items}. Compare & book: ${siteUrl()}/quotes/${token}`,
          }
        : {
            subject: "We've got your request",
            body:
              `Thanks ${greeting} — we've got your request for ${items} in ` +
              `${postcode}. We don't have a cleaner covering ${outward} just ` +
              `yet, so rather than leave you waiting: we're looking into it and ` +
              `someone will come back to you either way.`,
            smsBody:
              `Fresh For Less: thanks ${greeting}. We don't have a cleaner in ` +
              `${outward} yet — we're looking into it and will come back to you.`,
          }
  );

  return { ok: true, token };
}

/** Open requests in this cleaner's patch that they can still quote. */
export async function quoteRequestsForCleaner(cleanerId: number): Promise<
  (QuoteRequest & { response_count: number })[]
> {
  return query<QuoteRequest & { response_count: number }>(
    `SELECT r.id, r.token, r.postcode, r.outward, r.covered, r.items, r.notes,
            r.customer_name, r.customer_phone, r.customer_email,
            r.status, r.accepted_response_id, r.booked_ref, r.source,
            r.mine, to_char(r.relayed_at, 'YYYY-MM-DD HH24:MI') AS relayed_at,
            to_char(r.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(r.updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at,
            (SELECT count(*)::int FROM quote_responses x WHERE x.request_id = r.id)
              AS response_count
       FROM quote_requests r
      WHERE r.status = 'open'
        AND NOT r.mine
        AND r.created_at > now() - interval '${QUOTE_REQUEST_OPEN_DAYS} days'
        AND r.outward IN (SELECT outward FROM cleaner_areas WHERE cleaner_id = $1)
        AND NOT EXISTS (
              SELECT 1 FROM quote_responses x
               WHERE x.request_id = r.id AND x.cleaner_id = $1)
        AND (SELECT count(*) FROM quote_responses x WHERE x.request_id = r.id)
              < ${MAX_QUOTE_RESPONSES}
      ORDER BY r.created_at DESC`,
    [cleanerId]
  );
}

/**
 * One cleaner's price for one request. First three in win a place; the
 * conditional insert is the race — two cleaners quoting the last slot at the
 * same moment can't both get in.
 */
export async function respondToQuoteRequest(
  requestId: number,
  cleanerId: number,
  pricePence: number,
  message: string
): Promise<{ ok: boolean; reason?: string }> {
  const cleaner = await getCleaner(cleanerId);
  if (!cleaner || cleaner.status !== "approved") {
    return { ok: false, reason: "Your account can't send quotes at the moment." };
  }
  if (cleaner.paused_at) return { ok: false, reason: "Your account is paused." };
  if (!Number.isFinite(pricePence) || pricePence < 2000 || pricePence > 500000) {
    return { ok: false, reason: "Price the job between £20 and £5,000." };
  }

  const inserted = await query<{ id: number }>(
    `INSERT INTO quote_responses (request_id, cleaner_id, price_pence, message)
     SELECT $1, $2, $3, $4
      WHERE (SELECT status FROM quote_requests WHERE id = $1) = 'open'
        AND (SELECT count(*) FROM quote_responses WHERE request_id = $1)
              < ${MAX_QUOTE_RESPONSES}
        AND EXISTS (
              SELECT 1 FROM cleaner_areas
               WHERE cleaner_id = $2
                 AND outward = (SELECT outward FROM quote_requests WHERE id = $1))
     ON CONFLICT (request_id, cleaner_id) DO NOTHING
     RETURNING id`,
    [requestId, cleanerId, Math.round(pricePence), message.slice(0, 300)]
  );
  if (inserted.length === 0) {
    return {
      ok: false,
      reason:
        "That request is closed, already has its three quotes, or you've quoted it already.",
    };
  }

  const request = await queryOne<QuoteRequest>(
    `SELECT * FROM quote_requests WHERE id = $1`,
    [requestId]
  );
  if (request) {
    const who = cleaner.business_name || cleaner.name;
    const note = message.trim() ? ` "${message.trim().slice(0, 120)}"` : "";
    await notifyCustomer(request, {
      subject: `Your quote from ${who} — ${gbpShort(pricePence)}`,
      body:
        `${who} has quoted ${gbpShort(pricePence)} for ` +
        `${describeRequestItems(request.items)}.${note}\n\n` +
        `Compare your quotes and book the one you like:\n` +
        `${siteUrl()}/quotes/${request.token}`,
      smsBody:
        `Fresh For Less: ${who} quoted ${gbpShort(pricePence)} for your clean.` +
        `${note} Compare & book: ${siteUrl()}/quotes/${request.token}`,
    });
  }

  return { ok: true };
}

/** The customer's view: the request plus every response, cleaner named. */
export async function getQuoteRequestByToken(token: string): Promise<
  | (QuoteRequest & {
      responses: (QuoteResponse & { cleaner_name: string })[];
    })
  | null
> {
  const request = await queryOne<QuoteRequest>(
    `SELECT id, token, postcode, outward, covered, items, notes,
            customer_name, customer_phone, customer_email,
            status, accepted_response_id, booked_ref, source, mine,
            to_char(relayed_at, 'YYYY-MM-DD HH24:MI') AS relayed_at,
            to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
       FROM quote_requests
      WHERE token = $1`,
    [token.trim().toLowerCase()]
  );
  if (!request) return null;
  const responses = await query<QuoteResponse & { cleaner_name: string }>(
    `SELECT x.id, x.request_id, x.cleaner_id, x.price_pence, x.message,
            to_char(x.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            coalesce(nullif(c.business_name, ''), c.name) AS cleaner_name
       FROM quote_responses x
       JOIN cleaners c ON c.id = x.cleaner_id
      WHERE x.request_id = $1
      ORDER BY x.price_pence ASC, x.created_at ASC`,
    [request.id]
  );
  return { ...request, responses };
}

/**
 * The customer picks a quote. First acceptance wins and locks the request —
 * the other cleaners can no longer respond, and they're told it's gone.
 */
export async function acceptQuoteResponse(
  token: string,
  responseId: number
): Promise<{ ok: boolean; reason?: string }> {
  const won = await query<{ id: number }>(
    `UPDATE quote_requests r
        SET status = 'accepted', accepted_response_id = $2,
            accepted_at = now(), updated_at = now()
      WHERE r.token = $1 AND r.status = 'open'
        AND EXISTS (SELECT 1 FROM quote_responses x
                     WHERE x.id = $2 AND x.request_id = r.id)
      RETURNING r.id`,
    [token.trim().toLowerCase(), responseId]
  );
  if (won.length === 0) {
    return { ok: false, reason: "That request has already been decided." };
  }
  const requestId = won[0].id;

  const [request, responses] = await Promise.all([
    queryOne<QuoteRequest>(`SELECT * FROM quote_requests WHERE id = $1`, [requestId]),
    query<QuoteResponse>(
      `SELECT * FROM quote_responses WHERE request_id = $1`,
      [requestId]
    ),
  ]);
  if (request) {
    for (const response of responses) {
      const cleaner = await getCleaner(response.cleaner_id);
      if (!cleaner) continue;
      if (response.id === responseId) {
        // The customer has chosen; the hold-back on contact details has done
        // its job. Waiting for them to come back and pick a date loses work
        // that is already won, so the cleaner gets the number and rings.
        await notifyCleaner(cleaner, {
          subject: `Your quote won — ${request.outward}, ${gbpShort(response.price_pence)}`,
          body:
            `${firstName(cleaner.name)}, ${request.customer_name || "the customer"} ` +
            `chose your quote of ${gbpShort(response.price_pence)} for ` +
            `${describeRequestItems(request.items)} in ${request.outward}.\n\n` +
            `Give them a ring and agree a day:\n` +
            `${request.customer_name || "Customer"} — ${request.customer_phone}\n` +
            `Area: ${request.postcode}\n` +
            `${request.notes ? `They said: "${request.notes}"\n` : ""}` +
            `\nWHEN YOU'VE AGREED A DAY, PUT IT IN THE SYSTEM — address, day ` +
            `and half-day:\n${siteUrl()}/quotes/${request.token}#book\n\n` +
            `Until that's done the job doesn't exist on our side: it won't be ` +
            `in your diary, the customer gets no confirmation, and nobody can ` +
            `see it's covered. Takes a minute while you're on the phone. ` +
            `Commission is due on this one as normal, whoever puts the date in.`,
          smsBody:
            `FFL: your quote of ${gbpShort(response.price_pence)} in ` +
            `${request.outward} WON. Ring ${request.customer_name || "the customer"} ` +
            `on ${request.customer_phone}, then PUT THE DATE IN or the job ` +
            `isn't booked: ${siteUrl()}/quotes/${request.token}#book`,
        });
      } else {
        await notifyCleaner(cleaner, {
          subject: `Quote request in ${request.outward} — gone this time`,
          body:
            `${firstName(cleaner.name)}, the customer in ${request.outward} went ` +
            `with another quote this time. Thanks for pricing it — the next one ` +
            `is a clean slate.`,
        });
      }
    }
    // The job is not a job until they pick a date, and nobody is paid until
    // it is cleaned — so the moment they choose, they get the link back.
    const winner = responses.find((x) => x.id === responseId);
    const winningCleaner = winner ? await getCleaner(winner.cleaner_id) : null;
    if (winner && winningCleaner) {
      const who = winningCleaner.business_name || winningCleaner.name;
      await notifyCustomer(request, {
        subject: `You've chosen ${who} — pick your date`,
        body:
          `${firstName(request.customer_name, "Hi")} — you've chosen ${who} at ` +
          `${gbpShort(winner.price_pence)}.\n\n` +
          `One last step: pick the day and half-day that suits you and the job ` +
          `is booked in.\n${siteUrl()}/quotes/${request.token}#book`,
        smsBody:
          `Fresh For Less: you've chosen ${who} at ${gbpShort(winner.price_pence)}. ` +
          `Book your appointment here: ${siteUrl()}/quotes/${request.token}#book`,
      });
    }

    await notifyAdmin({
      subject: `Quote accepted — ${request.outward}`,
      smsBody:
        `QUOTE ACCEPTED: ${request.outward} ${describeRequestItems(request.items)} — ` +
        `waiting for the customer to pick a date.`,
    });
  }
  return { ok: true };
}

/**
 * The accepted quote becomes a real booking: created at the cleaner's price,
 * assigned straight to them (no broadcast — the job is already spoken for),
 * and carrying the quote-request commission rate so the invoice run bills it
 * like any other job.
 */
export async function bookQuoteRequest(
  token: string,
  details: {
    addressLine: string;
    town: string;
    slotDate: string;
    slotWindow: SlotWindow;
    parking: string;
    termsAccepted: boolean;
  }
): Promise<{ ok: true; ref: string } | { ok: false; reason: string }> {
  const request = await getQuoteRequestByToken(token);
  if (!request) return { ok: false, reason: "That quote link doesn't exist." };
  if (request.booked_ref) return { ok: false, reason: "Already booked." };
  if (request.status !== "accepted" || !request.accepted_response_id) {
    return { ok: false, reason: "Choose a quote first." };
  }
  const response = request.responses.find((x) => x.id === request.accepted_response_id);
  if (!response) return { ok: false, reason: "That quote is no longer available." };

  const settings = await getSettings();
  const basket: Basket = {};
  for (const line of request.items) basket[line.code] = line.qty;

  const { job } = await createBooking({
    basket,
    customerName: request.customer_name,
    customerEmail: request.customer_email,
    customerPhone: request.customer_phone,
    addressLine: details.addressLine,
    town: details.town,
    postcode: request.postcode,
    slotDate: details.slotDate,
    slotWindow: details.slotWindow,
    notes: request.notes,
    parking: details.parking,
    termsAccepted: details.termsAccepted,
    source: request.source || "quote-request",
    skipBroadcast: true,
    agreedPence: response.price_pence,
    commissionPctOverride: Number(settings.quote_commission_pct),
  });

  const assigned = await assignJob(job.id, response.cleaner_id);
  if (!assigned.ok) {
    // The job exists but couldn't be pinned to the winner (approval changed
    // under us). Leave it for the office rather than failing the customer.
    await notifyAdmin({
      subject: `Quote-request job ${job.ref} needs assigning`,
      smsBody:
        `Job ${job.ref} (quote request, ${request.outward}) booked but could not ` +
        `be assigned: ${assigned.reason ?? "unknown"}. Assign it from /admin.`,
    });
  }

  await query(
    `UPDATE quote_requests
        SET status = 'booked', booked_ref = $2, updated_at = now()
      WHERE id = $1`,
    [request.id, job.ref]
  );

  return { ok: true, ref: job.ref };
}

/** The office view — newest first, with how many prices each request drew. */
export async function listQuoteRequests(limit = 50): Promise<
  (QuoteRequest & {
    response_count: number;
    accepted_pence: number | null;
    booking_chases: number;
    booking_chased_at: string | null;
  })[]
> {
  return query<
    QuoteRequest & {
      response_count: number;
      accepted_pence: number | null;
      booking_chases: number;
      booking_chased_at: string | null;
    }
  >(
    `SELECT r.id, r.token, r.postcode, r.outward, r.covered, r.items, r.notes,
            r.customer_name, r.customer_phone, r.customer_email,
            r.status, r.accepted_response_id, r.booked_ref, r.source,
            r.mine, to_char(r.relayed_at AT TIME ZONE 'Europe/London',
                            'YYYY-MM-DD HH24:MI') AS relayed_at,
            coalesce(r.booking_chases, 0) AS booking_chases,
            to_char(r.booking_chased_at AT TIME ZONE 'Europe/London',
                    'YYYY-MM-DD HH24:MI') AS booking_chased_at,
            to_char(r.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            to_char(r.updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at,
            (SELECT count(*)::int FROM quote_responses x WHERE x.request_id = r.id)
              AS response_count,
            (SELECT x.price_pence FROM quote_responses x
              WHERE x.id = r.accepted_response_id) AS accepted_pence
       FROM quote_requests r
      ORDER BY r.created_at DESC
      LIMIT $1`,
    [limit]
  );
}

/** Every quote on a set of requests, so the admin list can show the prices. */
export async function quoteResponsesForRequests(
  requestIds: number[]
): Promise<(QuoteResponse & { cleaner_name: string; cleaner_phone: string })[]> {
  if (requestIds.length === 0) return [];
  return query<QuoteResponse & { cleaner_name: string; cleaner_phone: string }>(
    `SELECT x.id, x.request_id, x.cleaner_id, x.price_pence, x.message,
            to_char(x.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            coalesce(nullif(c.business_name, ''), c.name) AS cleaner_name,
            c.phone AS cleaner_phone
       FROM quote_responses x
       JOIN cleaners c ON c.id = x.cleaner_id
      WHERE x.request_id = ANY($1::int[])
      ORDER BY x.price_pence ASC, x.created_at ASC`,
    [requestIds]
  );
}

/**
 * A quote the office took over the phone, filed under the cleaner who gave it.
 *
 * Identical to a cleaner's own response on the customer's comparison page —
 * deliberately, because to the customer it IS that cleaner's price. What it
 * skips is the coverage check: the whole reason to ring round is a postcode
 * nobody has registered yet. The three-quote cap and the open-request check
 * still bite, so this can't quietly overfill or revive a decided request.
 */
export async function officeQuoteResponse(input: {
  requestId: number;
  cleanerId: number;
  pricePence: number;
  message?: string;
  addArea?: boolean;
  tellCustomer?: boolean;
}): Promise<{ ok: boolean; reason?: string }> {
  if (
    !Number.isFinite(input.pricePence) ||
    input.pricePence < 2000 ||
    input.pricePence > 500000
  ) {
    return { ok: false, reason: "Price the job between £20 and £5,000." };
  }

  const cleaner = await getCleaner(input.cleanerId);
  if (!cleaner) return { ok: false, reason: "Pick the cleaner who gave you the price." };

  const request = await queryOne<QuoteRequest>(
    `SELECT * FROM quote_requests WHERE id = $1`,
    [input.requestId]
  );
  if (!request) return { ok: false, reason: "That request no longer exists." };
  if (request.status !== "open") {
    return { ok: false, reason: "That request has already been decided." };
  }

  if (input.addArea && request.outward) {
    await query(
      `INSERT INTO cleaner_areas (cleaner_id, outward) VALUES ($1,$2)
       ON CONFLICT DO NOTHING`,
      [input.cleanerId, request.outward]
    );
  }

  const message = (input.message ?? "").trim().slice(0, 300);
  const inserted = await query<{ id: number }>(
    `INSERT INTO quote_responses (request_id, cleaner_id, price_pence, message)
     SELECT $1, $2, $3, $4
      WHERE (SELECT status FROM quote_requests WHERE id = $1) = 'open'
        AND (SELECT count(*) FROM quote_responses WHERE request_id = $1)
              < ${MAX_QUOTE_RESPONSES}
     ON CONFLICT (request_id, cleaner_id) DO NOTHING
     RETURNING id`,
    [input.requestId, input.cleanerId, Math.round(input.pricePence), message]
  );
  if (inserted.length === 0) {
    return {
      ok: false,
      reason: `That request is closed, already has its ${MAX_QUOTE_RESPONSES} quotes, or that cleaner has quoted it already.`,
    };
  }

  if (input.tellCustomer !== false) {
    const who = cleaner.business_name || cleaner.name;
    const note = message ? ` "${message.slice(0, 120)}"` : "";
    await notifyCustomer(request, {
      subject: `Your quote from ${who} — ${gbpShort(input.pricePence)}`,
      body:
        `${who} has quoted ${gbpShort(input.pricePence)} for ` +
        `${describeRequestItems(request.items)}.${note}\n\n` +
        `Compare your quotes and book the one you like:\n` +
        `${siteUrl()}/quotes/${request.token}`,
      smsBody:
        `Fresh For Less: ${who} quoted ${gbpShort(input.pricePence)} for your clean.` +
        `${note} Compare & book: ${siteUrl()}/quotes/${request.token}`,
    });
  }

  return { ok: true };
}

/** Text or email the customer their comparison link again. */
export async function resendQuoteRequestLink(
  requestId: number
): Promise<{ ok: boolean; reason?: string }> {
  const request = await queryOne<QuoteRequest>(
    `SELECT * FROM quote_requests WHERE id = $1`,
    [requestId]
  );
  if (!request) return { ok: false, reason: "That request no longer exists." };

  const prices = await query<{ price_pence: number }>(
    `SELECT price_pence FROM quote_responses WHERE request_id = $1
      ORDER BY price_pence ASC`,
    [requestId]
  );
  const summary =
    prices.length === 0
      ? `We're still collecting prices for ${describeRequestItems(request.items)}.`
      : prices.length === 1
        ? `You have one quote so far — ${gbpShort(prices[0].price_pence)}.`
        : `You have ${prices.length} quotes — from ${gbpShort(prices[0].price_pence)}.`;

  await notifyCustomer(request, {
    subject: "Your Fresh For Less quotes",
    body:
      `${firstName(request.customer_name, "Hi")} — ${summary}\n\n` +
      `Compare them and book the one you like:\n${siteUrl()}/quotes/${request.token}`,
    smsBody: `Fresh For Less: ${summary} Compare & book: ${siteUrl()}/quotes/${request.token}`,
  });
  return { ok: true };
}

/** Shut a request down — nothing more can be quoted against it. */
export async function closeQuoteRequest(
  requestId: number
): Promise<{ ok: boolean; reason?: string }> {
  const closed = await query<{ id: number }>(
    `UPDATE quote_requests SET status = 'closed', updated_at = now()
      WHERE id = $1 AND status = 'open' RETURNING id`,
    [requestId]
  );
  if (closed.length === 0) {
    return { ok: false, reason: "That request isn't open." };
  }
  return { ok: true };
}

/**
 * Every price a cleaner has put on a quote request — the whole 3-quote
 * process in one list, winners and losers together, so the spread on a job
 * and who prices high or low are both visible at a glance.
 */
export async function listQuoteResponses(limit = 200): Promise<
  {
    id: number;
    request_id: number;
    created_at: string;
    price_pence: number;
    message: string;
    cleaner_id: number;
    cleaner_name: string;
    cleaner_phone: string;
    customer_name: string;
    customer_phone: string;
    postcode: string;
    outward: string;
    token: string;
    items: QuoteRequest["items"];
    request_status: string;
    booked_ref: string | null;
    won: boolean;
    rank: number;
    of: number;
  }[]
> {
  return query(
    `SELECT x.id, x.request_id, x.price_pence, x.message,
            to_char(x.created_at, 'YYYY-MM-DD HH24:MI') AS created_at,
            x.cleaner_id,
            coalesce(nullif(c.business_name, ''), c.name) AS cleaner_name,
            c.phone AS cleaner_phone,
            r.customer_name, r.customer_phone, r.postcode, r.outward, r.token,
            r.items, r.status AS request_status, r.booked_ref,
            (r.accepted_response_id = x.id) AS won,
            (SELECT count(*)::int FROM quote_responses y
              WHERE y.request_id = x.request_id
                AND (y.price_pence < x.price_pence
                     OR (y.price_pence = x.price_pence AND y.id <= x.id))) AS rank,
            (SELECT count(*)::int FROM quote_responses y
              WHERE y.request_id = x.request_id) AS of
       FROM quote_responses x
       JOIN quote_requests r ON r.id = x.request_id
       JOIN cleaners c       ON c.id = x.cleaner_id
      ORDER BY x.created_at DESC
      LIMIT $1`,
    [limit]
  );
}


/**
 * Nudge a customer who chose a quote and then never picked a date.
 *
 * This is the gap where the money sits: the cleaner has won the work, the
 * customer has decided, and nobody is paid until a date exists. Manual from
 * /admin/quotes, or by the chaser below.
 */
export async function chaseQuoteBooking(
  requestId: number
): Promise<{ ok: boolean; reason?: string }> {
  const request = await queryOne<QuoteRequest & { accepted_pence: number | null }>(
    `SELECT r.*, (SELECT x.price_pence FROM quote_responses x
                   WHERE x.id = r.accepted_response_id) AS accepted_pence
       FROM quote_requests r WHERE r.id = $1`,
    [requestId]
  );
  if (!request) return { ok: false, reason: "That request no longer exists." };
  if (request.status !== "accepted") {
    return {
      ok: false,
      reason:
        request.status === "booked"
          ? "That one is already booked in."
          : "Nobody has been chosen on that request yet.",
    };
  }

  const accepted = await queryOne<{ cleaner_id: number }>(
    `SELECT cleaner_id FROM quote_responses WHERE id = $1`,
    [request.accepted_response_id]
  );
  const cleaner = accepted ? await getCleaner(accepted.cleaner_id) : null;
  const who = cleaner ? cleaner.business_name || cleaner.name : "your cleaner";
  const price = request.accepted_pence ? ` at ${gbpShort(request.accepted_pence)}` : "";

  await notifyCustomer(request, {
    subject: `Finish booking ${who}`,
    body:
      `${firstName(request.customer_name, "Hi")} — you chose ${who}${price} for ` +
      `${describeRequestItems(request.items)}, but the date hasn't been picked ` +
      `yet, so it isn't in the diary.\n\n` +
      `Pick a day that suits and you're done:\n${siteUrl()}/quotes/${request.token}#book`,
    smsBody:
      `Fresh For Less: you've chosen ${who}${price} but haven't picked a date ` +
      `yet. Book your appointment here: ${siteUrl()}/quotes/${request.token}#book`,
  });

  await query(
    `UPDATE quote_requests
        SET booking_chased_at = now(), booking_chases = booking_chases + 1
      WHERE id = $1`,
    [requestId]
  );
  return { ok: true };
}

/**
 * The daily sweep: everyone who chose a cleaner and stopped.
 *
 * Two nudges at most, the first a few hours after they chose (long enough
 * that it doesn't land while they're still on the page), the second a day
 * later. After that it's a phone call, not another text.
 */
export async function chaseQuoteBookings(): Promise<{
  chased: number;
  cleanersReminded: number;
}> {
  const waiting = await query<{ id: number }>(
    `SELECT id FROM quote_requests
      WHERE status = 'accepted'
        AND booked_ref = ''
        AND booking_chases < 2
        AND coalesce(accepted_at, updated_at) < now() - interval '3 hours'
        AND (booking_chased_at IS NULL
             OR booking_chased_at < now() - interval '20 hours')
      ORDER BY coalesce(accepted_at, updated_at) ASC
      LIMIT 50`
  );
  let chased = 0;
  for (const row of waiting) {
    const result = await chaseQuoteBooking(row.id);
    if (result.ok) chased += 1;
  }

  // The cleaner has the customer's number from the moment they won, so after
  // a day the job is often arranged and simply not entered. One reminder.
  const stale = await query<{ id: number }>(
    `SELECT r.id FROM quote_requests r
      WHERE r.status = 'accepted'
        AND r.booked_ref = ''
        AND r.cleaner_chased_at IS NULL
        AND coalesce(r.accepted_at, r.updated_at) < now() - interval '24 hours'
      ORDER BY coalesce(r.accepted_at, r.updated_at) ASC
      LIMIT 50`
  );
  let cleanersReminded = 0;
  for (const row of stale) {
    const reminded = await remindCleanerToBook(row.id);
    if (reminded.ok) cleanersReminded += 1;
  }

  return { chased, cleanersReminded };
}

/**
 * Nudge the cleaner who won, not the customer: put the date in.
 *
 * A quote that stays dateless for a day is usually one of two things — the
 * customer went quiet, or the pair sorted it on the phone and nobody told
 * the system. The second costs an invoice, so it is worth asking.
 */
export async function remindCleanerToBook(
  requestId: number
): Promise<{ ok: boolean; reason?: string }> {
  const request = await queryOne<QuoteRequest>(
    `SELECT * FROM quote_requests WHERE id = $1`,
    [requestId]
  );
  if (!request || request.status !== "accepted" || request.booked_ref) {
    return { ok: false, reason: "Nothing to remind about." };
  }
  const response = await queryOne<QuoteResponse>(
    `SELECT * FROM quote_responses WHERE id = $1`,
    [request.accepted_response_id]
  );
  const cleaner = response ? await getCleaner(response.cleaner_id) : null;
  if (!cleaner) return { ok: false, reason: "No cleaner on that quote." };

  await notifyCleaner(cleaner, {
    subject: `Put the date in — ${request.outward}, ${gbpShort(response!.price_pence)}`,
    body:
      `${firstName(cleaner.name)}, you won ${describeRequestItems(request.items)} ` +
      `in ${request.outward} at ${gbpShort(response!.price_pence)} yesterday, ` +
      `and there's still no date on it.\n\n` +
      `If you've spoken to ${request.customer_name || "them"} and agreed a day, ` +
      `put it in now — until you do, the job isn't booked on our side, it's not ` +
      `in your diary and the customer has had no confirmation:\n` +
      `${siteUrl()}/quotes/${request.token}#book\n\n` +
      `${request.customer_name || "Customer"} — ${request.customer_phone}\n\n` +
      `If they've gone quiet, leave it with us and we'll chase them.`,
    smsBody:
      `FFL: you won ${request.outward} at ${gbpShort(response!.price_pence)} but ` +
      `there's still no date on it. Agreed a day with ` +
      `${request.customer_name || "the customer"} (${request.customer_phone})? ` +
      `Put it in: ${siteUrl()}/quotes/${request.token}#book`,
  });

  await query(
    `UPDATE quote_requests SET cleaner_chased_at = now() WHERE id = $1`,
    [requestId]
  );
  return { ok: true };
}


/**
 * Quotes this cleaner has won where the customer still hasn't picked a date.
 *
 * Work that is already won and sitting still. The cleaner has the number by
 * now, so the dashboard shows it with the link that turns the call into a
 * booking.
 */
export async function wonQuotesAwaitingDate(cleanerId: number): Promise<
  {
    id: number;
    token: string;
    postcode: string;
    outward: string;
    items: QuoteRequest["items"];
    notes: string;
    customer_name: string;
    customer_phone: string;
    price_pence: number;
    accepted_at: string | null;
  }[]
> {
  return query(
    `SELECT r.id, r.token, r.postcode, r.outward, r.items, r.notes,
            r.customer_name, r.customer_phone, x.price_pence,
            to_char(coalesce(r.accepted_at, r.updated_at) AT TIME ZONE 'Europe/London',
                    'YYYY-MM-DD HH24:MI') AS accepted_at
       FROM quote_requests r
       JOIN quote_responses x ON x.id = r.accepted_response_id
      WHERE r.status = 'accepted'
        AND r.booked_ref = ''
        AND x.cleaner_id = $1
      ORDER BY coalesce(r.accepted_at, r.updated_at) DESC`,
    [cleanerId]
  );
}

/**
 * The chosen cleaner pulls out before a date was ever agreed.
 *
 * There is no job yet, so there is nothing to re-offer — what has to happen
 * is the request going back to where it was: their price off the board, the
 * request open again, the other quotes still standing, and cleaners who
 * haven't priced it told it's live. The customer is told their cleaner is no
 * longer available, never why.
 */
export async function withdrawAcceptedQuote(
  requestId: number,
  options: { tellCustomer?: boolean; rebroadcast?: boolean } = {}
): Promise<{ ok: boolean; reason?: string; cleaner?: string; left?: number }> {
  const request = await queryOne<QuoteRequest>(
    `SELECT * FROM quote_requests WHERE id = $1`,
    [requestId]
  );
  if (!request) return { ok: false, reason: "That request no longer exists." };
  if (request.booked_ref) {
    return {
      ok: false,
      reason: "That one is booked — take it off the cleaner on the job page instead.",
    };
  }
  if (request.status !== "accepted" || !request.accepted_response_id) {
    return { ok: false, reason: "Nobody has been chosen on that request." };
  }

  const response = await queryOne<QuoteResponse>(
    `SELECT * FROM quote_responses WHERE id = $1`,
    [request.accepted_response_id]
  );
  const cleaner = response ? await getCleaner(response.cleaner_id) : null;
  const who = cleaner ? cleaner.business_name || cleaner.name : "Your cleaner";

  // Their price comes off: it can't be chosen again, and it stops holding one
  // of the three places open to cleaners who would actually do the work.
  await query(`DELETE FROM quote_responses WHERE id = $1`, [
    request.accepted_response_id,
  ]);
  await query(
    `UPDATE quote_requests
        SET status = 'open', accepted_response_id = NULL, accepted_at = NULL,
            booking_chased_at = NULL, booking_chases = 0,
            cleaner_chased_at = NULL, updated_at = now()
      WHERE id = $1`,
    [requestId]
  );

  const left = (
    await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM quote_responses WHERE request_id = $1`,
      [requestId]
    )
  )[0]?.n ?? 0;

  if (options.tellCustomer !== false) {
    await notifyCustomer(request, {
      subject: `A change to your quote — ${describeRequestItems(request.items)}`,
      body:
        `${firstName(request.customer_name, "Hi")} — unfortunately ${who} is no ` +
        `longer available for your clean, so we've taken their quote down.\n\n` +
        (left > 0
          ? `Your other ${left === 1 ? "quote is" : `${left} quotes are`} still ` +
            `standing, and more cleaners may price it. Have another look and ` +
            `pick whoever suits:\n${siteUrl()}/quotes/${request.token}`
          : `We're getting you fresh prices from other local cleaners now — ` +
            `they'll be on your page as they come in:\n` +
            `${siteUrl()}/quotes/${request.token}`) +
        `\n\nSorry for the shuffle — nothing else about your request has changed.`,
      smsBody:
        `Fresh For Less: unfortunately ${who} is no longer available. ` +
        (left > 0
          ? `Your other ${left === 1 ? "quote is" : "quotes are"} still live — `
          : `We're getting you fresh prices now — `) +
        `have a look and pick: ${siteUrl()}/quotes/${request.token}`,
    });
  }

  // The cleaners who quoted and lost were told it was gone. They are back in
  // the running now, and nobody else is going to tell them.
  const stillStanding = await query<QuoteResponse>(
    `SELECT * FROM quote_responses WHERE request_id = $1`,
    [requestId]
  );
  for (const other of stillStanding) {
    const pro = await getCleaner(other.cleaner_id);
    if (!pro) continue;
    await notifyCleaner(pro, {
      subject: `Back in the running — ${request.outward}, ${gbpShort(other.price_pence)}`,
      body:
        `${firstName(pro.name)}, the customer's first choice for ` +
        `${describeRequestItems(request.items)} in ${request.outward} has fallen ` +
        `through, so your quote of ${gbpShort(other.price_pence)} is live again ` +
        `and they're choosing afresh.\n\nNothing to do — we'll tell you if ` +
        `they pick you this time.`,
      smsBody:
        `FFL: the ${request.outward} customer's first choice fell through — your ` +
        `${gbpShort(other.price_pence)} quote is back in the running.`,
    });
  }

  let offered = 0;
  // Our own work stays ours even when it is reopened: there was never a
  // network cleaner on it, and putting one on now would give the job away.
  if (options.rebroadcast !== false && !request.mine) {
    const covering = await approvedCleanersCovering([request.outward]);
    for (const c of covering) {
      if (cleaner && c.id === cleaner.id) continue;
      const pro = await getCleaner(c.id);
      if (!pro || pro.paused_at) continue;
      const already = await queryOne<{ id: number }>(
        `SELECT id FROM quote_responses WHERE request_id = $1 AND cleaner_id = $2`,
        [requestId, c.id]
      );
      if (already) continue;
      await notifyCleaner(pro, {
        subject: `Quote request open again in ${request.outward}`,
        body:
          `${firstName(pro.name)}, the ${describeRequestItems(request.items)} job ` +
          `in ${request.outward} is open for prices again.\n\n` +
          `Send yours from the dashboard — only the first ` +
          `${MAX_QUOTE_RESPONSES} prices are shown to the customer, and they ` +
          `book the one they like.\n\n${siteUrl()}/pro/dashboard`,
        smsBody:
          `FFL: the ${request.outward} job (${describeRequestItems(request.items)}) ` +
          `is open for quotes again. Price it: ${siteUrl()}/pro/dashboard`,
      });
      offered += 1;
    }
  }

  await notifyAdmin({
    subject: `Quote reopened — ${request.outward}`,
    smsBody:
      `${who} pulled out of ${request.outward}. Request reopened with ${left} ` +
      `quote${left === 1 ? "" : "s"} still standing; ${offered} cleaner${
        offered === 1 ? "" : "s"
      } told it's live again.`,
  });

  return { ok: true, cleaner: who, left };
}


/**
 * Push open requests out a second time to cleaners who haven't priced them.
 *
 * The first text lands whenever the customer happens to ask — often mid-job,
 * when a cleaner has no hands free. One quote on a 3-quote page looks thin
 * and converts badly, so anything still short of its three prices gets one
 * more push the next time the sweep runs. Once only: a third text about the
 * same job is how a network learns to ignore texts.
 */
export async function pushOpenQuoteRequests(): Promise<{ pushed: number }> {
  const waiting = await query<QuoteRequest>(
    `SELECT * FROM quote_requests r
      WHERE r.status = 'open'
        AND NOT r.mine
        AND r.requote_pushed_at IS NULL
        AND r.created_at > now() - interval '${QUOTE_REQUEST_OPEN_DAYS} days'
        AND r.created_at < now() - interval '4 hours'
        AND (SELECT count(*) FROM quote_responses x WHERE x.request_id = r.id)
              < ${MAX_QUOTE_RESPONSES}
      ORDER BY r.created_at ASC
      LIMIT 25`
  );

  let pushed = 0;
  for (const request of waiting) {
    const covering = await approvedCleanersCovering([request.outward]);
    let told = 0;
    for (const c of covering) {
      const pro = await getCleaner(c.id);
      if (!pro || pro.paused_at) continue;
      const already = await queryOne<{ id: number }>(
        `SELECT id FROM quote_responses WHERE request_id = $1 AND cleaner_id = $2`,
        [request.id, c.id]
      );
      if (already) continue;
      await notifyCleaner(pro, {
        subject: `Still open for prices — ${request.outward}`,
        body:
          `${firstName(pro.name)}, the ${describeRequestItems(request.items)} job ` +
          `in ${request.outward} still hasn't had its ` +
          `${MAX_QUOTE_RESPONSES} prices, so there's room for yours.\n\n` +
          `${request.notes ? `They said: "${request.notes}"\n\n` : ""}` +
          `Price it from your dashboard:\n${siteUrl()}/pro/dashboard`,
        smsBody:
          `FFL: ${request.outward} (${describeRequestItems(request.items)}) is ` +
          `still open for prices. Quote it: ${siteUrl()}/pro/dashboard`,
      });
      told += 1;
    }
    await query(
      `UPDATE quote_requests SET requote_pushed_at = now() WHERE id = $1`,
      [request.id]
    );
    if (told > 0) pushed += 1;

    // A page with one price on it isn't a choice, and it converts like one.
    // Flagged once, at the same moment the second push goes out, so there is
    // time to ring round and add a price by hand before the customer gives up.
    const have = (
      await query<{ n: number }>(
        `SELECT count(*)::int AS n FROM quote_responses WHERE request_id = $1`,
        [request.id]
      )
    )[0]?.n ?? 0;
    if (have < 2) {
      await notifyAdmin({
        subject: `Thin quote page — ${request.outward}`,
        smsBody:
          `${request.outward} (${describeRequestItems(request.items)}) has ` +
          `${have === 0 ? "NO quotes" : "only 1 quote"} and ${told} cleaner` +
          `${told === 1 ? "" : "s"} just re-asked. Ring round and add one from ` +
          `/admin/quotes if nothing lands.`,
      });
    }
  }

  return { pushed };
}
