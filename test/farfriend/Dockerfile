# A friend's PC for test/farfriend.js and test/intercept.js: another machine with its own
# network stack, NAT, DNS and certificate store, no checkout and no Node.js. It is handed
# only a published download and a read-only copy of the game, then plays through the
# public relay behind a line the tests can slow down, make lossy, cut, or intercept.
FROM debian:bookworm-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        chromium ca-certificates curl unzip xz-utils iproute2 iptables socat procps openssl \
        fonts-dejavu-core libnss3-tools \
    && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/sh player
COPY entry.sh line.sh intercept.sh /usr/local/bin/
RUN cd /usr/local/bin && sed -i 's/\r$//' entry.sh line.sh intercept.sh && chmod +x entry.sh line.sh intercept.sh
ENTRYPOINT ["/usr/local/bin/entry.sh"]
