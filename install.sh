#!/usr/bin/env bash
# OpenISMS Installation Script
# Supports: Docker Compose (default) and bare-metal systemd deployment
set -euo pipefail

###############################################################################
# Variables
###############################################################################
INSTALL_DIR="${INSTALL_DIR:-/opt/isms}"
SERVICE_USER="${SERVICE_USER:-isms}"
NODE_VERSION="26"
FORCE_UNINSTALL=false

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
info()    { echo -e "${GREEN}[INFO]${NC} $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC} $*"; }
error()   { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }
need_root() { [[ $EUID -eq 0 ]] || error "Please run as root (sudo $0)"; }

###############################################################################
# Helpers
###############################################################################
check_docker() {
  command -v docker &>/dev/null || error "Docker not found. Install it first: https://docs.docker.com/get-docker/"
  docker compose version &>/dev/null || error "Docker Compose v2 not found. Update Docker or install the plugin."
}

check_node() {
  if ! command -v node &>/dev/null; then
    warn "Node.js not found. Installing via NodeSource..."
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION}.x" | bash -
    apt-get install -y nodejs
  fi
  NODE_MAJOR=$(node -e "process.stdout.write(process.version.split('.')[0].slice(1))")
  [[ "$NODE_MAJOR" -ge 26 ]] || error "Node.js 26+ required (found $(node -v))"
  info "Node.js $(node -v) detected"
}

# Interactive Node.js version check for updates
check_node_interactive() {
  if ! command -v node &>/dev/null; then
    warn "Node.js not found. Installing via NodeSource..."
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION}.x" | bash -
    apt-get install -y nodejs
    info "Node.js installed successfully."
    return 0
  fi
  
  NODE_MAJOR=$(node -e "process.stdout.write(process.version.split('.')[0].slice(1))")
  
  if [[ "$NODE_MAJOR" -ge 26 ]]; then
    info "Node.js $(node -v) is compatible"
    return 0
  fi
  
  warn "Node.js version is outdated: $(node -v)"
  warn "OpenISMS requires Node.js 26 or later"
  echo ""
  read -rp "Update Node.js to version ${NODE_VERSION}? [y/N]: " UPDATE_NODE
  UPDATE_NODE="${UPDATE_NODE:-n}"
  
  if [[ "$UPDATE_NODE" =~ ^[Yy]$ ]]; then
    info "Updating Node.js via NodeSource..."
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION}.x" | bash -
    apt-get install -y nodejs
    info "Node.js updated successfully to $(node -v)"
    return 0
  else
    warn "Skipping Node.js update. Some features may not work correctly."
    warn "Please update Node.js manually before running npm commands."
    return 1
  fi
}

# Generate a 64-char hex secret (openssl preferred, /dev/urandom fallback).
gen_secret() {
  if command -v openssl &>/dev/null; then
    openssl rand -hex 32
  else
    LC_ALL=C tr -dc 'a-f0-9' < /dev/urandom | head -c 64
  fi
}

# Ensure a secret is present and strong in the .env file. Replaces empty,
# placeholder (your_*_here) or changeme* values with a freshly generated one.
# Without this the app's required secrets (no fallback since v1.8.1) would stay
# at the .env.example placeholders and boot with a known-weak value.
ensure_env_secret() {
  local key="$1" file="$2" cur
  cur=$(grep -E "^${key}=" "$file" 2>/dev/null | head -1 | cut -d= -f2-)
  case "$cur" in
    ''|your_*_here|changeme*)
      local val; val=$(gen_secret)
      if grep -qE "^${key}=" "$file" 2>/dev/null; then
        sed -i "s|^${key}=.*|${key}=${val}|" "$file"
      else
        echo "${key}=${val}" >> "$file"
      fi
      info "Generated a strong random ${key}"
      ;;
    *) : ;;  # already customised — keep it
  esac
}

