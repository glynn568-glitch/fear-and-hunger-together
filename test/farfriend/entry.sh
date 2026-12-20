#!/bin/sh
# Boots the friend's PC: unpack the published download as a first-time player,
# find the game the way play.sh does (a Steam library), shape the line, then start
# the mod's server and a browser the test drives from outside over DevTools.
set -e
HOME_DIR=/home/player
ZIP=/dist/friend.zip
[ -f "$ZIP" ] || { echo "entry: no download at $ZIP"; exit 1; }

# The game, read-only, where Steam on Linux keeps it.
LIB="$HOME_DIR/.local/share/Steam/steamapps/common"
mkdir -p "$LIB"
ln -sfn /game "$LIB/Fear & Hunger"
chown -R player:player "$HOME_DIR/.local"

su player -c "cd ~ && unzip -q $ZIP -d ~/download"
DIR=$(dirname "$(find $HOME_DIR/download -maxdepth 2 -name play.sh | head -1)")
echo "entry: unpacked $(basename "$DIR")"

/usr/local/bin/line.sh "${FAR_LINE:-clean}"

# An antivirus installed on this PC long before the game (test/intercept.js).
[ "$ANTIVIRUS" = 1 ] && /usr/local/bin/intercept.sh setup

# The server, as play.sh starts it (it fetches its own Node.js the first time).
su player -c "cd '$DIR' && sh play.sh --no-browser --port=8420 > /tmp/server.log 2>&1" &
for i in $(seq 1 180); do
    curl -fs -m 2 http://127.0.0.1:8420/coop/hello >/dev/null 2>&1 && break
    sleep 1
done
curl -fs -m 2 http://127.0.0.1:8420/coop/hello >/dev/null || { echo "entry: server did not start"; cat /tmp/server.log; exit 1; }
echo "entry: server up"

# The Windows build's Rust server, built for Linux, when the test brings one: the same
# network and certificate code the Windows executable runs.
if [ -x /dist/fh-together ]; then
    su player -c "mkdir -p ~/rust && cd ~/rust && PORT=8430 FH_DATA=\$HOME/rust/data /dist/fh-together --serve > /tmp/rust.log 2>&1" &
    for i in $(seq 1 30); do curl -fs -m 2 http://127.0.0.1:8430/coop/hello >/dev/null 2>&1 && break; sleep 1; done
    curl -fs -m 2 http://127.0.0.1:8430/coop/hello >/dev/null && echo "entry: rust server up" || { echo "entry: rust server did not start"; cat /tmp/rust.log; }
    socat TCP-LISTEN:8431,fork,reuseaddr TCP:127.0.0.1:8430 &
fi

su player -c "chromium --headless=new --no-sandbox --remote-debugging-port=9222 --user-data-dir=/tmp/friend-profile \
    --autoplay-policy=no-user-gesture-required --mute-audio --window-size=900,700 \
    --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist \
    --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows \
    --disable-features=SkiaGraphite --disable-domain-blocking-for-3d-apis about:blank > /tmp/chrome.log 2>&1" &
for i in $(seq 1 60); do curl -fs http://127.0.0.1:9222/json/version >/dev/null 2>&1 && break; sleep 1; done

# Published to the test: DevTools and the friend's server (both only on this PC's loopback).
socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 &
socat TCP-LISTEN:8421,fork,reuseaddr TCP:127.0.0.1:8420 &
echo "entry: ready"
wait
