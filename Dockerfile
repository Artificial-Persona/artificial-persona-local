FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY cli.mjs LICENSE README.md ./
COPY src ./src
COPY ui ./ui

ENV AP_LOCAL_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 4311

USER node
ENTRYPOINT ["node", "/app/cli.mjs"]
CMD ["start", "--host", "0.0.0.0", "--port", "4311"]