# Ensure a strong initial ADMIN_PASSWORD is set. If left empty the app generates a
# random one and prints it to the container logs; setting it here lets the
# installer show it to the operator directly. Sets GENERATED_ADMIN_PASSWORD when
# it creates a new one.
GENERATED_ADMIN_PASSWORD=""
ensure_admin_password() {
  local file="$1" cur
  cur=$(grep -E "^ADMIN_PASSWORD=" "$file" 2>/dev/null | head -1 | cut -d= -f2-)
  case "$cur" in
    ''|your_*_here|changeme*)
      GENERATED_ADMIN_PASSWORD="$(gen_secret | head -c 24)Aa1!"
      if grep -qE "^ADMIN_PASSWORD=" "$file" 2>/dev/null; then
        sed -i "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=${GENERATED_ADMIN_PASSWORD}|" "$file"
      else
        echo "ADMIN_PASSWORD=${GENERATED_ADMIN_PASSWORD}" >> "$file"
      fi
      info "Generated a strong random ADMIN_PASSWORD"
      ;;
    *) : ;;  # already customised — keep it
  esac
}

# Populate all required app secrets in the given .env file.
ensure_env_secrets() {
  local file="$1"
  ensure_env_secret JWT_SECRET "$file"
  ensure_env_secret SESSION_SECRET "$file"
  ensure_env_secret ENCRYPTION_KEY "$file"
  ensure_admin_password "$file"
}

# Copy the application into INSTALL_DIR. The release archive ships a prebuilt
# frontend/dist and no sources or scripts; a Git checkout ships the sources.
copy_app_files() {
  cp -r backend "$INSTALL_DIR/"
  cp -r frontend "$INSTALL_DIR/"
  if [[ -d scripts ]]; then cp -r scripts "$INSTALL_DIR/"; fi
  cp VERSION "$INSTALL_DIR/"
}

# Build the frontend, unless the source directory only carries the prebuilt one.
build_frontend() {
  local source_dir="$1"
  if [[ ! -f "$source_dir/frontend/package.json" ]]; then
    [[ -f "$INSTALL_DIR/frontend/dist/index.html" ]] || error "Neither frontend sources nor a prebuilt frontend/dist found."
    info "Using the prebuilt frontend"
    return 0
  fi
  (cd "$INSTALL_DIR/frontend" && npm ci && npm run build)
}

# .env holds the application secrets, uploads the evidence files: neither is for
# other local users, although INSTALL_DIR itself has to be traversable for nginx.
restrict_private_files() {
  if [[ -f "$INSTALL_DIR/.env" ]]; then chmod 600 "$INSTALL_DIR/.env"; fi
  if [[ -d "$INSTALL_DIR/uploads" ]]; then chmod 750 "$INSTALL_DIR/uploads"; fi
}

# Write (or refresh) the systemd unit for the bare-metal deployment. Shared by the
# install and update paths so an update can self-heal a missing/renamed unit file.
write_systemd_unit() {
  local env_file="${1:-$INSTALL_DIR/.env}"
  local upload_dir="${2:-$INSTALL_DIR/uploads}"
  cat > /etc/systemd/system/openisms.service <<EOF
[Unit]
Description=OpenISMS Backend API
After=network.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}/backend
EnvironmentFile=${env_file}
Environment=NODE_ENV=production
Environment=PORT=3001
Environment=UPLOAD_DIR=${upload_dir}
ExecStart=$(command -v node) src/index.js
Restart=on-failure
RestartSec=5s
StandardOutput=journal
StandardError=journal
SyslogIdentifier=openisms-backend

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
}

usage() {
  cat <<EOF
Usage: $0 [install|update|uninstall|1|2|3] [OPTION]
  install [1|2]    run installer interactively, optionally choose Docker (1) or Systemd (2)
  update           update detected installation
  uninstall [-y]   remove OpenISMS service and Docker containers
  1 [1|2|3]        Docker Compose install, optionally choose setup mode
  2                Systemd install
  3                Update existing installation
EOF
}

