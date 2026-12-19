# Remote access

Your apps connect to the server through its server URL. Choose a connection mode based on where your devices are: at home, on a VPN, or anywhere on the internet.

## Choose a connection mode

| Mode | Use it when |
| --- | --- |
| **Private network** | Your devices are on the same home or office network, or on a VPN such as Tailscale |
| **This machine only** | The server and the desktop app run on the same computer |
| **Public domain with automatic HTTPS** | You have a domain and want to reach the server from anywhere |
| **Tailscale HTTPS** | Create a private HTTPS address through [Tailscale Serve](#tailscale-https) |
| **Use my existing HTTPS setup** | You already run a reverse proxy |
| **Public address without HTTPS** | Only for testing. Your password and conversations travel unencrypted. |

To change the mode, run this on the server host:

```sh
outcomego setup
```

A URL with `localhost` or `127.0.0.1` only works on the server itself. Your phone and other computers need the server's network address.

## Private network

Setup picks the host's private address and prints a URL such as `http://192.168.1.20:8787`. Any device on the same network can connect.

To connect while you're away, put the host and your devices on a private VPN such as [Tailscale](https://tailscale.com). Setup prefers a Tailscale address when it finds one.

## Tailscale HTTPS

Choose **Tailscale HTTPS** in `outcomego setup`, or use **Settings → Server → Remote access** in the desktop app on the server host. Setup recommends a detected eligible Tailscale route, but you explicitly review the connection choice and HTTPS port before applying it.

You can also manage it directly on the server host:

```sh
outcomego tailscale enable                    # HTTPS port 443, or the current configured port
outcomego tailscale enable --https-port 14443  # choose another port
outcomego tailscale status                    # inspect route ownership and verify HTTPS
outcomego tailscale disable                   # return to local access
```

All commands accept `--dir <installation-folder>` and `--json`. When connected to a remote server, desktop settings show the commands to run on that host.

Install and sign in to Tailscale on the host and your devices. Enable MagicDNS and HTTPS certificates in your [tailnet DNS settings](https://login.tailscale.com/admin/dns). OutcomeGo reports missing prerequisites and permission problems; it does not install Tailscale or sign in for you.

OutcomeGo creates a persistent private Serve mapping to its loopback backend, normally `http://127.0.0.1:8787`, and advertises `https://<machine>.<tailnet>.ts.net` (with a port suffix for custom ports). Both the API and screen-viewer host ports stay on loopback. Use the HTTPS address in your apps; the old LAN HTTP address stops working. Plugin sign-in uses the HTTPS server callback.

Enabling or changing the connection restarts services and can interrupt tasks. OutcomeGo checks DNS, endpoint health, and certificate trust/expiry before reporting success. Failed HTTPS configuration restores the previous server configuration and reports the error; it does not silently switch you to HTTP. After a successful change, reconnect your apps using the displayed URL and update any registered OAuth redirect URIs.

Matching private routes are reused. Other applications' routes, extra path handlers, foreground Serve sessions, and Funnel settings are preserved. OutcomeGo never enables Funnel. If the chosen port conflicts, select another HTTPS port.

Mappings created by OutcomeGo are recorded in `tailscale-routes.json` in the installation folder. Disabling switches a Tailscale-configured server to local access and removes only unchanged OutcomeGo-managed mappings. **Reused user-managed mappings remain active** until you remove them yourself. If an owned mapping was changed externally, OutcomeGo preserves it and reports the conflict. Keep this ownership file with installation backups.

Serve mappings survive restarts. `outcomego status`, `outcomego doctor`, and `outcomego tailscale status` detect missing or changed mappings. Run `outcomego tailscale enable` to repair a missing mapping. If switching from Tailscale to bundled Caddy on the same port, disable the owned Serve mapping first.

## Public domain with automatic HTTPS

1. Point your domain's DNS record at the server.
2. Allow inbound TCP ports **80** and **443** to the server.
3. Run `outcomego setup`, choose **Public domain with automatic HTTPS**, and enter the domain.
4. Setup starts a proxy that gets a certificate for the domain.
5. Enter the `https://` URL in your apps.

If something else on the host already uses ports 80 or 443, stop it first or use your own proxy instead.

## Use your own HTTPS proxy

Choose **Use my existing HTTPS setup** and enter your public hostname. Point your proxy at the local address setup shows, usually `http://127.0.0.1:8787`, and forward both HTTP and WebSocket traffic. Set up the proxy before you confirm, because setup checks the `https://` address at the end.

## Keep it secure

- Use HTTPS for any address that's reachable from the internet.
- Use a strong password. Anyone who signs in can control your bots and their accounts.
- In **Private network** mode, bot screen ports `6200–6299` are open on your local network. Don't forward them from your router.

After you change the connection, run `outcomego status` to confirm the new URL, then reconnect your apps. If they can't connect, see [troubleshooting](../manage/troubleshooting.md#the-app-cant-connect).

## Calendar apps

OutcomeGo offers two ways to see your schedule in another calendar app. Both use the server URL above, so the address must be reachable from the device that runs the calendar app.

| | Read-only subscription | CalDAV sync account |
| --- | --- | --- |
| Address | An `https://…/feed/….ics` link | `https://your-server/caldav/` with a user name and password |
| Changes made in the calendar app | Never come back | Come back when you turn on **Allow changes from the calendar app** |
| Works with | Apple Calendar, Google Calendar, Outlook, and others | Apple Calendar, Thunderbird, DAVx5 on Android |

Create either one in **Settings → Calendar** (desktop calendar page, Android and iOS): there is one form and one list, and you choose **Subscription link (ICS)** or **Sync account (CalDAV)** when you create. The address and password are shown once.

- **Google Calendar cannot add a third-party CalDAV account.** Use a read-only subscription there.
- **Use HTTPS for a sync account.** A CalDAV password is sent with every request. OutcomeGo warns you when the address is plain `http` on a public network.
- **A reverse proxy in front of the server must pass the CalDAV methods** `PROPFIND`, `REPORT`, `OPTIONS`, `PUT` and `DELETE` on `/caldav/` and `/.well-known/caldav`, with the `Authorization` header and request bodies of at least 256 KB. Proxies that only allow `GET` and `POST` make calendar apps fail to add the account.
- Repeating events, invitations and attendees are refused when a calendar app tries to create them. Bot tasks only move before they start.
