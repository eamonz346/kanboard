#!/usr/bin/env bash
#
# 一键部署：Caddy（网关）+ Authelia（登录）+ 白板 app 跑在 docker compose 里，
# 并自动安装依赖、生成自签证书、配置宿主机 nginx 反代。clone 仓库后直接运行即可。
#
# 用法：bash deploy/setup.sh [--no-pull]     完整部署（已有账号会跳过）
#       bash deploy/setup.sh --add-user      只新增一个登录账号并重启 authelia
#
# 交互提问（同名环境变量可覆盖，便于非交互部署）：
#   BASE_DOMAIN                          主域名，必填、无默认值，例如 zhiyin.monster
#   WHITEBOARD_SUB / AUTHELIA_SUB        白板 / 登录门户子域，默认 kanboard / auth
#   COOKIE_DOMAIN                        会话 cookie 父域，默认取两个域名的公共后缀
#   TZ                                   时区，默认 Asia/Shanghai
#   CADDY_HTTP_PORT / CADDY_HTTPS_PORT   Caddy 宿主机端口，默认各随机取一个空闲端口
#   AUTHELIA_USERNAME / AUTHELIA_DISPLAYNAME / AUTHELIA_EMAIL / AUTHELIA_PASSWORD
#   SKIP_NGINX=1                         不配置宿主机 nginx（此时 Caddy 可直接用 80/443）
#   NGINX_SITE_DIR / CERT_FILE / KEY_FILE   非标准布局时覆盖默认路径
#
# 幂等：已有的 .env、密钥、账号、证书都不会被覆盖，可反复执行。
set -euo pipefail

readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly DEPLOY_DIR="${ROOT_DIR}/deploy"
readonly COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.yml"
readonly ENV_FILE="${DEPLOY_DIR}/.env"
readonly SECRETS_DIR="${DEPLOY_DIR}/secrets"
readonly USERS_FILE="${DEPLOY_DIR}/authelia/users.yml"
readonly NGINX_CONF="${DEPLOY_DIR}/nginx/kanboard.conf"
readonly AUTHELIA_IMAGE="authelia/authelia:4.39.28"
readonly SECRET_NAMES=(jwt_secret session_secret storage_encryption_key)
readonly SECRET_LENGTH=64
readonly DOMAIN_PATTERN='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
readonly SUBDOMAIN_PATTERN='^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'
readonly EXPECTED_CONTAINERS=3
readonly PORT_MIN=20000
readonly PORT_MAX=60000
readonly CERT_FILE="${CERT_FILE:-/etc/ssl/certs/kanboard.crt}"
readonly KEY_FILE="${KEY_FILE:-/etc/ssl/private/kanboard.key}"
readonly NGINX_SITE_DIR="${NGINX_SITE_DIR:-}"

# root 直接执行；非 root 用 sudo。测试时可显式传 SUDO= 关闭提权。
if [[ -z "${SUDO+x}" ]]; then
  if [[ "$(id -u)" -eq 0 ]]; then
    SUDO=""
  else
    command -v sudo >/dev/null 2>&1 || { echo "需要 root 或 sudo 权限" >&2; exit 1; }
    SUDO="sudo"
  fi
fi

no_pull=0
add_user_mode=0
account_written=0
for arg in "$@"; do
  case "$arg" in
    --no-pull) no_pull=1 ;;
    --add-user) add_user_mode=1 ;;
    -h | --help) sed -n '2,21p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数：${arg}（--help 查看用法）" >&2; exit 1 ;;
  esac
