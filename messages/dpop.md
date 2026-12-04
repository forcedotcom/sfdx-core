# invalidDpopProofOptions

Invalid DPoP proof options: %s

# invalidDpopKeyReference

Invalid DPoP key reference. Expected a UUID.

# dpopKeyNotFound

No DPoP key was found for reference %s.

# dpopKeyStorageFailed

The DPoP key could not be stored in the OS keychain or in a local key file: %s

# invalidDpopAuth

The authorization for %s is not a valid DPoP authorization: %s

# invalidDpopAuth.actions

- Log in to the org again.

# dpopAuthUrlUnsupported

The authorization for %s is bound to a DPoP key on this machine and can't be exported as an SFDX auth URL.

# dpopAuthConfiguration

DPoP is enabled but a DPoP key could not be created: %s

# dpopAuthConfiguration.actions

- Log in again with DPoP disabled.

# dpopSessionUnavailable

The DPoP key for %s could not be loaded: %s

# dpopSessionUnavailable.actions

- Log in to the org again to create a new DPoP key.

# dpopRequiredForLogin

The app requires DPoP, so you can't log in to it without DPoP.

# dpopRequiredForLogin.actions

- Log in again with DPoP enabled.

# dpopRequiredForChildOrg

The app requires DPoP, so you can't log in to %s without DPoP. It tried to log in without DPoP because its parent org, %s, doesn't use DPoP. The org itself was created and doesn't need to be created or refreshed again.

# dpopRequiredForChildOrg.actions

- Log in to %s again with a JWT login that has DPoP enabled, and then resume the scratch org or sandbox creation to log in to this org.
- Or log in to %s directly with a JWT login that has DPoP enabled.

# dpopRequiredForSession

This authorization doesn't use DPoP, but its app requires DPoP. Log in to the org again with DPoP enabled to get a DPoP session.

# authTimeoutWithoutDpop.actions

- If the browser showed "missing required dpop_jkt for code binding", the app requires DPoP. Log in again with DPoP enabled.
