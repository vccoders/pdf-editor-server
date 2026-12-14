FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    openssl \
    python3 \
    python3-pip \
    python3-venv \
    fonts-liberation \
    fonts-crosextra-carlito \
    fonts-crosextra-caladea \
    fonts-dejavu-core \
    fonts-noto-core \
    fonts-roboto \
    fonts-open-sans \
    fonts-lato \
    fonts-inter \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY python/requirements.txt ./python/requirements.txt
RUN python3 -m venv /app/.venv \
    && /app/.venv/bin/pip install --no-cache-dir -r ./python/requirements.txt

COPY package*.json ./
COPY prisma ./prisma/
RUN npm ci && npx prisma generate

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=8001
ENV TEMP_DIR=/tmp
ENV PYTHON_BIN=/app/.venv/bin/python3
ENV IN_PROCESS_EXPORT=true
ENV MAX_PDF_BYTES=20971520
ENV MAX_PDF_PAGES=50

EXPOSE 8001
CMD ["node", "--max-old-space-size=256", "dist/main"]
