#!/bin/sh
# Starts the Hibiscus server without a GUI. The master password protects the
# stored bank accesses and is also the password of the web interface and the
# XML-RPC interface (user "admin").
set -eu

: "${HIBISCUS_PASSWORD:?Set HIBISCUS_PASSWORD: the master password of the Hibiscus server}"

DB_CONFIG=/opt/hibiscus-server/cfg/de.willuhn.jameica.hbci.rmi.HBCIDBService.properties

case "${HIBISCUS_DB:-h2}" in
  h2)
    # Without this file Hibiscus creates an encrypted embedded database in /data.
    rm -f "$DB_CONFIG"
    ;;
  postgresql)
    : "${HIBISCUS_DB_URL:?Set HIBISCUS_DB_URL, e.g. jdbc:postgresql://db:5432/hibiscus}"
    {
      echo "database.driver=de.willuhn.jameica.hbci.server.DBSupportPostgreSQLImpl"
      echo "database.driver.postgresql.jdbcurl=$(printf '%s' "$HIBISCUS_DB_URL" | sed 's/[:=]/\\&/g')"
      echo "database.driver.postgresql.username=${HIBISCUS_DB_USER:-hibiscus}"
      echo "database.driver.postgresql.password=${HIBISCUS_DB_PASSWORD:-}"
    } > "$DB_CONFIG"
    ;;
  *)
    echo "HIBISCUS_DB must be h2 or postgresql" >&2
    exit 1
    ;;
esac

exec java -Djava.net.preferIPv4Stack=true "-Xmx${HIBISCUS_HEAP:-512m}" \
  -jar jameica-linux64.jar -d -f /data -p "$HIBISCUS_PASSWORD"
