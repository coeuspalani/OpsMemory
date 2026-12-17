FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY shared/package.json ./shared/package.json
COPY backend/package.json ./backend/package.json

RUN npm install --workspace=@opsmemory/shared --workspace=@opsmemory/backend --include-workspace-root

COPY shared ./shared
COPY backend ./backend

RUN rm -f /app/shared/tsconfig.tsbuildinfo /app/backend/tsconfig.tsbuildinfo && \
    mkdir -p /app/node_modules/@opsmemory && \
    rm -rf /app/node_modules/@opsmemory/shared && \
    ln -s ../../shared /app/node_modules/@opsmemory/shared && \
    npm run build --workspace=@opsmemory/shared && \
    npm run build --workspace=@opsmemory/backend

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/shared/package.json ./shared/package.json
COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/backend/package.json ./backend/package.json
COPY --from=builder /app/backend/dist ./backend/dist
COPY --from=builder /app/backend/src/db/migrations ./backend/dist/db/migrations

WORKDIR /app/backend
EXPOSE 4000
CMD ["sh", "-c", "node dist/db/migrate.js && node dist/server.js"]
