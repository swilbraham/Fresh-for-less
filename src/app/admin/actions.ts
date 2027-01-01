"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import {
  checkAdminPassword,
  endAdminSession,
  isAdmin,
  startAdminSession,
} from "@/lib/marketplace/auth";
import { formatInvoiceDueBy } from "@/lib/marketplace/terms";
import {
  createManualInvoice,
  createOfficeQuote,
  updateOfficeQuote,
  bookQuote,
  sendQuoteLink,
  ensurePaymentLink,
  listCleaners,
  approvedCleanersCovering,
  cancelJob,
  chaseInvoice,
  createCleaner,
  deleteJob,
  deleteBundle,
  findCleanerByEmail,
  retryNotification,
  siteUrl,
  deletePriceItem,
  setOwnAreas,
  generateCommissionInvoices,
  getPriceItems,
  rebroadcastJob,
  reinstateJob,
  sendManualReminder,
  setCleanerPaused,
  sendPauseCorrection,
  pauseOverdueCleaners,
  setCleanerStatus,
  setInvoiceStatus,
  setLeadStatus,
  deleteLead,
  createTrainingEnquiry,
  setTrainingEnquiryStatus,
  deleteTrainingEnquiry,
  removeInvoiceLine,
  getInvoice,
  getCleanerAreas,
  getJobByRef,
  holdJobForCleaner,
  cancelLeadListing,
  raiseAllPrices,
  textQuoteCustomer,
  listQuoteAsLead,
  creditLead,
  rejectLeadCredit,
  settleLeadFees,
  offerJobToCleaners,
  promoteToAreaCleaner,
  releaseHold,
  recordSlaWarning,
  setBackupAreas,
  setPreferredAreas,
  transferJob,
  requestReferrals,
  notifyInvoiceRaised,
  updateSettings,
  upsertBundle,
  upsertPriceItem,
  notify,
  getCleaner,
  offerDiscountToQuote,
  upsertAdSpend,
  setMetaSpend,
} from "@/lib/marketplace/repo";
import { gbp, penceFromInput, gbpShort } from "@/lib/marketplace/money";
import { hitRateLimit } from "@/lib/marketplace/rate-limit";
import {
  invalidCoverageMessage,
  parseOutwardList,
} from "@/lib/marketplace/postcode";
import { hashPassword, makeResetToken } from "@/lib/marketplace/auth";
import {
  activateProvisionalJobs,
  assignJob,
  getCleanerPasswordHash,
  releaseJob,
  createBooking,
  waiveCommission,
  setAgreedPrice,
  setJobCommission,
  updateJobCustomer,
  rescheduleJob,
  notifyCustomer,
  textCleaner,
  textCustomer,
  getJob,
  notifyCleaner,
  setAvailability,
  setCleanerAreas,
  updateCleanerProfile,
  officeQuoteResponse,
  resendQuoteRequestLink,
  closeQuoteRequest,
  chaseQuoteBooking,
  remindCleanerToBook,
  withdrawAcceptedQuote,
} from "@/lib/marketplace/repo";

function field(data: FormData, name: string, max = 200): string {
  return String(data.get(name) ?? "").trim().slice(0, max);
}

function fail(path: string, message: string): never {
  redirect(`${path}?error=${encodeURIComponent(message)}`);
}

async function requireAdmin(path: string) {
  if (!(await isAdmin())) redirect(`/admin?error=${encodeURIComponent("Please sign in.")}`);
  return path;
}

// ------------------------------------------------------------------ access --

export async function adminLoginAction(data: FormData) {
  // One shared password guards every customer record in the system, so this is
  // the highest-value target on the site.
  const attempts = await hitRateLimit("login:admin", "admin", 10, 15 * 60);
  if (!attempts.allowed) {
    fail("/admin", "Too many attempts. Please wait a few minutes.");
  }

  if (!checkAdminPassword(field(data, "password", 200))) {
    fail("/admin", "Incorrect password.");
  }
  await startAdminSession();
  redirect("/admin");
}

export async function adminLogoutAction() {
  await endAdminSession();
  redirect("/admin");
}

// ------------------------------------------------------------ price control --

/** Save the whole national price list and platform settings in one submit. */
export async function savePricesAction(data: FormData) {
  await requireAdmin("/admin/prices");

  const commissionPct = Number(field(data, "commissionPct", 6));
  if (!Number.isFinite(commissionPct) || commissionPct < 0 || commissionPct > 90) {
    fail("/admin/prices", "Commission must be between 0 and 90 percent.");
  }

  const minimumChargePence = penceFromInput(field(data, "minimumCharge", 12));
  if (minimumChargePence === null) {
    fail("/admin/prices", "Minimum charge must be a price like 69 or 69.00.");
  }

  const minNoticeDays = Number(field(data, "minNoticeDays", 3));
  if (!Number.isFinite(minNoticeDays) || minNoticeDays < 0 || minNoticeDays > 30) {
    fail("/admin/prices", "Notice period must be between 0 and 30 days.");
  }

  const cancellationNoticeHours = Number(field(data, "cancellationNoticeHours", 4));
  if (
    !Number.isFinite(cancellationNoticeHours) ||
    cancellationNoticeHours < 0 ||
    cancellationNoticeHours > 336
  ) {
    fail("/admin/prices", "Cancellation notice must be between 0 and 336 hours.");
  }

  const protectionPct = Number(field(data, "protectionPct", 6));
  if (!Number.isFinite(protectionPct) || protectionPct < 0 || protectionPct > 100) {
    fail("/admin/prices", "Stain guard must be between 0 and 100 percent.");
  }

  const quoteCommissionPct = Number(field(data, "quoteCommissionPct", 6));
  if (
    !Number.isFinite(quoteCommissionPct) ||
    quoteCommissionPct < 0 ||
    quoteCommissionPct > 90
  ) {
    fail("/admin/prices", "Quote-job commission must be between 0 and 90 percent.");
  }

  await updateSettings({
    commissionPct,
    minimumChargePence,
    minNoticeDays,
    bookingEmail: field(data, "bookingEmail", 120),
    cancellationNoticeHours,
    protectionPct,
    protectionEnabled: data.get("protectionEnabled") === "on",
    payeeName: field(data, "payeeName", 120),
    // Digits only — a stray space or dash makes a bank transfer fail.
    payeeAccount: field(data, "payeeAccount", 20).replace(/\D/g, ""),
    payeeSortCode: field(data, "payeeSortCode", 12).replace(/\D/g, ""),
    payeeAddress: field(data, "payeeAddress", 300),
    paymentTermsDays: Math.max(
      0,
      Math.min(90, Number(field(data, "paymentTermsDays", 3)) || 7)
    ),
    legalFooter: field(data, "legalFooter", 300),
    adminMobile: field(data, "adminMobile", 30),
    adminSmsEnabled: data.get("adminSmsEnabled") === "on",
    autoOfferEnabled: data.get("autoOfferEnabled") === "on",
    autoOfferPct: Number(field(data, "autoOfferPct", 3)) || 10,
    autoOfferMinPence: Math.max(
      0,
      Math.round((Number(field(data, "autoOfferMin", 8)) || 0) * 100)
    ),
    quoteMode: data.get("quoteMode") === "on",
    quoteCommissionPct,
  });

  for (const item of await getPriceItems()) {
    const price = penceFromInput(field(data, `price-${item.code}`, 12));
    if (price === null) {
      fail("/admin/prices", `"${item.label}" needs a valid price.`);
    }
    await upsertPriceItem({
      code: item.code,
      label: field(data, `label-${item.code}`, 80) || item.label,
      hint: field(data, `hint-${item.code}`, 120),
      kind: item.kind,
      unitPricePence: price,
      maxQty: Math.max(1, Math.min(50, Number(field(data, `max-${item.code}`, 3)) || item.max_qty)),
      sort: item.sort,
      active: data.get(`active-${item.code}`) === "on",
    });
  }

  revalidatePath("/admin/prices");
  revalidatePath("/book");
  redirect("/admin/prices?saved=1");
}

export async function addPriceItemAction(data: FormData) {
  await requireAdmin("/admin/prices");

  const code = field(data, "code", 40)
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "");
  const label = field(data, "label", 80);
  const price = penceFromInput(field(data, "price", 12));

  if (!code) fail("/admin/prices", "Give the new item a short code, e.g. curtains.");
  if (!label) fail("/admin/prices", "Give the new item a customer-facing label.");
  if (price === null) fail("/admin/prices", "Give the new item a valid price.");

  await upsertPriceItem({
    code,
    label,
    hint: field(data, "hint", 120),
    kind: field(data, "kind", 20) || "extra",
    unitPricePence: price,
    maxQty: Math.max(1, Math.min(50, Number(field(data, "maxQty", 3)) || 10)),
    sort: Number(field(data, "sort", 4)) || 500,
    active: true,
  });

  revalidatePath("/admin/prices");
  revalidatePath("/book");
  redirect("/admin/prices?saved=1");
}

/**
 * Bound-argument variant for the per-row Remove button.
 *
 * A button using formAction can't also carry name/value data — React claims
 * that slot to encode the server action reference, so a `name="code"` field is
 * silently overwritten and the delete arrives with nothing to delete. Binding
 * the code into the action sidesteps the collision entirely.
 */
