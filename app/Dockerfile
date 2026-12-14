# Multi-arch image (works on Oracle Cloud arm64 Ampere A1 & GCP/Homecoming amd64)
FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public-web ./public-web
COPY internal-web ./internal-web
COPY load_test.js ./load_test.js

RUN mkdir -p /app/data

ENV VTIX_HOST=0.0.0.0
ENV VTIX_PUBLIC_PORT=3000
ENV VTIX_INTERNAL_PORT=3001
ENV VTIX_DB_PATH=/app/data/vtix.db

EXPOSE 3000 3001

CMD ["node", "src/main.js"]
