`./setup.sh https` puts wapa-box on HTTPS with a free [Let's Encrypt](https://letsencrypt.org) certificate. It needs a domain whose DNS is on Cloudflare; nothing has to be reachable from the internet to get the certificate.

1. Asks for the domain and wapa-box's name on it (the domain itself, or one word in front, like `wapa.example.com`).
2. Installs `certbot` and `certbot-dns-cloudflare` from Arch's own repos.
3. Asks for a Cloudflare API token limited to Zone → DNS → Edit on that domain, typed hidden on the server. It's checked against Cloudflare and saved in `/etc/letsencrypt/cloudflare.ini`, readable by root only, never logged or put on a command line.
4. Tries Let's Encrypt's test server first (nothing is kept), then gets a wildcard certificate for `*.<domain>` and `<domain>`, so wapa-box's own name stays out of the public logs of issued certificates.
5. Turns on `certbot-renew.timer` with a hook that reloads nginx after each renewal, and reinstalls with `HTTPS=on`.

nginx then serves wapa-box on port 443 with HTTP/2 and a hybrid post-quantum key exchange (X25519MLKEM768, with classical fallbacks), sends HSTS on that one name, and redirects plain HTTP to it, except for requests from the server itself (the wizard's checks and the automatic update's health check use `http://127.0.0.1:<port>`). Sign-in refuses plain HTTP from then on. Running the step again keeps a certificate that's still right.

**Ready for outside visitors.** These are always on, and matter once wapa-box is reachable from the internet:

- nginx knows who is at home: the server itself and its home network, which `install.sh` works out from the server's own addresses (`HOME_NETS` sets it by hand).
- From outside, the System page's admin requests, the download controls, and Nyaa search answer 404, and `/seerr/` wants a wapa-box sign-in first.
- Rate limits: password sign-in 5 a minute per address, the rest of `/auth/` 60, Quick Connect's steps that need no sign-in 30, setup links 5; past that, 429.
- Two-factor is required from outside (see [Sign-in security](Sign-in-security)).
- The daily check also reports the days left on the certificate (a problem under 14, since certbot renews at 30), whether wapa-box's firewall is loaded, and, with the firewall off, which ports answer the whole network.

**Opening it up** is done on your router, not by wapa-box: forward TCP 443 only (the certificate doesn't need port 80) to the server's fixed address, and point a DNS-only record (not proxied by Cloudflare) at your home's public address. Turn on wapa-box's firewall first. Behind a provider's carrier-grade NAT there's no public address to forward. The Dynamic DNS timer keeps the record on the home address when it changes (see below).

