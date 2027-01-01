import Link from "next/link";
import type { Metadata } from "next";
import SiteHeader from "@/components/marketplace/SiteHeader";
import Footer from "@/components/Footer";
import BookingFlow from "@/components/marketplace/BookingFlow";
import BookingLanding from "@/components/marketplace/BookingLanding";
import QuoteRequestFlow from "@/components/marketplace/QuoteRequestFlow";
import { gbp } from "@/lib/marketplace/money";
import {
  getBundles,
  getPriceItems,
  getSettings,
  MAX_QUOTE_RESPONSES,
} from "@/lib/marketplace/repo";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const settings = await getSettings();
  if (settings.quote_mode) {
    return {
      title: "New Year Carpet Cleaning — 3 Local Quotes in Hours",
      description:
        "Start the year with carpets that look new. Tell us what needs cleaning and up to 3 vetted local cleaners send their best price — compare, pick one, pay nothing upfront.",
      alternates: { canonical: "/new-year" },
    };
  }
  return {
    title: "New Year Carpet Cleaning — 3 Carpets for £99",
    description:
      "Start the year with carpets that look new. 3 carpets cleaned for £99 — instant fixed price, nothing to pay upfront, vetted local cleaners across the UK.",
    alternates: { canonical: "/new-year" },
  };
}

const POINTS = (quoteMode: boolean) => [
  [
    "A clean start to the year",
    "Carpets, sofas and stairs brought back after a winter of boots, guests and everything else the house has been through.",
  ],
  [
    "Dry in hours, not days",
    "Hot-water extraction with proper equipment — furniture back in place the same day, not a room out of action all week.",
  ],
  quoteMode
    ? [
        "Three prices, no ring-around",
        "Tell us once what needs cleaning and up to three vetted local cleaners send their best price. You pick.",
      ]
    : [
        "Instant fixed price",
        "Pick your rooms above and see the exact price in seconds. No home visit, no haggling.",
      ],
  [
    "Nothing to pay upfront",
    "A vetted local cleaner is confirmed for your slot; you pay when the work is done.",
  ],
];

const SPOTS = [
  ["Red wine and spills", "Lifted from carpets and dining chairs"],
  ["Winter mud and salt", "Hallways, stairs and landings brought back"],
  ["Muddy paw prints", "Pet traffic cleaned out of the carpet, not just off it"],
  ["Sticky fingers", "Sofas and armchairs refreshed"],
];

/** The phone escape hatch, identical to /book's — same reasoning. */
function CallNow() {
  return (
    <a
      href="tel:03300434811"
      className="fixed bottom-5 right-5 z-50 flex items-center gap-2 rounded-full bg-accent-600 px-5 py-3.5 font-bold text-white shadow-xl shadow-accent-600/30 transition hover:bg-accent-700"
    >
      <svg
        className="h-5 w-5"
        fill="none"
        viewBox="0 0 24 24"
        strokeWidth={2}
        stroke="currentColor"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M2.25 6.75c0 8.284 6.716 15 15 15h2.25a2.25 2.25 0 0 0 2.25-2.25v-1.372c0-.516-.351-.966-.852-1.091l-4.423-1.106c-.44-.11-.902.055-1.173.417l-.97 1.293c-.282.376-.769.542-1.21.38a12.035 12.035 0 0 1-7.143-7.143c-.162-.441.004-.928.38-1.21l1.293-.97c.363-.271.527-.734.417-1.173L6.963 3.102a1.125 1.125 0 0 0-1.091-.852H4.5A2.25 2.25 0 0 0 2.25 4.5v2.25Z"
        />
      </svg>
      Call now
      <span className="hidden sm:inline">· 0330 043 4811</span>
    </a>
  );
}

