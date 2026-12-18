# One-time Apple setup for the check-in iPad app, run by the Codemagic "checkin-setup" workflow.
# Registers the bundle ID and makes an App Store provisioning profile with the existing distribution certificate(s).
import json, subprocess, sys

BUNDLE = "com.beachousebondi.checkin"
NAME = "Beachouse Check-in"
PROFILE = "Beachouse Check-in App Store"

def asc(*args):
    r = subprocess.run(["app-store-connect", *args, "--json"], capture_output=True, text=True)
    if r.returncode != 0:
        print(r.stdout, r.stderr)
        sys.exit("app-store-connect " + " ".join(args) + " failed")
    out = r.stdout.strip()
    return json.loads(out) if out else None

ids = asc("bundle-ids", "list", "--bundle-id-identifier", BUNDLE, "--strict-match-identifier")
if ids:
    bundle = ids[0]
    print("Bundle ID already registered:", bundle["id"])
else:
    bundle = asc("bundle-ids", "create", BUNDLE, "--name", NAME, "--platform", "IOS")
    print("Registered bundle ID:", bundle["id"])

certs = asc("certificates", "list", "--type", "IOS_DISTRIBUTION", "DISTRIBUTION")
cert_ids = [c["id"] for c in certs or []]
print("Distribution certificates:", [(c["id"], c["attributes"].get("name"), c["attributes"].get("expirationDate")) for c in certs or []])
if not cert_ids:
    sys.exit("No distribution certificate found")

profiles = asc("profiles", "list", "--type", "IOS_APP_STORE", "--name", PROFILE) or []
if profiles:
    print("Profile already exists:", profiles[0]["id"])
else:
    p = asc("profiles", "create", bundle["id"], "--certificate-ids", *cert_ids, "--type", "IOS_APP_STORE", "--name", PROFILE)
    print("Created profile:", p["id"], p["attributes"].get("name"))
print("Done. Next: create the app in App Store Connect and fetch this profile in Codemagic.")