export async function removePriceItemAction(code: string, _data: FormData) {
  await requireAdmin("/admin/prices");
  await deletePriceItem(code);
  revalidatePath("/admin/prices");
  revalidatePath("/book");
  redirect("/admin/prices?saved=1");
}

export async function deletePriceItemAction(data: FormData) {
  await requireAdmin("/admin/prices");
  await deletePriceItem(field(data, "code", 40));
  revalidatePath("/admin/prices");
  revalidatePath("/book");
  redirect("/admin/prices?saved=1");
}

/**
 * The areas Fresh For Less works itself rather than putting out to the network.
 *
 * Typed as free text — "CH41 CH43, CH62" — because that is how somebody thinks
 * about their own patch, and a postcode the parser doesn't recognise is simply
 * dropped rather than rejecting the lot. Requests already taken keep whichever
 * side they were given to; this only changes what happens next.
 */
export async function saveOwnAreasAction(data: FormData) {
  await requireAdmin("/admin/coverage");
  const raw = field(data, "areas", 2000);
  const saved = await setOwnAreas(raw.split(/[^A-Za-z0-9]+/));
  revalidatePath("/admin/coverage");
  redirect(`/admin/coverage?own=${saved.length}`);
}

export async function addBundleAction(data: FormData) {
  await requireAdmin("/admin/prices");

  const itemCode = field(data, "itemCode", 40);
  const qty = Number(field(data, "qty", 3));
  const price = penceFromInput(field(data, "price", 12));

  if (!itemCode) fail("/admin/prices", "Pick which item the offer applies to.");
  if (!Number.isFinite(qty) || qty < 2 || qty > 50) {
    fail("/admin/prices", "An offer needs a quantity between 2 and 50.");
  }
  if (price === null) fail("/admin/prices", "Give the offer a valid price.");

  await upsertBundle({
    itemCode,
    qty,
    pricePence: price,
    label: field(data, "label", 80) || `${qty} for £${(price / 100).toFixed(0)}`,
  });

  revalidatePath("/admin/prices");
  revalidatePath("/book");
  redirect("/admin/prices?saved=1");
}

export async function deleteBundleAction(data: FormData) {
  await requireAdmin("/admin/prices");
  await deleteBundle(Number(field(data, "id", 12)));
  revalidatePath("/admin/prices");
  revalidatePath("/book");
  redirect("/admin/prices?saved=1");
}

// ---------------------------------------------------------------- vetting --

export async function setCleanerStatusAction(data: FormData) {
  await requireAdmin("/admin/cleaners");

  const id = Number(field(data, "id", 12));
  const status = field(data, "status", 20);
  if (!["approved", "suspended", "rejected", "pending"].includes(status)) {
    fail("/admin/cleaners", "Unknown status.");
  }

  await setCleanerStatus(id, status, field(data, "adminNotes", 1000) || undefined);

  if (status === "approved") {
    // Anyone who booked provisionally in their patch has been waiting on
    // exactly this.
    await activateProvisionalJobs(id);
    const cleaner = await getCleaner(id);
    if (cleaner) {
      await notify({
        recipient: cleaner.email,
        subject: "You're approved — jobs are on their way",
        body:
          `Good news ${cleaner.name}, your Fresh For Less cleaner account is live.\n\n` +
          `Jobs in your postcode areas will now appear at /pro/dashboard. ` +
          `First cleaner to accept keeps the job, so turn your notifications on.`,
      });
    }
  }

  revalidatePath("/admin/cleaners");
  redirect("/admin/cleaners?saved=1");
}

// ------------------------------------------------------------------- jobs --

export async function cancelJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  await cancelJob(
    Number(field(data, "id", 12)),
    field(data, "reason", 200) || "Cancelled by admin"
  );
  revalidatePath("/admin/jobs");
  redirect("/admin/jobs?saved=1");
}

/** Try a failed notification again, from the dashboard's attention panel. */
export async function retryNotificationAction(data: FormData) {
  await requireAdmin("/admin");
  const id = Number(field(data, "id", 12));
  const result = await retryNotification(id);
  revalidatePath("/admin");
  if (!result.ok) {
    redirect(`/admin?error=${encodeURIComponent(result.reason ?? "Still failing.")}`);
  }
  redirect("/admin?retried=1");
}

/** Text a cleaner a payment reminder for one unpaid commission invoice. */
export async function chaseInvoiceAction(data: FormData) {
  await requireAdmin("/admin/invoices");
  const id = Number(field(data, "id", 12));
  const result = await chaseInvoice(id);
  revalidatePath("/admin/invoices");
  if (!result.ok) {
    redirect(
      `/admin/invoices?error=${encodeURIComponent(result.reason ?? "Couldn't send that.")}`
    );
  }
  redirect("/admin/invoices?chased=1");
}

/**
 * Quietly bring a cancelled booking back as unfilled. Nobody is texted —
 * assigning or re-broadcasting afterwards is what notifies people.
 */
export async function reinstateJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const jobId = Number(field(data, "id", 12));
  const ref = field(data, "ref", 20);
  const result = await reinstateJob(jobId);
  revalidatePath("/admin/jobs");
  // Path-only and pattern-checked, so a crafted ref can't redirect off-site.
  const back = /^[A-Z0-9-]+$/.test(ref) ? `/admin/jobs/${ref}` : "/admin/jobs";
  if (!result.ok) {
    redirect(
      `${back}?error=${encodeURIComponent(result.reason ?? "Couldn't reinstate that.")}`
    );
  }
  revalidatePath(back);
  redirect(`${back}?reinstated=1`);
}

/**
 * Hard-delete a job — nobody is told and nothing is kept. The guards live in
 * deleteJob: live upcoming bookings and invoiced jobs are refused there.
 */
export async function deleteJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const jobId = Number(field(data, "id", 12));
  const ref = field(data, "ref", 20);
  const result = await deleteJob(jobId);
  revalidatePath("/admin/jobs");
  if (!result.ok) {
    // Path-only and pattern-checked, so a crafted ref can't redirect off-site.
    const back = /^[A-Z0-9-]+$/.test(ref) ? `/admin/jobs/${ref}` : "/admin/jobs";
    redirect(
      `${back}?error=${encodeURIComponent(result.reason ?? "Couldn't delete that job.")}`
    );
  }
  redirect(`/admin/jobs?deleted=${encodeURIComponent(ref || "job")}`);
}

/**
 * Take a job off its cleaner and put it back out. Distinct from cancelling:
 * the customer keeps their slot and price, so they must not be told their
 * booking is cancelled.
 */
/** Put a job in a named cleaner's diary — usually straight after a phone call. */
export async function assignJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const jobId = Number(field(data, "id", 12));
  const cleanerId = Number(field(data, "cleanerId", 12));
  if (!cleanerId) fail("/admin/jobs", "Pick a cleaner to assign it to.");

  const result = await assignJob(
    jobId,
    cleanerId,
    data.get("waiveCommission") === "on"
  );
  revalidatePath("/admin/jobs");
  if (!result.ok) fail("/admin/jobs", result.reason ?? "Couldn't assign that job.");
  redirect("/admin/jobs?assigned=1");
}

/** Drop the commission on a job that's already booked in. */
export async function waiveCommissionAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const result = await waiveCommission(Number(field(data, "id", 12)));
  revalidatePath(`/admin/jobs/${ref}`);
  if (!result.ok) {
    redirect(`/admin/jobs/${ref}?error=${encodeURIComponent(result.reason ?? "Couldn't change that.")}`);
  }
  redirect(`/admin/jobs/${ref}?waived=1`);
}

/**
 * Change the price on a job that has already been booked.
 *
 * setAgreedPrice does the telling — the customer always, plus whichever
 * cleaners were quoted the old figure. See it for who gets what.
 */
export async function setJobPriceAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const jobId = Number(field(data, "id", 12));
  const raw = field(data, "agreedPrice", 12);
  const pence = penceFromInput(raw);

  if (!raw || pence === null) {
    redirect(
      `/admin/jobs/${ref}?error=${encodeURIComponent(
        "Enter the new price like 99 or 99.50."
      )}`
    );
  }

  const result = await setAgreedPrice(jobId, pence);
  revalidatePath(`/admin/jobs/${ref}`);
  if (!result.ok) {
    redirect(
      `/admin/jobs/${ref}?error=${encodeURIComponent(
        result.reason ?? "Couldn't change that."
      )}`
    );
  }
  redirect(`/admin/jobs/${ref}?repriced=${result.customerTold ? "1" : "unreachable"}`);
}

/**
 * Set a one-off commission rate on a single job.
 *
 * If a cleaner already holds the job they've been told what they keep, so a
 * change to the figure has to reach them — otherwise the Monday invoice is the
 * first they hear of it.
 */
