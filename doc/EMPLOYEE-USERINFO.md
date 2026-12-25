# Employee sign-in with OIDC UserInfo

For single-company deployments set DELEGRA_SSO_ISSUER to the exact OIDC issuer
and DELEGRA_COMPANY_ID to the existing Delegra company UUID. Nacos reads the
same company setting. Keep the existing employee signing key. Use HTTPS or
a controlled internal network for HTTP.

POST /oauth/token-exchange accepts an employee_profile grant with subject_token.
The server reads the issuer's /.well-known/openid-configuration anonymously,
checks the issuer and calls the same-origin userinfo_endpoint with the bearer.
It uses employeeNumber (string, preserving leading zeros) and displayName.
No client-selected company, scope or identity is used for provisioning.
The response adds employee { issuer, subject, orgId } to the standard ticket.
The subject is the verified employee number. Never log credentials or profiles.

Upgrade the server before Experts. Existing clients sending issuer, workNo and
name must still match all three. New clients enable employeeLogin with
delegraBaseUrl and can pin delegraOrgId to an expected company. Check existing
issuer/subject bindings before switching. Restore the old client before rolling
back the server.

DELEGRA_SSO_ISSUER selects Discovery even when legacy URL and claim settings
are present. A missing DELEGRA_COMPANY_ID disables this grant. Without the new
issuer, previous DELEGRA_IAM_* UserInfo and JWT settings remain available.
