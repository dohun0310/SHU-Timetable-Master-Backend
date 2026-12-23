#!/bin/sh
set -eu

: "${RELEASE_IMAGE:?RELEASE_IMAGE is required}"

CONTAINER_NAME="${CONTAINER_NAME:-shu-timetable-master-backend}"
CANDIDATE_NAME="${CANDIDATE_NAME:-${CONTAINER_NAME}-candidate}"
HOST_PORT="${HOST_PORT:-8971}"
ALT_PORT="${ALT_PORT:-8981}"
CONTAINER_PORT="${CONTAINER_PORT:-3000}"
NGINX_SERVICE="${NGINX_SERVICE:-${CONTAINER_NAME}}"
NETWORK_ALIAS="${NETWORK_ALIAS:-${CONTAINER_NAME}}"
UPSTREAM_FILE="${UPSTREAM_FILE:-/etc/nginx/upstream/${NGINX_SERVICE}.conf}"
SWITCH_COMMAND="${SWITCH_COMMAND:-sudo -n /usr/local/sbin/nginx-switch-upstream}"
HEALTH_ATTEMPTS="${HEALTH_ATTEMPTS:-30}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-2}"
# reload 직후에도 이전 워커가 남아 기존 연결을 처리한다.
DRAIN_SECONDS="${DRAIN_SECONDS:-10}"
# 스모크 테스트에서 실제 응답을 확인할 경로 목록(공백으로 구분)
SMOKE_PATHS="${SMOKE_PATHS:-/api/meta /api/courses}"
# 전환한 뒤 Nginx를 거쳐 한 번 요청할 공개 주소. 비어 있으면 이 확인을 건너뛴다.
NGINX_CHECK_URL="${NGINX_CHECK_URL:-}"
# 공개 주소의 호스트 이름을 DNS 대신 이 주소로 연결해 이 호스트의 Nginx에 보낸다.
NGINX_ADDRESS="${NGINX_ADDRESS:-127.0.0.1}"
# 이전 컨테이너에 SIGTERM을 보낸 뒤 종료를 기다릴 시간(초)
STOP_TIMEOUT="${STOP_TIMEOUT:-10}"
# 이 서비스의 이미지 중 최근에 만든 것부터 이 개수만큼 호스트에 남긴다(롤백 후보).
KEEP_IMAGES="${KEEP_IMAGES:-5}"
# 같은 사용자 정의 네트워크에 속한 컨테이너는 이름으로 서로를 찾을 수 있다.
DOCKER_NETWORK="${DOCKER_NETWORK:-}"

if [ "$HOST_PORT" = "$ALT_PORT" ]; then
  printf 'HOST_PORT and ALT_PORT must differ: %s\n' "$HOST_PORT" >&2
  exit 1
fi

# 네트워크는 호스트에서 미리 생성해 둔 것을 사용한다.
# 오타 난 이름으로 새 네트워크가 생겨 서비스가 분리되는 상황을 막기 위해
# 이 스크립트에서는 네트워크를 만들지 않는다.
if [ -n "$DOCKER_NETWORK" ] \
  && ! docker network inspect "$DOCKER_NETWORK" >/dev/null 2>&1; then
  printf 'Docker network not found: %s\n' "$DOCKER_NETWORK" >&2
  printf 'Create it on the host first: docker network create %s\n' "$DOCKER_NETWORK" >&2
  exit 1
fi

if [ -n "${APP_ENV_FILE:-}" ] && [ ! -r "$APP_ENV_FILE" ]; then
  printf 'Environment file is not readable: %s\n' "$APP_ENV_FILE" >&2
  exit 1
fi

# 전환 래퍼는 호스트에 미리 만들어 둔 upstream 파일만 바꾼다.
# 후보를 띄우고 검사하기 전에 파일이 있는지 먼저 확인한다.
if [ "${1:-}" = deploy ] && [ ! -f "$UPSTREAM_FILE" ]; then
  printf 'Upstream file not found: %s\n' "$UPSTREAM_FILE" >&2
  printf 'Create it on the host before the first deployment\n' >&2
  exit 1
fi

wait_for_health() {
  container="$1"
  attempt=1

  while [ "$attempt" -le "$HEALTH_ATTEMPTS" ]; do
    status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$container" 2>/dev/null || true)"

    case "$status" in
      healthy)
        return 0
        ;;
      unhealthy|missing)
        return 1
        ;;
    esac

    sleep "$HEALTH_INTERVAL"
    attempt=$((attempt + 1))
  done

  return 1
}