export async function setJobCommissionAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const jobId = Number(field(data, "id", 12));
  const raw = field(data, "pct", 10).replace("%", "").trim();
  const pct = Number(raw);

  if (raw === "" || !Number.isFinite(pct)) {
    redirect(`/admin/jobs/${ref}?error=${encodeURIComponent("Enter a commission percentage.")}`);
  }

  const result = await setJobCommission(jobId, pct);
  revalidatePath(`/admin/jobs/${ref}`);
  if (!result.ok) {
    redirect(`/admin/jobs/${ref}?error=${encodeURIComponent(result.reason ?? "Couldn't change that.")}`);
  }

  if (result.changed) {
    const job = await getJob(jobId);
    if (job?.cleaner_id && ["accepted", "completed"].includes(job.status)) {
      const cleaner = await getCleaner(job.cleaner_id);
      if (cleaner) {
        const keeps = gbpShort(job.total_pence - job.commission_pence);
        await notifyCleaner(cleaner, {
          jobId,
          subject: `Commission changed on ${job.ref}`,
          body:
            `${cleaner.name}, we've changed the commission on ${job.ref}.\n\n` +
            `Customer pays: ${gbpShort(job.total_pence)}\n` +
            `${job.commission_pence === 0
              ? "Commission: none on this one."
              : `Commission (${Number(job.commission_pct)}%): ${gbpShort(job.commission_pence)}`}\n` +
            `You keep: ${keeps}\n\n` +
            `This is what your invoice will show.`,
          smsBody:
            `Fresh For Less: commission on ${job.ref} is now ` +
            `${job.commission_pence === 0 ? "waived" : `${Number(job.commission_pct)}% (${gbpShort(job.commission_pence)})`}. ` +
            `You keep ${keeps}.`,
        });
      }
    }
  }

  redirect(`/admin/jobs/${ref}?commission=1`);
}

/** Send a free-text message to one cleaner from /admin/messages. */
export async function textCleanerAction(data: FormData) {
  await requireAdmin("/admin/messages");
  const cleanerId = Number(field(data, "cleanerId", 12));
  const body = field(data, "body", 600);
  // Sent from a job page as well as the message list — go back where we came
  // from. Path-only, so a crafted value can't redirect off-site.
  // Sent from a job page as well as the message list — go back where we came
  // from. Path-only and pattern-checked, so a crafted ref can't redirect off-site.
  const ref = field(data, "ref", 20);
  const fromJob = /^[A-Z0-9-]+$/.test(ref);
  // A fixed token, never caller-controlled text, decides the return page.
  const fromCleaners = field(data, "back", 20) === "cleaners";
  const base = fromJob
    ? `/admin/jobs/${ref}`
    : fromCleaners
      ? `/admin/cleaners`
      : `/admin/messages?cleaner=${cleanerId}`;
  const to = (param: string) =>
    `${base}${base.includes("?") ? "&" : "?"}${param}`;

  if (!body) redirect(to(`error=${encodeURIComponent("Write a message first.")}`));

  const result = await textCleaner(cleanerId, body);
  revalidatePath("/admin/messages");
  if (fromJob) revalidatePath(`/admin/jobs/${ref}`);
  if (fromCleaners) revalidatePath("/admin/cleaners");
  if (!result.ok) {
    redirect(to(`error=${encodeURIComponent(result.reason ?? "Couldn't send that.")}`));
  }
  redirect(to(fromCleaners ? "texted=1" : "sent=1"));
}

/**
 * Text every approved cleaner covering the given area(s) at once — "can
 * anyone do 3 rooms in CH41 on Friday?" before booking a job in. Each text
 * lands in that cleaner's normal thread, so replies come back as usual.
 */
export async function textAreaCleanersAction(data: FormData) {
  await requireAdmin("/admin/messages");
  const areasInput = field(data, "areas", 300);
  const body = field(data, "body", 600);
  const to = (param: string) => `/admin/messages?${param}`;

  if (!body) redirect(to(`error=${encodeURIComponent("Write a message first.")}`));

  const { codes, invalid } = parseOutwardList(areasInput);
  if (invalid.length > 0)
    redirect(to(`error=${encodeURIComponent(invalidCoverageMessage(invalid))}`));
  if (codes.length === 0)
    redirect(to(`error=${encodeURIComponent("Enter at least one area, like CH41.")}`));

  const covering = await approvedCleanersCovering(codes);
  if (covering.length === 0)
    redirect(
      to(`error=${encodeURIComponent(`No approved cleaner covers ${codes.join(", ")}.`)}`)
    );

  const unreachable: string[] = [];
  let sent = 0;
  for (const cleaner of covering) {
    const result = await textCleaner(cleaner.id, body);
    if (result.ok) sent += 1;
    else unreachable.push(cleaner.name);
  }

  revalidatePath("/admin/messages");
  const summary =
    `Sent to ${sent} cleaner${sent === 1 ? "" : "s"} covering ${codes.join(", ")}` +
    (unreachable.length > 0
      ? ` — couldn't text ${unreachable.join(", ")} (no mobile on file)`
      : "");
  redirect(to(`broadcast=${encodeURIComponent(summary)}`));
}

/**
 * Text every approved cleaner, regardless of area.
 *
 * Separate from the by-area send rather than a special case of it, because
 * the two are used for opposite things: one asks who can cover a job, this
 * one announces something everybody has to know, like a change to the
 * commission terms. Keeping them apart means an empty area box can never
 * quietly turn a local question into a message to the whole network.
 *
 * Requires the message to be typed twice-over long, because there is no undo
 * on a hundred text messages.
 */
export async function textAllCleanersAction(data: FormData) {
  await requireAdmin("/admin/messages");
  const body = field(data, "body", 600);
  const confirm = field(data, "confirm", 20);
  const to = (param: string) => `/admin/messages?${param}`;

  if (!body) redirect(to(`error=${encodeURIComponent("Write a message first.")}`));
  if (body.length < 20)
    redirect(
      to(`error=${encodeURIComponent("That's very short for a message to everybody — write it out in full.")}`)
    );
  if (confirm.toUpperCase() !== "SEND")
    redirect(
      to(`error=${encodeURIComponent("Type SEND in the confirm box to text every cleaner.")}`)
    );

  // Paused cleaners are paused for everything, not just job offers.
  const everyone = (await listCleaners("approved")).filter((c) => !c.paused_at);
  if (everyone.length === 0)
    redirect(to(`error=${encodeURIComponent("There are no approved cleaners to text.")}`));

  const unreachable: string[] = [];
  let sent = 0;
  for (const cleaner of everyone) {
    const result = await textCleaner(cleaner.id, body);
    if (result.ok) sent += 1;
    else unreachable.push(cleaner.name);
  }

  revalidatePath("/admin/messages");
  const summary =
    `Sent to ${sent} of ${everyone.length} approved cleaner${everyone.length === 1 ? "" : "s"}` +
    (unreachable.length > 0
      ? ` — couldn't text ${unreachable.join(", ")} (no mobile on file)`
      : "");
  redirect(to(`broadcast=${encodeURIComponent(summary)}`));
}

/** Text the customer on a job from /admin/messages. */
export async function textCustomerAction(data: FormData) {
  await requireAdmin("/admin/messages");
  const jobId = Number(field(data, "jobId", 12));
  const body = field(data, "body", 600);
  const ref = field(data, "ref", 20);
  const fromJob = /^[A-Z0-9-]+$/.test(ref);
  const base = fromJob ? `/admin/jobs/${ref}` : `/admin/messages?job=${jobId}`;
  const to = (param: string) => `${base}${fromJob ? "?" : "&"}${param}`;

  if (!body) redirect(to(`error=${encodeURIComponent("Write a message first.")}`));

  const result = await textCustomer(jobId, body);
  revalidatePath("/admin/messages");
  if (fromJob) revalidatePath(`/admin/jobs/${ref}`);
  if (!result.ok) {
    redirect(to(`error=${encodeURIComponent(result.reason ?? "Couldn't send that.")}`));
  }
  redirect(to("sent=1"));
}

/**
 * Move a job to a different date or half-day from admin.
 *
 * rescheduleJob handles the cleaner side — keeping them if they're free,
 * releasing and re-broadcasting if not. It doesn't tell the customer, because
 * it was written for customer-initiated moves where they already know. When
 * the move comes from this end, they have to be told.
 */
export async function rescheduleJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const jobId = Number(field(data, "id", 12));
  const slotDate = field(data, "slotDate", 10);
  const slotWindow = field(data, "slotWindow", 2) === "pm" ? "pm" : "am";
  const back = `/admin/jobs/${ref}`;

  if (!/^\d{4}-\d{2}-\d{2}$/.test(slotDate)) {
    redirect(`${back}?error=${encodeURIComponent("Pick a date first.")}`);
  }

  const result = await rescheduleJob(jobId, slotDate, slotWindow);
  revalidatePath(back);
  revalidatePath("/admin/jobs");
  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't move that job.")}`);
  }

  const moved = await getJob(jobId);
  if (moved) {
    const when = `${moved.slot_date}, ${slotWindow === "am" ? "morning 8am-12pm" : "afternoon 12pm-5pm"}`;
    await notifyCustomer(moved, {
      jobId,
      subject: `Your booking has moved — ${moved.ref}`,
      body:
        `Hello ${moved.customer_name.split(" ")[0]},\n\n` +
        `We've moved your carpet cleaning appointment ${moved.ref}.\n\n` +
        `New date: ${when}\n\n` +
        (result.keptCleaner
          ? `Your cleaner is confirmed for the new time.\n\n`
          : `We're confirming a cleaner for the new time and will be in touch shortly.\n\n`) +
        `If that doesn't suit, call us on 0330 043 4811.`,
      smsBody:
        `Fresh For Less: your booking ${moved.ref} has moved to ${when}. ` +
        (result.keptCleaner
          ? `Your cleaner is confirmed.`
          : `We're confirming a cleaner and will be in touch.`) +
        ` Not suitable? Call 0330 043 4811.`,
    });
  }

  const outcome = result.keptCleaner
    ? "kept"
    : result.offered > 0
      ? `offered${result.offered}`
      : "unfilled";
  redirect(`${back}?moved=${outcome}`);
}

