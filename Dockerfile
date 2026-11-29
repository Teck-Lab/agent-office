FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine
ENV NODE_ENV=production AGENT_OFFICE_HOST=0.0.0.0 AGENT_OFFICE_PORT=4747
WORKDIR /app
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 4747
CMD ["node", "dist/observer-cli.js"]
