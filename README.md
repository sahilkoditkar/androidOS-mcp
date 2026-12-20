# Phone Relay

Lets Claude control an Android phone through a custom MCP connector.

```
Claude ──HTTPS /mcp (OAuth sign-in)──▶ relay server ◀──WebSocket /device (device token)── Android app
```

- **`android/`** is the app. It keeps a connection open to the relay and runs the commands it receives.
- **`relay/`** is a small Node server that Claude reaches as a remote MCP server. It forwards each tool call to the phone and returns the answer.

## What Claude can do (v0.1)

| Tool | What it does |
| --- | --- |
| `set_alarm` | Sets an alarm in the phone's clock app (time, label, repeat days). |
| `open_app` | Opens an app by launcher name or package name. |
| `list_apps` | Lists the apps that can be opened. |
| `phone_status` | Says whether the phone is connected, and which device it is. |

Planned: timers, reminders, and tapping through screens with the accessibility permission.

## Setup

### 1. Run the relay

The relay has to be reachable from the internet over **HTTPS**. Any host that runs a Docker container or a Node 20+ process and supports WebSockets will do.

Choose two secrets first:

```sh
openssl rand -base64 24   # ADMIN_PASSWORD: you type this when connecting Claude
openssl rand -hex 24      # DEVICE_TOKEN: you paste this into the phone app
```

| Variable | Meaning |
| --- | --- |
| `PUBLIC_URL` | The relay's public address, e.g. `https://phone-relay.example.com` |
| `ADMIN_PASSWORD` | Sign-in password, at least 12 characters |
| `DEVICE_TOKEN` | The phone's secret, at least 24 characters |
| `PORT` | Port to listen on (default `8080`) |
| `TRUST_PROXY` | Number of reverse proxies in front of the relay (default `1`; set `0` if it is exposed directly) |

```sh
cd relay
docker build -t phone-relay .
docker run -p 8080:8080 \
  -e PUBLIC_URL=https://phone-relay.example.com \
  -e ADMIN_PASSWORD=... -e DEVICE_TOKEN=... \
  phone-relay
```

Without Docker: `npm ci && npm start` with the same variables.

### 2. Install the app

Download the APK from the [latest release](../../releases/latest) on the phone and install it. Then in the app:

1. Enter the relay address and the device token, and tap **Connect**. The status should change to "Connected".
2. Grant the three permissions listed on the screen. **Display over other apps** is required: without it Android blocks a background app from opening other apps or the clock.

### 3. Add the connector in Claude

In Claude, go to **Settings > Plugins > Add custom connector** and enter `https://<your relay>/mcp`. Claude opens the relay's sign-in page; enter `ADMIN_PASSWORD`. Then ask Claude something like "set an alarm for 7:30 on my phone".

## Security

Whoever can use the relay can control the phone, so:

- Claude's side uses OAuth 2.1 with PKCE. Nobody gets a token without typing `ADMIN_PASSWORD` on the relay's sign-in page. Wrong passwords are rate limited per address, and sign-in locks for an hour after 30 wrong attempts overall.
- The phone's side uses `DEVICE_TOKEN`, sent only over TLS. The app refuses non-HTTPS relay addresses.
- The relay stores nothing on disk. Tokens are signed with a key derived from the two secrets, so **changing either secret signs every client out**. Do that if you think a token leaked.
- Access tokens last 1 hour, refresh tokens 90 days.

## Known limits

- One phone per relay.
- The phone can hand an alarm to the clock app but cannot read back whether it was saved.
- If the phone is locked, `open_app` opens the app behind the lock screen.
- In deep sleep Android may pause the app's network even with unrestricted battery use, so a command can time out until the phone wakes.

## Development

```sh
cd relay && npm ci && npm test          # end-to-end tests with a fake phone
cd android && ./gradlew assembleDebug   # needs the Android SDK (platform 36)
```

Release builds are signed when `RELEASE_KEYSTORE`, `RELEASE_KEYSTORE_PASSWORD` and `RELEASE_KEY_ALIAS` are set. Updates only install over an existing copy if they are signed with the same key.

### Relay ⇄ phone protocol

JSON text frames on the WebSocket:

```jsonc
// phone → relay, once after connecting
{ "type": "hello", "info": { "model": "...", "android": "15", "appVersion": "0.1.0", "canOpenApps": true } }
// relay → phone
{ "type": "command", "id": "<uuid>", "name": "set_alarm", "args": { "hour": 7, "minute": 30 } }
// phone → relay
{ "type": "result", "id": "<uuid>", "ok": true, "result": { } }
{ "type": "result", "id": "<uuid>", "ok": false, "error": "message for the assistant" }
```
