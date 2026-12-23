# Sarap Kiosk — cloud/website image
# Works on any Docker host (CloudHost, VPS, Render, Railway, Fly, etc.)
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    KIOSK_HOST=0.0.0.0 \
    KIOSK_DATA_DIR=/data

WORKDIR /app
COPY . .

# Persistent data: SQLite database + uploaded images live in /data
RUN mkdir -p /data && chown -R node:node /data
VOLUME ["/data"]
USER node

# Most cloud hosts inject PORT; default here matches the app's 3210
ENV PORT=3210
EXPOSE 3210

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3210)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
