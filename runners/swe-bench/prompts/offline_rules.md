---
# Offline Execution Environment Rules (MANDATORY)

1. **No Internet Access**: This container (`/testbed`) is completely OFFLINE. External network connections (PyPI, GitHub, conda channels, apt repositories, curl/wget to external hosts) will fail or hang.
2. **Pre-installed Dependencies**: The target repository, Python interpreter, and all required test dependencies are ALREADY pre-installed in the container image (typically inside the active PATH or `/opt/miniconda3/envs/testbed/bin`). Inspect the local environment (`which python`, `which pytest`, `pip list`, `conda info --envs`) instead of installing anything.
3. **Forbidden Network Commands**: NEVER run `pip install`, `pip download`, `conda install`, `apt-get update/install`, `git fetch`, `git pull`, or `curl`/`wget` to external URLs. `PIP_NO_INDEX=1` is enforced in this container.
4. **Never Repeat Timed-Out or Failing Commands**: If a command times out (exit code 124) or fails with a network/offline/missing-package error, DO NOT re-run the same command. Immediately change strategy: check what is already installed locally in `/testbed` and `/opt/miniconda3`, run targeted tests with the pre-installed Python, and edit source files directly.
5. **Fast Iteration & Submission**: Keep each bash command concise and fast. Always verify your fix with the repository's existing test suite, check `git status` and `git diff`, and finish by outputting `COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT` followed by the final `git diff`.
