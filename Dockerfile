FROM node:24-bookworm-slim
WORKDIR /app
COPY server.mjs ./server.mjs
COPY public ./public
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 CAMPUS_DB=/data/campus.sqlite
RUN mkdir -p /data && chown -R node:node /app /data
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
