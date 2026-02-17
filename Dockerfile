FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
EXPOSE 8080
ENV MCP_TRANSPORT=http
CMD ["node", "src/mcp/server.mjs"]
