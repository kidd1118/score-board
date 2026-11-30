# The whole site in one image: the React build served by the FastAPI backend.
# Used by Fly.io (fly.toml); see README「部署到 Fly.io」.

FROM node:22-slim AS frontend
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY public ./public
COPY src ./src
RUN npm run build

FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install -r requirements.txt
COPY src/api ./src/api
COPY --from=frontend /app/build ./build
COPY deploy/start.sh ./deploy/start.sh

# Players, lineups and backups live on the Fly volume mounted at /data.
ENV FANTASY_DB_FILE=/data/fantasy.db \
    FANTASY_BACKUP_DIR=/data/backups \
    FANTASY_DATA_FILE=/data/fantasy.json \
    PORT=8080
EXPOSE 8080
CMD ["sh", "/app/deploy/start.sh"]
