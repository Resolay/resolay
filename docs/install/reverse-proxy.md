# Put a reverse proxy with TLS in front

The server speaks plain HTTP on port 3000. To serve Resolay at `https://resolay.example.com`, run a reverse proxy on the Docker host that terminates TLS and forwards every path to port 3000. Three settings make the server work behind it:

- `RESOLAY_PUBLIC_URL` is the address that people type.
- `RESOLAY_TRUSTED_PROXIES` names the proxy, so that the server learns each client's address.
- The published port moves to the loopback interface, so that clients reach the server only through the proxy.

Run the commands from the `docker` directory, with `POSTGRES_PASSWORD` and `RESOLAY_SECRET_KEY` set as in [Install with Docker Compose](docker-compose.md).

## 1. Find the address that the proxy connects from

With a proxy on the Docker host, the server sees the proxy at the gateway address of the network that Compose creates for the stack. The network is named `docker_default` when you work from the `docker` directory. If the stack has never run, create the network and the containers without starting them:

```sh
docker compose up --no-start
```

Then read the address from the `Gateway` field:

```sh
docker network inspect docker_default
```

## 2. Write the override file

The compose file publishes port 3000 on every interface of the host, and it leaves `RESOLAY_TRUSTED_PROXIES` empty unless your shell or `.env` file sets it. Create `docker/compose.override.yaml` beside `compose.yaml`, with the gateway address from step 1 in place of `172.18.0.1`:

```yaml
services:
  resolay:
    environment:
      RESOLAY_TRUSTED_PROXIES: 172.18.0.1
    ports: !override
      - "127.0.0.1:3000:3000"
```

The `!override` tag replaces the port list, where a plain `ports` entry adds to it.

Use Docker Engine 28.0.0 or later. In earlier releases, hosts on the same network segment as the Docker host can reach a port that is published to `127.0.0.1`, as Docker's [port publishing](https://docs.docker.com/engine/network/port-publishing/) page warns. On an earlier release, also block port 3000 for other hosts with the firewall of the Docker host.

`RESOLAY_TRUSTED_PROXIES` is a comma-separated list of IP addresses or CIDR blocks. The server refuses to start when an entry is neither. Without the variable, the server sees every client at the proxy's address. All clients then share one set of sign-in failure limits, one [allowance](../api.md#rate-limits) of 600 requests an hour without credentials, and one queue of password sign-ins. Once the 600 are spent, sign-in stops for everyone.

The server takes the client address from `X-Forwarded-For` only when the connection comes from a listed address. It reads the header from the right and takes the first entry that is not a listed proxy. When that entry is not a bare IP address, such as `unknown` or an address with a port, it takes the last listed proxy instead and reads no further left, so configure the proxy to write bare addresses.

List only the addresses of your proxies. Never list a range that contains clients: the server would then take an address from the header that a client sent itself. For the same reason, the proxy at the edge must replace the `X-Forwarded-For` that a client sends, as both examples in step 5 do.

## 3. Set the public URL and start the stack

```sh
export RESOLAY_PUBLIC_URL=https://resolay.example.com
docker compose up --detach
```

`up` creates the `resolay` container again when its settings changed, so the override also takes effect on a stack that was already running.

The server builds its links from `RESOLAY_PUBLIC_URL`, including the setup link, break-glass links, and the single sign-on redirect URI. A browser request that changes state must send an `Origin` that matches it, so a wrong value makes sign-in fail with `403 origin-mismatch`. With an `https` URL the session cookie is `Secure`.

## 4. Check the published port

```sh
docker compose port resolay 3000
```

The command prints `127.0.0.1:3000`. If it prints `0.0.0.0:3000`, the override file is not in effect, and the server is reachable without TLS.

## 5. Forward requests

The proxy forwards all paths to `127.0.0.1:3000` and sets `X-Forwarded-For`. The server reads no other forwarding header.

With Caddy, which gets a certificate for the host name. By default it ignores the `X-Forwarded-For` of an incoming request and sets the header to the client's address:

```
resolay.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

With nginx as the only proxy. `$remote_addr` replaces whatever the client sent. `$proxy_add_x_forwarded_for` appends to it instead, which you need only behind another proxy of yours:

```nginx
server {
	listen 443 ssl;
	server_name resolay.example.com;
	ssl_certificate /etc/ssl/resolay.example.com/fullchain.pem;
	ssl_certificate_key /etc/ssl/resolay.example.com/privkey.pem;

	location / {
		proxy_pass http://127.0.0.1:3000;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $remote_addr;
	}
}
```

The server sends these headers itself, so the proxy does not need to add them:

| Answers                      | Header                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| All                          | `X-Content-Type-Options: nosniff`                                                                        |
| All                          | `Referrer-Policy: same-origin`                                                                           |
| HTML pages outside `/oauth/` | `Content-Security-Policy: script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'` |
| All under `/oauth/`          | `Content-Security-Policy: frame-ancestors 'none'`                                                        |

Do not send `Referrer-Policy: no-referrer` from the proxy. The `add_header` of nginx does not replace the server's header but adds a second one after it, and the browser follows the last. With `no-referrer`, the browser would send `Origin: null` with the form of the consent page for [MCP clients](../mcp.md), and the server would refuse the answer. No other site can show Resolay in a frame. An inline script that the proxy adds to an HTML page outside `/oauth/` does not run. The policy under `/oauth/` sets no rule for scripts.

## 6. Check the result

1. Open `https://resolay.example.com/readyz`. It answers `{"status":"ready"}`.
2. Sign in. A sign-in that fails with `origin-mismatch` means that `RESOLAY_PUBLIC_URL` differs from the address in the browser.
