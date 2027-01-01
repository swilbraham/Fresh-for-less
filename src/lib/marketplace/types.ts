export type CleanerStatus = "pending" | "approved" | "suspended" | "rejected";
export type JobStatus =
  | "provisional"
  | "offered"
  | "accepted"
  | "completed"
  | "cancelled"
  | "unfilled";
export type SlotWindow = "am" | "pm";

export type Settings = {
  commission_pct: string | number;
  minimum_charge_pence: number;
  min_notice_days: number;
  booking_email: string;
  cancellation_notice_hours: number;
  protection_pct: string | number;
  protection_enabled: boolean;
  payee_name: string;
  payee_account: string;
  payee_sort_code: string;
  payee_address: string;
  payment_terms_days: number;
  legal_footer: string;
  admin_mobile: string;
  admin_sms_enabled: boolean;
  auto_offer_enabled: boolean;
  auto_offer_pct: number;
  auto_offer_min_pence: number;
  /** When on, /book collects a quote request instead of showing prices. */
  quote_mode: boolean;
  /** Commission on jobs won through quote requests, separate from the list rate. */
  quote_commission_pct: string | number;
};

/** A customer's request for prices — no figure of ours on it anywhere. */
export type QuoteRequest = {
  id: number;
  token: string;
  postcode: string;
  outward: string;
  covered: boolean;
  items: { code: string; qty: number; label: string }[];
  notes: string;
  customer_name: string;
  customer_phone: string;
  customer_email: string;
  /** open → accepted (a response chosen) → booked; or closed by the office. */
  status: "open" | "accepted" | "booked" | "closed";
  accepted_response_id: number | null;
  booked_ref: string;
  source: string;
  /** Our own area: we do this one, so it never reaches the network. */
  mine: boolean;
  /** When RinseHQ took it, for the ones that are ours. */
  relayed_at: string | null;
  created_at: string;
  updated_at: string;
};

/** One cleaner's price for one request. */
export type QuoteResponse = {
  id: number;
  request_id: number;
  cleaner_id: number;
  price_pence: number;
  message: string;
  created_at: string;
};

export type PriceItem = {
  code: string;
  label: string;
  hint: string;
  kind: string;
  unit_price_pence: number;
  max_qty: number;
  sort: number;
  active: boolean;
};

export type PriceBundle = {
  id: number;
  item_code: string;
  qty: number;
  price_pence: number;
  label: string;
  applies_to: string;
  active: boolean;
};

export type QuoteLine = {
  code: string;
  label: string;
  qty: number;
  amount_pence: number;
  note: string;
};

export type Quote = {
  lines: QuoteLine[];
  subtotal_pence: number;
  minimum_applied: boolean;
  total_pence: number;
  commission_pct: number;
  commission_pence: number;
  savings_pence: number;
  /** The bundle-priced part of the basket, for "deal + extras" framing. */
  deal_pence: number;
  deal_label: string;
  /** Stain guard, when the customer opts in. */
  protection_pence: number;
  cleaning_pence: number;
};

export type Cleaner = {
  id: number;
  name: string;
  business_name: string;
  email: string;
  phone: string;
  status: CleanerStatus;
  insurance_provider: string;
  insurance_expiry: string | null;
  years_experience: number;
  equipment: string;
  dbs_checked: boolean;
  vat_registered: boolean;
  vat_number: string;
  admin_notes: string;
  notify_sms: boolean;
  /** Set while the cleaner is paused: no offers, no texts. */
  paused_at: string | null;
  notify_email: boolean;
  /** Head start on bookings in their preferred districts, in hours. */
  first_refusal_hours: number;
  created_at: string;
  reviewed_at: string | null;
};

export type Job = {
  id: number;
  ref: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  address_line: string;
  town: string;
  postcode: string;
  outward: string;
  slot_date: string;
  slot_window: SlotWindow;
  items: QuoteLine[];
  notes: string;
  parking: string;
  subtotal_pence: number;
  total_pence: number;
  /** List price before a price agreed on the phone replaced it; 0 if none. */
  list_total_pence: number;
  commission_pct: string | number;
  commission_pence: number;
  commission_on_net: boolean;
  status: JobStatus;
  cleaner_id: number | null;
  created_at: string;
  accepted_at: string | null;
  completed_at: string | null;
  cancelled_by: string;
  late_cancellation: boolean;
  rescheduled_count: number;
  /** True when the evening run completed this rather than the cleaner. */
  completion_assumed: boolean;
  /** '' until the customer is asked; then 'yes' or 'no'. */
  customer_confirmed: string;
  /** Set when the cleaner says the job never happened. */
  cleaner_disputed_at: string | null;
  cleaner_dispute_reason: string;
  /** Hours until the slot opens; negative once it has passed. */
  hours_until_slot: string | number;
  /** The site that sent this customer, '' when they came here directly. */
  source: string;
  /** One of our own districts: never offered to the network. */
  mine: boolean;
  /** Taken off the list price by a discount code; 0 for most jobs. */
  discount_pence: number;
  /** First refusal: while hold_active, only this cleaner can accept. */
  held_for_cleaner_id: number | null;
  held_until: string | null;
  hold_active: boolean;
};

/** A priced basket, whether or not it turned into a booking. */
export type QuoteRecord = {
  id: number;
  session_key: string;
  postcode: string;
  outward: string;
  covered: boolean;
  items: QuoteLine[];
  subtotal_pence: number;
  total_pence: number;
  source: string;
  /** The job reference, once this quote became a booking. */
  booked_ref: string;
  /** Set on quotes the office built and sent as a link. */
  token: string | null;
  customer_name: string;
  customer_phone: string;
  customer_email: string;
  expires_at: string | null;
  /** An agreed price that overrides the list total; 0 when there isn't one. */
  override_pence: number;
  /** A chase-up discount texted to this quote; 0 when none has been sent. */
  offer_pct: number;
  offer_sent_at: string | null;
  /** Lead sale: 0/null until listed; sold fields set when a cleaner buys. */
  lead_price_pence: number;
  lead_listed_at: string | null;
  lead_sold_to: number | null;
  lead_sold_to_name?: string | null;
  lead_sold_at: string | null;
  lead_credited_at: string | null;
  lead_settled_at: string | null;
  lead_credit_requested_at?: string | null;
  lead_credit_reason?: string;
  created_at: string;
  updated_at: string;
};

export type AdSpendDay = {
  day: string;
  meta_pence: number;
  google_pence: number;
  other_pence: number;
  notes: string;
};

/** One calendar day of the profit picture: demand, bookings and spend. */
export type ProfitDay = {
  day: string;
  quotes: number;
  leads: number;
  jobs: number;
  value_pence: number;
  commission_pence: number;
  spend_pence: number;
};
