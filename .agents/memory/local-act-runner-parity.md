---
name: Local Act runner parity
description: How this Replit workspace's Act containers differ from hosted GitHub runners.
---

The local Act base image is not equivalent to a hosted GitHub runner. Mapping the job to an unprivileged UID does not provide passwordless `sudo`, so fixture steps that install PostgreSQL and Redis can wait at a password prompt. The image also lacks media and browser tools used by tests.

**Why:** The workflow relies on hosted-runner capabilities while Act starts a minimal container; changing tests to skip fixtures would hide rather than solve the local-runner mismatch.

**How to apply:** Keep tests unprivileged and unchanged. Use a disposable runner image with passwordless sudo limited to that container, provide FFmpeg/ffprobe and the configured Chromium executable, and preserve ignored nested dependency trees in any bind-mounted source copy.
