# Hibiscus Payment-Server (https://www.willuhn.de/products/hibiscus-server/, GPLv2):
# the headless edition of the Hibiscus banking software. It talks FinTS to the
# banks and offers the fetched accounts and transactions over XML-RPC, which is
# where OpenTYME's banking addon reads them.
#
# This image is cut down to reading: of the XML-RPC services only "konto" and
# "umsatz" are switched on (no transfers, no direct debits), and the SOAP
# endpoint is taken out. The SOAP plugins themselves have to stay, the server
# plugin does not load without them.

FROM eclipse-temurin:17-jre AS download
ARG HIBISCUS_VERSION=2.12.4
ARG HIBISCUS_SHA256=ffe6d7e149f03f2e60915592a35d9872a0660c01338f97167d5eb5866c6ec3bb
RUN apt-get update && apt-get install -y --no-install-recommends unzip curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /tmp/hibiscus
RUN curl -fsSL -o server.zip "https://www.willuhn.de/products/hibiscus-server/releases/hibiscus-server-${HIBISCUS_VERSION}.zip" \
 && echo "${HIBISCUS_SHA256}  server.zip" | sha256sum -c - \
 && unzip -q server.zip \
 && rm -rf hibiscus-server/plugins/jameica.soap/webapps \
           hibiscus-server/*.exe hibiscus-server/jameica-win64.jar

FROM eclipse-temurin:17-jre
RUN useradd --system --create-home --home-dir /home/hibiscus --uid 10001 hibiscus \
 && mkdir -p /data && chown hibiscus:hibiscus /data
COPY --from=download --chown=hibiscus:hibiscus /tmp/hibiscus/hibiscus-server /opt/hibiscus-server
COPY --chown=hibiscus:hibiscus cfg/ /opt/hibiscus-server/cfg/
COPY --chmod=755 entrypoint.sh /usr/local/bin/hibiscus-entrypoint
USER hibiscus
WORKDIR /opt/hibiscus-server
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["hibiscus-entrypoint"]
