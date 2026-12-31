# Changelog

## 1.0.0

- Initial release of FORGE Boot.
- Bootable USB creation with three-step flow: image, target disk,
  expiring write-plan preview.
- ISO 9660, Joliet, El Torito (BIOS and UEFI entries), MBR, GPT, and
  hybrid image inspection with honest bootability verdicts.
- SHA-256 hashing and publisher checksum-file verification
  (sha256sum, BSD, and bare-hash formats); mismatches block writing.
- Multi-image catalog (200 images) with search, sort, re-inspection,
  and JSON export/import.
- Read-only device listing with system-disk marking.
- Fail-closed write guards: typed confirmation, device and image
  re-verification, system-disk and system-mount refusal,
  non-removable refusal by default, root-run refusal.
- Live write progress via dd and pkexec, partition unmounting, and
  read-back SHA-256 verification with a savable write report.
- Self bug-hunt hardening: final device re-verification after hashing,
  plan-expiry re-check, still-mounted refusal, image-on-target refusal,
  GPT header CRC validation, truncated/out-of-range boot claims refused,
  verified atomic exports, single-instance lock, signal cleanup, and
  .deb permission normalization.
