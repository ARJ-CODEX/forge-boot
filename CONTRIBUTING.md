# Contributing to FORGE Boot

Owner: A.R.J. Official GitHub: https://github.com/ARJ-CODEX

Bug reports are welcome through GitHub issues. A verified bug reporter
may opt in to be credited by chosen display name and GitHub profile as
a development contributor. A.R.J remains the owner.

Safety rules for any change touching the write path:

- Never weaken a write guard to make a test or a device pass.
- Tests must use temporary files and fake device listings, never real
  disks.
- Every guard change needs a regression test proving the refusal.
- No shell execution; external tools are spawned with argument arrays.
