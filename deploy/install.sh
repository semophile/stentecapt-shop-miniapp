#!/usr/bin/env bash
set -euo pipefail

# Run after unpacking a reviewed release to /opt/stentecapt/app.
# Server secrets belong only in /etc/stentecapt/shop.env (root:stentecapt 0640).
cd /opt/stentecapt/app
python3 -m venv /opt/stentecapt/venv
/opt/stentecapt/venv/bin/pip install --disable-pip-version-check -q -r backend/requirements.txt
set -a
source /etc/stentecapt/shop.env
set +a
runuser -u stentecapt -- /opt/stentecapt/venv/bin/python -m backend.migrate
install -m 644 deploy/stentecapt-api.service /etc/systemd/system/stentecapt-api.service
install -m 644 deploy/stentecapt-bot.service /etc/systemd/system/stentecapt-bot.service
install -m 644 deploy/nginx.conf /etc/nginx/sites-available/stentecapt
ln -sfn /etc/nginx/sites-available/stentecapt /etc/nginx/sites-enabled/stentecapt
nginx -t
systemctl daemon-reload
systemctl enable stentecapt-api stentecapt-bot
systemctl restart stentecapt-api stentecapt-bot
systemctl reload nginx
systemctl is-active stentecapt-api stentecapt-bot nginx
