FROM node:lts-alpine AS build
WORKDIR /app

# Copy build manifests first for better layer caching
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

# Copy TypeScript source files
COPY ZontClient.ts zont-mqtt-bridge.ts ./
RUN npx tsc

# ---- runtime image ----
FROM node:lts-alpine
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
CMD ["node", "dist/zont-mqtt-bridge.js"]
