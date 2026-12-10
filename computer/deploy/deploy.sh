#!/usr/bin/env bash
# Put You Get a Computer! on exe.dev.
#   ./deploy/deploy.sh template    # make the template computer every guest gets a copy of
#   ./deploy/deploy.sh conductor   # make the conductor (phone page + TV wall), the submitted link
#   ./deploy/deploy.sh check       # show both, and whether they answer
#   TRIGGER_PROJECT_REF=proj_x ./deploy/deploy.sh trigger   # optional: run births as Trigger.dev jobs
# Needs: exe.dev registered on this laptop, and ~/.exe-token made with
#   ssh exe.dev ssh-key generate-api-key --label=room --cmds="'cp,share port,share set-public,ls'" --exp=1d > ~/.exe-token && chmod 600 ~/.exe-token
# Never runs rm. Never prints the token.
set -euo pipefail
cd "$(dirname "$0")/.."

PREFIX="${PREFIX:-ygac}"
TPL="${PREFIX}-tpl"
COND="${PREFIX}"
PORT=8000
SSHO=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)
TOKEN_FILE="${TOKEN_FILE:-$HOME/.exe-token}"

say() { printf '\n\033[1;33m== %s\033[0m\n' "$*"; }
exe() { ssh "${SSHO[@]}" exe.dev "$@"; }
on() { local vm=$1; shift; ssh "${SSHO[@]}" "$vm.exe.xyz" "$@"; }

make_vm() {
  local vm=$1
  if exe ls 2>/dev/null | grep -qE "(^|[[:space:]])$vm([[:space:]]|\.|$)"; then echo "$vm already exists, reusing it"; return; fi
  exe new --name="$vm" || { echo "Could not create $vm (name taken?). Rerun with PREFIX=ygac-yourname"; exit 1; }
}

wait_ssh() {
  local vm=$1
  for i in $(seq 1 30); do on "$vm" true 2>/dev/null && return; sleep 3; done
  echo "$vm.exe.xyz did not accept ssh"; exit 1
}

install_node() { # vm [extra apt packages]
  on "$1" "command -v node >/dev/null || (sudo apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs ${2:-} >/dev/null); node -v"
}

unit() { # vm name workdir script envfile
  on "$1" "sudo tee /etc/systemd/system/$2.service >/dev/null <<EOF
[Unit]
Description=$2
After=network-online.target
Wants=network-online.target
[Service]
User=\$(whoami)
WorkingDirectory=\$HOME/$3
EnvironmentFile=-\$HOME/$3/.env
Environment=PORT=$PORT
ExecStart=\$(command -v node) \$HOME/$3/$4
Restart=always
RestartSec=1
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now $2 && sleep 1 && systemctl is-active $2"
}

publish() {
  exe share port "$1" "$PORT"
  exe share set-public "$1"
}

case "${1:-}" in
template)
  say "Creating template computer $TPL"
  make_vm "$TPL"; wait_ssh "$TPL"
  say "Port check (something else on $PORT?)"; on "$TPL" "ss -ltnp 2>/dev/null | grep -E ':$PORT\\b' || echo 'port $PORT free'"
  install_node "$TPL"
  on "$TPL" 'mkdir -p ~/child'
  scp "${SSHO[@]}" template/child.mjs template/child.html "$TPL.exe.xyz:child/"
  on "$TPL" "printf 'CONDUCTOR_URL=https://$COND.exe.xyz\n' > ~/child/.env"
  unit "$TPL" ygac-child child child.mjs
  publish "$TPL"
  say "Template live check"; sleep 2; curl -fsS "https://$TPL.exe.xyz/vitals" && echo
  ;;
conductor)
  [ -s "$TOKEN_FILE" ] || { echo "No token at $TOKEN_FILE. Make it first (see the top of this file)."; exit 1; }
  LONGEST=$(tr -s '[:space:]' '\n' < "$TOKEN_FILE" | awk '{ if (length($0) > m) m = length($0) } END { print m+0 }')
  [ "$LONGEST" -gt 60 ] || { echo "$TOKEN_FILE does not hold a token (was exe.dev registered and subscribed when you made it?). Make it again."; exit 1; }
  say "Creating conductor $COND"
  make_vm "$COND"; wait_ssh "$COND"
  install_node "$COND" npm
  on "$COND" 'mkdir -p ~/app/conductor/public ~/app/template'
  scp "${SSHO[@]}" conductor/server.mjs conductor/spawn.mjs conductor/content.mjs conductor/package.json "$COND.exe.xyz:app/conductor/"
  scp "${SSHO[@]}" conductor/public/index.html conductor/public/wall.html "$COND.exe.xyz:app/conductor/public/"
  scp "${SSHO[@]}" template/child.html "$COND.exe.xyz:app/template/"
  scp "${SSHO[@]}" "$TOKEN_FILE" "$COND.exe.xyz:app/conductor/.exe-token"
  SECRET=$( [ -f deploy/.secrets ] && . deploy/.secrets && echo "${APP_SECRET:-}" ); SECRET=${SECRET:-$(openssl rand -hex 12)}
  on "$COND" "chmod 600 ~/app/conductor/.exe-token && cd ~/app/conductor && npm install --silent --omit=dev >/dev/null 2>&1; cat > .env <<EOF
