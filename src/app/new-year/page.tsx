import Link from "next/link";
import type { Metadata } from "next";
import SiteHeader from "@/components/marketplace/SiteHeader";
import Footer from "@/components/Footer";
import { getSettings } from "@/lib/marketplace/repo";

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
        "Pick your rooms online and see the exact price in seconds. No home visit, no haggling.",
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

export default async function NewYearPage() {
  const settings = await getSettings();
  const quoteMode = settings.quote_mode;
  return (
    <>
      <SiteHeader />
      <main className="bg-white">
        {/* Hero */}
        <section className="relative overflow-hidden bg-slate-900 pb-20 pt-16 md:pt-24">
          <div
            aria-hidden="true"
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
              The decorations are down and the carpets have had a year of life
              on them.{" "}
              {quoteMode
                ? "Tell us what needs cleaning, compare quotes from vetted local cleaners, and get the house back to itself."
                : "Get an instant price, pick a slot, and a vetted local cleaner gets the house back to itself."}
            </p>
            <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Link
                href="/book"
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary-600 px-8 py-4 text-lg font-semibold text-white transition hover:bg-primary-700 sm:w-auto"
              >
                {quoteMode ? "Get my 3 free quotes →" : "Get my instant price →"}
              </Link>
              <a
                href="tel:03300434811"
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-white/25 px-8 py-4 text-lg font-semibold text-white transition hover:bg-white/10 sm:w-auto"
              >
                0330 043 4811
              </a>
            </div>
            <p className="mt-4 text-sm text-slate-400">
              January slots go quickly — everyone has the same idea in the first
              few weeks.
            </p>
          </div>
        </section>

        {/* Offer */}
        <section className="py-16 md:py-20">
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
                      Compare your quotes, pick the one you like, and pay
                      nothing until the work is done.
                    </p>
                    <Link
                      href="/book"
                      className="mt-6 inline-flex items-center gap-2 rounded-xl bg-primary-600 px-6 py-3 font-semibold text-white transition hover:bg-primary-700"
                    >
                      Get my quotes →
                    </Link>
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
                      Applied automatically on /book the moment your basket has
                      three — nothing to type, nothing to pay upfront.
                    </p>
                    <Link
                      href="/book"
                      className="mt-6 inline-flex items-center gap-2 rounded-xl bg-primary-600 px-6 py-3 font-semibold text-white transition hover:bg-primary-700"
                    >
                      Price my clean →
                    </Link>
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

        {/* What a winter leaves behind */}
        <section className="bg-slate-50 py-16 md:py-20">
          <div className="mx-auto max-w-5xl px-4 text-center">
            <h2 className="text-3xl font-black text-slate-900">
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
            <div className="mt-10">
              <Link
                href="/book"
                className="inline-flex items-center gap-2 rounded-xl bg-primary-600 px-8 py-4 text-lg font-semibold text-white transition hover:bg-primary-700"
              >
                {quoteMode
                  ? "Book the January rush — get my 3 quotes"
                  : "Book the January rush — 3 carpets £99"}
              </Link>
              <p className="mt-4 text-sm text-slate-500">
                Vetted local cleaners across the UK · Fully insured · Pay when
                the work is done
              </p>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
