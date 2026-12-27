# syntax=docker/dockerfile:1

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate
# NEXT_PUBLIC_ vars are inlined into the static browser bundle at build
# time — there's no runtime left to read them from once the image exists,
# so (unlike every server-only var) this one genuinely has to be supplied
# here, not via ECS's container environment.
ARG NEXT_PUBLIC_GOOGLE_MAPS_API_KEY
ENV NEXT_PUBLIC_GOOGLE_MAPS_API_KEY=$NEXT_PUBLIC_GOOGLE_MAPS_API_KEY
RUN npm run build

# Standalone output below never includes node_modules (Next's tracing only
# pulls in what the server actually requires at runtime), so the prisma
# CLI isn't there to run migrations — this stage reuses deps' full
# node_modules (prisma is a devDependency, installed there) instead.
# `migrate deploy` only reads prisma/migrations/*.sql, so no generated
# client or build output is needed here.
FROM node:22-alpine AS migrator
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY prisma ./prisma
COPY prisma.config.ts package.json ./
CMD ["npx", "prisma", "migrate", "deploy"]

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# Next's standalone output tracing doesn't reliably pick up Prisma's
# generated query-engine binaries — copy them explicitly instead of
# relying on autodetection.
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma/client ./node_modules/@prisma/client

USER nextjs
EXPOSE 3000
ENV PORT=3000
# Docker/ECS auto-set HOSTNAME to the container's own hostname, and
# Next.js standalone's server.js does `process.env.HOSTNAME || '0.0.0.0'`
# — so without this override it binds to that specific (often unroutable)
# address instead of all interfaces, and nothing external (ALB health
# checks included) can ever reach it.
ENV HOSTNAME=0.0.0.0
CMD ["node", "server.js"]
