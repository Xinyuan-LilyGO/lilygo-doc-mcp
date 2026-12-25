FROM node:22-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

FROM node:22-alpine

RUN apk add --no-cache git

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY scripts/ ./scripts/

# In CI the upstream commit invalidates this layer when the documentation changes.
ARG DOCS_REVISION
RUN node scripts/update-docs.mjs && node scripts/check-docs.mjs

ENV PORT=3000

EXPOSE 3000

CMD ["node", "dist/index.js"]