/**
 * Correct a customer's details after booking.
 *
 * If the address moved and a cleaner already holds the job, they're texted the
 * new one — they may already have it written down, and turning up at the old
 * address is the worst version of this going wrong.
 */
export async function updateJobDetailsAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const jobId = Number(field(data, "id", 12));
  const back = `/admin/jobs/${ref}`;

  const before = await getJob(jobId);

  const result = await updateJobCustomer(jobId, {
    customerName: field(data, "customerName", 80),
    customerPhone: field(data, "customerPhone", 30),
    customerEmail: field(data, "customerEmail", 120),
    addressLine: field(data, "addressLine", 200),
    town: field(data, "town", 80),
    postcode: field(data, "postcode", 12),
    parking: field(data, "parking", 200),
    notes: field(data, "notes", 600),
  });

  revalidatePath(back);
  revalidatePath("/admin/jobs");
  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't save that.")}`);
  }

  const after = await getJob(jobId);
  const addressChanged =
    before && after &&
    (before.address_line !== after.address_line ||
      before.postcode !== after.postcode ||
      before.town !== after.town ||
      before.parking !== after.parking);

  if (addressChanged && after?.cleaner_id) {
    const cleaner = await getCleaner(after.cleaner_id);
    if (cleaner) {
      await notifyCleaner(cleaner, {
        jobId,
        subject: `Address updated — ${after.ref}`,
        body:
          `${cleaner.name}, the details for ${after.ref} have changed.\n\n` +
          `Address: ${after.address_line}${after.town ? `, ${after.town}` : ""}, ${after.postcode}\n` +
          `${after.parking ? `Parking: ${after.parking}\n` : ""}` +
          `\nPlease use these rather than anything noted earlier.`,
        smsBody:
          `Fresh For Less: address updated for ${after.ref} — ` +
          `${after.address_line}, ${after.postcode}. Please use this one.`,
      });
    }
  }

  const flag = result.outwardChanged
    ? result.cleanerStillCovers === false
      ? "moved-uncovered"
      : "moved"
    : "1";
  redirect(`${back}?details=${flag}`);
}

/** Cancel an invoice outright — raised in error, or superseded. */
export async function voidInvoiceAction(data: FormData) {
  await requireAdmin("/admin/invoices");
  const ref = field(data, "ref", 20);
  await setInvoiceStatus(Number(field(data, "id", 12)), "void");
  revalidatePath(`/pro/invoices/${ref}`);
  revalidatePath("/admin/invoices");
  redirect(`/pro/invoices/${ref}?amended=voided`);
}

/** Take a job off an invoice — a job that shouldn't have been billed. */
export async function removeInvoiceLineAction(data: FormData) {
  await requireAdmin("/admin/invoices");
  const ref = field(data, "ref", 20);
  const jobRef = field(data, "jobRef", 20);
  const back = `/pro/invoices/${ref}`;

  const result = await removeInvoiceLine(Number(field(data, "id", 12)), jobRef);
  revalidatePath(back);
  revalidatePath("/admin/invoices");
  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't change that invoice.")}`);
  }
  redirect(`${back}?amended=${result.voided ? "voided" : "1"}`);
}

/**
 * Send the invoice to the cleaner again, with whatever it says now.
 *
 * Used after amending one: the cleaner has a figure in their inbox that is no
 * longer what they owe, and silently changing it their end isn't possible.
 */
export async function reissueInvoiceAction(data: FormData) {
  await requireAdmin("/admin/invoices");
  const ref = field(data, "ref", 20);
  const back = `/pro/invoices/${ref}`;

  const found = await getInvoice(ref.toUpperCase());
  if (!found) {
    redirect(`${back}?error=${encodeURIComponent("That invoice no longer exists.")}`);
  }
  if (found!.invoice.status === "void") {
    redirect(`${back}?error=${encodeURIComponent("That invoice is void — nothing to reissue.")}`);
  }

  // Backfill a card link if this one predates Square, so a reissue is
  // actually more useful than the original rather than identical to it.
  await ensurePaymentLink(found!.invoice.id);


  await notifyInvoiceRaised(
    {
      id: found!.invoice.id,
      ref: found!.invoice.ref,
      cleanerId: found!.invoice.cleaner_id,
      totalPence: found!.invoice.total_pence,
      jobs: found!.lines.length,
    },
    formatInvoiceDueBy(found!.invoice.issued_at)
  );

  revalidatePath(back);
  redirect(`${back}?reissued=1`);
}

/** Move an enquiry along: rung, booked, or not proceeding. */
export async function setLeadStatusAction(data: FormData) {
  await requireAdmin("/admin/leads");
  const id = Number(field(data, "id", 12));
  const raw = field(data, "status", 12);
  const status = ["new", "contacted", "booked", "dead"].includes(raw)
    ? (raw as "new" | "contacted" | "booked" | "dead")
    : "contacted";
  const back = field(data, "back", 12);

  await setLeadStatus(id, status);
  revalidatePath("/admin/leads");
  redirect(`/admin/leads?status=${encodeURIComponent(back)}&saved=1`);
}

/** Bound-argument variant, same reason as removePriceItemAction above. */
export async function deleteLeadAction(id: number, back: string, _data: FormData) {
  await requireAdmin("/admin/leads");
  await deleteLead(id);
  revalidatePath("/admin/leads");
  redirect(`/admin/leads?status=${encodeURIComponent(back)}&saved=1`);
}

// ---------------------------------------------------------------- training --

/** Record a training enquiry taken on the phone or from a DM. */
export async function addTrainingEnquiryAction(data: FormData) {
  await requireAdmin("/admin/training");
  const name = field(data, "name", 80);
  const phone = field(data, "phone", 30);
  const email = field(data, "email", 120);

  if (name.length < 2) fail("/admin/training", "A name is needed.");
  if (!phone && !email) {
    fail("/admin/training", "A phone number or email is needed to get back to them.");
  }

  await createTrainingEnquiry({
    name,
    phone,
    email,
    message: field(data, "message", 2000),
    source: "admin",
  });
  revalidatePath("/admin/training");
  redirect("/admin/training?saved=1");
}

/** Move a training enquiry along: rung, booked on a course, or not proceeding. */
export async function setTrainingEnquiryStatusAction(data: FormData) {
  await requireAdmin("/admin/training");
  const id = Number(field(data, "id", 12));
  const raw = field(data, "status", 12);
  const status = ["new", "contacted", "booked", "dead"].includes(raw)
    ? (raw as "new" | "contacted" | "booked" | "dead")
    : "contacted";
  const back = field(data, "back", 12);

  await setTrainingEnquiryStatus(id, status);
  revalidatePath("/admin/training");
  redirect(`/admin/training?status=${encodeURIComponent(back)}&saved=1`);
}

/** Bound-argument variant, same reason as removePriceItemAction above. */
export async function deleteTrainingEnquiryAction(id: number, back: string, _data: FormData) {
  await requireAdmin("/admin/training");
  await deleteTrainingEnquiry(id);
  revalidatePath("/admin/training");
  redirect(`/admin/training?status=${encodeURIComponent(back)}&saved=1`);
}

export async function reassignJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const result = await releaseJob({
    jobId: Number(field(data, "id", 12)),
    by: "admin",
    reason: field(data, "reason", 300) || "Reassigned by the office",
  });
  revalidatePath("/admin/jobs");
  if (!result.ok) {
    fail("/admin/jobs", result.reason ?? "Couldn't reassign that job.");
  }
  redirect(`/admin/jobs?offered=${result.offered}`);
}

export async function saveAdSpendAction(data: FormData) {
  await requireAdmin("/admin/profit");
  const day = field(data, "day", 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    fail("/admin/profit", "Pick a date for the spend.");
  }
  const pence = (name: string) => {
    const value = penceFromInput(field(data, name, 12) || "0");
    return value === null ? null : Math.max(0, value);
  };
  const meta = pence("meta");
  const google = pence("google");
  const other = pence("other");
  if (meta === null || google === null || other === null) {
    fail("/admin/profit", "Spend amounts need to be plain numbers.");
  }
  await upsertAdSpend({
    day,
    metaPence: meta,
    googlePence: google,
    otherPence: other,
    notes: field(data, "notes", 200),
  });
  revalidatePath("/admin/profit");
  redirect("/admin/profit?saved=1");
}

/** The week grid: one Meta figure per day, blanks left untouched. */
export async function saveMetaWeekAction(data: FormData) {
  await requireAdmin("/admin/profit");
  let savedDays = 0;
  for (const [key, value] of data.entries()) {
    if (!key.startsWith("meta_")) continue;
    const day = key.slice(5);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const raw = String(value).trim();
    if (raw === "") continue; // untouched day — leave whatever is stored
    const pence = penceFromInput(raw);
    if (pence === null) {
      fail("/admin/profit", `"${raw}" isn't a number — check the ${day} box.`);
    }
    await setMetaSpend(day, Math.max(0, pence));
    savedDays += 1;
  }
  revalidatePath("/admin/profit");
  redirect(`/admin/profit?saved=${savedDays}`);
}

