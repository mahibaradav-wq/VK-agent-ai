FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN mkdir -p public
ARG NEXT_PUBLIC_SITE_URL=http://localhost:3000
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
ENV NEXT_TELEMETRY_DISABLED=1
RUN npx prisma generate && npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates ffmpeg \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system --gid 10001 polka \
  && useradd --system --uid 10001 --gid polka --create-home --home-dir /home/polka polka
COPY package.json package-lock.json ./
# NODE_ENV=production makes npm omit devDependencies, including tsx.
# Install the worker runtime explicitly, then fail the build if the binary is missing.
RUN npm ci --omit=dev \
  && NODE_ENV=development npm install --no-save prisma@6.12.0 tsx@4.23.15 \
  && test -x node_modules/.bin/prisma \
  && test -x node_modules/.bin/tsx
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/src ./src
COPY --from=builder /app/tsconfig.json ./
COPY --from=builder /app/next.config.ts ./
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
RUN npx prisma generate \
  && mkdir -p /app/data/media \
  && chown -R polka:polka /app
USER polka
EXPOSE 3000
# Migrations are a separate controlled step (scripts/vps-migrate.sh), not part of app start.
CMD ["npm", "start", "--", "--hostname", "0.0.0.0", "--port", "3000"]
