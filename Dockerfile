FROM node:20-alpine

RUN apk add --no-cache git ca-certificates tar tini

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY src ./src
COPY bin ./bin

RUN mkdir -p /var/lib/git-mirror && addgroup -S app && adduser -S app -G app \
 && chown -R app:app /var/lib/git-mirror /app
USER app

ENV NODE_ENV=production WORK_DIR=/var/lib/git-mirror
EXPOSE 8080

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/index.js"]
