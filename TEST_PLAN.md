# FORGE Boot Test Plan

Standards: ISO/IEC/IEEE 29119 test documentation, ISTQB techniques
(equivalence partitioning, boundary values, decision tables, state
transitions, exploratory charters), OWASP ASVS/WSTG for the Electron
surface, WCAG 2.2 AA targets, property/fuzz testing for parsers.
Evidence levels: E1 mock, E2 real mechanism, E3 packaged artifact,
E4 real device/hardware.

## Write-path test scope (read this first)

No test ever writes to a real disk. Writer tests inject a fake device
listing and a fake pkexec that maps the target device path onto a
temporary file, so the real `dd` binary, real progress parsing, and
real read-back SHA-256 verification run end to end (E2 for the dd
mechanism). Refusal tests assert that `dd` was never spawned.
Writing to a real USB device through a real pkexec prompt, unmounting
real partitions with udisksctl, and booting from a written device are
NOT TESTED (E4) and must be verified on real hardware before any
release claim.

## Areas

| Area | Technique | State |
| --- | --- | --- |
| Device eligibility decision table (system disk, system mounts, read-only, non-removable, size, checksum, unknown root) | ISTQB decision table + boundary values | PASS (E2 logic) |
| Writer guards: typed phrase, expiry (incl. expiry during hash), ack, new warnings after plan, root run, missing tools, device swap (incl. swap during hash, final re-verification), image change, image stored on target, unmount failure, still-mounted after unmount | State transition + adversarial | PASS (E2, temp file) |
| dd write + progress + read-back verify + mismatch | Real mechanism | PASS (E2, temp file) |
| Real USB write via pkexec, real unmount, boot from device | E4 hardware | NOT TESTED |
| ISO 9660 / Joliet / El Torito BIOS+UEFI / MBR / GPT (header CRC, MyLBA, entry geometry) / hybrid parsing; truncated ISO, out-of-file boot image and partitions never claimed bootable | Equivalence partitions + crafted fixtures | PASS (E2) |
| Parser robustness | Property/fuzz, 600 random + 200 mutated buffers | PASS (E2) |
| Checksum file formats and matching ambiguity | Equivalence partitions | PASS (E2) |
| Catalog sanitize (UTF-8 byte caps, surrogate-safe, absurd timestamps clamped, control-char paths refused), cap, dedupe, import distrust, round-trip; verified atomic export refuses symlink/hard-link targets, read-back SHA-256, no temp litter | Contract/round-trip + boundary | PASS (E2) |
| lsblk parsing (malformed, human sizes, duplicates) | Adversarial input | PASS (E2) |
| A.R.J links, slash allowlist, branding, guide sync, version sync | Permanent audit | PASS (E2) |
| CSP, sandbox, no-shell, IPC surface | OWASP ASVS/WSTG checks | PASS (E2) |
| Overflow/scroll, 5 views × 3 sizes, open drawer | Practical Electron launch (Xvfb) | PASS (E2) |
| Back law, zombie/orphan cleanup with grandchild pipe; single-instance lock, SIGTERM/SIGINT cleanup, permission denial, exact sender URL | Real spawn + practical launch | PASS (E2) |
| Privileged cancel/exit honesty: cancel refused during root dd write/read-back (EPERM stub), no partial claim, read-back still runs; exit Stay-only while privileged, before-quit prevented; cancel before write still aborts | State transition + stubbed EPERM child, temp file | PASS (E2) |
| .deb packaging wiring: afterPack permission normalization 755/644/755 with chrome-sandbox setuid 4755 preserved, umask 022, lockfile, Electron 45 | Packaging audit + afterPack behavior on 2770/770/660/4755 tree | PASS (E2 wiring) |
| AppImage/.deb packaging, install, uninstall | E3 packaged artifact | NOT TESTED |
| Real Linux desktop hardware, Wayland/X11, GNOME/KDE | E4 hardware | NOT TESTED |
| Accessibility audit with assistive technology | WCAG 2.2 AA | NOT TESTED (labels/focus implemented) |
| Performance budgets on low-end hardware | Measured budgets | NOT TESTED |

## Entry/exit criteria

Exit for local completion: 0 failing tests across 3 suite runs,
smoke launch green, no zombie processes. Release additionally
requires the NOT TESTED rows above to be closed or explicitly
accepted, plus reviewer verdict per A.R.J law.
