FROM node:22-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production PORT=8000
EXPOSE 8000
USER node
CMD ["node", "src/server.js"]
