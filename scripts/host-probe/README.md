# gsm host probe (#170)

Runs the host checks of ADR 0002 section 12 (G1 to G5, G7, G8, and the `/proc/self/fd` directory
check added from PR #191). G6 is reported as NOT RUN: sibling hiding is not wanted.

Needs: the real host, root, Node 24 at a path every user can run (`/usr/local/bin/node`), polkit.
It uses only names starting with `gsmprobe` (two users, some units, one polkit rule, one slice,
`/var/lib/gsmprobe`, `/run/gsmprobe`, `/srv/gsmprobe`) and removes them when it ends.
The test slice is limited to 256 MB and 96 tasks; G4 deliberately hits both limits inside it.

## Run

From a checkout of this repository, on the host. No `npm install` is needed.

    sudo node scripts/host-probe/probe.ts 2>&1 | tee probe-run.txt      # about 5 minutes

`sudo` must find a Node that the test users can run too. With Node installed by `nvm` under a home
directory, copy it first and use the copy in every command:

    sudo install -m 755 "$(readlink -f "$(command -v node)")" /opt/gsmprobe-node
    sudo /opt/gsmprobe-node scripts/host-probe/probe.ts
    sudo rm /opt/gsmprobe-node                                           # when all runs are done

## Shutdown checks (G3 and G8) - these reboot the host, so the bot goes down too

    sudo node scripts/host-probe/probe.ts prepare-reboot
    sudo systemctl reboot
    sudo node scripts/host-probe/probe.ts after-reboot 2>&1 | tee ../probe-reboot.txt

Between `prepare-reboot` and `after-reboot`, three small test servers stay installed.

## If something goes wrong

    sudo node scripts/host-probe/probe.ts cleanup

Exit code 0 means every check that ran passed and everything was removed.

The set-up copies `directories.ts`, `refused.ts` and `proc.ts` from `apps/supervisor/src` next to the
dummy processes, so the checks exercise the code that will really run.

Results of the run on 2026-12-26: ADR 0002 section 16.
