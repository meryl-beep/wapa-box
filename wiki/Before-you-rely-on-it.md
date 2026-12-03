- **Internet on client devices:** not needed. The fonts, the icons, and hls.js ship with wapa-box (`web/vendor`). Posters from TMDB (through Jellyseerr) and the Arch news links still need it.
- **Browsers:** colors are mixed with CSS `color-mix()`, which needs Chrome or Edge 111, Firefox 113, or Safari 16.2 and newer (2023 on). Older TV browsers may lose borders and tints.
- **Status:** installed for real for the first time on 2026-12-02, in a test VM (Hyper-V, CPU transcoding only), and used from outside over HTTPS the same night. Not yet run on the Legion Go or with a real GPU. `vm/install-arch.sh` puts a minimal Arch on a test VM.
- **Testing:** unit tests, the sign-in service's tests and browser tests against the preview run on GitHub for every push, with shellcheck and nginx's check of the site; see [Development](Development).
- **Big libraries:** the search index is one request for every movie and show, refetched every ten minutes. That's quick for thousands of titles; tens of thousands will make the first search of a session slower.
- **Away from home:** works over HTTPS (see [HTTPS and away from home](HTTPS-and-away-from-home)), with two-factor required from outside. Turn HTTPS and the firewall on before forwarding a port, forward 443 only, and never open ports 8096 or 8080 to the internet.
- **Hardware transcoding:** set up and tested for you; see [Hardware transcoding](Hardware-transcoding).

