#!/bin/sh
# What antivirus "HTTPS scanning" or an office proxy does to the player's traffic:
# every connection the player's programs make to the relay is taken over by a local
# interceptor that shows its own certificate for the relay's address, signed by its
# own authority, which the antivirus added to the system's trusted list when it was
# installed (before the game started, so `setup` runs at boot).
#   intercept.sh setup       the antivirus is installed: its authority is trusted
#   intercept.sh on          intercept with a certificate from that trusted authority
#   intercept.sh untrusted   intercept with one from an authority nobody trusts (an attacker)
#   intercept.sh off         stop
set -e
IP=${RELAY_IP:?RELAY_IP is not set}
D=/etc/interceptor
stop() {
    while iptables -t nat -D OUTPUT -p tcp -d "$IP" --dport 443 -m owner --uid-owner player -j REDIRECT --to-ports 8443 2>/dev/null; do :; done
    pkill -f 'OPENSSL-LISTEN:8443' 2>/dev/null || true
}
authority() { # name, subject
    openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=$2" -keyout $D/$1-ca.key -out $D/$1-ca.pem >/dev/null 2>&1
    openssl req -newkey rsa:2048 -nodes -subj "/CN=$IP" -keyout $D/$1-leaf.key -out $D/$1-leaf.csr >/dev/null 2>&1
    printf "subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n" "$IP" > $D/leaf.ext
    openssl x509 -req -in $D/$1-leaf.csr -CA $D/$1-ca.pem -CAkey $D/$1-ca.key -CAcreateserial -days 7 \
        -extfile $D/leaf.ext -out $D/$1-leaf.pem >/dev/null 2>&1
    cat $D/$1-leaf.pem $D/$1-leaf.key > $D/$1-leaf.both
}
intercept() { # which leaf
    stop
    # The interceptor runs as root; only the player's connections are redirected into it.
    socat OPENSSL-LISTEN:8443,reuseaddr,fork,cert=$D/$1-leaf.both,verify=0 OPENSSL:$IP:443,verify=0 >/tmp/interceptor.log 2>&1 &
    iptables -t nat -A OUTPUT -p tcp -d "$IP" --dport 443 -m owner --uid-owner player -j REDIRECT --to-ports 8443
    sleep 0.5
}
case "$1" in
    setup)
        mkdir -p $D
        authority trusted "Example Antivirus Web Shield Root"
        authority rogue "Rogue Interceptor"
        cp $D/trusted-ca.pem /usr/local/share/ca-certificates/interceptor.crt
        update-ca-certificates >/dev/null 2>&1
        su player -c "mkdir -p ~/.pki/nssdb; certutil -d sql:\$HOME/.pki/nssdb -N --empty-password 2>/dev/null || true; certutil -d sql:\$HOME/.pki/nssdb -A -t 'C,,' -n interceptor -i $D/trusted-ca.pem"
        echo "intercept: antivirus authority trusted" ;;
    on) intercept trusted; echo "intercept: on" ;;
    untrusted) intercept rogue; echo "intercept: untrusted" ;;
    off) stop; echo "intercept: off" ;;
    *) echo "intercept.sh setup|on|untrusted|off"; exit 2 ;;
esac