parse_cli_args() {
  if [[ $# -eq 0 ]]; then
    return
  fi

  local action="${1,,}"
  case "$action" in
    help|-h|--help)
      usage
      exit 0
      ;;
    install)
      case "${2:-}" in
        1|docker) MODE=1 ;;
        2|systemd) MODE=2 ;;
        "") MODE="" ;;
        *) error "Unknown install option: ${2}. Use 1 (Docker) or 2 (Systemd)." ;;
      esac
      ;;
    update|up|upgrade)
      MODE=3
      ;;
    uninstall|remove|rm)
      MODE=4
      if [[ "${2,,}" == "-y" || "${2,,}" == "--yes" ]]; then
        FORCE_UNINSTALL=true
      fi
      ;;
    1|2|3)
      MODE="$action"
      if [[ "$MODE" == "1" && "${2:-}" =~ ^[123]$ ]]; then
        DOCKER_SETUP="${2}"
      fi
      ;;
    docker)
      MODE=1
      if [[ "${2:-}" =~ ^[123]$ ]]; then
        DOCKER_SETUP="${2}"
      fi
      ;;
    systemd)
      MODE=2
      ;;
    *)
      error "Unknown action: ${1}. Valid options: install|update|uninstall|1|2|3"
      ;;
  esac
}

parse_cli_args "$@"

###############################################################################
# Mode selection
###############################################################################
echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║       OpenISMS Installation Script           ║"
echo "╚══════════════════════════════════════════════╝"
echo ""

# Detection — an installation counts as present regardless of whether it is
# currently running, so a stopped/failed service can still be detected and updated.
IS_DOCKER=false
IS_SYSTEMD=false
# Docker: match the 'isms' compose project even when its containers are stopped (-a).
if command -v docker &>/dev/null && docker compose ps -a --format json 2>/dev/null | grep -q '"Project":"isms"'; then
  IS_DOCKER=true
fi
# Systemd/bare-metal: prefer the unit file (installed), fall back to a running
# service or an existing install directory so detection never depends on run state.
if [[ -f /etc/systemd/system/openisms.service || -f /etc/systemd/system/isms-backend.service ]] \
   || systemctl is-active --quiet openisms 2>/dev/null \
   || systemctl is-active --quiet isms-backend 2>/dev/null \
   || [[ -d "$INSTALL_DIR/backend" ]]; then
  IS_SYSTEMD=true
fi

echo "Choose action:"
echo "  1) Docker Compose  (new install / restart)"
echo "  2) Systemd service (new install / bare-metal)"
echo "  3) Update existing installation (Git Pull + Rebuild)"
echo "  4) Uninstall existing installation"
echo ""
if [[ -z "${MODE:-}" ]]; then
  read -rp "Action [1/2/3/4]: " MODE
  MODE="${MODE:-1}"
fi

