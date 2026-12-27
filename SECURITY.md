# Security policy

Report vulnerabilities privately to security@falcorelabs.com (see also `/.well-known/security.txt`). Do not open a public issue. Include the SDK and version, what you did, and the `request_id` if the API was involved. We acknowledge within 2 business days.

SDK commitments: keys are never logged or placed in URLs, errors or `repr`/`Debug`; webhook checks are constant-time; every SDK has a regression test that the key never appears in logs or error text.
