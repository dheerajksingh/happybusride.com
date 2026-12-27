import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Standalone output traces the minimal set of files/deps needed to run
  // the app and copies them into .next/standalone — required for the
  // Docker image (ECS Fargate runs a container, not `next start` against
  // the full repo).
  output: "standalone",
  // Canonical host: auth cookies are host-only, so serving both www and apex
  // gives each its own session (login on one, still logged out / stale user
  // on the other). Redirect www → apex so only one cookie jar exists.
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "www.happybusride.com" }],
        destination: "https://happybusride.com/:path*",
        permanent: true,
      },
    ];
  },
  // No custom `env` block here: that config key bakes process.env.X in at
  // `next build` time, not container start — fine for values the Docker
  // build actually has (none, here), actively wrong for anything ECS
  // injects at runtime (every server-only var above used to live here and
  // silently ignored its real runtime value). Server code just reads
  // process.env.X directly instead, which works correctly for both `next
  // dev` locally and the deployed container. NEXT_PUBLIC_-prefixed vars
  // still need to be present at `docker build` time to reach the browser
  // bundle — that's a real, separate gap (not something this key fixes or
  // fixed), tracked as its own follow-up.
};

export default nextConfig;
