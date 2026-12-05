FROM node:22-bookworm-slim
WORKDIR /srv
COPY *.mjs package.json ./
COPY --chown=node:node legacy-finance/ ./legacy-finance/
USER node
CMD ["node", "server.mjs"]