PUBLIC_URL=https://$COND.exe.xyz
PREFIX=$PREFIX
TEMPLATE_VM=$TPL
CHILD_PORT=$PORT
MAX_COMPUTERS=${MAX_COMPUTERS:-8}
CONCURRENCY=${CONCURRENCY:-3}
EXE_TOKEN_FILE=\$HOME/app/conductor/.exe-token
APP_SECRET=$SECRET
${TRIGGER_SECRET_KEY:+TRIGGER_SECRET_KEY=$TRIGGER_SECRET_KEY}
EOF
chmod 600 .env"
  printf 'APP_SECRET=%s\nCONDUCTOR=https://%s.exe.xyz\n' "$SECRET" "$COND" > deploy/.secrets && chmod 600 deploy/.secrets
  unit "$COND" ygac-conductor app/conductor server.mjs
  publish "$COND"
  say "Conductor live check"; sleep 2; curl -fsS -o /dev/null -w "phone page %{http_code}\n" "https://$COND.exe.xyz/"; curl -fsS "https://$COND.exe.xyz/vitals" && echo
  echo "Phone page: https://$COND.exe.xyz   TV wall: https://$COND.exe.xyz/wall"
  ;;
update)  # push changed page/server files to running VMs
  scp "${SSHO[@]}" conductor/server.mjs conductor/spawn.mjs conductor/content.mjs "$COND.exe.xyz:app/conductor/"
  scp "${SSHO[@]}" conductor/public/index.html conductor/public/wall.html "$COND.exe.xyz:app/conductor/public/"
  scp "${SSHO[@]}" template/child.html "$COND.exe.xyz:app/template/"
  scp "${SSHO[@]}" template/child.mjs template/child.html "$TPL.exe.xyz:child/"
  on "$COND" 'sudo systemctl restart ygac-conductor'; on "$TPL" 'sudo systemctl restart ygac-child'
  echo "Updated. New guests get the new child page; already-born computers keep the old one."
  ;;
spawn)   # birth one computer from the laptop, e.g. to test or pre-birth fallbacks
  . deploy/.secrets
  curl -fsS -X POST -H "x-app-secret: $APP_SECRET" -H 'Content-Type: application/json' -d "{\"purpose\":\"${2:-cocoa}\"}" "$CONDUCTOR/admin/spawn"; echo
  ;;
trigger) # point the Trigger.dev worker at this conductor. Usage: TRIGGER_PROJECT_REF=proj_xxx ./deploy/deploy.sh trigger
  . deploy/.secrets
  : "${TRIGGER_PROJECT_REF:?Set TRIGGER_PROJECT_REF=proj_... (Trigger.dev dashboard, project settings)}"
  sed -i.bak "s/process.env.TRIGGER_PROJECT_REF || \"[^\"]*\"/process.env.TRIGGER_PROJECT_REF || \"$TRIGGER_PROJECT_REF\"/" trigger/trigger.config.ts && rm -f trigger/trigger.config.ts.bak
  printf 'EXE_TOKEN_FILE=%s\nAPP_SECRET=%s\n' "$TOKEN_FILE" "$APP_SECRET" > trigger/.env && chmod 600 trigger/.env
  echo "1) In a new tab: cd trigger && caffeinate -dims npx trigger.dev@latest dev"
  echo "2) Then: TRIGGER_SECRET_KEY=tr_dev_... ./deploy/deploy.sh conductor   (key from the dashboard, API keys, Development)"
  ;;
check)
  exe ls || true
  for vm in "$COND" "$TPL"; do curl -s -o /dev/null -w "$vm %{http_code}\n" --max-time 6 "https://$vm.exe.xyz/vitals" || true; done
  ;;
*) sed -n '2,10p' "$0"; exit 1 ;;
esac