###############################################################################
# Mode 3: Update
###############################################################################
if [[ "$MODE" == "3" ]]; then
  need_root
  info "Starting update process..."
  
  # 1. Pull latest code
  if [[ -d .git ]]; then
    info "Pulling latest changes from Git..."
    git pull
  else
    warn "Not a git repository. Skipping git pull."
  fi

  # 2. Update based on detected mode
  if $IS_DOCKER; then
    info "Updating Docker deployment..."
    docker compose up -d --build
    info "Docker update complete."
  elif $IS_SYSTEMD; then
    info "Updating Systemd deployment..."
    
    # Check Node.js version (interactive for updates)
    check_node_interactive
    
    SOURCE_DIR="$(pwd)"

    # Sync files to install dir if we are running from a staging area BEFORE building
    if [[ "$(pwd)" != "$INSTALL_DIR" ]]; then
       copy_app_files
       chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
    fi

    # Build backend
    info "Updating backend..."
    cd "$INSTALL_DIR/backend" && npm ci --omit=dev
    cd -

    # Build frontend
    info "Updating frontend..."
    build_frontend "$SOURCE_DIR"

    chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
    # o+rX on dist alone is not enough: nginx (www-data) also needs the execute
    # (traverse) bit on every parent directory to even reach it. A restrictive
    # umask (027/077) leaves INSTALL_DIR/frontend at e.g. drwxr-x--- and nginx
    # gets 403 Forbidden despite dist/ itself being world-readable.
    chmod o+x "$INSTALL_DIR" "$INSTALL_DIR/frontend"
    chmod -R o+rX "$INSTALL_DIR/frontend/dist"
    restrict_private_files

    # Restart the service. Recreate the unit if it is missing (self-heal), then
    # enable + restart — this works whether the service was running, stopped or
    # failed. The old behaviour restarted the non-existent 'isms-backend' whenever
    # 'openisms' was not currently active, which broke updates of a stopped service.
    if [[ -f /etc/systemd/system/isms-backend.service && ! -f /etc/systemd/system/openisms.service ]]; then
      # Legacy deployment still on the old unit name.
      systemctl restart isms-backend
    else
      if [[ ! -f /etc/systemd/system/openisms.service ]]; then
        info "systemd unit missing — recreating it..."
        write_systemd_unit
      fi
      systemctl enable openisms >/dev/null 2>&1 || true
      systemctl restart openisms
    fi

    # Patch nginx config — independent fixes, all non-destructive:
    #  1. Replace old directory-based /assets/ block with extension-regex (v2.1.0)
    #  2. Add /mcp location block if missing (v2.1.0 — MCP server)
    #  3. Give /api/ precedence over the extension-regex (Swagger UI assets)
    NGINX_CONF="/etc/nginx/sites-available/isms"
    NGINX_PATCHED=false
    if [[ -f "$NGINX_CONF" ]]; then
      python3 - "$NGINX_CONF" <<'PYEOF'
import sys, re

path = sys.argv[1]
with open(path) as f:
    content = f.read()

changed = False

# Fix 1: replace old /assets/ directory block with file-extension regex
old_assets = r'location\s+/assets/\s*\{[^}]*\}'
new_assets = (
    'location ~* \\.(js|css|woff2?|ttf|otf|eot|png|jpe?g|gif|svg|ico|webp|map|gz|br)$ {\n'
    '        try_files $uri =404;\n'
    '        expires 1y;\n'
    '        add_header Cache-Control "public, immutable";\n'
    '    }'
)
patched, n = re.subn(old_assets, new_assets, content, flags=re.DOTALL)
if n:
    content = patched
    changed = True
    print(f"  [1] Replaced /assets/ location block with extension-regex.")

# Fix 3: keep the extension regex from claiming /api/ paths (Swagger UI assets)
patched, n = re.subn(r'location\s+/api/\s*\{', 'location ^~ /api/ {', content)
if n:
    content = patched
    changed = True
    print("  [3] /api/ takes precedence over the static file block.")

# Fix 2: add /mcp, /sse, and /.well-known proxy blocks before the closing brace if missing
blocks_to_add = []
if 'location /mcp' not in content:
    blocks_to_add.append(
        '\n'
        '    # MCP Server (Model Context Protocol) — HTTP/SSE transport\n'
        '    location /mcp {\n'
        '        proxy_pass http://127.0.0.1:3001;\n'
        '        proxy_http_version 1.1;\n'
        '        proxy_set_header Host $host;\n'
        '        proxy_set_header X-Real-IP $remote_addr;\n'
        '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n'
        '        proxy_set_header X-Forwarded-Proto $scheme;\n'
        '        proxy_set_header Connection \'\';\n'
        '        proxy_buffering off;\n'
        '        proxy_cache off;\n'
        '        proxy_read_timeout 24h;\n'
        '        chunked_transfer_encoding on;\n'
        '        client_max_body_size 1M;\n'
        '    }\n'
    )
