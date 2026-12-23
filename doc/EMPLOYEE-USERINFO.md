# Employee sign-in with OIDC UserInfo

Configure DELEGRA_IAM_PROVISION_ISSUER, include it in DELEGRA_IAM_ALLOWED_ISSUERS,
and set DELEGRA_IAM_PROVISION_ORG_ID to the target company. Configure
DELEGRA_IAM_USERINFO_URL or DELEGRA_IAM_DISCOVERY_URL. A fixed endpoint takes
precedence. Discovery must return the configured issuer and a same-origin
UserInfo endpoint. Use HTTPS or a controlled internal network for HTTP.

Setting either URL replaces JWT-based employee exchange for the instance.
Coordinate the switch with Experts clients using employeeLogin, delegraBaseUrl
and delegraOrgId. Check legacy subject bindings against employee numbers before
switching. To roll back, remove both URLs and restore the original IAM settings
and client configuration.

The employee_profile grant accepts issuer, workNo, name and subject_token.
The server checks the bearer with UserInfo before provisioning. Match the DSH
mapping with DELEGRA_IAM_WORK_NO_CLAIM (employeeNumber) and
DELEGRA_IAM_USERINFO_NAME_CLAIM (displayName). Employee numbers are strings.
Do not log request bodies, credentials or UserInfo responses.
