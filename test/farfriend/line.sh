#!/bin/sh
# The friend's line to the relay (and only to the relay: the test's own view of this
# PC through published ports stays clean).
#   line.sh near|far|awful|clean   delay, jitter, loss and bandwidth to the relay
#   line.sh cut                    the line goes dead silently (Wi-Fi dropped)
#   line.sh restore                back to the profile in /tmp/line
# One-way shaping on the friend's uplink: the delay given is the round trip added.
set -e
DEV=eth0
IP=${RELAY_IP:?RELAY_IP is not set}
case "$1" in
    cut)
        iptables -C OUTPUT -d "$IP" -j DROP 2>/dev/null || iptables -I OUTPUT -d "$IP" -j DROP
        iptables -C INPUT -s "$IP" -j DROP 2>/dev/null || iptables -I INPUT -s "$IP" -j DROP
        echo "line: cut"; exit 0 ;;
    restore)
        while iptables -D OUTPUT -d "$IP" -j DROP 2>/dev/null; do :; done
        while iptables -D INPUT -s "$IP" -j DROP 2>/dev/null; do :; done
        echo "line: restored ($(cat /tmp/line 2>/dev/null || echo clean))"; exit 0 ;;
    # Every profile names a rate: without one netem's jitter reorders packets within a
    # connection, which real lines rarely do and which TCP handles badly.
    near)  NETEM="delay 30ms 8ms distribution normal rate 50mbit" ;;
    far)   NETEM="delay 170ms 40ms distribution normal loss 0.7% rate 20mbit" ;;
    awful) NETEM="delay 380ms 120ms distribution normal loss 3% rate 1500kbit" ;;
    clean) NETEM="" ;;
    *) echo "line.sh near|far|awful|clean|cut|restore"; exit 2 ;;
esac
tc qdisc del dev $DEV root 2>/dev/null || true
if [ -n "$NETEM" ]; then
    tc qdisc add dev $DEV root handle 1: prio
    tc qdisc add dev $DEV parent 1:3 handle 30: netem $NETEM
    tc filter add dev $DEV protocol ip parent 1:0 prio 3 u32 match ip dst "$IP"/32 flowid 1:3
fi
echo "$1" > /tmp/line
echo "line: $1 ${NETEM:-(no shaping)}"