export async function offerQuoteDiscountAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const id = Number(field(data, "id", 12));
  const pct = Number(field(data, "pct", 3));
  const result = await offerDiscountToQuote(id, pct);
  revalidatePath("/admin/quotes");
  if (!result.ok) {
    fail("/admin/quotes", result.reason ?? "Couldn't send that offer.");
  }
  redirect(`/admin/quotes?offered=${pct}`);
}

export async function rebroadcastJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const offered = await rebroadcastJob(Number(field(data, "id", 12)));
  revalidatePath("/admin/jobs");
  redirect(`/admin/jobs?offered=${offered}`);
}

/**
 * Hand a job from one cleaner to another without the system saying a word to
 * either the outgoing cleaner or the customer.
 */
export async function transferJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const back = `/admin/jobs/${ref}`;
  const cleanerId = Number(field(data, "cleanerId", 12));

  if (!cleanerId) {
    redirect(`${back}?error=${encodeURIComponent("Pick the cleaner taking it over.")}`);
  }

  const job = await getJobByRef(ref.toUpperCase());
  if (!job) {
    redirect(`${back}?error=${encodeURIComponent("That job no longer exists.")}`);
  }

  const result = await transferJob(job!.id, cleanerId);
  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't transfer that job.")}`);
  }

  revalidatePath(back);
  redirect(
    `${back}?transferred=${encodeURIComponent(
      `Moved${result.from ? ` from ${result.from}` : ""}. Only the new cleaner was told — the customer and the previous cleaner are yours to message.`
    )}`
  );
}

/**
 * Set the districts where a company gets automatic first refusal on every
 * new booking, and how long their head start lasts.
 */
export async function setPreferredAreasAction(data: FormData) {
  await requireAdmin("/admin/cleaners");
  const cleanerId = Number(field(data, "id", 12));
  const hours = Number(field(data, "hours", 3)) || 2;

  // Ticking "everything they cover" reads the patch straight from their
  // registered coverage, so nothing has to be retyped (or kept in step when
  // their coverage changes later — save again and it re-copies).
  let codes: string[];
  if (data.get("useCoverage") === "on") {
    codes = await getCleanerAreas(cleanerId);
    if (codes.length === 0) {
      fail("/admin/cleaners", "They have no coverage set yet — add their postcode areas first.");
    }
  } else {
    const raw = field(data, "preferredAreas", 4000);
    const parsed = parseOutwardList(raw);
    if (parsed.invalid.length > 0) {
      fail("/admin/cleaners", invalidCoverageMessage(parsed.invalid));
    }
    codes = parsed.codes;
  }

  const result = await setPreferredAreas(cleanerId, codes, hours);
  revalidatePath("/admin/cleaners");
  if (!result.ok) {
    fail("/admin/cleaners", result.reason ?? "Couldn't save that.");
  }
  redirect("/admin/cleaners?saved=1");
}

export async function setBackupAreasAction(data: FormData) {
  await requireAdmin("/admin/cleaners");
  const cleanerId = Number(field(data, "id", 12));

  const raw = field(data, "backupAreas", 4000);
  const parsed = parseOutwardList(raw);
  if (parsed.invalid.length > 0) {
    fail("/admin/cleaners", invalidCoverageMessage(parsed.invalid));
  }

  const result = await setBackupAreas(cleanerId, parsed.codes);
  revalidatePath("/admin/cleaners");
  if (!result.ok) {
    fail("/admin/cleaners", result.reason ?? "Couldn't save that.");
  }
  redirect("/admin/cleaners?saved=1");
}

/** One click from the leaderboard: give them everything they cover. */
export async function promoteToAreaCleanerAction(data: FormData) {
  await requireAdmin("/admin/service-levels");
  const cleanerId = Number(field(data, "id", 12));
  const result = await promoteToAreaCleaner(cleanerId);
  revalidatePath("/admin/service-levels");
  revalidatePath("/admin/cleaners");
  if (!result.ok) {
    fail("/admin/service-levels", result.reason ?? "Couldn't promote them.");
  }
  const note =
    `${result.assigned.length} district${result.assigned.length === 1 ? "" : "s"}` +
    (result.skipped.length > 0
      ? ` — ${result.skipped.length} skipped (already someone's patch)`
      : "");
  redirect(`/admin/service-levels?promoted=${encodeURIComponent(note)}`);
}

/** Send and record a written service-level notice to an area cleaner. */
export async function sendSlaWarningAction(data: FormData) {
  await requireAdmin("/admin/service-levels");
  const cleanerId = Number(field(data, "id", 12));
  const month = field(data, "month", 7);
  const body = field(data, "body", 2000);
  if (!body.trim()) {
    fail("/admin/service-levels", "Write what was missed — the notice has to say.");
  }
  const result = await recordSlaWarning(cleanerId, month, body.trim());
  revalidatePath("/admin/service-levels");
  if (!result.ok) {
    fail("/admin/service-levels", result.reason ?? "Couldn't send that.");
  }
  redirect("/admin/service-levels?sent=1");
}

/**
 * Put an un-booked quote up for sale as an exclusive lead. Covering cleaners
 * are texted a redacted description; first to buy gets the contact.
 */
export async function listLeadAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const id = Number(field(data, "id", 12));
  const pence = penceFromInput(field(data, "price", 12)) ?? 0;
  const result = await listQuoteAsLead(id, pence);
  revalidatePath("/admin/quotes");
  if (!result.ok) {
    redirect(`/admin/quotes?error=${encodeURIComponent(result.reason ?? "Couldn't list that.")}`);
  }
  redirect(
    `/admin/quotes?quoted=${encodeURIComponent(
      `Lead listed — ${result.alerted} covering cleaner${result.alerted === 1 ? "" : "s"} texted. First to buy gets it.`
    )}`
  );
}

/** One lever for the whole price list: items, bundles and minimum charge. */
export async function raisePricesAction(data: FormData) {
  await requireAdmin("/admin/prices");
  const pct = Number(field(data, "pct", 6));
  if (!Number.isFinite(pct) || pct === 0 || pct < -50 || pct > 100) {
    redirect(`/admin/prices?error=${encodeURIComponent("Pick a percentage between -50 and 100.")}`);
  }
  const result = await raiseAllPrices(pct);
  revalidatePath("/admin/prices");
  revalidatePath("/book");
  redirect(
    `/admin/prices?saved=${encodeURIComponent(
      `Every price ${pct > 0 ? "raised" : "lowered"} by ${Math.abs(pct)}% — ${result.items} items and ${result.bundles} bundle deal${result.bundles === 1 ? "" : "s"}. Minimum charge untouched (${gbp(result.minimumPence)}).`
    )}`
  );
}

/** Text whoever asked for a quote — a plain message, no offer machinery. */
export async function textQuoteCustomerAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const id = Number(field(data, "id", 12));
  const body = field(data, "body", 600);
  if (!body) {
    redirect(`/admin/quotes?error=${encodeURIComponent("Write a message first.")}`);
  }
  const result = await textQuoteCustomer(id, body);
  revalidatePath("/admin/quotes");
  if (!result.ok) {
    redirect(`/admin/quotes?error=${encodeURIComponent(result.reason ?? "Couldn't send that.")}`);
  }
  redirect(
    `/admin/quotes?quoted=${encodeURIComponent(
      `Text sent${result.name ? ` to ${result.name}` : ""} — replies land in Messages.`
    )}`
  );
}

/** Take an unsold lead off the market — nobody is texted about it. */
export async function cancelLeadAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const result = await cancelLeadListing(Number(field(data, "id", 12)));
  revalidatePath("/admin/quotes");
  if (!result.ok) {
    redirect(`/admin/quotes?error=${encodeURIComponent(result.reason ?? "Couldn't cancel that.")}`);
  }
  redirect(`/admin/quotes?quoted=${encodeURIComponent("Lead sale cancelled — it's yours to chase again. Nobody was told.")}`);
}

/** The guarantee button: dud lead, fee wiped, buyer told. */
export async function creditLeadAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const result = await creditLead(Number(field(data, "id", 12)));
  revalidatePath("/admin/quotes");
  if (!result.ok) {
    redirect(`/admin/quotes?error=${encodeURIComponent(result.reason ?? "Couldn't credit that.")}`);
  }
  redirect(`/admin/quotes?quoted=${encodeURIComponent("Lead credited — the cleaner has been told there's nothing to pay.")}`);
}

/** The office disagrees with a credit request: fee stands, buyer told. */
export async function rejectLeadCreditAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const result = await rejectLeadCredit(Number(field(data, "id", 12)));
  revalidatePath("/admin/quotes");
  if (!result.ok) {
    redirect(`/admin/quotes?error=${encodeURIComponent(result.reason ?? "Couldn't do that.")}`);
  }
  redirect(`/admin/quotes?quoted=${encodeURIComponent("Request rejected — the cleaner has been told the fee stands.")}`);
}

/** After the fees have been added to an invoice by hand, clear the tally. */
export async function settleLeadFeesAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const settled = await settleLeadFees(Number(field(data, "cleanerId", 12)));
  revalidatePath("/admin/quotes");
  redirect(
    `/admin/quotes?quoted=${encodeURIComponent(
      `Marked ${settled} lead fee${settled === 1 ? "" : "s"} as invoiced.`
    )}`
  );
}

/** Text the customer a reminder of their booking, right now. */
export async function remindCustomerAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const back = /^[A-Z0-9-]+$/.test(ref) ? `/admin/jobs/${ref}` : "/admin/jobs";
  const result = await sendManualReminder(Number(field(data, "id", 12)));
  revalidatePath(back);
  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't send that.")}`);
  }
  redirect(`${back}?reminded=1`);
}

