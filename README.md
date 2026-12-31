# FORGE Boot

FORGE brand. Owner and author: A.R.J. Official GitHub: https://github.com/ARJ-CODEX — repository: https://github.com/ARJ-CODEX/forge-boot

Bootable USB creator for Linux. A native desktop application (AppImage
and .deb) with real ISO 9660 / El Torito image inspection, SHA-256
checksum verification against publisher checksum files, a multi-image
catalog, read-only device listing, an expiring write-plan preview,
typed confirmation, fail-closed safety refusals, live write progress,
and read-back hash verification of the written bytes.

Official GitHub: https://github.com/ARJ-CODEX

## Highlights

- **Create** — three clear steps: choose an image, choose the target USB
  disk, review the write plan. The plan pins the exact image hash and
  the exact disk (path, model, serial, size), shows warnings and the
  command that will run, and expires after five minutes.
- **Image inspection** — contents, not file names: ISO 9660 volume
  label, Joliet, El Torito boot catalog with BIOS and UEFI entries,
  MBR partitions, GPT, and hybrid layouts. Bootable is claimed only
  with positive evidence; unknown stays unknown.
- **Checksum verification** — publisher SHA-256 files in sha256sum,
  BSD, or bare-hash format. A mismatch blocks writing completely.
- **Multi-image catalog** — up to 200 images with format, boot verdict,
  size, and hash state; search, sort, re-inspect, hash, verify, and
  JSON export/import. Imported entries must be re-inspected before use.
- **Devices** — read-only lsblk listing of every disk and partition
  with model, serial, transport, removable/read-only flags, filesystem,
  and mount points. The system disk is marked and never writable.
- **Guarded writing** — typed `ERASE /dev/sdX` confirmation, device and
  image re-verification immediately before writing, unmount of target
  partitions, `dd` through `pkexec` with live progress, then read-back
  SHA-256 verification. Only a verified match is reported as success,
  and the write report can be saved as JSON.

## Safety model

Writing is fail-closed. FORGE Boot always refuses the system/root disk,
disks with system mounts (`/`, `/boot`, `/home`, swap, and similar),
read-only disks, partitions instead of whole disks, loop and RAM
devices, images larger than the target, an image stored on the
target itself, checksum mismatches, and
writing while running as root. Non-removable disks are refused unless
the override is explicitly enabled for that plan. If the system disk
cannot be identified, writing is disabled entirely while listing and
inspection keep working.

No shell commands are accepted from the interface. The renderer is
sandboxed with context isolation and no Node integration; the Content
Security Policy blocks all network connections. Every action is a
named, validated IPC operation in the main process, external tools are
spawned with argument arrays, and the renderer can never name a write
target directly — it can only execute a stored, expiring plan with the
typed confirmation phrase. FORGE Boot works fully offline.

## Install

Download the AppImage or .deb from the release assets, verify
`SHA256SUMS`, then run the AppImage or install the .deb with your
package manager. Builds are unsigned; no trusted Linux signing
identity is claimed. System tools used: `lsblk`, `findmnt`, `pkexec`,
`dd`, `udisksctl` (standard on a Linux desktop).

## Guide

See [GUIDE.md](GUIDE.md). The same guide is available inside the app.

## Pro and sponsor

The free version is complete and no feature is locked. A Pro path is
planned in the architecture, but no Pro checkout or license activation
is active in this release. You can support A.R.J voluntarily through
the coffee icon in the app, which opens the official donate page:
https://arj-donate.pages.dev. No feature is locked behind a donation.

## License

Proprietary A.R.J License. See [LICENSE](LICENSE).

## Contributor credit

A verified bug reporter may opt in to be credited by chosen display
name and GitHub profile as a development contributor. A.R.J remains
the owner.
