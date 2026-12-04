FROM node:22-slim
WORKDIR /app
# Prisma's migration tool needs OpenSSL, which the slim image leaves out.
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
COPY . .
# Dev packages stay installed because the Prisma CLI runs migrations and the seed on the server.
# The server runs as the unprivileged "node" user, so it must own the folder it writes to: enquiries
# (DATA_DIR=data) and uploaded logos and pictures (STUDIO_FILES_DIR=data/studio-files). Mount a volume
# at /app/data to keep them across deploys; a new named volume takes this ownership.
RUN npm ci && npm run build \
  && mkdir -p data/studio-files \
  && chown -R node:node data
ENV NODE_ENV=production
USER node
VOLUME ["/app/data"]
EXPOSE 4000
# The same image runs the worker: `node dist/worker.js` (see docker-compose.yml).
CMD ["node", "dist/server.js"]
