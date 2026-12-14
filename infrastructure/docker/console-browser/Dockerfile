# One browser for the universal BMC console: Chromium on a virtual screen, shown to IronWatch over VNC.
# It has no internet: every page goes through IronWatch's console proxy, which lets it reach only the BMC
# of the current session (through the server's DC agent). IronWatch wipes it after every session.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium xvfb x11vnc openbox socat dumb-init fonts-dejavu-core fonts-liberation ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -u 1000 browser

COPY start.sh /start.sh
USER browser
# 5900: the screen (VNC), 9223: browser control for IronWatch (DevTools)
EXPOSE 5900 9223
ENTRYPOINT ["dumb-init", "--"]
CMD ["/bin/sh", "/start.sh"]