export default async function NewYearPage({
  searchParams,
}: {
  searchParams: Promise<{ postcode?: string; from?: string }>;
}) {
  // Same hand-over contract as /book: a postcode saves retyping, and `from`
  // names the advert. Unattributed traffic is stamped "new-year" rather than
  // left blank, so the admin can tell this page's bookings from the rest.
  const { postcode = "", from = "" } = await searchParams;
  const source = (from || "new-year").slice(0, 40);

  const [items, bundles, settings] = await Promise.all([
    getPriceItems(true),
    getBundles(true),
    getSettings(),
  ]);
  const quoteMode = settings.quote_mode;

  const hero = (
    <header className="relative overflow-hidden bg-slate-900 pb-16 pt-14">
      <div
        aria-hidden
        className="absolute inset-0 bg-[radial-gradient(circle_at_30%_20%,rgba(59,153,245,0.18),transparent_55%)]"
      />
      <div className="relative mx-auto max-w-3xl px-4 text-center">
        <p className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/10 px-4 py-1.5 text-xs font-semibold uppercase tracking-wide text-primary-300">
          {quoteMode
            ? "✦ New Year — 3 quotes from local cleaners, you pick"
            : "✦ New Year offer — 3 carpets cleaned for £99"}
        </p>
        <h1 className="mt-6 text-4xl font-black leading-tight text-white md:text-5xl">
          Start the year with carpets
          <span className="block text-primary-400">that look new</span>
        </h1>
        <p className="mx-auto mt-5 max-w-xl text-lg text-slate-300">
          The decorations are down and the carpets have had a year of life on
          them.{" "}
          {quoteMode
            ? "Tell us what needs cleaning and compare quotes from vetted local cleaners."
            : "Enter your postcode, get an instant price and pick a slot — a vetted local cleaner does the rest."}
        </p>
        <ul className="mt-8 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-sm text-slate-300">
          {[
            "4.9/5 from 2,000+ homes",
            "Insured & vetted cleaners",
            "Nothing to pay upfront",
          ].map((point) => (
            <li key={point} className="flex items-center gap-2">
              <span className="text-accent-400">✓</span>
              {point}
            </li>
          ))}
        </ul>
        <p className="mt-6 text-sm text-slate-400">
          January slots go quickly — everyone has the same idea in the first few
          weeks.
        </p>
      </div>
    </header>
  );

  /**
   * The seasonal pitch. It rides in as the flow's `landing`, so it is there
   * for somebody still deciding and gone the moment they start — nobody wants
   * to scroll past the advert to get back to choosing a slot.
   */
  const seasonal = (
    <>
      <section className="py-14 md:py-16">
        <div className="mx-auto max-w-5xl px-4">
          <div className="grid items-start gap-8 md:grid-cols-2">
            <div className="rounded-2xl border-2 border-primary-200 bg-slate-50 p-8">
              {quoteMode ? (
                <>
                  <p className="text-sm font-semibold uppercase tracking-wide text-primary-600">
                    How it works
                  </p>
                  <p className="mt-3 text-4xl font-black text-slate-900">
                    3 local quotes, one quick form
                    <span className="mt-1 block text-lg font-semibold text-slate-500">
                      tell us what needs cleaning — vetted cleaners near you
                      text their best price
                    </span>
                  </p>
                  <p className="mt-4 text-sm text-slate-600">
                    Compare your quotes, pick the one you like, and pay nothing
                    until the work is done.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-sm font-semibold uppercase tracking-wide text-primary-600">
                    The New Year offer
                  </p>
                  <p className="mt-3 text-4xl font-black text-slate-900">
                    3 carpets cleaned for £99
                    <span className="mt-1 block text-lg font-semibold text-slate-500">
                      any three rooms or staircases — normally £168
                    </span>
                  </p>
                  <p className="mt-4 text-sm text-slate-600">
                    Applied automatically the moment your basket has three —
                    nothing to type, nothing to pay upfront.
                  </p>
                </>
              )}
            </div>

            <ul className="space-y-3">
              {POINTS(quoteMode).map(([title, body]) => (
                <li
                  key={title}
                  className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
                >
                  <p className="font-bold text-slate-900">{title}</p>
                  <p className="mt-1 text-sm text-slate-600">{body}</p>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="bg-slate-50 py-14 md:py-16">
        <div className="mx-auto max-w-5xl px-4 text-center">
          <h2 className="text-2xl font-bold text-slate-900 sm:text-3xl">
            Whatever the last year left behind
          </h2>
          <p className="mx-auto mt-3 max-w-xl text-slate-500">
            Professional hot-water extraction lifts what a winter of traffic
            puts into a carpet — and what was already there.
          </p>
          <div className="mt-8 grid gap-4 sm:grid-cols-2">
            {SPOTS.map(([title, body]) => (
              <div
                key={title}
                className="rounded-2xl border border-slate-200 bg-white p-6 text-left shadow-sm"
              >
                <p className="font-bold text-primary-600">{title}</p>
                <p className="mt-1 text-sm text-slate-600">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Everything /book says about how it works and what it costs. */}
      {!quoteMode && (
        <BookingLanding
          items={items}
          bundles={bundles}
          minimumChargePence={settings.minimum_charge_pence}
        />
      )}
    </>
  );

  if (quoteMode) {
    return (
      <>
        <SiteHeader />
        <main className="min-h-screen bg-slate-50">
          {hero}
          <QuoteRequestFlow
            items={items.map(({ code, label, hint, kind, max_qty }) => ({
              code,
              label,
              hint,
              kind,
              max_qty,
            }))}
            maxQuotes={MAX_QUOTE_RESPONSES}
            initialPostcode={postcode.slice(0, 9)}
            source={source}
          />
          {seasonal}
          <div className="pb-12 text-center">
            <Link
              href="/book"
              className="text-sm font-semibold text-primary-600 underline"
            >
              See everything we clean →
            </Link>
          </div>
        </main>
        <Footer />
        <CallNow />
      </>
    );
  }

  return (
    <>
      <SiteHeader />
      <main className="min-h-screen bg-slate-50">
        <BookingFlow
          initialPostcode={postcode.slice(0, 9)}
          source={source}
          items={items}
          bundles={bundles}
          minimumChargePence={settings.minimum_charge_pence}
          minNoticeDays={settings.min_notice_days}
          commissionPct={Number(settings.commission_pct)}
          protectionPct={Number(settings.protection_pct)}
          protectionEnabled={settings.protection_enabled}
          hero={hero}
          landing={seasonal}
        />

        <p className="mx-auto max-w-3xl px-4 pb-12 pt-8 text-center text-xs text-slate-500">
          A minimum charge of {gbp(settings.minimum_charge_pence)} applies to
          every job. Your fixed price is shown in full before you book, with
          nothing to pay upfront &mdash; you pay your cleaner on the day.
        </p>
      </main>
      <Footer />
      <CallNow />
    </>
  );
}
