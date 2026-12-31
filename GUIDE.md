# FORGE Boot User Guide

Version 1.0.0. Download: https://github.com/ARJ-CODEX/forge-boot/releases

Owner: A.R.J  
Official GitHub: https://github.com/ARJ-CODEX

FORGE Boot is a native Linux desktop application for creating bootable USB
drives safely. It works fully offline and sends no data anywhere.

## Install

Download the AppImage or .deb from the release assets and verify `SHA256SUMS`
before running or installing. Builds are unsigned; no trusted Linux signing
identity is claimed. The AppImage may need the executable permission set
(`chmod +x FORGE-Boot-*.AppImage`) before first launch. Writing uses the
system tools `lsblk`, `findmnt`, `pkexec`, `dd`, and `udisksctl`, which are
part of a standard Linux desktop.

## Create bootable USB

Pick an image from your catalog, pick the target USB disk, review the write plan, type the exact confirmation phrase, and write. Every step is checked again in the main process immediately before writing; the plan preview alone never authorizes anything.

## Image inspection

Adding an image inspects its real contents, not its file name: ISO 9660 volume label, Joliet, El Torito boot catalog with BIOS and UEFI entries, MBR partitions, GPT, and hybrid layouts. The verdict is honest: bootable only with positive evidence, not bootable when the format is recognized without boot structure, and unknown otherwise.

## Checksum verification

Verify an image against the publisher SHA-256 checksum file (sha256sum format, BSD format, or a bare hash). A verified image shows a green badge. A mismatch blocks writing completely. An unverified image can still be written, but the plan warns you and asks for acknowledgement.

## Multi-image catalog

Keep up to 200 images in the catalog with format, boot verdict, size, and hash state. Search, sort, re-inspect, hash, verify, remove, and export or import the catalog as JSON. Imported entries carry no trusted verdicts and must be re-inspected before use. The catalog is stored locally only.

## Devices (read-only)

The Devices view lists every disk and partition from lsblk: model, serial, size, transport, removable and read-only flags, filesystem, label, and mount points. Viewing changes nothing. The system disk is marked and can never be a target.

## Write plan preview

Before any write, FORGE Boot hashes the image, re-lists devices, and shows an expiring plan: exact image and hash, exact target disk with model and serial, warnings, the command that will run, and every step. Plans expire after five minutes.

## Typed confirmation and re-verification

Writing requires typing ERASE followed by the exact device path, for example ERASE /dev/sdb. Immediately before writing, the app re-lists devices and confirms the same disk (path, model, serial, size), re-hashes the image, re-lists devices once more after hashing, and refuses if anything changed or new warnings appeared.

## Safety refusals

FORGE Boot always refuses: the system/root disk, any disk with system mounts (/, /boot, /home, swap), read-only disks, partitions instead of whole disks, loop and RAM devices, images larger than the target, an image stored on the target device itself, checksum mismatches, and writing while running as root. Non-removable disks are refused unless you explicitly enable the override for that plan. If the system disk cannot be identified, writing is disabled entirely.

## Writing and read-back verification

Mounted partitions on the target are unmounted first, and writing refuses if any mount remains afterwards. The image is written with dd through pkexec, so your administrator password is asked by the system, never by FORGE Boot. Progress and speed are shown live. You can cancel before writing starts (while hashing, re-verifying, or unmounting) and nothing is written. Once the privileged write itself has started it cannot be stopped from FORGE Boot, because dd runs as administrator and a normal user cannot signal a root process: the Cancel button is disabled, the write runs to completion, and read-back verification still runs afterwards. Do not unplug the device during this phase. After writing, the exact bytes are read back and their SHA-256 is compared with the image; only a match is reported as success. Save the write report as JSON for your records.

## What writing does to the target

Writing replaces the beginning of the target disk with the image, including its partition table. Everything previously on that USB drive becomes inaccessible. There is no undo. Check the model, serial, and size in the plan twice.

## Support and Pro

FORGE Boot is free to use and no feature is locked. A Pro path is prepared in the architecture, but no Pro checkout or license activation is active in this release. You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation.

## Contributor credit

A verified bug reporter may opt in to be credited by chosen display name and GitHub profile as a development contributor. A.R.J remains the owner. Official GitHub: https://github.com/ARJ-CODEX

## Closing the app and unsaved changes

Closing the FORGE Boot window always asks Stay or Exit first, so the app never closes by accident from its main screen. While a hash or inspection is running the question is stronger, and choosing Stay leaves everything untouched. During the privileged write or read-back, Exit is not offered at all: FORGE Boot cannot stop the administrator dd process and will not exit and leave it orphaned, so you must Stay until it finishes. After you confirm Exit at any other time, FORGE Boot stops its own helper processes and waits for cleanup, so no zombie or orphaned processes are left behind. Your catalog and settings are preserved.
