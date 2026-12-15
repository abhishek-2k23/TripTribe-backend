# Trip Tribe backend.
#
# `dev` is what docker-compose.yml runs locally: source is bind-mounted and nodemon restarts on
# change. `prod` is a self-contained image with production dependencies only.

FROM node:24-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS dev
ENV NODE_ENV=development
RUN npm ci
COPY . .
EXPOSE 3000
CMD ["npm", "run", "dev"]

FROM base AS prod
ENV NODE_ENV=production
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
USER node
EXPOSE 3000
CMD ["node", "index.ts"]
