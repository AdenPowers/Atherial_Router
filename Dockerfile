FROM node:22-bookworm-slim
WORKDIR /srv
COPY *.mjs package.json ./
USER node
CMD ["node", "server.mjs"]
