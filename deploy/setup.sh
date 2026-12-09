#!/usr/bin/env bash
#
# 一键部署：Caddy（网关）+ Authelia（登录）+ 白板 app，全部跑在 docker compose 里。
#
# 用法：bash deploy/setup.sh [--no-pull]   # 交互式，缺什么问什么；--no-pull 跳过 git pull
#
# 免交互（同名环境变量优先于提示）：WHITEBOARD_DOMAIN AUTHELIA_DOMAIN TZ
#   CADDY_HTTP_PORT CADDY_HTTPS_PORT AUTHELIA_USERNAME AUTHELIA_DISPLAYNAME
#   AUTHELIA_EMAIL AUTHELIA_PASSWORD
#
# 幂等：已生成的密钥和账号不会覆盖，可反复执行。
set -euo pipefail

readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
readonly DEPLOY_DIR="${ROOT_DIR}/deploy"
readonly COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.yml"
readonly ENV_FILE="${DEPLOY_DIR}/.env"
readonly SECRETS_DIR="${DEPLOY_DIR}/secrets"
readonly USERS_FILE="${DEPLOY_DIR}/authelia/users.yml"
readonly AUTHELIA_IMAGE="authelia/authelia:4.39.28"
readonly SECRET_NAMES=(jwt_secret session_secret storage_encryption_key)
readonly SECRET_LENGTH=64
readonly DOMAIN_PATTERN='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
readonly EXPECTED_CONTAINERS=3

no_pull=0
for arg in "$@"; do
  case "$arg" in
    --no-pull) no_pull=1 ;;
    -h | --help) sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数：${arg}（--help 查看用法）" >&2; exit 1 ;;
  esac