/** Hold a job for one company until a deadline — first refusal, enforced. */
export async function holdJobAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const back = `/admin/jobs/${ref}`;
  const cleanerId = Number(field(data, "cleanerId", 12));
  const hours = Number(field(data, "hours", 3)) || 4;

  if (!cleanerId) {
    redirect(`${back}?error=${encodeURIComponent("Pick a cleaner to hold it for.")}`);
  }
  const job = await getJobByRef(ref.toUpperCase());
  if (!job) {
    redirect(`${back}?error=${encodeURIComponent("That job no longer exists.")}`);
  }

  const result = await holdJobForCleaner(job!.id, cleanerId, hours);
  revalidatePath(back);
  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't hold that job.")}`);
  }
  redirect(
    `${back}?offered=${encodeURIComponent(
      `Held — they've been texted that it's theirs alone until ${result.until}. After that it opens to everyone, and tomorrow's run re-broadcasts it if still untaken.`
    )}`
  );
}

/** Take a hold off early so everyone can accept again. Tells nobody. */
export async function releaseHoldAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const back = `/admin/jobs/${ref}`;
  const job = await getJobByRef(ref.toUpperCase());
  if (!job) {
    redirect(`${back}?error=${encodeURIComponent("That job no longer exists.")}`);
  }
  await releaseHold(job!.id);
  revalidatePath(back);
  redirect(
    `${back}?offered=${encodeURIComponent(
      "Hold released — anyone can accept it again. Re-broadcast if you want the others texted now."
    )}`
  );
}

/** Offer a job to cleaners picked from the closest list on the job page. */
export async function offerJobToCleanersAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const back = `/admin/jobs/${ref}`;

  const ids = data
    .getAll("cleanerIds")
    .map((value) => Number(String(value)))
    .filter((id) => Number.isFinite(id) && id > 0);

  if (ids.length === 0) {
    redirect(`${back}?error=${encodeURIComponent("Tick at least one cleaner to offer it to.")}`);
  }

  const job = await getJobByRef(ref.toUpperCase());
  if (!job) {
    redirect(`${back}?error=${encodeURIComponent("That job no longer exists.")}`);
  }

  const result = await offerJobToCleaners(job!.id, ids);
  const summary =
    `Offered to ${result.sent} cleaner${result.sent === 1 ? "" : "s"} — first to accept keeps it` +
    (result.skipped.length > 0 ? `. Skipped ${result.skipped.join(", ")}` : "");

  revalidatePath(back);
  redirect(`${back}?offered=${encodeURIComponent(summary)}`);
}

/**
 * Price a job over the phone and text the customer the link.
 *
 * Item quantities arrive as qty_<code> fields, so the form can be generated
 * straight from the live price list and a new service needs no change here.
 */
export async function createOfficeQuoteAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const to = (param: string) => `/admin/quotes?${param}`;

  const basket: Record<string, number> = {};
  for (const [key, value] of data.entries()) {
    if (!key.startsWith("qty_")) continue;
    const qty = Math.floor(Number(String(value)));
    if (Number.isFinite(qty) && qty > 0) basket[key.slice(4)] = qty;
  }

  const agreed = penceFromInput(field(data, "agreedPrice", 12));

  const result = await createOfficeQuote({
    customerName: field(data, "customerName", 80),
    customerPhone: field(data, "customerPhone", 30),
    customerEmail: field(data, "customerEmail", 120),
    postcode: field(data, "postcode", 12),
    basket,
    protection: data.get("protection") === "on",
    overridePence: agreed ?? 0,
  });

  if ("error" in result) {
    redirect(to(`error=${encodeURIComponent(result.error)}`));
  }

  const sent = await sendQuoteLink(result.token);
  const link = `${siteUrl()}/quote/${result.token}`;
  const summary = sent.ok
    ? `Quote texted — ${link}`
    : `Quote saved but not texted (${sent.reason ?? "no mobile"}) — send it yourself: ${link}`;

  revalidatePath("/admin/quotes");
  redirect(to(`quoted=${encodeURIComponent(summary)}`));
}

/** Re-price a quote the office has amended, keeping the link it already sent. */
export async function updateQuoteAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const token = field(data, "token", 40);
  const back = `/admin/quotes/${token}`;

  const basket: Record<string, number> = {};
  for (const [key, value] of data.entries()) {
    if (!key.startsWith("qty_")) continue;
    const qty = Math.floor(Number(String(value)));
    if (Number.isFinite(qty) && qty > 0) basket[key.slice(4)] = qty;
  }

  const agreedUpdate = penceFromInput(field(data, "agreedPrice", 12));

  const result = await updateOfficeQuote(token, {
    customerName: field(data, "customerName", 80),
    customerPhone: field(data, "customerPhone", 30),
    customerEmail: field(data, "customerEmail", 120),
    postcode: field(data, "postcode", 12),
    basket,
    protection: data.get("protection") === "on",
    overridePence: agreedUpdate ?? 0,
  });

  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't save that.")}`);
  }
  revalidatePath(back);
  redirect(`${back}?saved=1`);
}

/** Text the quote link again — after amending it, or when they lost the first. */
export async function resendQuoteAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const token = field(data, "token", 40);
  const back = `/admin/quotes/${token}`;
  const sent = await sendQuoteLink(token);
  if (!sent.ok) {
    redirect(`${back}?error=${encodeURIComponent(sent.reason ?? "Couldn't send it.")}`);
  }
  redirect(`${back}?sent=1`);
}

/** Book the quote on the customer's behalf, from the phone. */
export async function bookQuoteAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const token = field(data, "token", 40);
  const back = `/admin/quotes/${token}`;

  if (data.get("agreed") !== "on") {
    redirect(`${back}?error=${encodeURIComponent("Confirm the customer agreed to the terms on the call.")}`);
  }

  const result = await bookQuote(token, {
    addressLine: field(data, "addressLine", 160),
    town: field(data, "town", 80),
    postcode: field(data, "postcode", 12),
    slotDate: field(data, "slotDate", 10),
    slotWindow: field(data, "slotWindow", 2) === "pm" ? "pm" : "am",
    parking: field(data, "parking", 120),
    notes: field(data, "notes", 400),
  });

  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't book it.")}`);
  }
  redirect(`/admin/jobs/${result.ref}?booked=1`);
}

/** Take a cleaner off the rota for a while, or put them back on it. */
export async function setCleanerPausedAction(data: FormData) {
  await requireAdmin("/admin/cleaners");
  const id = Number(field(data, "id", 12));
  const paused = field(data, "paused", 5) === "1";
  await setCleanerPaused(id, paused);
  revalidatePath("/admin/cleaners");
  // There is no per-cleaner page: this used to redirect to one, so pausing
  // worked but landed on a 404 and read as a dead button.
  redirect(`/admin/cleaners?paused=${paused ? "1" : "0"}#cleaner-${id}`);
}

/**
 * Ask every approved cleaner whether they know anyone covering a provisional
 * job's area. Sent from the job itself so the real date and price go with it.
 */
export async function requestReferralsAction(data: FormData) {
  await requireAdmin("/admin/jobs");
  const ref = field(data, "ref", 20);
  const back = `/admin/jobs/${ref}`;

  const job = await getJobByRef(ref.toUpperCase());
  if (!job) {
    redirect(`${back}?error=${encodeURIComponent("That job no longer exists.")}`);
  }

  const result = await requestReferrals(job!.id);
  const summary =
    `Asked ${result.sent} of ${result.total} cleaners about ${job!.outward}` +
    (result.unreachable.length > 0
      ? ` — couldn't reach ${result.unreachable.join(", ")}`
      : "");

  revalidatePath(back);
  redirect(`${back}?referrals=${encodeURIComponent(summary)}`);
}

// -------------------------------------------------------------- invoicing --

/**
 * Raise an invoice by hand from /admin/invoices.
 *
 * Pounds in the form, pence in the database: the conversion happens here and
 * nowhere else, because a figure typed as pounds reaching storage untouched
 * would bill a cleaner a hundredth of what was meant.
 */
export async function createManualInvoiceAction(data: FormData) {
  await requireAdmin("/admin/invoices");
  const cleanerId = Number(field(data, "cleanerId", 12));
  const pounds = Number(field(data, "amount", 12));
  const reason = field(data, "reason", 200);

  if (!Number.isFinite(cleanerId) || cleanerId <= 0) {
    fail("/admin/invoices", "Pick a cleaner.");
  }
  if (!Number.isFinite(pounds) || pounds <= 0) {
    fail("/admin/invoices", "Enter an amount in pounds, like 1 or 19.80.");
  }

  const result = await createManualInvoice({
    cleanerId,
    amountPence: Math.round(pounds * 100),
    reason,
  });
  revalidatePath("/admin/invoices");
  if (!result.ok) {
    fail("/admin/invoices", result.reason ?? "Couldn't raise that invoice.");
  }
  redirect(`/admin/invoices?created=1&ref=${encodeURIComponent(result.ref ?? "")}`);
}

