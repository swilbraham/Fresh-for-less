import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // PGlite ships a WASM binary and must not be bundled by the server compiler.
  serverExternalPackages: ["@electric-sql/pglite"],
  // Carpet cleaner hire is its own project (swilbraham/deepclean-hire), shown here at /hire.
  async rewrites() {
    return [
      { source: "/hire", destination: "https://deepclean-hire.vercel.app/fresh" },
      { source: "/hire/:path*", destination: "https://deepclean-hire.vercel.app/hire/:path*" },
    ];
  },
  async redirects() {
    return [
      // Retired offers. 301 rather than 404 so old ad links, printed material
      // and anything Google still has indexed lands on live pricing.
      { source: "/3for75", destination: "/book", permanent: true },
      { source: "/3for75/:path*", destination: "/book", permanent: true },
      { source: "/3for79", destination: "/book", permanent: true },
      { source: "/3for79/:path*", destination: "/book", permanent: true },
      { source: "/3for49", destination: "/book", permanent: true },
      { source: "/3for49/:path*", destination: "/book", permanent: true },
      { source: "/3for59", destination: "/book", permanent: true },
      { source: "/3for59/:path*", destination: "/book", permanent: true },
      { source: "/4for99", destination: "/book", permanent: true },
      { source: "/4for99/:path*", destination: "/book", permanent: true },
      // Last season's landing page. Anything still pointing at it — ads,
      // an old post, Google's index — lands on the offer that is actually
      // running rather than on carols in January.
      { source: "/christmas", destination: "/new-year", permanent: true },
      { source: "/christmas/:path*", destination: "/new-year", permanent: true },
    ];
  },
};

export default nextConfig;