if 'location /sse' not in content:
    blocks_to_add.append(
        '\n'
        '    # SSE endpoint for legacy MCP transport\n'
        '    location /sse {\n'
        '        proxy_pass http://127.0.0.1:3001;\n'
        '        proxy_http_version 1.1;\n'
        '        proxy_set_header Host $host;\n'
        '        proxy_set_header X-Real-IP $remote_addr;\n'
        '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n'
        '        proxy_set_header X-Forwarded-Proto $scheme;\n'
        '        proxy_set_header Connection \'\';\n'
        '        proxy_buffering off;\n'
        '        proxy_cache off;\n'
        '        proxy_read_timeout 24h;\n'
        '        chunked_transfer_encoding on;\n'
        '    }\n'
    )
if 'location /.well-known' not in content:
    blocks_to_add.append(
        '\n'
        '    # OAuth/OIDC Discovery (RFC 8414 / RFC 9728) proxy — prevents index.html fallback\n'
        '    location /.well-known {\n'
        '        proxy_pass http://127.0.0.1:3001;\n'
        '        proxy_http_version 1.1;\n'
        '        proxy_set_header Host $host;\n'
        '        proxy_set_header X-Real-IP $remote_addr;\n'
        '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n'
        '        proxy_set_header X-Forwarded-Proto $scheme;\n'
        '    }\n'
    )

if blocks_to_add:
    combined_blocks = ''.join(blocks_to_add)
    content = re.sub(r'\}\s*$', combined_blocks + '}', content, count=1)
    changed = True
    print("  [2] Added missing proxy location blocks (/mcp, /sse, /.well-known).")

if changed:
    with open(path, 'w') as f:
        f.write(content)
else:
    print("  Nothing to patch (already up-to-date).")
PYEOF
      nginx -t && systemctl reload nginx
      NGINX_PATCHED=true
    fi
    if [[ "$NGINX_PATCHED" != "true" ]]; then
      systemctl restart nginx
    fi
    info "Systemd update complete."
  else
    error "Could not detect active installation to update."
  fi
  
  exit 0
fi