export async function generateInvoicesAction(data: FormData) {
  await requireAdmin("/admin/invoices");

  const periodStart = field(data, "periodStart", 10);
  const periodEnd = field(data, "periodEnd", 10);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(periodStart) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(periodEnd)
  ) {
    fail("/admin/invoices", "Pick a valid start and end date for the period.");
  }

  const created = await generateCommissionInvoices(periodStart, periodEnd);
  revalidatePath("/admin/invoices");
  redirect(`/admin/invoices?created=${created.length}`);
}

export async function setInvoiceStatusAction(data: FormData) {
  await requireAdmin("/admin/invoices");
  const status = field(data, "status", 10) === "paid" ? "paid" : "issued";
  await setInvoiceStatus(Number(field(data, "id", 12)), status);
  revalidatePath("/admin/invoices");
  redirect("/admin/invoices?saved=1");
}


// ------------------------------------------------- editing cleaners -------

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

/**
 * Change a cleaner's details on their behalf — the "I've got a new mobile"
 * phone call. The mobile matters most: it's where job texts go, so a stale
 * number silently costs them work.
 */
export async function updateCleanerAction(data: FormData) {
  await requireAdmin("/admin/cleaners");
  const id = Number(field(data, "id", 12));

  const name = field(data, "name", 80);
  const email = field(data, "email", 120);
  const phone = field(data, "phone", 30);

  if (name.length < 2) fail("/admin/cleaners", "The cleaner needs a name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    fail("/admin/cleaners", "That email address doesn't look right.");
  }
  if (phone.replace(/\D/g, "").length < 10) {
    fail("/admin/cleaners", "That phone number doesn't look right.");
  }

  const expiry = field(data, "insuranceExpiry", 10);
  const result = await updateCleanerProfile(id, {
    name,
    businessName: field(data, "businessName", 120),
    email,
    phone,
    vatRegistered: data.get("vatRegistered") === "on",
    vatNumber: field(data, "vatNumber", 20),
    insuranceProvider: field(data, "insuranceProvider", 120),
    insuranceExpiry: /^\d{4}-\d{2}-\d{2}$/.test(expiry) ? expiry : null,
    yearsExperience: Math.max(0, Math.min(60, Number(field(data, "yearsExperience", 3)) || 0)),
    equipment: field(data, "equipment", 500),
  });
  if (!result.ok) fail("/admin/cleaners", result.reason ?? "Couldn't save that.");

  revalidatePath("/admin/cleaners");
  redirect("/admin/cleaners?saved=1");
}

/** Change where and when a cleaner works, on their behalf. */
export async function updateCleanerCoverageAction(data: FormData) {
  await requireAdmin("/admin/cleaners");
  const id = Number(field(data, "id", 12));

  const { codes, invalid } = parseOutwardList(field(data, "coverage", 4000));
  if (codes.length === 0) {
    fail("/admin/cleaners", "List at least one postcode area.");
  }
  if (invalid.length) {
    fail(
      "/admin/cleaners",
      invalidCoverageMessage(invalid)
    );
  }

  const availability = WEEKDAYS.map((weekday) => ({
    weekday,
    am: data.get(`day-${weekday}-am`) === "on",
    pm: data.get(`day-${weekday}-pm`) === "on",
  }));
  if (!availability.some((a) => a.am || a.pm)) {
    fail("/admin/cleaners", "Tick at least one half-day.");
  }

  await setCleanerAreas(id, codes);
  await setAvailability(id, availability);
  await activateProvisionalJobs(id);
  revalidatePath("/admin/cleaners");
  redirect("/admin/cleaners?saved=1");
}

/**
 * Issue a one-time password reset link. With no mail provider configured the
 * link is shown in the admin page to copy and text over; it's also written to
 * the notification log so it's delivered if email is switched on later.
 */
export async function issueResetLinkAction(data: FormData) {
  await requireAdmin("/admin/cleaners");
  const id = Number(field(data, "id", 12));

  const hash = await getCleanerPasswordHash(id);
  const cleaner = await getCleaner(id);
  if (!hash || !cleaner) fail("/admin/cleaners", "Cleaner not found.");

  const token = makeResetToken(id, hash);
  const base = (
    process.env.MARKETPLACE_BASE_URL ??
    "https://www.freshforlesscarpetcleaning.co.uk"
  ).replace(/\/$/, "");
  const link = `${base}/pro/reset/${token}`;

  await notify({
    recipient: cleaner.email,
    subject: "Reset your Fresh For Less password",
    body:
      `${cleaner.name}, use this link within 48 hours to set a new password:\n\n` +
      `${link}\n\n` +
      `If you didn't ask for this, ignore it — your current password still works.`,
  });

  revalidatePath("/admin/cleaners");
  redirect(`/admin/cleaners?reset=${encodeURIComponent(link)}`);
}

/**
 * Add a cleaner from the office — usually straight after a phone call, so
 * they land already approved with their coverage set. They choose their own
 * password through a set-up link, which is texted to them and shown in the
 * banner in case the text doesn't land. Availability starts as every
 * half-day; they trim it themselves, or the office can on their card.
 */
export async function createCleanerAction(data: FormData) {
  await requireAdmin("/admin/cleaners");

  const name = field(data, "name", 80);
  const businessName = field(data, "businessName", 120);
  const email = field(data, "email", 120).toLowerCase();
  const phone = field(data, "phone", 30);
  const coverageRaw = field(data, "coverage", 4000);

  if (name.length < 2) fail("/admin/cleaners", "Enter the cleaner's name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    fail("/admin/cleaners", "Enter a valid email address.");
  }
  if (phone.replace(/\D/g, "").length < 10) {
    fail("/admin/cleaners", "Enter a valid phone number.");
  }

  const { codes, invalid } = parseOutwardList(coverageRaw);
  if (invalid.length) fail("/admin/cleaners", invalidCoverageMessage(invalid));
  if (codes.length === 0) {
    fail("/admin/cleaners", "List at least one postcode area they cover, e.g. CH41 CH42.");
  }

  if (await findCleanerByEmail(email)) {
    fail("/admin/cleaners", "A cleaner already exists with that email.");
  }

  // A password only the set-up link can replace — nobody knows this one.
  const cleanerId = await createCleaner({
    name,
    businessName,
    email,
    phone,
    passwordHash: hashPassword(crypto.randomUUID() + crypto.randomUUID()),
    insuranceProvider: field(data, "insuranceProvider", 120),
    insuranceExpiry: null,
    yearsExperience: 0,
    equipment: "",
  });
  await setCleanerAreas(cleanerId, codes);
  await setAvailability(
    cleanerId,
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, am: true, pm: true }))
  );
  await setCleanerStatus(cleanerId, "approved", "Added by the office.");

  const hash = await getCleanerPasswordHash(cleanerId);
  const token = makeResetToken(cleanerId, hash!);
  const base = (
    process.env.MARKETPLACE_BASE_URL ??
    "https://www.freshforlesscarpetcleaning.co.uk"
  ).replace(/\/$/, "");
  const link = `${base}/pro/reset/${token}`;

  const cleaner = await getCleaner(cleanerId);
  if (cleaner) {
    await notifyCleaner(cleaner, {
      subject: "You're on Fresh For Less — set your password",
      body:
        `${name}, you've been added to Fresh For Less covering ` +
        `${codes.length} postcode area${codes.length === 1 ? "" : "s"}.\n\n` +
        `Set your password with this link (valid 48 hours):\n${link}\n\n` +
        `Then your jobs live at ${siteUrl()}/pro/dashboard — job offers ` +
        `arrive by text, first to accept wins.`,
      smsBody:
        `Fresh For Less: you're set up. Choose your password here (48h): ${link}`,
    });
  }

  revalidatePath("/admin/cleaners");
  redirect(
    `/admin/cleaners?saved=1&reset=${encodeURIComponent(link)}&q=${encodeURIComponent(email)}`
  );
}


// ------------------------------------------------- booking by phone -------

/**
 * Take a booking over the phone.
 *
 * Runs through exactly the same path as a customer booking — same pricing, same
 * broadcast, same messages — so a phone job is indistinguishable to cleaners
 * from one booked online. Anything else would mean two sets of behaviour to
 * keep in step.
 */
