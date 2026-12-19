# Put a reverse proxy with TLS in front

The server speaks plain HTTP on port 3000. To serve Resolay at `https://resolay.example.com`, run a reverse proxy that terminates TLS and forwards every path to port 3000. The server needs two settings to work behind it.

## 1. Set the public URL

Set `RESOLAY_PUBLIC_URL` to the address that people type, then start the stack again:

```sh
cd docker
export RESOLAY_PUBLIC_URL=https://resolay.example.com
docker compose up --detach
```

The server builds its links from this URL, including the setup link, break-glass links, and the single sign-on redirect URI. A browser request that changes state must send an `Origin` that matches it, so a wrong value makes sign-in fail with `403 origin-mismatch`. With an `https` URL the session cookie is `Secure`.

## 2. Forward requests

The proxy forwards all paths to `localhost:3000` and sets `X-Forwarded-For`. The server reads no other forwarding header.

With Caddy, which gets a certificate for the host name and sets `X-Forwarded-For` itself:

```
resolay.example.com {
	reverse_proxy localhost:3000
}
```

With nginx:

```nginx
server {
	listen 443 ssl;
	server_name resolay.example.com;
	ssl_certificate /etc/ssl/resolay.example.com/fullchain.pem;
	ssl_certificate_key /etc/ssl/resolay.example.com/privkey.pem;

	location / {
		proxy_pass http://127.0.0.1:3000;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
	}
}
```

## 3. Name the proxy as trusted

Set `RESOLAY_TRUSTED_PROXIES` to the address that the proxy connects from, as a comma-separated list of IP addresses or CIDR blocks. Without it, the server sees every client at the proxy's address. All clients then share one set of sign-in failure limits and one queue of password sign-ins.

The server takes the client address from `X-Forwarded-For` only when the connection comes from a listed address. It reads the header from the right and takes the first address that is not a listed proxy, so a client cannot forge its address by sending the header itself.

The compose file does not pass this variable, so add it to the `resolay` service in `docker/compose.override.yaml`:

```yaml
services:
  resolay:
    environment:
      RESOLAY_TRUSTED_PROXIES: 172.18.0.1
```

With a proxy on the Docker host, the server sees the proxy at the gateway address of the network that Compose creates for the stack. Read that address from the `Gateway` field of the network, which is named `docker_default` when you start the stack from the `docker` directory:

```sh
docker network inspect docker_default
```

The server refuses to start when an entry is not an IP address or a CIDR block.

## 4. Close the direct port

The compose file publishes port 3000 on every interface of the host, so clients can still reach the server without TLS. To publish the port on the loopback interface only, replace the port list in the same `compose.override.yaml`. The `!override` tag replaces the list, where a plain `ports` entry adds to it:

```yaml
services:
  resolay:
    ports: !override
      - "127.0.0.1:3000:3000"
```

## Check the result

1. Open `https://resolay.example.com/readyz`. It answers `{"status":"ready"}`.
2. Sign in. A sign-in that fails with `origin-mismatch` means that `RESOLAY_PUBLIC_URL` differs from the address in the browser.