###############################################################################
# Mode 4: Uninstall
###############################################################################
if [[ "$MODE" == "4" ]]; then
  need_root

  if ! $FORCE_UNINSTALL; then
    echo ""
    read -rp "This will remove OpenISMS files and services. Continue? [y/N]: " CONFIRM
    CONFIRM="${CONFIRM:-n}"
    if [[ ! "$CONFIRM" =~ ^[Yy]$ ]]; then
      info "Uninstall aborted."
      exit 0
    fi
  fi

  info "Uninstalling OpenISMS..."

  if command -v docker &>/dev/null && docker compose version &>/dev/null; then
    if docker compose ps --format json 2>/dev/null | grep -q '"Project":"isms"'; then
      info "Stopping Docker Compose project..."
      docker compose down || true
    fi
  fi

  if systemctl list-unit-files --type=service | grep -qw openisms.service || [[ -f /etc/systemd/system/openisms.service ]]; then
    info "Stopping and removing openisms systemd service..."
    systemctl stop openisms 2>/dev/null || true
    systemctl disable openisms 2>/dev/null || true
    rm -f /etc/systemd/system/openisms.service
    systemctl daemon-reload
  fi

  if [[ -d "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
    info "Removed install directory $INSTALL_DIR"
  fi

  if [[ -L /etc/nginx/sites-enabled/isms || -f /etc/nginx/sites-enabled/isms ]]; then
    rm -f /etc/nginx/sites-enabled/isms
    info "Removed nginx enabled symlink"
  fi
  if [[ -f /etc/nginx/sites-available/isms ]]; then
    rm -f /etc/nginx/sites-available/isms
    info "Removed nginx site configuration"
  fi

  info "Uninstall complete."
  exit 0
fi

###############################################################################
# Mode 1: Docker Compose
###############################################################################
if [[ "$MODE" == "1" ]]; then
  need_root
  check_docker

  info "Deploying with Docker Compose..."

  # Copy env if needed
  if [[ ! -f .env ]]; then
    if [[ -f .env.example ]]; then
      cp .env.example .env
      # Only for a new .env: an existing database keeps the password it was
      # initialised with.
      sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(gen_secret)|" .env
      warn ".env created from .env.example — edit it before production use!"
    else
      touch .env
    fi
  fi

  # Auto-generate strong secrets so the app doesn't boot with placeholders.
  ensure_env_secrets .env
  chmod 600 .env

  if [[ -z "${DOCKER_SETUP:-}" ]]; then
    echo ""
    echo "Choose Docker setup:"
    echo "  1) Full Setup (App + PostgreSQL/AGE) - Recommended for new deployments"
    echo "  2) Single Container (local build, requires external DB)"
    echo "  3) GHCR Pull (pre-built image from GitHub, requires external DB)"
    echo ""
    read -rp "Setup [1/2/3]: " DOCKER_SETUP
    DOCKER_SETUP="${DOCKER_SETUP:-1}"
  fi

  if [[ "$DOCKER_SETUP" == "1" ]]; then
    info "Starting full-stack deployment (building locally)..."
    docker compose up -d --build
  elif [[ "$DOCKER_SETUP" == "2" ]]; then
    # Single-container deployment requires an external PostgreSQL database
    echo ""
    read -rp "DATABASE_URL (postgres://user:pass@host:5432/db): " DB_URL
    if grep -q "DATABASE_URL=" .env; then
      sed -i "s|DATABASE_URL=.*|DATABASE_URL=${DB_URL}|" .env
    else
      echo "DATABASE_URL=${DB_URL}" >> .env
    fi
    info "Starting single-container deployment (local build)..."
    docker build -t ghcr.io/grcforge/openisms-app:local .
    ISMS_VERSION=local docker compose -f docker-compose.ghcr.single.yml up -d
  else
    # Pull pre-built image from GHCR — no local build required
    echo ""
    read -rp "DATABASE_URL (postgres://user:pass@host:5432/db): " DB_URL
    if grep -q "DATABASE_URL=" .env; then
      sed -i "s|DATABASE_URL=.*|DATABASE_URL=${DB_URL}|" .env
    else
      echo "DATABASE_URL=${DB_URL}" >> .env
    fi
    read -rp "ISMS version tag [latest]: " ISMS_VERSION
    ISMS_VERSION="${ISMS_VERSION:-latest}"
    export ISMS_VERSION
    info "Pulling ghcr.io/grcforge/openisms-app:${ISMS_VERSION} from GHCR..."
    docker compose -f docker-compose.ghcr.single.yml pull
    docker compose -f docker-compose.ghcr.single.yml up -d
  fi

  echo ""
  info "ISMS is starting up!"
  info "App (Frontend + API): http://localhost:8080"
  if [[ -n "$GENERATED_ADMIN_PASSWORD" ]]; then
    info "Initial login: admin@isms.local / ${GENERATED_ADMIN_PASSWORD}"
    info "(also stored as ADMIN_PASSWORD in .env — change it after first login)"
  else
    info "Initial login: admin@isms.local — password from your ADMIN_PASSWORD (.env);"
    info "if unset, check the container logs for the generated one-time password."
  fi
  echo ""
  exit 0
fi

###############################################################################
# Mode 2: Systemd (bare-metal)
###############################################################################
if [[ "$MODE" == "2" ]]; then
  need_root
  check_node

  # Check for nginx
  command -v nginx &>/dev/null || { apt-get update -qq && apt-get install -y nginx; }

  # Create service user
  if ! id "$SERVICE_USER" &>/dev/null; then
    useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
    info "Created system user: $SERVICE_USER"
  fi

  # Create install directory
  SOURCE_DIR="$(pwd)"
  mkdir -p "$INSTALL_DIR"
  copy_app_files
  [[ -f .env ]] && cp .env "$INSTALL_DIR/.env"
  [[ -f .env.example ]] && cp .env.example "$INSTALL_DIR/.env.example"

  # Build backend
  info "Installing backend dependencies..."
  cd "$INSTALL_DIR/backend" && npm ci --omit=dev
  cd -

  # Build frontend
  info "Building frontend..."
  build_frontend "$SOURCE_DIR"

  # Upload dir
  UPLOAD_DIR="${INSTALL_DIR}/uploads"
  mkdir -p "$UPLOAD_DIR"
  chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR" "$UPLOAD_DIR"
  # o+rX on dist alone is not enough: nginx (www-data) also needs the execute
  # (traverse) bit on every parent directory to even reach it. A restrictive
  # umask (027/077) leaves INSTALL_DIR/frontend at e.g. drwxr-x--- and nginx
  # gets 403 Forbidden despite dist/ itself being world-readable.
  chmod o+x "$INSTALL_DIR" "$INSTALL_DIR/frontend"
  chmod -R o+rX "$INSTALL_DIR/frontend/dist"

  # .env defaults
  ENV_FILE="$INSTALL_DIR/.env"
  if [[ ! -f "$ENV_FILE" ]]; then
    cp "$INSTALL_DIR/.env.example" "$ENV_FILE" 2>/dev/null || touch "$ENV_FILE"
    warn ".env not found — created at $ENV_FILE. Configure database settings before starting."
  fi

  # Auto-generate strong secrets so the service doesn't start with placeholders.
  ensure_env_secrets "$ENV_FILE"
  chown "$SERVICE_USER:$SERVICE_USER" "$ENV_FILE"
  restrict_private_files

  # Write systemd unit (shared with the update self-heal path)
  write_systemd_unit "$ENV_FILE" "$UPLOAD_DIR"

  # nginx config
  NGINX_CONF="/etc/nginx/sites-available/isms"
  cat > "$NGINX_CONF" <<'NGINXEOF'
server {
    listen 80;
    server_name _;

    root FRONTEND_DIST;
    index index.html;

    # Prevent caching of index.html
    location = /index.html {
        add_header Cache-Control "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0";
    }

    # Vite static chunks and media — matched by extension, not by directory name.
    # Using a regex here (instead of "location /static/" or "location /assets/")
    # prevents nginx's directory-redirect behaviour from turning SPA routes like
    # /assets or /reports into 404s when a same-named physical directory exists.
    location ~* \.(js|css|woff2?|ttf|otf|eot|png|jpe?g|gif|svg|ico|webp|map|gz|br)$ {
        try_files $uri =404;
        expires 1y;
        add_header Cache-Control "public, immutable";
    }

    # SPA routing — everything else falls back to index.html
    location / {
        try_files $uri /index.html;
    }

    # API proxy. "^~" keeps the extension regex above from claiming API paths
    # that end in .js or .css (Swagger UI).
    location ^~ /api/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 30M;
    }

    # MCP Server (Model Context Protocol) — HTTP/SSE transport
    # proxy_buffering off is required so SSE events reach the client immediately.
    location /mcp {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection '';
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 24h;
        chunked_transfer_encoding on;
        client_max_body_size 1M;
    }

    # SSE endpoint for legacy MCP transport
    location /sse {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection '';
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 24h;
        chunked_transfer_encoding on;
    }

    # OAuth/OIDC Discovery (RFC 8414 / RFC 9728) proxy — prevents index.html fallback
    location /.well-known {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
NGINXEOF

  FRONTEND_DIST="$INSTALL_DIR/frontend/dist"
  sed -i "s|FRONTEND_DIST|${FRONTEND_DIST}|g" "$NGINX_CONF"

  ln -sf "$NGINX_CONF" /etc/nginx/sites-enabled/isms 2>/dev/null || true
  rm -f /etc/nginx/sites-enabled/default 2>/dev/null || true

  # Enable & start
  systemctl daemon-reload
  systemctl enable openisms
  systemctl restart openisms
  nginx -t && systemctl enable nginx && systemctl restart nginx

  echo ""
  info "Installation complete!"
  info "Backend service: systemctl status openisms"
  info "Logs:            journalctl -u openisms -f"
  info "Frontend:        http://<server-ip>"
  info "Edit settings:   $ENV_FILE"
  warn "Don't forget to configure the database in $ENV_FILE!"
  echo ""
  exit 0
fi

error "Invalid mode: $MODE"
