FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json server.mjs index.html app.js styles.css manifest.webmanifest icon.svg icon-192.png icon-512.png apple-touch-icon.png sw.js README.md privacy.html ./
EXPOSE 4173
CMD ["npm", "start"]
