# Verification

Reproduce the failure on a small fixture before fixing it. Check the failure message to confirm the test reached the intended code path. Run the same test after the fix.

For a command that writes files, check the exit status and inspect the result. Compare the original bytes of files that should stay unchanged. For directories, use a directory-aware check that can distinguish a missing path from an empty directory.

Run the relevant project checks. Report what passed, what failed, and any environments or behaviors you could not verify. Repeat a check when the code changes or a new concern arises.