run_container() {
  name="$1"
  image="$2"
  publish_port="$3"
  restart_policy="$4"
  network_alias="$5"

  set -- docker run --pull never -d --name "$name" --restart "$restart_policy"

  if [ -n "$DOCKER_NETWORK" ]; then
    set -- "$@" --network "$DOCKER_NETWORK"

    if [ -n "$network_alias" ]; then
      set -- "$@" --network-alias "$network_alias"
    fi
  fi

  if [ -n "${APP_ENV_FILE:-}" ]; then
    set -- "$@" --env-file "$APP_ENV_FILE"
  fi

  if [ "$publish_port" != false ]; then
    set -- "$@" -p "127.0.0.1:${publish_port}:${CONTAINER_PORT}"
  fi

  set -- "$@" -e "PORT=${CONTAINER_PORT}" "$image"
  "$@" >/dev/null
}

# 실패 원인을 볼 수 있을 만큼만 남긴다. 로그 전체는 Jenkins가 마스킹하지 않는 값까지 남길 수 있다.
show_logs() {
  docker logs --tail 100 "$1" 2>&1 || true
}

# 컨테이너 안에서 경로를 요청하고, 응답이 2xx가 아니거나 10초 안에 오지 않으면 실패한다.
# smoke 후보는 호스트 포트를 공개하지 않으므로 컨테이너 안에서 요청한다.
request_in_container() {
  docker exec -e CHECK_PATH="$2" "$1" node -e '
      const base = "http://127.0.0.1:" + process.env.PORT;
      const url = base + process.env.CHECK_PATH;
      fetch(url, { signal: AbortSignal.timeout(10000) })
        .then((response) => {
          console.log(response.status + " " + url);
          if (!response.ok) process.exit(1);
        })
        .catch((error) => {
          console.log(error.message + " " + url);
          process.exit(1);
        });
    '
}

# 헬스체크는 서버 프로세스만 확인하므로, 주요 경로가 실제로 응답하는지 따로 확인한다.
check_routes() {
  for path in $SMOKE_PATHS; do
    request_in_container "$1" "$path" || return 1
  done
}

smoke_test() {
  docker rm -f "$CANDIDATE_NAME" >/dev/null 2>&1 || true
  trap 'docker rm -f "$CANDIDATE_NAME" >/dev/null 2>&1 || true' EXIT
  # 신호를 받으면 바로 종료한다. EXIT trap이 후보를 정리한다.
  trap 'exit 1' HUP INT TERM

  run_container "$CANDIDATE_NAME" "$RELEASE_IMAGE" false no ""

  if ! wait_for_health "$CANDIDATE_NAME" \
    || ! check_routes "$CANDIDATE_NAME"; then
    show_logs "$CANDIDATE_NAME"
    return 1
  fi

  printf 'Smoke test passed: %s\n' "$RELEASE_IMAGE"
}

container_for_port() {
  printf '%s-%s' "$CONTAINER_NAME" "$1"
}

is_running() {
  [ "$(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null || echo false)" = true ]
}

# 포트에서 HTTP 응답이 오는지 확인한다. 상태 코드는 따지지 않는다.
port_answers() {
  curl --silent --output /dev/null --max-time 5 "http://127.0.0.1:$1/"
}

# upstream 파일에 적힌 포트를 출력한다. 파일이 없으면 아무것도 출력하지 않는다.
upstream_port() {
  if [ -r "$UPSTREAM_FILE" ]; then
    sed -n 's/.*127\.0\.0\.1:\([0-9]\{1,\}\).*/\1/p' "$UPSTREAM_FILE" | head -1
  fi
}