done

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die() { printf '\n\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

ask() {
  # 有默认值的问题：非交互时直接用默认值；没有默认值的（如主域名）必须由环境变量提供；
  # 第 4 个参数为 1 表示可以留空（邮箱），非交互时返回空串
  local prompt="$1" default="$2" override="${3:-}" allow_empty="${4:-0}" answer="" hint=""
  if [[ -n "$override" ]]; then
    printf '%s' "$override"
    return
  fi
  if [[ -n "$default" ]]; then
    if [[ ! -t 0 ]]; then
      printf '%s' "$default"
      return
    fi
    hint="（默认 ${default}）"
  elif [[ ! -t 0 ]]; then
    if [[ "$allow_empty" == "1" ]]; then
      printf ''
      return
    fi
    die "非交互终端：请用环境变量提供「${prompt}」"
  fi
  read -r -p "    ${prompt}${hint}: " answer
  printf '%s' "${answer:-$default}"
}

ask_password() {
  local override="${1:-}" first="" second=""
  if [[ -n "$override" ]]; then
    first="$override"
  else
    [[ -t 0 ]] || die "非交互终端：请用环境变量 AUTHELIA_PASSWORD 提供密码"
    read -r -s -p "    登录密码（至少 8 位，不回显）: " first
    # 换行必须写 stderr：本函数的 stdout 会被 password="$(ask_password ...)" 捕获，
    # 写错流就会把换行一起哈希进密码，导致网页登录永远提示密码错误
    printf '\n' >&2
    read -r -s -p "    再输入一次: " second
    printf '\n' >&2
    [[ "$first" == "$second" ]] || die "两次输入的密码不一致"
  fi
  # 终端粘贴会带进 CR / ESC 等控制符：悄悄剔除只会得到一个本人也登不进的密码，直接报错
  [[ "$first" != *[[:cntrl:]]* ]] || die "密码含控制字符（多半是粘贴带入），请手动逐字输入，或改用 AUTHELIA_PASSWORD"
  # 全角数字、中文等非 ASCII 密码可用，但登录时必须一字不差
  printf '%s' "$first" | LC_ALL=C grep -q '[^ -~]' && info "密码含非 ASCII 字符，登录时请使用完全相同的字符" >&2 || true
  printf '%s' "$first"
}

apt_install() {
  $SUDO apt-get update -qq
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@"
}

start_service() {
  command -v systemctl >/dev/null 2>&1 || return 0
  $SUDO systemctl enable --now "$1" >/dev/null 2>&1 || true
}

ensure_dependencies() {
  log "检查依赖"
  command -v apt-get >/dev/null 2>&1 \
    || die "仅支持 Debian / Ubuntu（未找到 apt-get）；其它系统请手动装好 docker、nginx、openssl 后重试"
  local missing=()
  command -v curl >/dev/null 2>&1 || missing+=(curl)
  command -v openssl >/dev/null 2>&1 || missing+=(openssl)
  command -v ss >/dev/null 2>&1 || missing+=(iproute2)
  if [[ "${SKIP_NGINX:-0}" != "1" ]]; then
    command -v nginx >/dev/null 2>&1 || missing+=(nginx)
  fi
  if (( ${#missing[@]} > 0 )); then
    info "安装缺失依赖：${missing[*]}"
    apt_install "${missing[@]}"
  fi
  if ! command -v docker >/dev/null 2>&1; then
    info "安装 Docker（官方 get.docker.com 脚本）"
    curl -fsSL https://get.docker.com | $SUDO sh
  fi
  if ! docker compose version >/dev/null 2>&1; then
    info "安装 docker compose 插件"
    apt_install docker-compose-plugin
  fi
  start_service docker
  command -v ss >/dev/null 2>&1 \
    || die "未找到 ss（iproute2），无法扫描端口；请手动指定 CADDY_HTTP_PORT / CADDY_HTTPS_PORT"
  docker compose version >/dev/null 2>&1 || die "docker compose v2 不可用，请检查 Docker 安装"
  if [[ "${SKIP_NGINX:-0}" != "1" ]]; then
    command -v nginx >/dev/null 2>&1 || die "nginx 安装失败"
    start_service nginx
  fi
  info "依赖就绪"
}

port_in_use() {
  ss -ltn 2>/dev/null | awk 'NR>1 {print $4}' | grep -qE ":${1}\$"
}

random_free_port() {
  local exclude="${1:-}" port i
  for i in $(seq 60); do
    port=$(( RANDOM % (PORT_MAX - PORT_MIN + 1) + PORT_MIN ))
    if [[ "$port" == "$exclude" ]]; then
      continue
    fi
    if ! port_in_use "$port"; then
      printf '%s' "$port"
      return
    fi
  done
  die "连续 60 次都没找到空闲端口，请手动指定 CADDY_HTTP_PORT / CADDY_HTTPS_PORT"
}

common_suffix() {
  local left="$1" right="$2" out="" i li ri
  local -a la lb
  IFS='.' read -r -a la <<<"$left"
  IFS='.' read -r -a lb <<<"$right"
  for (( i = 1; i <= ${#la[@]} && i <= ${#lb[@]}; i++ )); do
    li=$(( ${#la[@]} - i ))
    ri=$(( ${#lb[@]} - i ))
    if [[ "${la[li]}" == "${lb[ri]}" ]]; then
      out="${la[li]}.${out}"
    else
      break
    fi
  done
  out="${out%.}"
  [[ -n "$out" ]] || die "无法推导 cookie 父域（${left} 与 ${right} 没有公共后缀），请设置 COOKIE_DOMAIN"
  printf '%s' "$out"
}

pull_code() {
  if (( no_pull == 1 )); then
    info "已跳过 git pull"
    return
  fi
  log "拉取最新代码"
  git -C "$ROOT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || { info "不是 git 仓库，跳过"; return; }
  git -C "$ROOT_DIR" pull --ff-only || info "git pull 失败（可能有本地改动），继续使用当前代码"
}

write_env() {
  log "配置域名与端口"
  # 优先级：外部环境变量 > 已有 .env > 交互输入 / 默认值
  local env_base="${BASE_DOMAIN:-}" env_wsub="${WHITEBOARD_SUB:-}" env_asub="${AUTHELIA_SUB:-}"
  local env_tz="${TZ:-}" env_http="${CADDY_HTTP_PORT:-}" env_https="${CADDY_HTTPS_PORT:-}"
  local env_cookie="${COOKIE_DOMAIN:-}"
  if [[ -f "$ENV_FILE" ]]; then
    # shellcheck disable=SC1090
    source "$ENV_FILE"
  fi
  local base wsub asub whiteboard authelia cookie_domain tz http_port https_port port

  if [[ -n "${WHITEBOARD_DOMAIN:-}" && -n "${AUTHELIA_DOMAIN:-}" ]]; then
    # 已有完整域名：沿用，重跑不换域名（否则 nginx、证书、防火墙都要跟着改）
    whiteboard="$WHITEBOARD_DOMAIN"
    authelia="$AUTHELIA_DOMAIN"
    base="${BASE_DOMAIN:-$(common_suffix "$whiteboard" "$authelia")}"
    wsub="${WHITEBOARD_SUB:-${whiteboard%%.*}}"
    asub="${AUTHELIA_SUB:-${authelia%%.*}}"
    info "沿用已有域名：${whiteboard} / ${authelia}"
  else
    base="$(ask '主域名（必填，例如 example.com）' '' "$env_base")"
    [[ -n "$base" ]] || die "主域名不能为空（非交互时请设置 BASE_DOMAIN）"
    wsub="$(ask '白板子域' 'kanboard' "$env_wsub")"
    asub="$(ask '登录门户子域' 'auth' "$env_asub")"
    whiteboard="${wsub}.${base}"
    authelia="${asub}.${base}"
  fi
  [[ "$base" =~ $DOMAIN_PATTERN ]] || die "主域名不合法：${base}"
  [[ "$wsub" =~ $SUBDOMAIN_PATTERN ]] || die "白板子域不合法：${wsub}"
  [[ "$asub" =~ $SUBDOMAIN_PATTERN ]] || die "登录门户子域不合法：${asub}"
  [[ "$whiteboard" != "$authelia" ]] || die "白板域名与登录门户域名不能相同"

  cookie_domain="$(ask '会话 cookie 父域（须同时覆盖两个域名）' "$(common_suffix "$whiteboard" "$authelia")" "${env_cookie:-${COOKIE_DOMAIN:-}}")"
  [[ "$cookie_domain" == *.* ]] || die "cookie 父域 ${cookie_domain} 不合法（至少两级域名），请手动设置 COOKIE_DOMAIN"
  [[ "$whiteboard" == *".$cookie_domain" && "$authelia" == *".$cookie_domain" ]] \
    || die "cookie 父域 ${cookie_domain} 必须同时覆盖 ${whiteboard} 与 ${authelia}"

  tz="$(ask '时区' "${TZ:-Asia/Shanghai}" "$env_tz")"

  # 端口：已有配置沿用；否则扫描空闲端口，给两个随机默认值
  http_port="${env_http:-${CADDY_HTTP_PORT:-}}"
  https_port="${env_https:-${CADDY_HTTPS_PORT:-}}"
  if [[ -z "$http_port" || -z "$https_port" ]]; then
    local suggest_http suggest_https
    suggest_http="$(random_free_port)"
    suggest_https="$(random_free_port "$suggest_http")"
    info "已扫描空闲端口：HTTP ${suggest_http} / HTTPS ${suggest_https}（回车即采用）"
    [[ -n "$http_port" ]] || http_port="$(ask 'Caddy 宿主机 HTTP 端口' "$suggest_http")"
    [[ -n "$https_port" ]] || https_port="$(ask 'Caddy 宿主机 HTTPS 端口' "$suggest_https")"
  fi
  for port in "$http_port" "$https_port"; do
    [[ "$port" =~ ^[0-9]+$ ]] && (( 10#$port >= 1 && 10#$port <= 65535 )) || die "端口不合法：${port}"
  done
  [[ "$http_port" != "$https_port" ]] || die "HTTP 与 HTTPS 端口不能相同"
  if [[ "${SKIP_NGINX:-0}" != "1" ]]; then
    [[ "$http_port" != 80 && "$http_port" != 443 && "$https_port" != 80 && "$https_port" != 443 ]] \
      || die "宿主机 nginx 要占用 80/443，Caddy 请另选端口（或设 SKIP_NGINX=1 让 Caddy 直接对外）"
  fi

  umask 077
  cat > "$ENV_FILE" <<EOF
BASE_DOMAIN=${base}
WHITEBOARD_SUB=${wsub}
AUTHELIA_SUB=${asub}
WHITEBOARD_DOMAIN=${whiteboard}
AUTHELIA_DOMAIN=${authelia}
COOKIE_DOMAIN=${cookie_domain}
TZ=${tz}
CADDY_HTTP_PORT=${http_port}
CADDY_HTTPS_PORT=${https_port}
EOF
  info "已写入 ${ENV_FILE}"
  BASE_DOMAIN="$base"
  WHITEBOARD_SUB="$wsub"
  AUTHELIA_SUB="$asub"
  WHITEBOARD_DOMAIN="$whiteboard"
  AUTHELIA_DOMAIN="$authelia"
  COOKIE_DOMAIN="$cookie_domain"
  TZ="$tz"
  CADDY_HTTP_PORT="$http_port"
  CADDY_HTTPS_PORT="$https_port"
}

check_ports() {
  log "检查 ${CADDY_HTTP_PORT} / ${CADDY_HTTPS_PORT} 端口"
  [[ -z "$(docker compose -f "$COMPOSE_FILE" ps -q caddy 2>/dev/null || true)" ]] \
    || { info "检测到本项目 caddy 已在运行，跳过端口检查"; return; }
  local port
  for port in "$CADDY_HTTP_PORT" "$CADDY_HTTPS_PORT"; do
    if port_in_use "$port"; then
      die "端口 ${port} 已被占用，请换一个（或先释放它）后重跑"
    fi
  done
  info "端口空闲"
}

ensure_secrets() {
  log "准备 Authelia 密钥"
  mkdir -p "$SECRETS_DIR"
  chmod 700 "$SECRETS_DIR"
  local name file value err re='^[A-Za-z0-9]{20,}$'
  for name in "${SECRET_NAMES[@]}"; do
    file="${SECRETS_DIR}/${name}.txt"
    if [[ -s "$file" ]] && grep -qE "$re" "$file"; then
      info "${name}.txt 已存在，跳过"
      continue
    fi
    # authelia crypto rand 的输出是 "Random Value: <值>"，只取冒号后的值
    err="$(mktemp)"
    value="$(docker run --rm "$AUTHELIA_IMAGE" authelia crypto rand --length "$SECRET_LENGTH" 2>"$err" \
      | sed -n 's/^Random Value: //p' | head -1 || true)"
    [[ "$value" =~ $re ]] || { cat "$err" >&2; rm -f "$err"; die "生成 ${name} 失败（docker 能拉取 ${AUTHELIA_IMAGE} 吗？）"; }
    rm -f "$err"
    printf '%s' "$value" > "$file"
    chmod 600 "$file"
    info "${name}.txt 已生成"
  done
}

generate_hash() {
  # 密码与哈希都放进只读挂载的临时目录，由容器内读取，避免明文出现在宿主机进程列表
  local password="$1" dir out hash
  dir="$(mktemp -d)"
  printf '%s' "$password" > "${dir}/pw"
  # 输出是 "Digest: $argon2id$..."，取第一个以 $argon2 开头的片段；失败时把容器输出打出来
  out="$(docker run --rm -v "${dir}:/auth:ro" --entrypoint sh "$AUTHELIA_IMAGE" \
    -c 'authelia crypto hash generate argon2 --password "$(cat /auth/pw)" --no-confirm' 2>&1 | tr -d '\r' || true)"
  hash="$(grep -oE '\$argon2[^[:space:]]+' <<<"$out" | head -1 || true)"
  [[ -n "$hash" ]] || { printf '%s\n' "$out" >&2; rm -rf "$dir"; die "生成密码哈希失败（上方是容器输出）"; }
  # 自检：哈希必须能被同一密码校验通过，否则宁可失败也不写入一个登不进的账号
  printf '%s' "$hash" > "${dir}/hash"
  out="$(docker run --rm -v "${dir}:/auth:ro" --entrypoint sh "$AUTHELIA_IMAGE" \
    -c 'authelia crypto hash validate --password "$(cat /auth/pw)" -- "$(cat /auth/hash)"' 2>&1 | tr -d '\r' || true)"
  rm -rf "$dir"
  grep -q 'password matches the digest' <<<"$out" \
    || { printf '%s\n' "$out" >&2; die "哈希自检失败（上方是容器输出），未写入 users.yml"; }
  printf '%s' "$hash"
}

ensure_account() {
  log "准备登录账号"
  # 模板注释里的示例哈希不算数：只看非注释行（用 awk 单进程判断，避免 grep -q 提前关闭管道触发 pipefail）
  if [[ -f "$USERS_FILE" ]] && awk '!/^[[:space:]]*#/ && /\$argon2/ { found = 1 } END { exit !found }' "$USERS_FILE"; then
    info "${USERS_FILE} 已有账号，跳过（新增账号请用 bash deploy/setup.sh --add-user）"
    return
  fi
  local username displayname email password hash
  username="$(ask '登录用户名（字母数字）' 'admin' "${AUTHELIA_USERNAME:-}")"
  displayname="$(ask '显示名' "$username" "${AUTHELIA_DISPLAYNAME:-}")"
  # 邮箱可选：Authelia 用户库只要求 password 与 displayname，留空就不写这一行
  email="$(ask "邮箱（可留空跳过，建议 ${username}@${BASE_DOMAIN}）" '' "${AUTHELIA_EMAIL:-}" 1)"
  password="$(ask_password "${AUTHELIA_PASSWORD:-}")"
  # 兜底：命令替换捕获到的密码一旦混入换行等控制符，网页上根本输不出来，绝不能写进 users.yml
  [[ "$password" != *[[:cntrl:]]* ]] || die "密码含控制字符（多半是粘贴带入或终端换行），未写入 users.yml"
  [[ "$username" =~ ^[a-z0-9._-]{2,32}$ ]] || die "用户名只能用小写字母、数字、点、下划线、连字符"
  [[ "$displayname" != *"'"* && "$email" != *"'"* ]] || die "显示名和邮箱不能包含单引号"
  if [[ -n "$email" ]]; then
    [[ "$email" == *@* && "$email" != *[[:space:]]* ]] || die "邮箱格式不合法：${email}（留空即可跳过）"
  fi
  (( ${#password} >= 8 )) || die "密码至少 8 位"
  hash="$(generate_hash "$password")"
  write_user_entry "$username" "$displayname" "$email" "$hash" 1
  account_written=1
  info "已写入 ${USERS_FILE}（用户名 ${username}${email:+，邮箱 ${email}}）"
}

# 把一个账号块写进 users.yml；第 5 个参数为 1 时重建整个文件（首次部署），否则追加到末尾
write_user_entry() {
  local username="$1" displayname="$2" email="$3" hash="$4" recreate="${5:-0}"
  umask 077
  # 文件不存在时必须先写 users: 头；模板默认的 users: {} 直接追加同样会变成非法 YAML
  if [[ "$recreate" == "1" || ! -f "$USERS_FILE" ]]; then
    printf 'users:\n' > "$USERS_FILE"
  elif grep -qE '^users:[[:space:]]*\{[[:space:]]*\}[[:space:]]*$' "$USERS_FILE"; then
    sed -i 's/^users:[[:space:]]*{[[:space:]]*}[[:space:]]*$/users:/' "$USERS_FILE"
  fi
  {
    printf '  %s:\n' "$username"
    printf "    displayname: '%s'\n" "$displayname"
    printf "    password: '%s'\n" "$hash"
    if [[ -n "$email" ]]; then
      printf "    email: '%s'\n" "$email"
    fi
    printf '    groups: []\n'
  } >> "$USERS_FILE"
}

# authentication_backend.file.watch 为 false：users.yml 只在容器启动时加载，
# 而 docker compose up 对配置未变的容器不会重启，所以改完账号必须显式重启一次
restart_authelia() {
  if [[ -z "$(docker compose -f "$COMPOSE_FILE" ps -q authelia 2>/dev/null || true)" ]]; then
    info "authelia 未在运行，跳过重启（下次启动会读取新的 users.yml）"
    return
  fi
  docker compose -f "$COMPOSE_FILE" restart authelia >/dev/null
  info "已重启 authelia，账号变更立即生效"
}

# 只做账号相关的事：不装依赖、不拉代码、不动域名端口与 nginx，适合日常加人
add_user() {
  log "新增登录账号"
  command -v docker >/dev/null 2>&1 || die "未找到 docker，无法生成密码哈希"
  local username displayname email password hash
  username="$(ask '登录用户名（字母数字）' '' "${AUTHELIA_USERNAME:-}")"
  displayname="$(ask '显示名' "$username" "${AUTHELIA_DISPLAYNAME:-}")"
  email="$(ask '邮箱（可留空跳过）' '' "${AUTHELIA_EMAIL:-}" 1)"
  password="$(ask_password "${AUTHELIA_PASSWORD:-}")"
  # 兜底：命令替换捕获到的密码一旦混入换行等控制符，网页上根本输不出来，绝不能写进 users.yml
  [[ "$password" != *[[:cntrl:]]* ]] || die "密码含控制字符（多半是粘贴带入或终端换行），未写入 users.yml"
  [[ "$username" =~ ^[a-z0-9._-]{2,32}$ ]] || die "用户名只能用小写字母、数字、点、下划线、连字符"
  [[ "$displayname" != *"'"* && "$email" != *"'"* ]] || die "显示名和邮箱不能包含单引号"
  if [[ -n "$email" ]]; then
    [[ "$email" == *@* && "$email" != *[[:space:]]* ]] || die "邮箱格式不合法：${email}（留空即可跳过）"
  fi
  (( ${#password} >= 8 )) || die "密码至少 8 位"
  if [[ -f "$USERS_FILE" ]]; then
    grep -q '^users:' "$USERS_FILE" \
      || die "${USERS_FILE} 结构异常（应以 users: 开头），请先手动修正"
    if grep -q "^  ${username}:" "$USERS_FILE"; then
      die "账号 ${username} 已存在；改密码请直接编辑 ${USERS_FILE} 后重启 authelia"
    fi
  fi
  hash="$(generate_hash "$password")"
  write_user_entry "$username" "$displayname" "$email" "$hash" 0
  info "已新增账号 ${username}${email:+（邮箱 ${email}）}，写入 ${USERS_FILE}"
  restart_authelia
}

render_configs() {
  log "生成配置文件"
  local authelia_dir="${DEPLOY_DIR}/authelia" nginx_dir="${DEPLOY_DIR}/nginx"
  [[ -f "${authelia_dir}/configuration.yml.example" ]] || die "找不到 ${authelia_dir}/configuration.yml.example"
  sed -e "s/__WHITEBOARD_DOMAIN__/${WHITEBOARD_DOMAIN}/g" \
      -e "s/__AUTHELIA_DOMAIN__/${AUTHELIA_DOMAIN}/g" \
      -e "s/__COOKIE_DOMAIN__/${COOKIE_DOMAIN}/g" \
      "${authelia_dir}/configuration.yml.example" > "${authelia_dir}/configuration.yml"
  [[ -s "${authelia_dir}/configuration.yml" ]] && ! grep -q '__' "${authelia_dir}/configuration.yml" \
    || die "渲染出的 configuration.yml 为空或仍有占位符，请检查 ${authelia_dir}"
  if [[ "${SKIP_NGINX:-0}" != "1" ]]; then
    sed -e "s/__WHITEBOARD_DOMAIN__/${WHITEBOARD_DOMAIN}/g" \
        -e "s/__AUTHELIA_DOMAIN__/${AUTHELIA_DOMAIN}/g" \
        -e "s/__CADDY_HTTPS_PORT__/${CADDY_HTTPS_PORT}/g" \
        "${nginx_dir}/kanboard.conf.example" > "$NGINX_CONF"
    [[ -s "$NGINX_CONF" ]] || die "渲染 nginx 配置失败"
  fi
}

start_stack() {
  log "构建并启动容器"
  docker compose -f "$COMPOSE_FILE" up -d --build
}

wait_for_services() {
  log "等待服务就绪"
  local attempt ids states total running bad
  for attempt in 1 2 3 4 5 6; do
    sleep 5
    ids="$(docker compose -f "$COMPOSE_FILE" ps -a -q 2>/dev/null || true)"
    [[ -n "$ids" ]] || continue
    # shellcheck disable=SC2086
    states="$(docker inspect --format '{{.Name}} {{.State.Status}}' $ids 2>/dev/null || true)"
    total="$(grep -c . <<<"$states" || true)"
    running="$(grep -c ' running$' <<<"$states" || true)"
    bad="$(grep -vE ' (running|created)$' <<<"$states" || true)"
    if [[ -n "$bad" ]]; then
      info "异常容器：$(tr '\n' ' ' <<<"$bad")"
      docker compose -f "$COMPOSE_FILE" logs --tail=40 || true
      ls -l "${DEPLOY_DIR}/authelia" >&2 || true
      docker compose -f "$COMPOSE_FILE" logs authelia 2>/dev/null | grep -q 'encryption key does not appear to be valid' \
        && info "Authelia 数据库与存储加密密钥不匹配：删除 deploy/authelia/db.sqlite3* 后重跑（会丢失会话与二次验证数据）" || true
      die "启动失败，请按上方日志排查后重新执行本脚本"
    fi
    if (( total >= EXPECTED_CONTAINERS && running >= EXPECTED_CONTAINERS )); then
      info "app / authelia / caddy 均在运行"
      return
    fi
  done
  docker compose -f "$COMPOSE_FILE" logs --tail=40 || true
  die "等待 30 秒后服务仍未全部就绪，请按上方日志排查"
}

ensure_certificate() {
  if [[ -s "$CERT_FILE" && -s "$KEY_FILE" ]]; then
    info "证书已存在，跳过生成：${CERT_FILE}"
    return
  fi
  command -v openssl >/dev/null 2>&1 || die "未找到 openssl，无法生成自签证书"
  $SUDO mkdir -p "$(dirname "$CERT_FILE")" "$(dirname "$KEY_FILE")"
  info "生成自签证书（含两个域名的 SAN；Cloudflare Full 模式不校验源站证书）"
  $SUDO openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout "$KEY_FILE" -out "$CERT_FILE" \
    -subj "/CN=${WHITEBOARD_DOMAIN}" \
    -addext "subjectAltName=DNS:${WHITEBOARD_DOMAIN},DNS:${AUTHELIA_DOMAIN}" >/dev/null 2>&1 \
    || die "生成自签证书失败（openssl 需要 1.1.1 以上才支持 -addext）"
  $SUDO chmod 600 "$KEY_FILE"
  info "已生成 ${CERT_FILE}（Full (strict) 需要换成 Cloudflare Origin CA 证书）"
}

setup_nginx() {
  if [[ "${SKIP_NGINX:-0}" == "1" ]]; then
    info "SKIP_NGINX=1：跳过宿主机 nginx，Caddy 直接对外（${CADDY_HTTP_PORT}/${CADDY_HTTPS_PORT}）"
    return
  fi
  log "配置宿主机 nginx 反代"
  local site_dir="$NGINX_SITE_DIR" target backup="" test_out dup
  if [[ -z "$site_dir" ]]; then
    if [[ -d /etc/nginx/sites-enabled ]]; then
      site_dir="/etc/nginx/sites-enabled"
    else
      site_dir="/etc/nginx/conf.d"
    fi
  fi
  [[ -d "$site_dir" ]] || die "找不到 nginx 站点目录 ${site_dir}，请用 NGINX_SITE_DIR 指定"
  target="${site_dir}/kanboard.conf"
  if [[ -f "$target" ]]; then
    backup="${target}.bak.$(date +%Y%m%d%H%M%S)"
    $SUDO cp "$target" "$backup"
    info "已备份现有配置：${backup}"
  fi
  ensure_certificate
  $SUDO cp "$NGINX_CONF" "$target"
  # 其它站点已定义同名 map 时去掉本配置的 map 段，否则 nginx 报 duplicate
  dup="$($SUDO grep -rls 'map \$http_upgrade \$connection_upgrade' "$site_dir" 2>/dev/null | grep -v 'kanboard.conf' | head -1 || true)"
  if [[ -n "$dup" ]]; then
    info "检测到 ${dup} 已定义同名 map，去掉本配置里的 map 段"
    $SUDO sed -i '/^map \$http_upgrade \$connection_upgrade {/,/^}/d' "$target"
  fi
  if ! test_out="$($SUDO nginx -t 2>&1)"; then
    printf '%s\n' "$test_out" >&2
    if [[ -n "$backup" ]]; then
      $SUDO cp "$backup" "$target"
    else
      $SUDO rm -f "$target"
    fi
    die "nginx 配置校验失败，已还原 ${target}；容器仍在运行，修正后重跑本脚本"
  fi
  printf '%s\n' "$test_out" | grep -q 'protocol options redefined' \
    && info "忽略 protocol options 警告（其它站点也监听 443）" || true
  $SUDO systemctl reload nginx 2>/dev/null || $SUDO nginx -s reload || die "nginx 重载失败"
  info "nginx 已就绪：https://${WHITEBOARD_DOMAIN} → 127.0.0.1:${CADDY_HTTPS_PORT}"
}

verify_gateway() {
  log "验证网关"
  local url code
  if [[ "${SKIP_NGINX:-0}" == "1" ]]; then
    url="https://127.0.0.1:${CADDY_HTTPS_PORT}/"
  else
    url="https://127.0.0.1/"
  fi
  code="$(curl -sk -o /dev/null -w '%{http_code} %{redirect_url}' -H "Host: ${WHITEBOARD_DOMAIN}" "$url" || true)"
  info "GET ${url}（Host: ${WHITEBOARD_DOMAIN}）→ ${code:-无响应}"
  case "$code" in
    30*) info "网关正常：未登录会跳转到登录门户" ;;
    *) info "未拿到跳转，请确认 nginx 已重载、域名已解析到本机" ;;
  esac
}

print_summary() {
  log "部署完成"
  cat <<EOF
    白板：https://${WHITEBOARD_DOMAIN}
    登录门户：https://${AUTHELIA_DOMAIN}
    证书：自签 ${CERT_FILE}（Cloudflare SSL/TLS 需为 Full；Full (strict) 要换 Cloudflare Origin CA）
    Cloudflare：两个域名 A 记录指向本机并开启代理
    常用命令：docker compose -f deploy/docker-compose.yml logs -f
              新增账号：bash deploy/setup.sh --add-user
              改 users.yml 后：docker compose -f deploy/docker-compose.yml restart authelia
    数据在命名卷 kanboard_app-data，宿主机 server/data 不会自动迁移
EOF
}

main() {
  if (( add_user_mode == 1 )); then
    add_user
    return
  fi
  ensure_dependencies
  pull_code
  write_env
  check_ports
  ensure_secrets
  ensure_account
  render_configs
  start_stack
  wait_for_services
  if (( account_written == 1 )); then
    restart_authelia
  fi
  setup_nginx
  verify_gateway
  print_summary
}

main