done

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die() { printf '\n\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

ask() {
  local prompt="$1" default="$2" override="${3:-}" optional="${4:-0}" answer=""
  if [[ -n "$override" ]]; then
    printf '%s' "$override"
    return
  fi
  if [[ ! -t 0 ]]; then
    # optional=1：非交互终端直接用默认值，不阻塞自动化
    [[ "$optional" == "1" ]] && { printf '%s' "$default"; return; }
    die "非交互终端：请用环境变量提供「${prompt}」"
  fi
  read -r -p "    ${prompt}（默认 ${default}）: " answer
  printf '%s' "${answer:-$default}"
}

ask_password() {
  local override="${1:-}" first="" second=""
  if [[ -n "$override" ]]; then
    first="$override"
  else
    [[ -t 0 ]] || die "非交互终端：请用环境变量 AUTHELIA_PASSWORD 提供密码"
    read -r -s -p "    登录密码（至少 8 位，不回显）: " first
    printf '\n'
    read -r -s -p "    再输入一次: " second
    printf '\n'
    [[ "$first" == "$second" ]] || die "两次输入的密码不一致"
  fi
  # 终端粘贴会带进 CR / ESC 等控制符：悄悄剔除只会得到一个本人也登不进的密码，直接报错
  [[ "$first" != *[[:cntrl:]]* ]] || die "密码含控制字符（多半是粘贴带入），请手动逐字输入，或改用 AUTHELIA_PASSWORD"
  # 全角数字、中文等非 ASCII 密码可用，但登录时必须一字不差
  printf '%s' "$first" | LC_ALL=C grep -q '[^ -~]' && info "密码含非 ASCII 字符，登录时请使用完全相同的字符" >&2 || true
  printf '%s' "$first"
}

check_prereqs() {
  log "检查环境"
  command -v docker >/dev/null 2>&1 || die "未找到 docker"
  docker compose version >/dev/null 2>&1 || die "未找到 docker compose v2（docker compose version）"
  [[ -f "$COMPOSE_FILE" ]] || die "找不到 ${COMPOSE_FILE}，请在仓库目录内执行"
  info "docker 与 compose 就绪"
}

check_ports() {
  log "检查 ${CADDY_HTTP_PORT} / ${CADDY_HTTPS_PORT} 端口"
  # 重跑场景：本项目的 caddy 已经占着端口，不算冲突
  [[ -z "$(docker compose -f "$COMPOSE_FILE" ps -q caddy 2>/dev/null || true)" ]] \
    || { info "检测到本项目 caddy 已在运行，跳过端口检查"; return; }
  command -v ss >/dev/null 2>&1 || { info "未找到 ss，跳过端口检查"; return; }
  local busy
  busy="$(ss -ltnp 2>/dev/null | grep -E ":(${CADDY_HTTP_PORT}|${CADDY_HTTPS_PORT})[[:space:]]" || true)"
  if [[ -n "$busy" ]]; then
    while IFS= read -r line; do info "$line"; done <<<"$busy"
    die "请先释放 ${CADDY_HTTP_PORT} / ${CADDY_HTTPS_PORT}，再重新执行本脚本"
  fi
  info "${CADDY_HTTP_PORT} / ${CADDY_HTTPS_PORT} 空闲"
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
  local env_whiteboard="${WHITEBOARD_DOMAIN:-}" env_authelia="${AUTHELIA_DOMAIN:-}" env_tz="${TZ:-}"
  local env_http="${CADDY_HTTP_PORT:-}" env_https="${CADDY_HTTPS_PORT:-}" env_cookie="${COOKIE_DOMAIN:-}"
  if [[ -f "$ENV_FILE" ]]; then
    # shellcheck disable=SC1090
    source "$ENV_FILE"
  fi
  local whiteboard authelia tz http_port https_port cookie_domain port
  whiteboard="$(ask '白板域名' 'kanb.example.com' "${env_whiteboard:-${WHITEBOARD_DOMAIN:-}}")"
  authelia="$(ask '登录门户域名' "auth.${whiteboard}" "${env_authelia:-${AUTHELIA_DOMAIN:-}}")"
  tz="$(ask '时区' 'Asia/Shanghai' "${env_tz:-${TZ:-}}" 1)"
  http_port="$(ask 'Caddy 宿主机 HTTP 端口' '80' "${env_http:-${CADDY_HTTP_PORT:-}}")"
  https_port="$(ask 'Caddy 宿主机 HTTPS 端口' '443' "${env_https:-${CADDY_HTTPS_PORT:-}}")"
  cookie_domain="$(ask '会话 cookie 父域（须同时覆盖两个域名）' "${authelia#*.}" "${env_cookie:-${COOKIE_DOMAIN:-}}" 1)"
  [[ "$whiteboard" =~ $DOMAIN_PATTERN ]] || die "白板域名不合法：${whiteboard}"
  [[ "$authelia" =~ $DOMAIN_PATTERN ]] || die "登录门户域名不合法：${authelia}"
  [[ "$whiteboard" != "$authelia" ]] || die "白板域名与登录门户域名不能相同"
  for port in "$http_port" "$https_port"; do
    [[ "$port" =~ ^[0-9]+$ ]] && (( 10#$port >= 1 && 10#$port <= 65535 )) || die "端口不合法：${port}"
  done
  [[ "$http_port" != "$https_port" ]] || die "HTTP 与 HTTPS 端口不能相同"
  [[ "$whiteboard" == *".$cookie_domain" && "$authelia" == *".$cookie_domain" ]] || die "cookie 父域 ${cookie_domain} 必须同时覆盖 ${whiteboard} 与 ${authelia}"
  umask 077
  cat > "$ENV_FILE" <<EOF
WHITEBOARD_DOMAIN=${whiteboard}
AUTHELIA_DOMAIN=${authelia}
TZ=${tz}
CADDY_HTTP_PORT=${http_port}
CADDY_HTTPS_PORT=${https_port}
COOKIE_DOMAIN=${cookie_domain}
EOF
  info "已写入 ${ENV_FILE}"
  WHITEBOARD_DOMAIN="$whiteboard"
  AUTHELIA_DOMAIN="$authelia"
  CADDY_HTTP_PORT="$http_port"
  CADDY_HTTPS_PORT="$https_port"
  COOKIE_DOMAIN="$cookie_domain"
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
  # 模板注释里的示例哈希不算数：只看非注释行
  if [[ -f "$USERS_FILE" ]] && grep -v '^[[:space:]]*#' "$USERS_FILE" | grep -q '\$argon2'; then
    info "${USERS_FILE} 已有账号，跳过（新增账号请直接改这个文件后重启 authelia）"
    return
  fi
  local username displayname email password hash
  username="$(ask '登录用户名（字母数字）' 'admin' "${AUTHELIA_USERNAME:-}")"
  displayname="$(ask '显示名' "$username" "${AUTHELIA_DISPLAYNAME:-}")"
  email="$(ask '邮箱' "${username}@${WHITEBOARD_DOMAIN}" "${AUTHELIA_EMAIL:-}")"
  password="$(ask_password "${AUTHELIA_PASSWORD:-}")"
  [[ "$username" =~ ^[a-z0-9._-]{2,32}$ ]] || die "用户名只能用小写字母、数字、点、下划线、连字符"
  [[ "$displayname" != *"'"* && "$email" != *"'"* ]] || die "显示名和邮箱不能包含单引号"
  (( ${#password} >= 8 )) || die "密码至少 8 位"
  hash="$(generate_hash "$password")"
  umask 077
  cat > "$USERS_FILE" <<EOF
users:
  ${username}:
    displayname: '${displayname}'
    password: '${hash}'
    email: '${email}'
    groups: []
EOF
  info "已写入 ${USERS_FILE}（用户名 ${username}）"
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
  if [[ "$CADDY_HTTPS_PORT" != "443" ]]; then
    sed -e "s/__WHITEBOARD_DOMAIN__/${WHITEBOARD_DOMAIN}/g" \
        -e "s/__AUTHELIA_DOMAIN__/${AUTHELIA_DOMAIN}/g" \
        -e "s/__CADDY_HTTPS_PORT__/${CADDY_HTTPS_PORT}/g" \
        "${nginx_dir}/kanboard.conf.example" > "${nginx_dir}/kanboard.conf"
    info "已生成 nginx/kanboard.conf：拷到 /etc/nginx/sites-enabled/ 后 nginx -t && systemctl reload nginx"
  fi
}

start_stack() {
  log "启动容器"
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

print_summary() {
  log "部署完成"
  cat <<EOF
    白板：https://${WHITEBOARD_DOMAIN}    登录门户：https://${AUTHELIA_DOMAIN}
    Cloudflare：两个域名 A 记录指向本机并开启代理；SSL/TLS 加密模式 = Full
    常用命令：docker compose -f deploy/docker-compose.yml logs -f
              docker compose -f deploy/docker-compose.yml restart authelia   # 改 users.yml 后
    数据在命名卷 kanboard_app-data，宿主机 server/data 不会自动迁移
EOF
  [[ "$CADDY_HTTPS_PORT" == "443" ]] || info "前置网关需把 443 转发到 https://127.0.0.1:${CADDY_HTTPS_PORT}，并原样透传 Host"
}

main() {
  check_prereqs
  pull_code
  write_env
  check_ports
  ensure_secrets
  ensure_account
  render_configs
  start_stack
  wait_for_services
  print_summary
}

main