# 실제 라우팅 대상인 upstream 파일을 우선해 현재 서비스 포트를 판별한다.
# 중단된 배포로 양쪽 컨테이너가 모두 남아도 실행 상태만 보고 오판하지 않는다.
active_port() {
  port="$(upstream_port)"

  if [ "$port" = "$HOST_PORT" ] || [ "$port" = "$ALT_PORT" ]; then
    if [ "$port" = "$HOST_PORT" ]; then
      other_port="$ALT_PORT"
    else
      other_port="$HOST_PORT"
    fi

    # 중단된 전환이 파일만 바꾸고 reload하지 못했으면 파일은 응답하지 않는 포트를 가리키고
    # Nginx는 다른 포트로 요청을 보낸다. 이때는 응답하는 포트를 현재 포트로 보고 남겨 둔다.
    if ! port_answers "$port" && port_answers "$other_port"; then
      printf 'Warning: upstream port %s does not answer; keeping port %s\n' "$port" "$other_port" >&2
      port="$other_port"
    fi

    printf '%s' "$port"
    return 0
  fi

  if is_running "$(container_for_port "$HOST_PORT")"; then
    printf '%s' "$HOST_PORT"
  elif is_running "$(container_for_port "$ALT_PORT")"; then
    printf '%s' "$ALT_PORT"
  elif is_running "$CONTAINER_NAME"; then
    # 단일 포트 방식으로 실행 중인 기존 컨테이너의 첫 전환을 지원한다.
    printf '%s' "$HOST_PORT"
  fi
}

container_for_previous_port() {
  port_container="$(container_for_port "$1")"

  if docker inspect "$port_container" >/dev/null 2>&1; then
    printf '%s' "$port_container"
  elif docker inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    printf '%s' "$CONTAINER_NAME"
  fi
}

switch_upstream() {
  # shellcheck disable=SC2086
  $SWITCH_COMMAND "$NGINX_SERVICE" "$1"
}

# 공개 주소가 Nginx를 거쳐 2xx로 응답하는지 확인한다.
# reload 직후에는 이전 워커가 응답할 수 있으므로 몇 번 다시 시도한다.
check_through_nginx() {
  if [ -z "$NGINX_CHECK_URL" ]; then
    return 0
  fi

  attempt=1

  while [ "$attempt" -le 5 ]; do
    if curl --silent --show-error --fail --output /dev/null --max-time 10 \
      --connect-to "::${NGINX_ADDRESS}:" "$NGINX_CHECK_URL"; then
      printf 'Nginx check passed: %s\n' "$NGINX_CHECK_URL"
      return 0
    fi

    sleep 1
    attempt=$((attempt + 1))
  done

  printf 'Nginx check failed: %s\n' "$NGINX_CHECK_URL" >&2
  return 1
}

promote_network_alias() {
  container="$1"

  if [ -z "$DOCKER_NETWORK" ] || [ -z "$NETWORK_ALIAS" ]; then
    return 0
  fi

  # 후보가 검증되기 전에는 운영 별칭으로 접근되지 않게 한다.
  # 검증 후 endpoint를 다시 연결해 운영 별칭을 부여한다.
  docker network disconnect "$DOCKER_NETWORK" "$container"
  docker network connect --alias "$NETWORK_ALIAS" "$DOCKER_NETWORK" "$container"
}

# 같은 이름의 이미지 중 최근에 만든 KEEP_IMAGES개만 남기고 지운다.
# 배포한 이미지와 실행 중인 컨테이너가 쓰는 이미지는 개수와 관계없이 남긴다.
# 컨테이너가 쓰는 이미지는 docker image rm이 거부하므로 -f를 쓰지 않는다.
prune_images() {
  repository="${RELEASE_IMAGE%:*}"
  running_images="$(docker ps --format '{{.Image}}')"
  count=0

  docker image ls --format '{{.Repository}}:{{.Tag}}' "$repository" \
    | grep -v ':<none>$' \
    | while IFS= read -r image; do
        printf '%s %s\n' "$(docker image inspect --format '{{.Created}}' "$image")" "$image"
      done \
    | sort -r \
    | while read -r _ image; do
        count=$((count + 1))

        if [ "$count" -le "$KEEP_IMAGES" ] \
          || [ "$image" = "$RELEASE_IMAGE" ] \
          || printf '%s\n' "$running_images" | grep -Fqx "$image"; then
          continue
        fi

        printf 'Removing old image: %s\n' "$image"
        docker image rm "$image" >/dev/null 2>&1 \
          || printf 'Warning: failed to remove old image: %s\n' "$image" >&2
      done
}

