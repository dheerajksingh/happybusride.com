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
  env: {
    // Auth
    DATABASE_URL:    process.env.DATABASE_URL    || "",
    AUTH_SECRET:     process.env.AUTH_SECRET     || "",
    AUTH_TRUST_HOST: "1",
    NEXTAUTH_URL:    process.env.NEXTAUTH_URL    || "",

    // AI
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "",

    // Redis
    REDIS_URL: process.env.REDIS_URL || "",

    // Google Maps
    GOOGLE_MAPS_API_KEY:             process.env.GOOGLE_MAPS_API_KEY             || "",
    NEXT_PUBLIC_GOOGLE_MAPS_API_KEY: process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY || "",

    // AWS (S3 + SES) — region, bucket, and sender are non-secret config.
    // Credentials intentionally NOT here — supplied via IAM role on the compute.
    AWS_BUCKET_NAME: process.env.AWS_BUCKET_NAME || "happybusride-s3",
    AWS_REGION:      process.env.AWS_REGION      || "us-east-2",
    SES_FROM_EMAIL:  process.env.SES_FROM_EMAIL  || "notification@happybusride.com",

    // SMS / OTP
    MSG91_API_KEY:     process.env.MSG91_API_KEY     || "",
    MSG91_TEMPLATE_ID: process.env.MSG91_TEMPLATE_ID || "",
    MSG91_SENDER_ID:   process.env.MSG91_SENDER_ID   || "",
    OTP_DEV_CODE:      process.env.OTP_DEV_CODE      || "",

    // File uploads
    UPLOAD_DIR: process.env.UPLOAD_DIR || "",
  },
};

export default nextConfig;
