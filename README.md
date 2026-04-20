# jt808-gps-server

Node.js TCP server for JT/T 808-2013 GPS trackers (信春科技 SLC KG12/X08).

## Setup

1. Clone this repo
2. `npm install`
3. Set environment variables:
   - `TCP_PORT` — TCP port to listen on (default: 8808)
   - `BASE44_WEBHOOK` — Your Base44 webhook URL
   - `WEBHOOK_SECRET` — Shared secret for webhook auth

## Deploy to Coolify (Docker)

- Build pack: Dockerfile
- Port mapping: 8808:8808
- Add env vars above

## How it works

GPS device connects via TCP → server parses JT808 binary frames → POSTs JSON to Base44 webhook.