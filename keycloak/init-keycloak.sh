#!/bin/sh
set -eu

IMPORT_DIR="/opt/keycloak/data/import"
APP_HOST="${APP_HOST:-localhost}"
AUTH_HOST="${AUTH_HOST:-auth.localhost}"
ADMIN_USER="${KEYCLOAK_ADMIN:-admin}"
ADMIN_PASSWORD="${KEYCLOAK_ADMIN_PASSWORD:-admin}"

sync_frontend_client() {
  frontend_client_id="$1"
  frontend_redirects='["http://localhost:3000/*","http://localhost:5173/*","http://127.0.0.1:3000/*","http://127.0.0.1:5173/*","http://localhost/*","http://10.10.0.2:3000/*","http://auth.localhost/*","http://'"${APP_HOST}"'/*","http://'"${APP_HOST}"':3000/*","http://'"${AUTH_HOST}"'/*","https://'"${APP_HOST}"'/*","https://'"${AUTH_HOST}"'/*"]'
  frontend_origins='["http://localhost:3000","http://localhost:5173","http://127.0.0.1:3000","http://127.0.0.1:5173","http://localhost","http://10.10.0.2:3000","http://auth.localhost","http://'"${APP_HOST}"'","http://'"${APP_HOST}"':3000","http://'"${AUTH_HOST}"'","https://'"${APP_HOST}"'","https://'"${AUTH_HOST}"'"]'
  frontend_logout_redirects="http://localhost:3000/*##http://localhost:5173/*##http://localhost/*##http://auth.localhost/*##http://${APP_HOST}/*##http://${APP_HOST}:3000/*##http://${AUTH_HOST}/*##https://${APP_HOST}/*##https://${AUTH_HOST}/*"

  /opt/keycloak/bin/kcadm.sh update "clients/${frontend_client_id}" -r opentyme \
    -s "redirectUris=${frontend_redirects}" \
    -s "webOrigins=${frontend_origins}" \
    -s "attributes.\"post.logout.redirect.uris\"=${frontend_logout_redirects}" \
    -s 'attributes."pkce.code.challenge.method"=S256' >/dev/null
}

# Since 26.6, Keycloak only answers token introspection for a client
# that is in the token's audience. The backend introspects browser tokens as
# opentyme-admin-service, so frontend tokens must carry it in "aud". Realms
# imported before the mapper was added to realm-import.tpl get it here.
ensure_admin_audience_mapper() {
  frontend_client_id="$1"

  if /opt/keycloak/bin/kcadm.sh get "clients/${frontend_client_id}/protocol-mappers/models" -r opentyme --fields name \
    | grep -q '"admin-service-audience"'; then
    return 0
  fi

  /opt/keycloak/bin/kcadm.sh create "clients/${frontend_client_id}/protocol-mappers/models" -r opentyme \
    -s name=admin-service-audience \
    -s protocol=openid-connect \
    -s protocolMapper=oidc-audience-mapper \
    -s 'config."included.client.audience"=opentyme-admin-service' \
    -s 'config."id.token.claim"=false' \
    -s 'config."access.token.claim"=true' \
    -s 'config."introspection.token.claim"=true' >/dev/null
}

# Since 26.8.2, the admin REST API only accepts tokens issued for it: they must
# carry the kc-admin-api client scope (whose mapper adds the realm's admin API
# audience), otherwise every call is a 401. Keycloak creates that scope in every
# realm but assigns it only to its own clients, so the backend's service account
# (opentyme-admin-service: API-token/MCP owner lookup, registration, password
# reset) gets it here as a default scope. Older versions have no such scope.
ensure_admin_api_scope() {
  admin_client_id="$1"

  scope_id="$(/opt/keycloak/bin/kcadm.sh get client-scopes -r opentyme --fields id,name --format csv --noquotes \
    | grep ',kc-admin-api$' | cut -d, -f1)"
  if [ -z "${scope_id}" ]; then
    return 0
  fi

  if /opt/keycloak/bin/kcadm.sh get "clients/${admin_client_id}/default-client-scopes" -r opentyme --fields name --format csv --noquotes \
    | grep -qx 'kc-admin-api'; then
    return 0
  fi

  /opt/keycloak/bin/kcadm.sh update "clients/${admin_client_id}/default-client-scopes/${scope_id}" -r opentyme >/dev/null
}