export async function createPhoneBookingAction(data: FormData) {
  await requireAdmin("/admin/jobs/new");

  const customerName = field(data, "customerName", 80);
  const customerPhone = field(data, "customerPhone", 30);
  const postcode = field(data, "postcode", 12);
  const slotDate = field(data, "slotDate", 10);

  const fail2 = (message: string): never =>
    redirect(`/admin/jobs/new?error=${encodeURIComponent(message)}`);

  if (customerName.length < 2) fail2("Enter the customer's name.");
  if (customerPhone.replace(/\D/g, "").length < 10) {
    fail2("Enter a valid phone number.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(slotDate)) fail2("Pick a date.");

  const basket: Record<string, number> = {};
  for (const [key, value] of data.entries()) {
    if (!key.startsWith("qty-")) continue;
    const quantity = Math.floor(Number(value));
    if (Number.isFinite(quantity) && quantity > 0) {
      basket[key.slice(4)] = quantity;
    }
  }
  if (Object.keys(basket).length === 0) fail2("Add at least one item.");

  // Read before the booking is made: the agreed price has to be in place
  // before anyone is told a figure, not patched on afterwards.
  const agreedRaw = field(data, "agreedPrice", 12);
  const agreed = agreedRaw ? penceFromInput(agreedRaw) : null;
  if (agreedRaw && agreed === null) {
    fail2("That agreed price doesn't look right — enter it like 99 or 99.50.");
  }
  if (agreed !== null && agreed <= 0) fail2("The agreed price must be above zero.");

  let result;
  try {
    result = await createBooking({
      basket,
      // Picked a cleaner on the call? Don't text everyone covering the
      // postcode about a job that's already theirs.
      skipBroadcast: Number(field(data, "cleanerId", 12)) > 0,
      customerName,
      customerEmail: field(data, "customerEmail", 120),
      customerPhone,
      addressLine: field(data, "addressLine", 160),
      town: field(data, "town", 80),
      postcode,
      slotDate,
      slotWindow: field(data, "slotWindow", 2) === "pm" ? "pm" : "am",
      notes: field(data, "notes", 600),
      parking: field(data, "parking", 200),
      protection: data.get("protection") === "on",
      agreedPence: agreed,
    });
  } catch (error) {
    fail2(String((error as Error)?.message ?? "Couldn't create that booking."));
  }

  // Came from an enquiry? Close the loop so it stops showing as open.
  const leadId = Number(field(data, "leadId", 12));
  if (leadId) {
    await setLeadStatus(leadId, "booked", `Booked as ${result!.job.ref}`);
    revalidatePath("/admin/leads");
  }

  // Booked over the phone with a cleaner already agreed — put it straight in
  // their diary instead of broadcasting it and hoping they win the race.
  const cleanerId = Number(field(data, "cleanerId", 12));
  let assignment: { ok: boolean; reason?: string } | null = null;
  if (cleanerId) {
    assignment = await assignJob(
      result!.job.id,
      cleanerId,
      data.get("waiveCommission") === "on"
    );
  }

  revalidatePath("/admin/jobs");
  if (assignment && !assignment.ok) {
    redirect(
      `/admin/jobs/${result!.job.ref}?error=${encodeURIComponent(
        `Booking created, but it couldn't be assigned: ${assignment.reason ?? "unknown reason"}. ` +
        `Nobody has been offered it — use Re-broadcast below, or assign someone else.`
      )}`
    );
  }
  redirect(`/admin/jobs/${result!.job.ref}${assignment ? "?assigned=1" : ""}`);
}

// ------------------------------------------------------- quote requests --

/**
 * A price the office took over the phone, filed under the cleaner who gave
 * it. This is how an area with no registered cleaner still ends up with a
 * real quote on the customer's comparison page.
 */
export async function addOfficeQuoteAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const requestId = Number(field(data, "requestId", 12));
  const cleanerId = Number(field(data, "cleanerId", 12));
  const pounds = Number(field(data, "price", 10).replace(/[^0-9.]/g, ""));
  const message = field(data, "message", 300);
  const addArea = field(data, "addArea", 5) === "on";
  const tellCustomer = field(data, "quiet", 5) !== "on";

  if (!cleanerId) fail("/admin/quotes", "Pick the cleaner who gave you the price.");
  if (!Number.isFinite(pounds) || pounds <= 0) {
    fail("/admin/quotes", "Put the price they quoted in.");
  }

  const result = await officeQuoteResponse({
    requestId,
    cleanerId,
    pricePence: Math.round(pounds * 100),
    message,
    addArea,
    tellCustomer,
  });
  revalidatePath("/admin/quotes");
  if (!result.ok) fail("/admin/quotes", result.reason ?? "Couldn't add that quote.");
  redirect(
    `/admin/quotes?added=${encodeURIComponent(
      tellCustomer
        ? `Quote added and texted to the customer.`
        : `Quote added. The customer wasn't told — send them the link yourself.`
    )}#request-${requestId}`
  );
}

export async function resendQuoteLinkAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const requestId = Number(field(data, "requestId", 12));
  const result = await resendQuoteRequestLink(requestId);
  revalidatePath("/admin/quotes");
  if (!result.ok) fail("/admin/quotes", result.reason ?? "Couldn't send that link.");
  redirect(`/admin/quotes?added=${encodeURIComponent("Comparison link sent again.")}#request-${requestId}`);
}

export async function closeQuoteRequestAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const requestId = Number(field(data, "requestId", 12));
  const result = await closeQuoteRequest(requestId);
  revalidatePath("/admin/quotes");
  if (!result.ok) fail("/admin/quotes", result.reason ?? "Couldn't close that request.");
  redirect(`/admin/quotes?added=${encodeURIComponent("Request closed.")}`);
}

/** Nudge a customer who chose a cleaner but never picked a date. */
export async function chaseQuoteBookingAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const requestId = Number(field(data, "requestId", 12));
  const result = await chaseQuoteBooking(requestId);
  revalidatePath("/admin/quotes");
  if (!result.ok) fail("/admin/quotes", result.reason ?? "Couldn't send that nudge.");
  // No #anchor: jumping to the row scrolls the confirmation off the top of
  // the page, which reads as the button having done nothing.
  redirect(
    `/admin/quotes?added=${encodeURIComponent(
      "Sent — they've been texted the link to pick a date. The notification log on the overview shows whether it went out."
    )}`
  );
}

/** Send the winning cleaner the customer's details and the booking link. */
export async function remindCleanerToBookAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const requestId = Number(field(data, "requestId", 12));
  const result = await remindCleanerToBook(requestId);
  revalidatePath("/admin/quotes");
  if (!result.ok) {
    fail("/admin/quotes", result.reason ?? "Couldn't send that to the cleaner.");
  }
  redirect(
    `/admin/quotes?added=${encodeURIComponent(
      "Sent the cleaner the customer's details and the link to put the date in."
    )}`
  );
}

/**
 * Take a job off its cleaner and offer it straight back out, saying nothing
 * to anybody. The customer keeps their slot, their price and their peace of
 * mind; the cleaner who lost it is told by Simon, not by a text.
 */
export async function quietReassignJobAction(data: FormData) {
  const ref = field(data, "ref", 20);
  await requireAdmin(`/admin/jobs/${ref}`);
  const back = `/admin/jobs/${ref}`;

  const job = await getJobByRef(ref.toUpperCase());
  if (!job) {
    redirect(`${back}?error=${encodeURIComponent("That job no longer exists.")}`);
  }

  const result = await releaseJob({
    jobId: job!.id,
    by: "admin",
    reason: field(data, "reason", 300) || "Moved by the office",
    quiet: true,
    offerOut: true,
  });
  revalidatePath(back);
  if (!result.ok) {
    redirect(`${back}?error=${encodeURIComponent(result.reason ?? "Couldn't re-offer that job.")}`);
  }
  redirect(
    `${back}?transferred=${encodeURIComponent(
      `Taken off quietly and offered to ${result.offered} cleaner${
        result.offered === 1 ? "" : "s"
      }. Nobody was told it changed hands — the customer's slot and price stand, and the next cleaner to accept gets it as a normal job.`
    )}`
  );
}

/**
 * The chosen cleaner has pulled out before any date was agreed. Their price
 * comes down, the request goes back out, and the customer is told only that
 * their cleaner is no longer available.
 */
export async function withdrawAcceptedQuoteAction(data: FormData) {
  await requireAdmin("/admin/quotes");
  const requestId = Number(field(data, "requestId", 12));
  const quiet = field(data, "quiet", 5) === "on";

  const result = await withdrawAcceptedQuote(requestId, {
    tellCustomer: !quiet,
    rebroadcast: true,
  });
  revalidatePath("/admin/quotes");
  if (!result.ok) fail("/admin/quotes", result.reason ?? "Couldn't reopen that request.");
  redirect(
    `/admin/quotes?added=${encodeURIComponent(
      `${result.cleaner}'s quote is down and the request is open again — ${
        result.left ?? 0
      } other quote${result.left === 1 ? "" : "s"} still standing, and cleaners in the area have been asked to price it.${
        quiet ? " The customer wasn't told." : " The customer has been told their cleaner is no longer available."
      }`
    )}`
  );
}

/**
 * Put right the erroneous 23 Nov overdue-pause texts: lift every automatic
 * pause and send each cleaner who received the notice a "sent in error,
 * please disregard" text and email. Idempotent — already-corrected cleaners
 * are skipped, so a double click can't double-text anyone.
 */
export async function sendPauseCorrectionAction() {
  await requireAdmin("/admin");
  const result = await sendPauseCorrection();
  revalidatePath("/admin");
  redirect(
    `/admin?corrected=${encodeURIComponent(
      `Correction sent to ${result.sent} cleaner${result.sent === 1 ? "" : "s"}` +
        (result.unpaused > 0
          ? ` and ${result.unpaused} automatic pause${result.unpaused === 1 ? "" : "s"} lifted`
          : "") +
        `.`
    )}`
  );
}

/**
 * The manual replacement for the removed nightly auto-pause: pauses every
 * cleaner with commission 7+ days unpaid AND texts each one. Only ever runs
 * from the clearly-labelled button on /admin/invoices.
 */
export async function pauseOverdueCleanersAction() {
  await requireAdmin("/admin/invoices");
  const paused = await pauseOverdueCleaners();
  revalidatePath("/admin/invoices");
  redirect(
    `/admin/invoices?pausednote=${encodeURIComponent(
      paused.length === 0
        ? "Nobody is more than 7 days overdue — no one was paused or texted."
        : `Paused and texted ${paused.length} cleaner${paused.length === 1 ? "" : "s"}: ${paused
            .map((p) => p.name)
            .join(", ")}.`
    )}`
  );
}
