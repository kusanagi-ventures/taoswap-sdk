# taoswap-mcp built from this repository: MCP over stdio by default, over Streamable HTTP with --http.
#   docker build -t taoswap-mcp .
#   docker run --rm -i taoswap-mcp                              (stdio)
#   docker run --rm -p 127.0.0.1:8080:8080 taoswap-mcp --http   (http://127.0.0.1:8080/mcp)

FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc tsconfig.base.json ./
COPY packages/client/package.json packages/client/
COPY packages/mcp/package.json packages/mcp/
RUN npm ci
COPY openapi/taoswap-api.json openapi/manifest.json openapi/
COPY packages/client packages/client
COPY packages/mcp packages/mcp
RUN npm run build && npm prune --omit=dev

FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
LABEL org.opencontainers.image.source="https://github.com/kusanagi-ventures/taoswap-sdk" \
      org.opencontainers.image.licenses="MIT"
# The server runs on node alone: without npm, npx, corepack and yarn, their own dependencies leave the image's file system and its scans.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
WORKDIR /app
COPY LICENSE ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/client/package.json packages/client/
COPY --from=build /app/packages/client/dist packages/client/dist
COPY --from=build /app/packages/mcp/package.json packages/mcp/
COPY --from=build /app/packages/mcp/dist packages/mcp/dist
# Inside a container, only an address on every interface can be reached through a published port.
ENV TAOSWAP_MCP_HOST=0.0.0.0
USER node
EXPOSE 8080
ENTRYPOINT ["node", "packages/mcp/dist/cli.js"]
