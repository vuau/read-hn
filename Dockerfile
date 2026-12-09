FROM node:22-alpine AS build
WORKDIR /app
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile
COPY . .
RUN yarn build

FROM oven/bun:1
WORKDIR /app
COPY package.json yarn.lock ./
RUN bun install --production
COPY --from=build /app/dist ./dist
COPY server ./server
ENV PORT=8100
CMD ["bun", "server/index.ts"]
