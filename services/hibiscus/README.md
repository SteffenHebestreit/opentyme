# Hibiscus server for the banking addon

[Hibiscus Payment-Server](https://www.willuhn.de/products/hibiscus-server/) (GPLv2) is the
headless edition of the Hibiscus banking software. It talks FinTS to your banks, fetches
statements on its own schedule and offers accounts and transactions over XML-RPC. OpenTYME's
banking addon reads them from there.

Hibiscus is a registered FinTS product, so no registration of your own is needed. Bank
accesses, PINs and TAN approvals live in Hibiscus; OpenTYME never sees them.

## What this image changes

The image downloads the official release (version and SHA-256 are pinned in the `Dockerfile`)
and cuts it down to reading:

- Of the XML-RPC services only `hibiscus.xmlrpc.konto` and `hibiscus.xmlrpc.umsatz` are switched
  on. The services that create transfers or direct debits answer "service not enabled".
- The SOAP endpoint is removed.
- It runs as an unprivileged user and keeps its data in the volume `/data`.

Hibiscus itself can still create payment orders through its web interface — it is a complete
banking program. Such an order needs a TAN approval from your bank to be carried out. Treat the
master password like online-banking access, and keep the web interface off the network (below).

## Setup

1. In `.env`:

   ```
   HIBISCUS_PASSWORD=<a long random password>      # master password of the Hibiscus server
   BANKING_SECRET_KEY=<openssl rand -base64 48>    # encrypts what the addon stores
   BANKING_HIBISCUS_URL=https://hibiscus:8080
   ```

2. Start it and hand the backend its new settings:

   ```
   docker compose --profile banking up -d --build hibiscus
   docker compose up -d --no-deps --no-build backend
   ```

3. Open the Hibiscus web interface. It is bound to `127.0.0.1:8843` on the server, so from your
   own machine use a tunnel: `ssh -L 8843:127.0.0.1:8843 <server>`, then
   <https://localhost:8843/hibiscus>. The certificate is self-signed; log in as `admin` with the
   master password.

4. Under "Bankzugänge" create a PIN/TAN access for each bank. Hibiscus creates the accounts it
   finds. Depending on the bank this asks for a TAN or an approval in the banking app.

5. In OpenTYME: switch the addon on under Settings → Plugins, then Finances → Bank →
   "Hibiscus verbinden" and enter the master password. OpenTYME remembers the certificate the
   server showed and accepts only that one from then on.

## How statements arrive

- Hibiscus fetches from the banks on its own schedule: every 180 minutes by default, pausing
  between 23:00 and 05:00 (its settings `scheduler.interval.minutes` and
  `scheduler.exclude.from` / `scheduler.exclude.to`).
- OpenTYME reads from Hibiscus every `BANKING_SYNC_INTERVAL_MINUTES` (default 60) and on
  "Jetzt abrufen". Reading from Hibiscus does not contact the bank.

## TAN and strong customer authentication

Banks ask for a strong authentication from time to time (typically every 90 or 180 days) even
for reading statements. What happens then depends on the TAN method:

- **Approval in the banking app (pushTAN "decoupled", e.g. SecureGo plus):** Hibiscus sends the
  request and waits 120 seconds for you to approve it on your phone, then continues.
- **Methods that need a TAN typed in (chipTAN, photoTAN, SMS):** the server cannot ask you. The
  fetch stops with an error until the authentication was done, e.g. with a desktop Hibiscus using
  the same bank access.

## What was tested

Starting the container, the web interface, the restriction of the XML-RPC services, and reading
accounts and transactions through the addon were tested against this image with sample data in
Hibiscus's database. Fetching from a real bank was not tested here — that needs real bank access.

## Data and backup

Everything Hibiscus knows (its database, the bank accesses, its certificate) is in the volume
`hibiscus_data`. If the volume is lost, set the bank accesses up again and connect Hibiscus anew
in OpenTYME — the statements OpenTYME has already read stay in OpenTYME.
