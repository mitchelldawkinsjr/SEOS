# Deploying SEOS from GitHub

**Actions → Deploy SEOS to the VPS → Run workflow** puts the newest commit on `main` live. It only runs when someone presses it.

| Action | What it does |
|---|---|
| `deploy` | Puts a commit from `main` live. Its `test` check must have passed. |
| `status` | Reports the live commit, health, runs in progress and free disk. Changes nothing. |
| `rollback` | Puts back the version that ran before. The database keeps its current contents. |

## What a deploy does

1. The server fetches the commit from GitHub and builds it beside the running SEOS.
2. It waits until no worker holds a run (30 minutes unless you choose otherwise). If work is still running then, it stops and changes nothing.
3. It backs up the database, code, settings and images.
4. It switches the control plane and console, then restarts the two MCP services. SEOS is down for about 15 to 20 seconds.
5. It checks the containers' health, the API, the console and the MCP services. If any check fails, it puts the previous version back by itself and the run goes red.

Cancelling the run before the switch stops the deploy, within about a minute. Once the switch has begun, the server finishes it, or goes back, even if GitHub loses its connection.

A deploy never changes the server's `.env`. When a version adds a setting, the run names it and you add it by hand. It also leaves the Cezar container alone.

The server keeps the last 5 backups in `/var/lib/seos-deploy/backups`, their databases in the `/data/backups` folder of the data volume, and full logs in `/var/lib/seos-deploy/logs`. This repository is public, so the log on GitHub shows progress lines only.

## Why GitHub reaches the server this way

GitHub connects over SSH with a key made for this. On the server that key can start one command, `seos-deploy`, and nothing else: no shell, no file copy, no tunnel. The command accepts only commits that are on `main`, and fetches them itself. So someone who stole the key could redeploy or roll back SEOS, but not run their own code or read its settings.

| Other way | Why not |
|---|---|
| GitHub joins Tailscale | Nothing new is public, but it needs a Tailscale credential in GitHub, and deploys stop whenever the server's own Tailscale key lapses. |
| A GitHub runner on the server | This repository is public, so a pull request from a stranger could end up running on the server. |
| The server checks GitHub on a timer | No key at all, but no button, no wait you can watch and no result on GitHub. |

## Setup, once

On the server, as root (needs `git`, `rsync`, `curl` and Docker Compose):

1. Install the command from a checkout of `main`: `install -m 755 -o root -g root scripts/vps/seos-deploy.sh /usr/local/sbin/seos-deploy`
2. Make a key pair for this alone, on your own computer: `ssh-keygen -t ed25519 -N "" -C seos-github-deploy -f seos-github-deploy`
3. Add one line to `/root/.ssh/authorized_keys`, with the contents of `seos-github-deploy.pub` at the end:

   ```
   restrict,command="/usr/local/sbin/seos-deploy" ssh-ed25519 AAAA... seos-github-deploy
   ```

On GitHub, under **Settings → Environments**, make an environment named `production`:

4. **Deployment branches and tags:** selected branches, `main` only. This keeps the key away from workflows on other branches, SEOS's own streams included.
5. **Secret** `SEOS_DEPLOY_SSH_KEY`: the contents of `seos-github-deploy`, the private half. Delete both files afterwards.
6. **Variable** `SEOS_VPS_HOST`: the server's public address.
7. **Variable** `SEOS_VPS_HOST_KEY`: the first two words of `/etc/ssh/ssh_host_ed25519_key.pub` on the server, so GitHub can tell it is talking to the right one.

Then run `status` first. It proves the connection and changes nothing.

The installed command does not update itself. When a version changes `scripts/vps/seos-deploy.sh`, the run says so, and step 1 is repeated by hand.

To turn it off, remove the line from `authorized_keys`.

## Rehearsing a change to the command

`bash scripts/vps/rehearse-deploy.sh` runs it against real Docker with a small stand-in for SEOS: refusals, waiting, a cancelled run, a deploy, a rollback, a version that fails its checks and one that won't start. It refuses to run where SEOS itself is installed.
