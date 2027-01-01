# Build stage
# One exact version: the start command in railway.json uses a switch of this V8 that a later one may drop, and then no server starts.
FROM node:24.24.0-alpine AS builder

WORKDIR /app

# Copy package files and the dependency patches applied by postinstall
COPY package*.json ./
COPY patches ./patches/

# Install dependencies
RUN npm ci

# Copy source code
COPY tsconfig.json ./
COPY src ./src/

# Build TypeScript
RUN npm run build

# Exercise the real JOSE verifier with ephemeral loopback keys in the
# staging builder. No test keys or test code enter the runtime image.
ARG RAILWAY_ENVIRONMENT_NAME
COPY vitest.config.ts ./
COPY tests/setup.ts ./tests/
COPY tests/auth/supabase-jwks-*.test.ts ./tests/auth/
COPY tests/users/users.service.test.ts ./tests/users/
RUN if [ "$RAILWAY_ENVIRONMENT_NAME" = "staging" ]; then \
      ./node_modules/.bin/vitest run tests/auth/supabase-jwks tests/users/users.service.test.ts --reporter=verbose; \
    fi

# Production stage
FROM node:24.24.0-alpine AS production

WORKDIR /app

# Copy package files and install production dependencies only
COPY package*.json ./
COPY patches ./patches/
RUN npm ci --omit=dev

# Copy built files from builder
COPY --from=builder /app/dist ./dist/

# Migration runner + the .sql files it applies (used by the Railway
# preDeployCommand `npm run migrate:deploy`). Not compiled by tsc, so copy
# them into the image explicitly — otherwise the pre-deploy step fails with
# MODULE_NOT_FOUND / no migrations to read.
COPY scripts/run-migrations.mjs scripts/migration-safety.mjs ./scripts/
COPY supabase/migrations ./supabase/migrations/

# Create non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001
USER nodejs

# Verify the migration entry point and its dependencies without connecting to a DB.
RUN node --input-type=module -e "await import('./scripts/run-migrations.mjs')"

# Expose port
EXPOSE 8000

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8000/health || exit 1

# Start the server
CMD ["node", "dist/bootstrap.js"]