# 중단된 배포의 후보를 정리한다.
# 전환을 시도한 뒤라면 upstream 파일을 다시 읽는다. 파일이 이미 후보를 가리키면
# Nginx도 후보로 요청을 보내고 있으므로 후보를 지우지 않는다.
remove_target_container() {
  if [ -z "${target_container:-}" ]; then
    return 0
  fi

  if [ "${switch_attempted:-false}" = true ] \
    && [ "$(upstream_port)" = "${target_port:-}" ]; then
    printf 'Upstream already points to port %s; keeping %s\n' "$target_port" "$target_container" >&2
    return 0
  fi

  printf 'Deployment aborted; removing candidate: %s\n' "$target_container" >&2
  docker rm -f "$target_container" >/dev/null 2>&1 || true
}

handle_deploy_exit() {
  deploy_exit_status="$?"
  trap - EXIT HUP INT TERM

  if [ "${deployment_complete:-false}" != true ]; then
    remove_target_container
  fi

  exit "$deploy_exit_status"
}

handle_deploy_signal() {
  printf 'Deployment interrupted\n' >&2
  trap - EXIT HUP INT TERM

  remove_target_container

  exit 1
}

deploy() {
  deployment_complete=false
  switch_attempted=false
  target_container=""

  trap handle_deploy_exit EXIT
  trap handle_deploy_signal HUP INT TERM

  current_port="$(active_port)"

  if [ "$current_port" = "$HOST_PORT" ]; then
    target_port="$ALT_PORT"
  else
    target_port="$HOST_PORT"
  fi

  target_container="$(container_for_port "$target_port")"

  # 이전 배포가 남긴 컨테이너가 유휴 포트를 잡고 있을 수 있다.
  docker rm -f "$target_container" >/dev/null 2>&1 || true

  printf 'Starting candidate on port %s\n' "$target_port"

  if ! run_container "$target_container" "$RELEASE_IMAGE" "$target_port" unless-stopped "" \
    || ! wait_for_health "$target_container" \
    || ! check_routes "$target_container"; then
    printf 'Candidate failed health or route check: %s\n' "$RELEASE_IMAGE" >&2
    show_logs "$target_container"
    return 1
  fi

  if ! promote_network_alias "$target_container"; then
    printf 'Candidate network alias promotion failed: %s\n' "$target_container" >&2
    return 1
  fi

  # 래퍼가 중단되거나 실패해도 upstream 파일이 바뀌었을 수 있다.
  # 이 시점부터 종료 처리기는 파일을 다시 읽고 후보를 지울지 정한다.
  switch_attempted=true

  if ! switch_upstream "$target_port"; then
    printf 'Upstream switch failed; keeping current container\n' >&2
    return 1
  fi

  # Nginx를 거친 요청이 실패하면 이전 포트가 살아 있을 때 되돌린다.
  # 되돌리지 못하면 upstream이 후보를 가리키므로 종료 처리기가 후보를 남긴다.
  if ! check_through_nginx; then
    if [ -n "$current_port" ] && port_answers "$current_port"; then
      printf 'Switching back to port %s\n' "$current_port" >&2
      switch_upstream "$current_port" || true
    fi

    return 1
  fi

  deployment_complete=true
  trap - EXIT HUP INT TERM

  if [ -n "$current_port" ]; then
    previous_container="$(container_for_previous_port "$current_port")"

    if [ -n "$previous_container" ]; then
      # 이전 Nginx 워커가 처리 중인 요청이 끝날 때까지 기다린다.
      sleep "$DRAIN_SECONDS"

      # 이전 컨테이너 제거 시 Docker가 네트워크 endpoint도 함께 정리한다.
      # 먼저 network disconnect를 하면 기존 TCP 연결이 reset되지 않고
      # timeout까지 대기할 수 있으므로 별도로 분리하지 않는다.
      # SIGTERM으로 먼저 멈춰 처리 중인 요청을 마무리할 시간을 준다.
      docker stop -t "$STOP_TIMEOUT" "$previous_container" >/dev/null 2>&1 \
        || printf 'Warning: failed to stop previous container: %s\n' "$previous_container" >&2

      docker rm -f "$previous_container" >/dev/null 2>&1 \
        || printf 'Warning: failed to remove previous container: %s\n' "$previous_container" >&2
    fi
  fi

  prune_images

  printf 'Deployment completed: %s (port %s)\n' "$RELEASE_IMAGE" "$target_port"
}

case "${1:-}" in
  smoke)
    smoke_test
    ;;
  deploy)
    deploy
    ;;
  *)
    printf 'Usage: %s {smoke|deploy}\n' "$0" >&2
    exit 2
    ;;
esac
