FROM node:20-alpine AS builder
WORKDIR /app

ARG NEXT_PUBLIC_API_BASE_URL=http://localhost:4000
ARG NEXT_PUBLIC_APP_NAME=OpsMemory
ENV NEXT_PUBLIC_API_BASE_URL=$NEXT_PUBLIC_API_BASE_URL
ENV NEXT_PUBLIC_APP_NAME=$NEXT_PUBLIC_APP_NAME

COPY package.json tsconfig.base.json ./
COPY shared/package.json ./shared/package.json
COPY frontend/package.json ./frontend/package.json

RUN npm install --workspace=@opsmemory/shared --workspace=@opsmemory/frontend --include-workspace-root

COPY shared ./shared
COPY frontend ./frontend

RUN rm -f /app/shared/tsconfig.tsbuildinfo /app/frontend/tsconfig.tsbuildinfo && \
    mkdir -p /app/node_modules/@opsmemory && \
    rm -rf /app/node_modules/@opsmemory/shared && \
    ln -s ../../shared /app/node_modules/@opsmemory/shared && \
    npm run build --workspace=@opsmemory/shared && \
    npm run build --workspace=@opsmemory/frontend

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/shared ./shared
COPY --from=builder /app/frontend ./frontend

WORKDIR /app/frontend
EXPOSE 3000
CMD ["npm", "run", "start"]