# The realm import gives the service account no realm-management roles, so on a
# fresh install every admin API call of the backend is a 403. It looks users up
# (API-token/MCP owners), creates, updates and deletes them (registration),
# resets passwords and assigns realm roles. Granting a role it already has is a
# no-op, so this runs on every start.
ensure_admin_roles() {
  admin_client_id="$1"

  service_account_id="$(/opt/keycloak/bin/kcadm.sh get "clients/${admin_client_id}/service-account-user" -r opentyme --fields id --format csv --noquotes)"
  if [ -z "${service_account_id}" ]; then
    return 1
  fi

  /opt/keycloak/bin/kcadm.sh add-roles -r opentyme --uid "${service_account_id}" --cclientid realm-management \
    --rolename view-users --rolename query-users --rolename manage-users \
    --rolename query-groups --rolename view-realm
}

sync_backend_client() {
  backend_client_id="$1"
  backend_redirects='["http://localhost:8000/*","http://localhost/*","http://'"${APP_HOST}"'/*","https://'"${APP_HOST}"'/*"]'
  backend_origins='["http://localhost:8000","http://localhost","http://'"${APP_HOST}"'","https://'"${APP_HOST}"'"]'

  /opt/keycloak/bin/kcadm.sh update "clients/${backend_client_id}" -r opentyme \
    -s "redirectUris=${backend_redirects}" \
    -s "webOrigins=${backend_origins}" >/dev/null
}

get_client_id() {
  client_name="$1"
  /opt/keycloak/bin/kcadm.sh get clients -r opentyme -q "clientId=${client_name}" \
    | grep -m1 '"id" :' \
    | sed -n 's/.*"id" : "\([^"]*\)".*/\1/p'
}

wait_for_client_id() {
  client_name="$1"

  for _ in $(seq 1 30); do
    client_id="$(get_client_id "${client_name}" || true)"
    if [ -n "${client_id}" ]; then
      printf '%s\n' "${client_id}"
      return 0
    fi
    sleep 2
  done

  return 1
}

sh "${IMPORT_DIR}/render-realm-import.sh"

/opt/keycloak/bin/kc.sh start-dev --import-realm &
KC_PID=$!

trap 'kill "${KC_PID}" 2>/dev/null || true' INT TERM

# Keycloak is ready once the admin login works. (The image has no curl, so an
# HTTP probe never succeeded and this used to wait its full two minutes.)
for _ in $(seq 1 80); do
  if /opt/keycloak/bin/kcadm.sh config credentials --server http://127.0.0.1:8080 --realm master --user "${ADMIN_USER}" --password "${ADMIN_PASSWORD}" >/dev/null 2>&1; then
    break
  fi

  if ! kill -0 "${KC_PID}" 2>/dev/null; then
    wait "${KC_PID}"
    exit $?
  fi

  sleep 2
done

frontend_client_id="$(wait_for_client_id opentyme-frontend || true)"
backend_client_id="$(wait_for_client_id opentyme-app || true)"
admin_client_id="$(wait_for_client_id opentyme-admin-service || true)"

if [ -n "${frontend_client_id}" ]; then
  sync_frontend_client "${frontend_client_id}"
  ensure_admin_audience_mapper "${frontend_client_id}" \
    || echo "init-keycloak: could not add the admin-service audience mapper" >&2
fi

if [ -n "${backend_client_id}" ]; then
  sync_backend_client "${backend_client_id}"
fi

if [ -n "${admin_client_id}" ]; then
  ensure_admin_api_scope "${admin_client_id}" \
    || echo "init-keycloak: could not give opentyme-admin-service the kc-admin-api scope" >&2
  ensure_admin_roles "${admin_client_id}" \
    || echo "init-keycloak: could not give opentyme-admin-service its realm-management roles" >&2
fi

echo "init-keycloak: clients configured"

wait "${KC_PID}"