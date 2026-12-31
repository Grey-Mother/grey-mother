# Both fakes: compose.e2e.yaml says which of the two a container runs.
FROM node:26-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
COPY server.mjs github.mjs model.mjs /fakes/
USER node
