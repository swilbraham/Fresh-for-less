/**
 * Handing our own work over to RinseHQ.
 *
 * Requests in an area we cover ourselves are not the marketplace's business:
 * nobody bids for them, and they are worked from RinseHQ alongside the rest of
 * our round rather than from this admin. This posts them across, server to
 * server, using the same intake endpoint the Wirral site has used since
 * November.
 *
 * Best effort and time-boxed, always. The customer has already been told we
 * have their request by the time this runs, so a slow or sulking RinseHQ must
 * never hold up the reply or fail the submission — the request is safely in our
 * own database either way, and a failed handover raises an admin alert instead.
 */

const INTAKE_URL =
  process.env.RINSEHQ_INTAKE_URL || "https://www.rinsehq.co.uk/api/intake";

/** No key set (local, preview, or simply not switched on yet) → skip quietly. */
export function rinseHqEnabled(): boolean {
  return Boolean(process.env.RINSEHQ_INTAKE_KEY);
}

export type RinsePayload = {
  /** "quote" creates an enquiry and texts only us; it never texts the customer. */
  kind: "quote" | "booking" | "booking-paid";
  name: string;
  phone: string;
  email?: string;
  postcode?: string;
  address?: string;
  /** Plain words — "3 rooms, stairs" — shown on the enquiry. */
  items?: string;
  /** Pence are not RinseHQ's currency here: it wants pounds, or nothing. */
  total?: number;
  dateIso?: string;
  time?: "AM" | "PM";
};

export async function forwardToRinseHQ(payload: RinsePayload): Promise<boolean> {
  const key = process.env.RINSEHQ_INTAKE_KEY;
  if (!key) return false;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(INTAKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-intake-key": key },
      body: JSON.stringify(payload),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) {
      console.error("rinsehq intake", res.status, await res.text().catch(() => ""));
      return false;
    }
    return true;
  } catch (error) {
    console.error(
      "rinsehq intake",
      error instanceof Error ? error.message : String(error)
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}
