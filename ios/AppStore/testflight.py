#!/usr/bin/env python3
"""Share a build through a TestFlight public link. Needs ASC_ISSUER_ID.

    ASC_ISSUER_ID=... python3 ios/AppStore/testflight.py 4   # set up the group if needed, add build 4, submit it for beta review

Reuses the App Store review contact for the beta review contact and for the feedback email testers see.
"""
import sys
from listing import APP_ID, call

BUILD = sys.argv[1] if len(sys.argv) > 1 else None
GROUP = "Friends"
DESCRIPTION = ("Coach is a workout partner you talk to. Say what you're doing and it plans, "
               "logs your sets, times your holds and rests, and talks you through the next one.")
WHAT_TO_TEST = ("Do a real workout with it. Try \"I'm doing core today\", \"ten squats at 135\", "
                "\"starting my plank\" and \"done\". Tell us when it mishears you, talks at the wrong "
                "moment, or logs something wrong.")

# The newest version's review contact, whether or not that version is still editable.
vid = call("GET", f"/v1/apps/{APP_ID}/appStoreVersions?limit=1")["data"][0]["id"]
rd = call("GET", f"/v1/appStoreVersions/{vid}/appStoreReviewDetail")["data"]["attributes"]
contact = {k: rd[k] for k in ["contactFirstName", "contactLastName", "contactPhone", "contactEmail"]}

# What testers read, and who Apple's beta reviewers contact.
locs = call("GET", f"/v1/apps/{APP_ID}/betaAppLocalizations")["data"]
loc_attrs = {"description": DESCRIPTION, "feedbackEmail": contact["contactEmail"]}
if locs:
    call("PATCH", f"/v1/betaAppLocalizations/{locs[0]['id']}", {"data": {"type": "betaAppLocalizations", "id": locs[0]["id"], "attributes": loc_attrs}})
else:
    call("POST", "/v1/betaAppLocalizations", {"data": {"type": "betaAppLocalizations", "attributes": {"locale": "en-US", **loc_attrs},
        "relationships": {"app": {"data": {"type": "apps", "id": APP_ID}}}}})
detail = call("GET", f"/v1/apps/{APP_ID}/betaAppReviewDetail")["data"]
call("PATCH", f"/v1/betaAppReviewDetails/{detail['id']}", {"data": {"type": "betaAppReviewDetails", "id": detail["id"],
    "attributes": {**contact, "demoAccountRequired": False,
                   "notes": "No account needed: tap \"Try it without an account\", then type or say \"I'm doing core today.\""}}})

# One external group with a public link.
groups = [g for g in call("GET", f"/v1/apps/{APP_ID}/betaGroups")["data"] if g["attributes"]["name"] == GROUP]
if groups:
    gid = groups[0]["id"]
else:
    gid = call("POST", "/v1/betaGroups", {"data": {"type": "betaGroups",
        "attributes": {"name": GROUP, "publicLinkEnabled": True, "publicLinkLimitEnabled": False, "feedbackEnabled": True},
        "relationships": {"app": {"data": {"type": "apps", "id": APP_ID}}}}})["data"]["id"]

if BUILD:
    b = call("GET", f"/v1/builds?filter[app]={APP_ID}&filter[version]={BUILD}")["data"]
    if not b:
        raise SystemExit(f"no build {BUILD}")
    bid = b[0]["id"]
    bl = call("GET", f"/v1/builds/{bid}/betaBuildLocalizations")["data"]
    if bl:
        call("PATCH", f"/v1/betaBuildLocalizations/{bl[0]['id']}", {"data": {"type": "betaBuildLocalizations", "id": bl[0]["id"], "attributes": {"whatsNew": WHAT_TO_TEST}}})
    else:
        call("POST", "/v1/betaBuildLocalizations", {"data": {"type": "betaBuildLocalizations", "attributes": {"locale": "en-US", "whatsNew": WHAT_TO_TEST},
            "relationships": {"build": {"data": {"type": "builds", "id": bid}}}}})
    call("POST", f"/v1/betaGroups/{gid}/relationships/builds", {"data": [{"type": "builds", "id": bid}]})
    state = call("GET", f"/v1/builds/{bid}/buildBetaDetail")["data"]["attributes"]["externalBuildState"]
    if state == "READY_FOR_BETA_SUBMISSION":
        call("POST", "/v1/betaAppReviewSubmissions", {"data": {"type": "betaAppReviewSubmissions",
            "relationships": {"build": {"data": {"type": "builds", "id": bid}}}}})
        state = call("GET", f"/v1/builds/{bid}/buildBetaDetail")["data"]["attributes"]["externalBuildState"]
    print(f"build {BUILD}: {state}")

g = call("GET", f"/v1/betaGroups/{gid}")["data"]["attributes"]
print("public link:", g.get("publicLink") or "(not yet)")
