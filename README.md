# lilygo-doc-mcp

English | [简体中文](README_CN.md)

MCP server for [LILYGO](https://www.lilygo.cc) product documentation. Exposes LILYGO hardware docs as structured tools for LLM clients via the [Model Context Protocol](https://modelcontextprotocol.io).

Documentation is served from a local sparse git checkout of [Xinyuan-LilyGO/documentation](https://github.com/Xinyuan-LilyGO/documentation). Queries read an in-memory snapshot. A signed GitHub webhook and an optional scheduled pull keep the English and Chinese documentation current.

## Hosted service

The production service is available at these public endpoints:

| Endpoint | Method | Description |
|----------|--------|-------------|
| `https://mcp.lilygotech.com/mcp` | `POST` | Streamable HTTP for Codex and other MCP clients (v1.2.0+). |
| `https://mcp.lilygotech.com/sse` | `GET`, `POST` | Legacy SSE via GET. Existing Codex configurations can also send Streamable HTTP POSTs here. |
| [https://mcp.lilygotech.com/health](https://mcp.lilygotech.com/health) | `GET` | Health endpoint returning `{ status, products, version, docs, sync }`. |
| [https://mcp.lilygotech.com/webhook](https://mcp.lilygotech.com/webhook) | `POST` | GitHub push webhook used to update the documentation checkout. |

### Codex

Choose **Streamable HTTP** and enter `https://mcp.lilygotech.com/mcp`. No token or local bridge is needed. To add a new server from the CLI, run the following command.

```bash
codex mcp add lilygo-docs --url https://mcp.lilygotech.com/mcp
```

Alternatively, use this entry in `~/.codex/config.toml`. Replace any previous `lilygo-docs` section and restart Codex.

```toml
[mcp_servers.lilygo-docs]
url = "https://mcp.lilygotech.com/mcp"
```

Check `/mcp` in Codex for six tools. Try asking which board has SKU `H666`. The expected result is T-Deck.

The server returns JSON for requests and HTTP 202 for notifications. It keeps no HTTP session and provides no separate event stream at `/mcp`, so GET and DELETE return 405. Use `GET /health` for a browser check.

### Legacy SSE clients

```json
{
  "mcpServers": {
    "lilygo-docs": {
      "type": "sse",
      "url": "https://mcp.lilygotech.com/sse"
    }
  }
}
```

The SSE transport advertises a session-specific `https://mcp.lilygotech.com/messages?sessionId=...` endpoint automatically. MCP clients manage that endpoint; do not configure or call it manually.

Set the same `GITHUB_WEBHOOK_SECRET` on the server and in GitHub. As of v1.1.0, an empty secret disables the webhook (HTTP 503). An invalid signature returns HTTP 401.

## Architecture

```mermaid
flowchart LR
    CLIENT["MCP clients"]
    MONITOR["Health monitoring"]

    subgraph GITHUB["GitHub"]
        APP_REPO["Xinyuan-LilyGO/lilygo-doc-mcp"]
        ACTIONS["GitHub Actions<br/>test, build, and deploy"]
        GHCR["GitHub Container Registry<br/>latest and sha-* images"]
        DOCS_REPO["Xinyuan-LilyGO/documentation<br/>en/products + zh/products"]
    end

    subgraph HOST["Production server"]
        COMPOSE["Docker Compose<br/>application deployment"]
        NPM["Nginx Proxy Manager<br/>mcp.lilygotech.com<br/>TLS, HTTP and SSE proxying, and limits"]
        subgraph CONTAINER["lilygo-doc-mcp container"]
            MCP["Node.js MCP server"]
            DOCS["Sparse documentation checkout<br/>vendor/docs/{en,zh}/products"]
        end
    end

    APP_REPO -->|"push to master"| ACTIONS
    DOCS_REPO -->|"sparse clone during image build"| ACTIONS
    ACTIONS -->|"build and publish"| GHCR
    ACTIONS -->|"SSH: upload Compose files and restart"| COMPOSE
    GHCR -->|"pull image"| COMPOSE
    COMPOSE -->|"create or update"| MCP

    CLIENT -->|"Streamable HTTP: POST /mcp or /sse"| NPM
    CLIENT -->|"Legacy SSE: GET /sse, POST /messages"| NPM
    MONITOR -->|"HTTPS: GET /health"| NPM
    DOCS_REPO -->|"HTTPS: push event to POST /webhook"| NPM
    NPM -->|"HTTP over npm_proxy"| MCP

    MCP -->|"run update-docs.mjs"| DOCS
    DOCS_REPO -->|"git pull --ff-only"| DOCS
    DOCS -->|"reload product cache"| MCP
```

GitHub Actions deploys the MCP application but does not deploy Nginx Proxy Manager; the production server must provide NPM and the external `npm_proxy` network. A valid push webhook returns `202 Accepted`, then the server updates the sparse checkout and reloads its in-memory product cache asynchronously.

## Quick start

### 1. Clone and install

```bash
git clone https://github.com/Xinyuan-LilyGO/lilygo-doc-mcp.git
cd lilygo-doc-mcp
npm install
npm run docs:init
npm run build
npm run docs:check
```

`npm run docs:init` checks out `en/products` and `zh/products` under `vendor/docs`. Use Node.js 22 and Git. Run `npm test` for local fixtures and HTTP tests. After building, `npm run docs:check` verifies the current LILYGO catalog, including table counts and representative MCP queries.

To point at another docs checkout, set `DOCS_REPO_DIR` before running the command:

```bash
DOCS_REPO_DIR=/path/to/documentation npm run docs:update
```

### 2. Start the server

```bash
PORT=3000 npm start
```

### 3. Connect your MCP client

Use `http://127.0.0.1:3000/mcp` for Streamable HTTP. To keep the hosted connection, add the local server under a distinct name in Codex.

```bash
codex mcp add lilygo-docs-local --url http://127.0.0.1:3000/mcp
```

For a legacy SSE client, use the following configuration.

```json
{
  "mcpServers": {
    "lilygo-docs": {
      "type": "sse",
      "url": "http://localhost:3000/sse"
    }
  }
}
```

## Keeping docs up to date

### Manual update

```bash
npm run docs:update
```

Then restart the server (or let the webhook do it automatically).

### Automatic via GitHub webhook

Set up a webhook on the [Xinyuan-LilyGO/documentation](https://github.com/Xinyuan-LilyGO/documentation) repository:

1. Go to **Settings → Webhooks → Add webhook**
2. Set **Payload URL** to `https://mcp.lilygotech.com/webhook` (or the corresponding URL for a self-hosted domain)
3. Set **Content type** to `application/json`
4. Set **Secret** to the exact value configured as `GITHUB_WEBHOOK_SECRET` on the server
5. Choose **Just the push event**

Start the server with the webhook secret:

```bash
GITHUB_WEBHOOK_SECRET=your-secret PORT=3000 npm start
```

A 202 response acknowledges receipt. Check `/health` for the outcome. Concurrent pushes share one follow-up update.

On every push to the documentation repo, the server will:
1. Run `node scripts/update-docs.mjs`
2. Reload the in-memory product cache. Product categories are discovered automatically.

### Verify a refresh

`GET /health` reports the running application `version`, primary catalog size in `products`, and the loaded `docs.commit`, `committedAt`, `loadedAt`, per-language counts and product counts with specification tables, pin tables and quick starts. Git metadata is null for a plain Markdown export.

`sync.status` is `idle` before the first update, then `updating`, `ok` or `error`. Monitor `lastWebhookAt`, `lastAttemptAt`, `lastSuccessAt` and `lastFailureAt` under `sync`. A failed refresh keeps the last complete snapshot available, including for existing sessions. The service can be healthy while synchronization is failing. Check `sync.status` separately and compare `docs.commit` with the documentation repository after a push.

## Logging

The server logs MCP SSE connections, message requests, disconnections, and tool calls. Tool-call logs include the tool name and arguments, but not returned document content.

Follow logs from Docker with:

```bash
docker logs -f lilygo-doc-mcp
```

## Tools

| Tool | Description |
|------|-------------|
| `list_products` | Filter by series, tags, keyword or exact `sku` |
| `get_product` | Get full docs plus the programming guide, or a specific section (overview, quickstart, features, parameters, pins, faq, schematic, datasheets, software, changelog) |
| `get_product_guide` | Read `quick-start.md` when present, falling back to the product page's Quick Start section |
| `search_products` | Search product pages and guides with excerpts, ranking exact product names, slugs and SKUs first |
| `get_product_specs` | Extract structured specs: key features, parameter table, pin tables |
| `get_product_resources` | Look up SKUs, the product page, shop, schematic and datasheet links, and related files |

All tools accept `language` (`en` or `zh`). The default is the main catalog. Searches and list keywords containing Chinese characters select Chinese when available. An explicitly requested missing language returns a tool error. Product lookups accept a name, slug or exact SKU. SKU matching ignores case.

| Example call | Use |
|---|---|
| `list_products({"sku":"H666"})` | Identify the product by SKU |
| `get_product_resources({"product":"K280","language":"zh"})` | Read T-Display CM0 resource links |
| `get_product({"product":"t-glass-v3","section":"pins"})` | Inspect pin mapping notes and tables |

The original text responses are available in `content`. Machines can use `structuredContent`, which includes `language` and `revision`. Catalog and search arrays appear under `products` and `results`. Product and guide queries provide source URLs. Resource lists contain `title` and `url` fields. An empty list means there were no matching links in that section.

`get_product` with `section="quickstart"` uses the same fallback as `get_product_guide`. A missing or empty section returns `isError: true`. The server recognizes current and legacy English headings as well as Chinese headings.

`get_product_specs` returns the first specifications table in `parameters` and any remaining tables in the optional `additionalParameterTables`. It reads all tables under Pinout into `pinTables`. When headers repeat, the last column keeps the original key and earlier columns get a suffix such as `LED (column 1)`. An empty table list can mean a mapping is pending or inapplicable. Read `get_product` with `section="pins"` for diagrams, notes and shared-bus details.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP server port |
| `MCP_ALLOWED_ORIGINS` | _(empty)_ | Comma-separated exact origins allowed for Streamable HTTP requests with an `Origin` header. By default only requests without this header, such as Codex requests, are accepted. |
| `GITHUB_WEBHOOK_SECRET` | _(empty)_ | GitHub webhook secret for signature verification. If unset, the webhook is disabled. |
| `DOCS_DIR` | `vendor/docs/en/products` | Path to local documentation directory |
| `DOCS_REPO_DIR` | `vendor/docs` | Path to the local documentation git checkout updated by `docs:init`, `docs:update`, and webhook pushes |
| `DOCS_REPO_URL` | `https://github.com/Xinyuan-LilyGO/documentation.git` | Documentation repository URL |
| `DOCS_REPO_BRANCH` | `master` | Documentation repository branch |
| `DOCS_SPARSE_PATH` | `en/products` and `zh/products` | Set this only to check out a single subtree. `DOCS_DIR` overrides the primary directory. |
| `DOCS_BASE_URL` | `https://wiki.lilygo.cc/` | Site root for documentation and asset links |
| `DOCS_SYNC_INTERVAL_MINUTES` | `0` locally, `360` with Compose | Periodic pull interval in minutes. Set to 0 to use only the webhook. |

## Docker deployment

Both deployment methods require Docker Engine with the Docker Compose plugin. Clone this repository on the server before following either method.

### Option 1: standalone deployment

Use this method for local-only access, direct LAN access, or when an external reverse proxy is not required. It uses only `compose.yaml` and creates a private Docker network automatically. It does not provide TLS termination.

Create the runtime configuration:

```bash
git clone https://github.com/Xinyuan-LilyGO/lilygo-doc-mcp.git
cd lilygo-doc-mcp
cp .env.example .env
```

Edit `.env` before starting the service:

```dotenv
LILYGO_DOC_MCP_IMAGE=ghcr.io/xinyuan-lilygo/lilygo-doc-mcp:latest
LILYGO_DOC_MCP_BIND_ADDRESS=127.0.0.1
LILYGO_DOC_MCP_PORT=3000
GITHUB_WEBHOOK_SECRET=replace-with-a-random-secret
```

- Keep `LILYGO_DOC_MCP_BIND_ADDRESS=127.0.0.1` when only software on the same server needs access.
- Set it to `0.0.0.0` only when direct LAN access is intentional and the host firewall restricts access appropriately.
- Replace `GITHUB_WEBHOOK_SECRET` with a strong random value before exposing `/webhook`.

For example, generate a 32-byte hexadecimal secret and place the output in `.env`:

```bash
openssl rand -hex 32
```

Pull and start the service:

```bash
docker compose pull
docker compose up -d --wait
```

Verify the health endpoint and inspect the service state:

```bash
curl http://127.0.0.1:3000/health
docker compose ps
docker compose logs --tail=100 lilygo-doc-mcp
```

To update or stop a standalone deployment:

```bash
# Update
docker compose pull
docker compose up -d --remove-orphans --wait

# Stop and remove the container
docker compose down
```

To build the current checkout instead of pulling the published image:

```bash
docker compose -f compose.yaml -f compose.local.yaml up -d --build --wait
```

### Option 2: deployment with Nginx Proxy Manager

Use this method for the public `https://mcp.lilygotech.com` endpoint. Nginx Proxy Manager (NPM) remains a separate, server-level service, while `compose.npm.yaml` attaches this application to NPM's shared Docker network.

Create the shared network before starting either stack:

```bash
docker network inspect npm_proxy >/dev/null 2>&1 || docker network create npm_proxy
```

NPM itself must also join this network. The persistent approach is to add the external network to the NPM Compose configuration and recreate the NPM service:

```yaml
services:
  app:
    networks:
      - default
      - npm_proxy

networks:
  npm_proxy:
    external: true
    name: npm_proxy
```

The NPM service is commonly named `app`; use its actual service name when it differs. Apply the NPM Compose change before deploying this application:

```bash
cd /opt/nginx-proxy-manager
docker compose up -d
```

Then prepare this application's runtime configuration:

```bash
git clone https://github.com/Xinyuan-LilyGO/lilygo-doc-mcp.git
cd lilygo-doc-mcp
cp .env.example .env
```

Keep `LILYGO_DOC_MCP_BIND_ADDRESS=127.0.0.1`, select the required host port in `.env`, and replace `GITHUB_WEBHOOK_SECRET` with a strong random value. Start the application with both Compose files:

```bash
docker compose -f compose.yaml -f compose.npm.yaml pull
docker compose -f compose.yaml -f compose.npm.yaml up -d --wait
```

The service joins both its private default network and the external `npm_proxy` network. NPM reaches it by container name and port, so the host loopback binding does not prevent proxy access.

Create an NPM Proxy Host with these forwarding settings:

| Setting | Value |
|---------|-------|
| Domain Names | `mcp.lilygotech.com` |
| Scheme | `http` |
| Forward Hostname / IP | `lilygo-doc-mcp` |
| Forward Port | `3000` |

Configure SSL and Force SSL in NPM. In the Proxy Host **Advanced** panel, use Docker DNS for the upstream hostname and disable SSE buffering. If the error log reports `no resolver defined to resolve lilygo-doc-mcp`, check the resolver here.

```nginx
resolver 127.0.0.11 valid=30s;
resolver_timeout 5s;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;
```

The following global NPM configuration is recommended for limiting concurrent SSE connections and message request rates. Save it as `data/nginx/custom/http.conf` inside the NPM installation (for example, `/opt/nginx-proxy-manager/data/nginx/custom/http.conf`):

```nginx
map "$host:$request_method:$uri" $mcp_sse_ip_key {
    default "";
    "mcp.lilygotech.com:GET:/sse" $binary_remote_addr;
}

map "$host:$request_method:$uri" $mcp_sse_total_key {
    default "";
    "mcp.lilygotech.com:GET:/sse" $host;
}

map "$host:$request_method:$uri" $mcp_message_key {
    default "";
    "mcp.lilygotech.com:POST:/mcp" $binary_remote_addr;
    "mcp.lilygotech.com:POST:/sse" $binary_remote_addr;
    "mcp.lilygotech.com:POST:/messages" $binary_remote_addr;
}

limit_conn_zone $mcp_sse_ip_key zone=mcp_sse_ip:10m;
limit_conn_zone $mcp_sse_total_key zone=mcp_sse_total:10m;
limit_req_zone $mcp_message_key zone=mcp_messages:10m rate=600r/m;

limit_conn mcp_sse_ip 10;
limit_conn mcp_sse_total 500;
limit_req zone=mcp_messages burst=60 nodelay;

limit_conn_status 429;
limit_req_status 429;
```

This configuration allows up to 10 concurrent `GET /sse` connections per client IP and 500 in total. POST requests to `/mcp`, `/sse` and `/messages` share a limit of 600 requests per minute per client IP with a burst of 60. Requests for other hosts and paths use empty map keys and are not counted by these limits.

If a different domain is used, replace all occurrences of `mcp.lilygotech.com` before loading the configuration. Validate and reload NPM after changing it.

```bash
cd /opt/nginx-proxy-manager
docker compose exec app nginx -t
docker compose restart app
```

The NPM Compose service is normally named `app`; adjust the command if the local service name is different.

Verify the public endpoint after NPM reloads:

```bash
curl https://mcp.lilygotech.com/health
docker compose -f compose.yaml -f compose.npm.yaml ps
```

To update or stop this deployment, always specify both Compose files:

```bash
# Update
docker compose -f compose.yaml -f compose.npm.yaml pull
docker compose -f compose.yaml -f compose.npm.yaml up -d --remove-orphans --wait

# Stop and remove the application container
docker compose -f compose.yaml -f compose.npm.yaml down
```

## GitHub Actions deployment

The workflow in `.github/workflows/deploy.yml` runs tests for pull requests. A push to `master` runs the tests, publishes version, `latest` and `sha-*` image tags to GHCR, and deploys the `latest` image to the production server using **Option 2**, including `compose.npm.yaml`. It can also be started manually with **Run workflow**; select the `master` branch to run the publish and deploy jobs.

### GitHub environment configuration

Create an Environment named `production` under **Settings > Environments > New environment**, then configure these Environment secrets:

| Secret | Required | Description |
|--------|----------|-------------|
| `DEPLOY_HOST` | Yes | Production server hostname or IP address, without a URL scheme. |
| `DEPLOY_USER` | Yes | SSH user used for deployment. |
| `DEPLOY_SSH_KEY` | Yes | Complete, passphrase-free OpenSSH private key dedicated to deployment. Install its public key in the deployment user's `~/.ssh/authorized_keys`. |
| `DEPLOY_KNOWN_HOSTS` | Yes | Trusted `known_hosts` entry for the production SSH server. |

Configure these Environment variables when the defaults are not suitable:

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DEPLOY_PORT` | No | `22` | Production server SSH port. |
| `DEPLOY_PATH` | No | `/opt/lilygo-doc-mcp` | Directory receiving the deployment files and persistent `.env`. |

`GITHUB_TOKEN` is created automatically by GitHub Actions and is used to publish the container image. Do not add a separate secret for it. The workflow has only the `contents: read` and `packages: write` permissions required for this operation.

Generate `DEPLOY_KNOWN_HOSTS` from a trusted machine, then verify the server fingerprint before saving the output as a GitHub secret:

```bash
ssh-keyscan -p 22 -H your-server.example.com
```

Use the configured `DEPLOY_PORT` instead of `22` when SSH listens on a different port.

### Production server requirements

Before the first Actions deployment, verify that:

- Docker Engine and the Docker Compose plugin are installed.
- `DEPLOY_USER` can run `docker` without an interactive password prompt.
- `DEPLOY_USER` can create and write to `DEPLOY_PATH`. Pre-create the directory when the user cannot write to its parent directory.
- The GHCR package is public, or the server has already authenticated to `ghcr.io` with permission to pull it.
- Nginx Proxy Manager is attached to the external Docker network named `npm_proxy` and has the Proxy Host configuration described above.
- DNS for `mcp.lilygotech.com` points to the production server and inbound ports `80` and `443` are available to NPM.

The first deployment creates `DEPLOY_PATH/.env` and generates `GITHUB_WEBHOOK_SECRET`. Later deployments preserve this file. To change runtime settings such as the published port, image, or webhook secret, edit the server-side `.env`:

```bash
cd /opt/lilygo-doc-mcp
vi .env
docker compose -f compose.yaml -f compose.npm.yaml up -d --remove-orphans --wait
```

When `DEPLOY_PATH` is customized, use that path instead. For a fork or renamed repository, set `LILYGO_DOC_MCP_IMAGE` in the server-side `.env` to the image published by that repository, for example `ghcr.io/owner/lilygo-doc-mcp:latest`.

## License

MIT
