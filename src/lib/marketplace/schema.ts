/**
 * Marketplace schema. Every statement is idempotent so `ensureSchema()` can run
 * on any cold start without a separate migration step.
 *
 * All money is stored as integer pence — never floats.
 */

/**
 * Bump whenever STATEMENTS or SEED change. Lets a cold start skip the whole
 * migration with a single query instead of replaying every statement.
 */
export const SCHEMA_VERSION = 71;

export const STATEMENTS: string[] = [
  // ---- Platform settings (single row) -------------------------------------
  `CREATE TABLE IF NOT EXISTS settings (
     id                  int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
     commission_pct      numeric(5,2) NOT NULL DEFAULT 20.00,
     minimum_charge_pence int NOT NULL DEFAULT 9000,
     min_notice_days     int NOT NULL DEFAULT 3,
     booking_email       text NOT NULL DEFAULT 'info@freshforlesscarpetcleaning.co.uk',
     updated_at          timestamptz NOT NULL DEFAULT now()
   )`,

  // ---- National price list (admin controlled) -----------------------------
  `CREATE TABLE IF NOT EXISTS price_items (
     code             text PRIMARY KEY,
     label            text NOT NULL,
     hint             text NOT NULL DEFAULT '',
     kind             text NOT NULL DEFAULT 'carpet',
     unit_price_pence int  NOT NULL,
     max_qty          int  NOT NULL DEFAULT 10,
     sort             int  NOT NULL DEFAULT 100,
     active           boolean NOT NULL DEFAULT true
   )`,

  // Fixed-price bundles, e.g. "4 rooms for 99". Applied automatically when the
  // customer's quantity reaches the bundle size and it beats the itemised price.
  `CREATE TABLE IF NOT EXISTS price_bundles (
     id          serial PRIMARY KEY,
     item_code   text NOT NULL REFERENCES price_items(code) ON DELETE CASCADE,
     qty         int  NOT NULL,
     price_pence int  NOT NULL,
     label       text NOT NULL,
     active      boolean NOT NULL DEFAULT true
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS price_bundles_item_qty
     ON price_bundles (item_code, qty)`,

  // ---- Cleaners -----------------------------------------------------------
  `CREATE TABLE IF NOT EXISTS cleaners (
     id                 serial PRIMARY KEY,
     name               text NOT NULL,
     business_name      text NOT NULL DEFAULT '',
     email              text NOT NULL,
     phone              text NOT NULL,
     password_hash      text NOT NULL,
     status             text NOT NULL DEFAULT 'pending',
     insurance_provider text NOT NULL DEFAULT '',
     insurance_expiry   date,
     years_experience   int  NOT NULL DEFAULT 0,
     equipment          text NOT NULL DEFAULT '',
     dbs_checked        boolean NOT NULL DEFAULT false,
     admin_notes        text NOT NULL DEFAULT '',
     created_at         timestamptz NOT NULL DEFAULT now(),
     reviewed_at        timestamptz
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS cleaners_email_lower
     ON cleaners (lower(email))`,

  // Postcode coverage, stored as outward codes (the part before the space).
  `CREATE TABLE IF NOT EXISTS cleaner_areas (
     cleaner_id int  NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
     outward    text NOT NULL,
     PRIMARY KEY (cleaner_id, outward)
   )`,
  `CREATE INDEX IF NOT EXISTS cleaner_areas_outward ON cleaner_areas (outward)`,

  // Weekly availability: one row per weekday the cleaner works (0 = Sunday).
  `CREATE TABLE IF NOT EXISTS cleaner_availability (
     cleaner_id int NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
     weekday    int NOT NULL CHECK (weekday BETWEEN 0 AND 6),
     am         boolean NOT NULL DEFAULT true,
     pm         boolean NOT NULL DEFAULT true,
     PRIMARY KEY (cleaner_id, weekday)
   )`,

  // One-off days off.
  `CREATE TABLE IF NOT EXISTS cleaner_blackouts (
     cleaner_id int  NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
     day        date NOT NULL,
     PRIMARY KEY (cleaner_id, day)
   )`,

  // Half-day days off. Cleaners have their own work outside the platform, and
  // blocking a whole day to cover one private afternoon cost them the morning
  // too. Existing rows default to both halves, which is what they meant.
  `ALTER TABLE cleaner_blackouts ADD COLUMN IF NOT EXISTS am boolean NOT NULL DEFAULT true`,
  `ALTER TABLE cleaner_blackouts ADD COLUMN IF NOT EXISTS pm boolean NOT NULL DEFAULT true`,

  // ---- Jobs ---------------------------------------------------------------
  `CREATE TABLE IF NOT EXISTS jobs (
     id               serial PRIMARY KEY,
     ref              text NOT NULL UNIQUE,
     customer_name    text NOT NULL,
     customer_email   text NOT NULL,
     customer_phone   text NOT NULL,
     address_line     text NOT NULL,
     town             text NOT NULL DEFAULT '',
     postcode         text NOT NULL,
     outward          text NOT NULL,
     slot_date        date NOT NULL,
     slot_window      text NOT NULL,
     items            jsonb NOT NULL DEFAULT '[]'::jsonb,
     notes            text NOT NULL DEFAULT '',
     subtotal_pence   int NOT NULL,
     total_pence      int NOT NULL,
     commission_pct   numeric(5,2) NOT NULL,
     commission_pence int NOT NULL,
     status           text NOT NULL DEFAULT 'offered',
     cleaner_id       int REFERENCES cleaners(id) ON DELETE SET NULL,
     created_at       timestamptz NOT NULL DEFAULT now(),
     accepted_at      timestamptz,
     completed_at     timestamptz,
     cancelled_at     timestamptz,
     cancel_reason    text NOT NULL DEFAULT ''
   )`,
  `CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status)`,
  `CREATE INDEX IF NOT EXISTS jobs_cleaner ON jobs (cleaner_id)`,
  `CREATE INDEX IF NOT EXISTS jobs_outward ON jobs (outward)`,

  // Broadcast record: one row per cleaner the job was offered to.
  `CREATE TABLE IF NOT EXISTS job_offers (
     id           serial PRIMARY KEY,
     job_id       int NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
     cleaner_id   int NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
     sent_at      timestamptz NOT NULL DEFAULT now(),
     response     text,
     responded_at timestamptz
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS job_offers_job_cleaner
     ON job_offers (job_id, cleaner_id)`,

  // ---- Commission invoicing ----------------------------------------------
  `CREATE TABLE IF NOT EXISTS commission_invoices (
     id           serial PRIMARY KEY,
     ref          text NOT NULL UNIQUE,
     cleaner_id   int  NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
     period_start date NOT NULL,
     period_end   date NOT NULL,
     total_pence  int  NOT NULL,
     status       text NOT NULL DEFAULT 'issued',
     issued_at    timestamptz NOT NULL DEFAULT now(),
     paid_at      timestamptz
   )`,
  `CREATE TABLE IF NOT EXISTS commission_invoice_lines (
     invoice_id   int NOT NULL REFERENCES commission_invoices(id) ON DELETE CASCADE,
     job_id       int NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
     amount_pence int NOT NULL,
     PRIMARY KEY (invoice_id, job_id)
   )`,
  // A completed job can only ever appear on one commission invoice.
  `CREATE UNIQUE INDEX IF NOT EXISTS commission_invoice_lines_job
     ON commission_invoice_lines (job_id)`,

  // Customer self-service, added after launch — idempotent ALTERs.
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS cancellation_notice_hours int NOT NULL DEFAULT 24`,
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cancelled_by       text    NOT NULL DEFAULT ''`,
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS late_cancellation  boolean NOT NULL DEFAULT false`,
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS rescheduled_count  int     NOT NULL DEFAULT 0`,

  // Per-cleaner notification preferences. Added after launch, so these run as
  // idempotent ALTERs rather than changing the CREATE TABLE above.
  `ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS notify_sms   boolean NOT NULL DEFAULT true`,
  `ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS notify_email boolean NOT NULL DEFAULT true`,

  // Repair bundle labels seeded before the pound sign was used.
  `UPDATE price_bundles SET label = replace(label, 'GBP', '£')
     WHERE label LIKE '%GBP%'`,

  // ---- Demand in uncovered areas ------------------------------------------
  // A postcode with no cleaner is a lost customer AND the best possible signal
  // of where to recruit next, so capture it rather than showing a dead end.
  // Where each postcode district sits on the map, cached from postcodes.io.
  // lat/lng NULL records a lookup that failed, so bad codes aren't re-fetched.
  `CREATE TABLE IF NOT EXISTS outcode_geo (
     outward    text PRIMARY KEY,
     lat        double precision,
     lng        double precision,
     fetched_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS coverage_requests (
     id         serial PRIMARY KEY,
     name       text NOT NULL DEFAULT '',
     email      text NOT NULL,
     phone      text NOT NULL DEFAULT '',
     postcode   text NOT NULL,
     outward    text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS coverage_requests_outward
     ON coverage_requests (outward)`,

  // ==== POST-LAUNCH ADDITIONS — DO NOT PUT ONE-OFF DATA CHANGES IN HERE =====
  // Schema that arrived after the first release. One-off data changes belong
  // at the very end of this array, below the sentinel, because they get
  // replaced wholesale on each bump and have twice eaten neighbouring
  // statements that lived next to them.

  // Stain guard, priced as a percentage of the clean.
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS protection_pct numeric(5,2) NOT NULL DEFAULT 35.00`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS protection_enabled boolean NOT NULL DEFAULT true`,
  // Automatic chase-up offers for quotes that never booked.
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS auto_offer_enabled boolean NOT NULL DEFAULT false`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS auto_offer_pct int NOT NULL DEFAULT 10`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS auto_offer_min_pence int NOT NULL DEFAULT 0`,

  // Commission payment details, entered through /admin/prices. Blank by
  // default — the repository is public, so bank details never live in source.
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS payee_name       text NOT NULL DEFAULT ''`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS payee_account    text NOT NULL DEFAULT ''`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS payee_sort_code  text NOT NULL DEFAULT ''`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS payee_address    text NOT NULL DEFAULT ''`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS payment_terms_days int NOT NULL DEFAULT 7`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS legal_footer     text NOT NULL DEFAULT ''`,

  // Office alerts. Email doesn't send on this domain, so without a mobile the
  // office has no way of knowing a booking landed.
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS admin_mobile      text NOT NULL DEFAULT ''`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS admin_sms_enabled boolean NOT NULL DEFAULT true`,

  // Quote-request mode: /book stops showing prices; the customer says what
  // needs cleaning and up to three covering cleaners reply with their own
  // price through the dashboard. Commission on those jobs has its own rate,
  // so the instant-price rate can move without touching this one.
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS quote_mode boolean NOT NULL DEFAULT false`,
  `ALTER TABLE settings ADD COLUMN IF NOT EXISTS quote_commission_pct numeric(5,2) NOT NULL DEFAULT 20.00`,

  // A customer's request for prices. No figure of ours anywhere on it — the
  // price arrives from the cleaners. Locked the moment one response is
  // accepted; booked_ref ties it to the job the winner gets.
  `CREATE TABLE IF NOT EXISTS quote_requests (
     id            serial PRIMARY KEY,
     token         text NOT NULL UNIQUE,
     postcode      text NOT NULL,
     outward       text NOT NULL,
     covered       boolean NOT NULL DEFAULT false,
     items         jsonb NOT NULL DEFAULT '[]'::jsonb,
     notes         text NOT NULL DEFAULT '',
     customer_name  text NOT NULL DEFAULT '',
     customer_phone text NOT NULL DEFAULT '',
     customer_email text NOT NULL DEFAULT '',
     status        text NOT NULL DEFAULT 'open',
     accepted_response_id int,
     booked_ref    text NOT NULL DEFAULT '',
     source        text NOT NULL DEFAULT '',
     created_at    timestamptz NOT NULL DEFAULT now(),
     updated_at    timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS quote_requests_status ON quote_requests (status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS quote_requests_outward ON quote_requests (outward)`,

  // One cleaner's price for one request. The unique pair stops double quoting;
  // the three-per-request cap is enforced at insert time in the repo.
  `CREATE TABLE IF NOT EXISTS quote_responses (
     id          serial PRIMARY KEY,
     request_id  int NOT NULL,
     cleaner_id  int NOT NULL,
     price_pence int NOT NULL,
     message     text NOT NULL DEFAULT '',
     created_at  timestamptz NOT NULL DEFAULT now(),
     UNIQUE (request_id, cleaner_id)
   )`,
  `CREATE INDEX IF NOT EXISTS quote_responses_request ON quote_responses (request_id)`,

  // A cleaner walking away from an accepted job is the thing most likely to
  // cost a customer, so it gets its own record. Notice given is stored at the
  // moment of the drop because it can't be reconstructed afterwards.
  `CREATE TABLE IF NOT EXISTS job_drops (
     id           serial PRIMARY KEY,
     job_id       int NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
     cleaner_id   int NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
     dropped_by   text NOT NULL DEFAULT 'cleaner',
     hours_notice numeric(8,2) NOT NULL DEFAULT 0,
     reason       text NOT NULL DEFAULT '',
     dropped_at   timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS job_drops_cleaner ON job_drops (cleaner_id)`,

  // Every booking texts cleaners, so an open booking endpoint is a way to
  // spend someone else's money. Counters live in the database because
  // serverless instances don't share memory.
  `CREATE TABLE IF NOT EXISTS rate_limits (
     bucket       text NOT NULL,
     key          text NOT NULL,
     window_start timestamptz NOT NULL DEFAULT now(),
     count        int NOT NULL DEFAULT 0,
     PRIMARY KEY (bucket, key)
   )`,

  // ---- Notification outbox ------------------------------------------------
  // Written on every broadcast/allocation event. A sender picks these up; with
  // no mail provider configured they still give admin a full audit trail.
  `CREATE TABLE IF NOT EXISTS notifications (
     id         serial PRIMARY KEY,
     channel    text NOT NULL DEFAULT 'email',
     recipient  text NOT NULL,
     subject    text NOT NULL,
     body       text NOT NULL,
     job_id     int REFERENCES jobs(id) ON DELETE CASCADE,
     created_at timestamptz NOT NULL DEFAULT now(),
     sent_at    timestamptz,
     error      text
   )`,

  // ---- Two-way texting ----------------------------------------------------
  // Replies from cleaners land in the same table as everything the platform
  // sends, so one query gives a conversation in order. 'out' matches every
  // existing row, which is what the default backfills.
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS direction text NOT NULL DEFAULT 'out'`,
  // Inbound is matched to a cleaner by the number it came from.
  `CREATE INDEX IF NOT EXISTS notifications_recipient
     ON notifications (recipient, created_at DESC)`,
  // Twilio retries on a non-2xx, so the message SID is the idempotency key.
  `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS provider_id text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS notifications_provider_id
     ON notifications (provider_id) WHERE provider_id IS NOT NULL`,

  // ---- VAT status --------------------------------------------------------
  // A VAT-registered cleaner hands 1/6 of the customer's payment to HMRC, so
  // the same national price is worth ~17% less to them. Commission is charged
  // on what they actually keep; the flag on the job records which basis was
  // used, because commission_pct alone can't tell you afterwards.
  `ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS vat_registered boolean NOT NULL DEFAULT false`,
  `ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS vat_number text NOT NULL DEFAULT ''`,
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS commission_on_net boolean NOT NULL DEFAULT false`,

  // ---- Price agreed on the phone ------------------------------------------
  // A price haggled on a call is the price, for everyone. It used to be stored
  // as an "Agreed discount" line bolted onto the list price, which meant the
  // customer's confirmation and the cleaner's offer both quoted a figure
  // nobody had agreed to. The job now carries the agreed price outright and
  // remembers what the list price would have been, for the office only.
  // 0 means no override — this was booked at list price.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS list_total_pence int NOT NULL DEFAULT 0`,

  // ---- Parking ------------------------------------------------------------
  // Asked separately from general notes: a van that can't park is a job that
  // starts late or not at all, and it was previously only a hint in the notes
  // placeholder, which most people skip past.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS parking text NOT NULL DEFAULT ''`,

  // ---- Bundles can span more than one item ---------------------------------
  // "3 rooms for £99" only ever counted rooms, so a staircase — the same £45 of
  // work — never triggered it. That made 2 rooms + stairs (£135) dearer than
  // 3 rooms (£99), and 2 rooms + stairs + landing (£150) dearer than 3 rooms +
  // stairs (£144): more carpet for less money. A staircase now counts.
  `ALTER TABLE price_bundles ADD COLUMN IF NOT EXISTS applies_to text NOT NULL DEFAULT ''`,

  // ---- Unfilled-job alert --------------------------------------------------
  // Stamped when the office is warned a job is close with no cleaner, so a
  // cron retry — or a second run in the same day — can't text twice.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS unfilled_alerted_at timestamptz`,

  // ---- Leads --------------------------------------------------------------
  // The /4for99 offer page collects a name, phone, postcode and room count —
  // not enough for a booking, which needs a date and an address. They were
  // going to a third-party form and a Google Sheet on an account that couldn't
  // be found, which is a poor place for the main source of work to live.
  //
  // Source is captured because nothing else records it: with ads paused these
  // are organic, but the next time that question comes up it should be
  // answerable from the row rather than by inference.
  // ---- Quotes (priced, not necessarily booked) ----------------------------
  // Most people who price a job do not book it that minute. Without this the
  // only trace of them is a gap in the figures, so every basket that reaches a
  // price is kept: what they picked, what it came to, and whether anyone covers
  // them. One row per visitor session, updated as they change their mind,
  // rather than a row per click.
  `CREATE TABLE IF NOT EXISTS quotes (
     id             serial PRIMARY KEY,
     session_key    text NOT NULL UNIQUE,
     postcode       text NOT NULL DEFAULT '',
     outward        text NOT NULL DEFAULT '',
     covered        boolean NOT NULL DEFAULT false,
     items          jsonb NOT NULL DEFAULT '[]'::jsonb,
     subtotal_pence int NOT NULL DEFAULT 0,
     total_pence    int NOT NULL DEFAULT 0,
     source         text NOT NULL DEFAULT '',
     booked_ref     text NOT NULL DEFAULT '',
     created_at     timestamptz NOT NULL DEFAULT now(),
     updated_at     timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS quotes_updated ON quotes (updated_at DESC)`,

  // A quote the office priced over the phone, sent as a link. The same table as
  // the ones the booking form records: a quote is a quote, and keeping them
  // together is what lets one list answer "how much did we price this week".
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS token text`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS customer_name text NOT NULL DEFAULT ''`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS customer_phone text NOT NULL DEFAULT ''`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS customer_email text NOT NULL DEFAULT ''`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS expires_at timestamptz`,
  `CREATE UNIQUE INDEX IF NOT EXISTS quotes_token ON quotes (token) WHERE token IS NOT NULL`,
  // A price agreed on the call that is not the list price. 0 means 'the list'.
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS override_pence int NOT NULL DEFAULT 0`,
  // What the office spent on ads each day, typed in by hand. One row per
  // day: the point is a profit line, not a reconciliation with ad platforms.
  `CREATE TABLE IF NOT EXISTS ad_spend (
     day          date PRIMARY KEY,
     meta_pence   int NOT NULL DEFAULT 0,
     google_pence int NOT NULL DEFAULT 0,
     other_pence  int NOT NULL DEFAULT 0,
     notes        text NOT NULL DEFAULT '',
     updated_at   timestamptz NOT NULL DEFAULT now()
   )`,

  // A chase-up discount texted to a quote that never booked.
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS offer_pct int NOT NULL DEFAULT 0`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS offer_sent_at timestamptz`,

  // One-time discount codes, issued to somebody about to leave with a price on
  // screen. Tied to the basket that was showing, so a code cannot be passed
  // around or reused on a bigger job than the one it was offered for.
  `CREATE TABLE IF NOT EXISTS discount_codes (
     code        text PRIMARY KEY,
     session_key text NOT NULL DEFAULT '',
     pct         int  NOT NULL,
     issued_at   timestamptz NOT NULL DEFAULT now(),
     expires_at  timestamptz NOT NULL,
     used_at     timestamptz,
     job_id      int REFERENCES jobs(id) ON DELETE SET NULL
   )`,
  `CREATE INDEX IF NOT EXISTS discount_codes_session ON discount_codes (session_key)`,
  // Campaign codes: one code the whole world can use, as many times as it
  // likes until it expires — unlike the single-use per-customer offers.
  `ALTER TABLE discount_codes ADD COLUMN IF NOT EXISTS reusable boolean NOT NULL DEFAULT false`,
  // The Christmas bundle: the reprice lever's first (crashed) run left the
  // bundle at the pre-rise £99 while the pages advertise £150. Targeted and
  // idempotent — once renamed it no longer matches.
  `UPDATE price_bundles
      SET price_pence = 15000, label = '3 carpets cleaned for £150'
    WHERE label = 'Any 3 areas for £99' AND price_pence = 9900`,
  // XMAS10 retired 6 Nov 2026: December sells out on its own, and public
  // codes in peak season only discount people who'd book anyway. The chase
  // system's private single-use codes are unaffected.
  `UPDATE discount_codes SET expires_at = now()
    WHERE code = 'XMAS10' AND reusable AND expires_at > now()`,
  // A later 5% all-prices rise rounded the Christmas bundle up to £158, but
  // the offer is advertised everywhere as £150 — pin it back. Targeted and
  // idempotent: once repriced it no longer matches.
  `UPDATE price_bundles
      SET price_pence = 15000, label = '3 carpets cleaned for £150'
    WHERE label = '3 carpets cleaned for £158' AND price_pence = 15800`,
  // Roll back the 9 Nov +5% rise: conversions fell after two rises in a week,
  // and at ~15% commission the extra pennies never cover a single lost
  // booking. Each row only matches at its +5% value, so the rollback is
  // idempotent and never clobbers a later manual edit.
  `UPDATE price_items AS p
      SET unit_price_pence = v.target
     FROM (VALUES
            ('room', 5900, 5600), ('stairs', 5900, 5600), ('armchair', 5900, 5600),
            ('landing', 2000, 1900), ('hall', 2000, 1900),
            ('rug', 4000, 3800), ('rug_large', 5300, 5000),
            ('sofa2', 9900, 9400), ('sofa3', 13800, 13100),
            ('sofa_corner', 15800, 15000), ('sofa_corner_large', 20000, 19000),
            ('footstool', 3300, 3100), ('dining_chair', 1600, 1500),
            ('stain', 2600, 2500), ('pet', 2600, 2500)
          ) AS v(code, current, target)
    WHERE p.code = v.code AND p.unit_price_pence = v.current`,
  // 9 Nov: switch quote-request mode ON — Simon's admin save didn't stick, so
  // the mode goes live here instead. One-shot: this array only replays on a
  // version bump, so the /admin/prices tickbox stays in control afterwards.
  `UPDATE settings SET quote_mode = true WHERE id = 1`,

  // What came off the job, kept separately so the books show discounting
  // rather than quietly lower prices.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS discount_pence int NOT NULL DEFAULT 0`,

  `CREATE TABLE IF NOT EXISTS leads (
     id           serial PRIMARY KEY,
     ref          text NOT NULL UNIQUE,
     name         text NOT NULL,
     phone        text NOT NULL,
     postcode     text NOT NULL DEFAULT '',
     outward      text NOT NULL DEFAULT '',
     rooms        text NOT NULL DEFAULT '',
     status       text NOT NULL DEFAULT 'new',
     source       text NOT NULL DEFAULT '',
     referrer     text NOT NULL DEFAULT '',
     landing_path text NOT NULL DEFAULT '',
     notes        text NOT NULL DEFAULT '',
     job_id       int REFERENCES jobs(id) ON DELETE SET NULL,
     created_at   timestamptz NOT NULL DEFAULT now(),
     contacted_at timestamptz
   )`,
  `CREATE INDEX IF NOT EXISTS leads_status ON leads (status, created_at DESC)`,

  // ---- Day-before reminder -------------------------------------------------
  // Stamped when the customer is reminded, so a cron retry can't text twice.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS reminded_at timestamptz`,

  // ---- Week-ahead reminder --------------------------------------------------
  // Separate stamp from the day-before one: a job booked a month out gets both,
  // and neither should suppress the other.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS reminded_week_at timestamptz`,

  // ---- Morning-after completion nudge ---------------------------------------
  // Stamped when the cleaner is asked to mark a finished job complete, so a
  // cron retry can't nag twice.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS completion_nudged_at timestamptz`,

  // ---- Invoice chasing -------------------------------------------------------
  // When the cleaner was last texted a payment reminder, so the invoices page
  // can show it and the office doesn't double-chase.
  `ALTER TABLE commission_invoices ADD COLUMN IF NOT EXISTS chased_at timestamptz`,

  // ---- Social DM leads ------------------------------------------------------
  // Facebook/Instagram messages arrive as leads via /api/meta/webhook. The
  // sender's platform-scoped id lets follow-up messages land on the same open
  // lead instead of opening a new one per message.
  `ALTER TABLE leads ADD COLUMN IF NOT EXISTS sender_id text NOT NULL DEFAULT ''`,
  `CREATE INDEX IF NOT EXISTS leads_sender ON leads (sender_id) WHERE sender_id <> ''`,

  // One-line AI gist of the conversation so the enquiries page scans at a
  // glance. Written best-effort when ANTHROPIC_API_KEY is set; else empty.
  `ALTER TABLE leads ADD COLUMN IF NOT EXISTS summary text NOT NULL DEFAULT ''`,

  // Meta redelivers webhook events until it sees a 200, so each message id is
  // recorded once here and duplicates are dropped.
  `CREATE TABLE IF NOT EXISTS social_events (
     mid        text PRIMARY KEY,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,

  // ---- Training course enquiries -------------------------------------------
  // The /training page form used to post to web3forms, so enquiries only ever
  // existed as emails. They're a separate pipeline from cleaning leads — no
  // postcode or rooms, and "booked" means a course place, not a job — so they
  // get their own table rather than overloading leads.
  `CREATE TABLE IF NOT EXISTS training_enquiries (
     id           serial PRIMARY KEY,
     ref          text NOT NULL UNIQUE,
     name         text NOT NULL,
     phone        text NOT NULL DEFAULT '',
     email        text NOT NULL DEFAULT '',
     message      text NOT NULL DEFAULT '',
     source       text NOT NULL DEFAULT '',
     status       text NOT NULL DEFAULT 'new',
     notes        text NOT NULL DEFAULT '',
     created_at   timestamptz NOT NULL DEFAULT now(),
     contacted_at timestamptz
   )`,
  `CREATE INDEX IF NOT EXISTS training_enquiries_status
     ON training_enquiries (status, created_at DESC)`,

  // ---- Square card payments ------------------------------------------------
  // The invoice carries its own payment link so the text and the invoice page
  // can never disagree about where to pay. The order id is what an incoming
  // payment is matched on: Square's webhook carries ids, not our reference,
  // and matching on a string somebody could type into a payment note would
  // let anyone mark anyone's invoice paid.
  `ALTER TABLE commission_invoices ADD COLUMN IF NOT EXISTS payment_url text NOT NULL DEFAULT ''`,
  `ALTER TABLE commission_invoices ADD COLUMN IF NOT EXISTS square_order_id text`,
  `ALTER TABLE commission_invoices ADD COLUMN IF NOT EXISTS square_payment_id text`,
  // Why an invoice has no link, kept on the row rather than only in a log, so
  // the office can see in the morning which cleaners got a bank-transfer-only
  // message and chase them differently.
  `ALTER TABLE commission_invoices ADD COLUMN IF NOT EXISTS payment_link_error text NOT NULL DEFAULT ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS commission_invoices_square_order
     ON commission_invoices (square_order_id) WHERE square_order_id IS NOT NULL`,

  // Square retries a webhook until it sees a 2xx, so each event id is recorded
  // once and a redelivery is dropped before anything is written.
  `CREATE TABLE IF NOT EXISTS square_events (
     event_id   text PRIMARY KEY,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,

  // ---- Assumed completion --------------------------------------------------
  // A cleaner who never taps "mark complete" used to mean no invoice at all,
  // so the evening run now assumes an accepted job happened. An assumed
  // completion has to stay distinguishable from one the cleaner confirmed:
  // it is the only basis on which a bill can be argued with afterwards.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS completion_assumed boolean NOT NULL DEFAULT false`,

  // ---- Did the cleaner turn up? --------------------------------------------
  // Asked of the customer on the day. Stamped when asked so a cron retry
  // can't text twice; the answer is stored as '', 'yes' or 'no' because
  // "not asked" and "asked and said no" are different facts.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS confirm_asked_at timestamptz`,
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_confirmed text NOT NULL DEFAULT ''`,
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_confirmed_at timestamptz`,

  // A cleaner saying a job never happened. Blocks assumed completion, and
  // after same-evening billing it can also arrive once the invoice has gone.
  // ---- Terms acceptance ----------------------------------------------------
  // When the customer ticked, not merely that they did. If a cancellation is
  // ever disputed, the question is which version of the terms was in force on
  // that date, and only a timestamp answers it.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS terms_accepted_at timestamptz`,
  // Which site sent the customer here, when another one did.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT ''`,
  // Set while a cleaner is on holiday or otherwise off the rota: no offers,
  // no texts, account and areas untouched.
  `ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS paused_at timestamptz`,

  // Outward-code coordinates, cached from postcodes.io. Outcodes do not move,
  // so this is fetched once per area and then read from here forever: the
  // admin page must not depend on a third party being up to rank cleaners.
  `CREATE TABLE IF NOT EXISTS outcode_geo (
     outward    text PRIMARY KEY,
     lat        double precision NOT NULL,
     lng        double precision NOT NULL,
     fetched_at timestamptz NOT NULL DEFAULT now()
   )`,

  // ---- Manual invoices -----------------------------------------------------
  // An invoice raised by hand has no job lines, so without a stated reason it
  // would reach a cleaner as a bare amount with nothing explaining it. The
  // reason is the line item.
  `ALTER TABLE commission_invoices ADD COLUMN IF NOT EXISTS manual_reason text NOT NULL DEFAULT ''`,

  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cleaner_disputed_at timestamptz`,
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cleaner_dispute_reason text NOT NULL DEFAULT ''`,

  // ---- First refusal --------------------------------------------------------
  // A job can be held for one cleaner until a deadline: off the open board,
  // only they can accept. The hold lapses by time alone, so nothing has to
  // run for it to expire; the daily cron re-broadcasts lapsed ones.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS held_for_cleaner_id int REFERENCES cleaners(id) ON DELETE SET NULL`,
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS held_until timestamptz`,

  // Automatic first refusal: areas where one company gets every new booking
  // held for them before anyone else hears about it. One preferred company
  // per district, enforced here rather than in code.
  `ALTER TABLE cleaner_areas ADD COLUMN IF NOT EXISTS preferred boolean NOT NULL DEFAULT false`,
  `CREATE UNIQUE INDEX IF NOT EXISTS cleaner_areas_one_preferred
     ON cleaner_areas (outward) WHERE preferred`,
  // How long their head start lasts, per company.
  `ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS first_refusal_hours int NOT NULL DEFAULT 2`,

  // ---- Lead sales ------------------------------------------------------------
  // An un-booked quote can be listed for sale to covering cleaners: first to
  // buy gets the contact details exclusively, the fee lands on their next
  // invoice by hand (settled), and a dud is credited. A listed quote is
  // never also discount-chased — a customer getting our 10% text and a
  // cleaner's call the same afternoon burns both.
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_price_pence int NOT NULL DEFAULT 0`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_listed_at timestamptz`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_sold_to int REFERENCES cleaners(id) ON DELETE SET NULL`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_sold_at timestamptz`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_credited_at timestamptz`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_settled_at timestamptz`,

  // Stamped when the buyer has been texted the fee and bank details, an hour
  // after purchase — late enough not to talk money while the lead is warm.
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_fee_texted_at timestamptz`,

  // A credit must be asked for with a precise reason from a fixed list —
  // "they didn't book" is not on it. The office approves or rejects.
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_credit_requested_at timestamptz`,
  `ALTER TABLE quotes ADD COLUMN IF NOT EXISTS lead_credit_reason text NOT NULL DEFAULT ''`,

  // A chosen quote still isn't money: the customer has to come back and pick
  // a date before anyone gets paid. These let the chaser find the ones that
  // stalled there and stop after two nudges.
  `ALTER TABLE quote_requests ADD COLUMN IF NOT EXISTS accepted_at timestamptz`,
  `ALTER TABLE quote_requests ADD COLUMN IF NOT EXISTS booking_chased_at timestamptz`,
  `ALTER TABLE quote_requests ADD COLUMN IF NOT EXISTS booking_chases int NOT NULL DEFAULT 0`,
  // The winning cleaner gets one reminder of their own if a day has passed
  // and the date still isn't in — they have the number by then, so the job
  // may well be arranged and simply not entered.
  `ALTER TABLE quote_requests ADD COLUMN IF NOT EXISTS cleaner_chased_at timestamptz`,
  // One second push of an open request to cleaners who haven't priced it.
  `ALTER TABLE quote_requests ADD COLUMN IF NOT EXISTS requote_pushed_at timestamptz`,

  // ---- Area cleaner model ---------------------------------------------------
  // One backup company per district: when the area (preferred) cleaner
  // declines a job or lets the hold lapse, it is held for the backup before
  // anyone else hears about it. Same one-per-district rule as preferred.
  `ALTER TABLE cleaner_areas ADD COLUMN IF NOT EXISTS backup boolean NOT NULL DEFAULT false`,
  `CREATE UNIQUE INDEX IF NOT EXISTS cleaner_areas_one_backup
     ON cleaner_areas (outward) WHERE backup`,

  // Why a cleaner is paused: '' is a manual office pause, 'overdue' was put on
  // automatically for unpaid commission and comes off automatically when the
  // last overdue invoice is settled. Kept apart so paying a bill never
  // silently undoes a pause the office chose.
  `ALTER TABLE cleaners ADD COLUMN IF NOT EXISTS pause_reason text NOT NULL DEFAULT ''`,

  // Written service-level warnings under the area-cleaner agreement: a miss
  // gets a warning in writing, and a second warning within three months lets
  // the office end exclusivity. The record is what makes the second one count.
  `CREATE TABLE IF NOT EXISTS sla_warnings (
     id         serial PRIMARY KEY,
     cleaner_id int NOT NULL REFERENCES cleaners(id) ON DELETE CASCADE,
     month      text NOT NULL,
     body       text NOT NULL DEFAULT '',
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS sla_warnings_cleaner ON sla_warnings (cleaner_id)`,

  // ==== ONE-OFF DATA CHANGES — always the last entries in this array ========
  // ---- One-off, 2026-11-23 --------------------------------------------------
  // The area-cleaner agreement: back to instant fixed prices. Quote-request
  // mode goes off here; the /admin/prices tickbox stays in control afterwards,
  // exactly as the 9 Nov one-shot worked in the other direction.
  `UPDATE settings SET quote_mode = false WHERE id = 1`,

  // ---- One-off, 23 Nov 2026 -------------------------------------------------
  // Simon's call for the area-cleaner launch: the headline offer drops back to
  // 3 for £99. Targeted and idempotent: only matches the £150 bundle, so a
  // later manual reprice is never clobbered. The pages' copy moves with it.
  `UPDATE price_bundles
      SET price_pence = 9900, label = '3 carpets cleaned for £99'
    WHERE label = '3 carpets cleaned for £150' AND price_pence = 15000`,

  // ---- One-off, 23 Nov 2026 -------------------------------------------------
  // The automatic overdue-commission pause fired in error (old invoices never
  // marked settled) and texted cleaners who owed nothing outstanding. Lift
  // every automatic pause the moment this deploys so nobody misses jobs; a
  // hand-applied pause (no reason code) is untouched. The apology texts go out
  // from the button on /admin.
  `UPDATE cleaners SET paused_at = NULL, pause_reason = '' WHERE pause_reason = 'overdue'`,

  // ---- Own areas: the work Fresh For Less does itself -----------------------
  // Fresh For Less is two businesses wearing one coat. In most of the country
  // it is a marketplace: a request goes out to the cleaners covering that
  // outward and they bid for it. In the areas listed here it is not — the work
  // is our own, advertised by us and done by us, so it is never offered to the
  // network and never earns commission. An empty table means every area is the
  // network's, which is exactly how things behaved before this existed.
  `CREATE TABLE IF NOT EXISTS own_areas (
     outward  text PRIMARY KEY,
     added_at timestamptz NOT NULL DEFAULT now()
   )`,

  // Decided once, when the request arrives, and then left alone. Working it out
  // again later by looking up the area would rewrite history every time the
  // list changed, and a request that went to the network yesterday did go to
  // the network, whatever the list says today.
  `ALTER TABLE quote_requests ADD COLUMN IF NOT EXISTS mine boolean NOT NULL DEFAULT false`,

  // When our own system took it off our hands. Null on a request that is ours
  // but never made it across, which is the set worth chasing.
  `ALTER TABLE quote_requests ADD COLUMN IF NOT EXISTS relayed_at timestamptz`,

  // The same division on a booking, which is the live front door: instant
  // price, pick a slot, and the job goes to whoever covers the area — unless
  // the area is one of ours, in which case it goes to nobody and waits for us.
  `ALTER TABLE jobs ADD COLUMN IF NOT EXISTS mine boolean NOT NULL DEFAULT false`,

];

/** Default national price list — admin can change every figure from /admin. */
export const SEED: [string, unknown[]][] = [
  ["INSERT INTO settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING", []],

  ...([
    ["room", "Carpeted room", "Bedroom, lounge, dining room", "carpet", 4500, 12, 10],
    ["stairs", "Staircase", "One flight, up to 14 steps", "carpet", 4500, 3, 20],
    ["landing", "Landing", "Upstairs landing area", "carpet", 1500, 3, 30],
    ["hall", "Hallway", "Entrance hall or corridor", "carpet", 1500, 3, 40],
    ["rug", "Rug (small)", "Up to 2m x 3m", "carpet", 3000, 8, 50],
    ["rug_large", "Rug (large)", "Over 2m x 3m", "carpet", 5500, 6, 55],
    ["sofa2", "2-seater sofa", "Fabric upholstery clean", "upholstery", 7500, 4, 60],
    ["sofa3", "3-seater sofa", "Fabric upholstery clean", "upholstery", 10500, 4, 70],
    ["sofa_corner", "Corner sofa (5 seats)", "L-shaped or corner suite", "upholstery", 16500, 2, 72],
    ["sofa_corner_large", "Corner sofa (6-7 seats)", "Larger L-shaped or corner suite", "upholstery", 21000, 2, 74],
    ["armchair", "Armchair", "Single fabric chair", "upholstery", 4500, 8, 80],
    ["footstool", "Footstool", "Pouffe or ottoman", "upholstery", 2500, 6, 82],
    ["dining_chair", "Dining chair", "Fabric seat pad or fully upholstered", "upholstery", 2000, 12, 85],
    ["stain", "Heavy stain treatment", "Per affected area", "extra", 1500, 10, 100],
    ["pet", "Pet odour treatment", "Per room treated", "extra", 2000, 10, 110],
  ] as const).map(
    ([code, label, hint, kind, price, maxQty, sort]) =>
      [
        `INSERT INTO price_items (code, label, hint, kind, unit_price_pence, max_qty, sort)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (code) DO NOTHING`,
        [code, label, hint, kind, price, maxQty, sort],
      ] as [string, unknown[]]
  ),

  ...([
    ["room", 3, 9900, "Any 3 areas for £99", "stairs"],
  ] as const).map(
    ([itemCode, qty, price, label, appliesTo]) =>
      [
        `INSERT INTO price_bundles (item_code, qty, price_pence, label, applies_to)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (item_code, qty) DO NOTHING`,
        [itemCode, qty, price, label, appliesTo],
      ] as [string, unknown[]]
  ),
];
