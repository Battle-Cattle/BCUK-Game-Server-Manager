# gsm host probe (#170)

Runs the host checks of ADR 0002 section 12 (G1 to G5, G7, G8, and the `/proc/self/fd` directory
check added from PR #191). G6 is reported as NOT RUN: sibling hiding is not wanted.

Needs: the real host, root, Node 24 at a path every user can run, polkit.
It uses only names starting with `gsmprobe` (two users, some units, one polkit rule, one slice,
`/var/lib/gsmprobe`, `/run/gsmprobe`, `/srv/gsmprobe`) and removes them when it ends.
The test slice is limited to 256 MB and 96 tasks; G4 deliberately hits both limits inside it.

## Run

Everything here runs as root, so take both the code and Node from places only root can write. Do
not run a checkout or a Node that a service account (the bot's, say) can change, and do not copy
such a Node elsewhere: the copy is no more trustworthy than the original.

    sudo git clone https://github.com/Battle-Cattle/BCUK-Game-Server-Manager /opt/gsmprobe-src

If `/usr/local/bin/node` or `/usr/bin/node` is not a root-owned Node 24, fetch the official one
(check the current version and your architecture first):

    sudo -i
    cd /opt && v=v24.24.0 f=node-$v-linux-x64.tar.xz
    curl -fsSO https://nodejs.org/dist/$v/$f -O https://nodejs.org/dist/$v/SHASUMS256.txt
    grep " $f\$" SHASUMS256.txt | sha256sum -c && tar -xJf $f --no-same-owner
    exit

Then, with `node` below being that one (`/opt/node-v24.24.0-linux-x64/bin/node`). No `npm install`
is needed:

    cd /opt/gsmprobe-src
    set -o pipefail     # so that `| tee` keeps the probe's exit code
    sudo node scripts/host-probe/probe.ts 2>&1 | tee ~/probe-run.txt      # about 5 minutes

## Shutdown checks (G3 and G8) - these reboot the host, so the bot goes down too

    sudo node scripts/host-probe/probe.ts prepare-reboot
    sudo systemctl reboot
    set -o pipefail     # again: the reboot ended that shell
    sudo node scripts/host-probe/probe.ts after-reboot --rebooted-by-itself 2>&1 | tee ~/probe-reboot.txt

Give `--rebooted-by-itself` only if the machine came back without a forced reset or power cycle:
the journal cannot show the last part of a shutdown. Without it G3 is NOT RUN, and because
`after-reboot` cleans up, judging it again means starting from `prepare-reboot`.

Between `prepare-reboot` and `after-reboot`, three small test servers stay installed.

One run at a time: a second one stops at `/run/gsmprobe.lock`.

## If something goes wrong

    sudo node scripts/host-probe/probe.ts cleanup

Where the probe's state directory `/var/lib/gsmprobe` exists, `cleanup` stops and removes what the
probe's names cover: the units (`gsmprobe-server@*`, `gsmprobe-supervisor.service`,
`gsmprobe-other.service`, its slice), the users `gsmprobe-sup` and `gsmprobe-game` with their
processes, `/srv/gsmprobe` and its polkit rule. Without that directory it changes nothing and only
lists what has those names. If a run was killed with
`kill -9`, first check that none of its commands is still running
(`pgrep -af 'systemctl|useradd|userdel|pkill'`): a late one could act on the next run's units.

Exit code 0 means every check that ran passed and everything was removed.

The set-up copies `directories.ts`, `refused.ts` and `proc.ts` from `apps/supervisor/src` next to the
dummy processes, so the checks exercise the code that will really run.

Results of the run on 2026-12-26: ADR 0002 section 16.
