#!/usr/bin/env python3
"""Submit the editable App Store version for review. Needs ASC_ISSUER_ID.

    python3 ios/AppStore/submit.py          # check what's attached, then submit
"""
import sys
from listing import APP_ID, call, editable_version

vid, vstr = editable_version()
v = call("GET", f"/v1/appStoreVersions/{vid}?include=build")
build = next((x for x in v.get("included", []) if x["type"] == "builds"), None)
if not build:
    raise SystemExit(f"version {vstr} has no build attached")
print(f"version {vstr}, build {build['attributes']['version']} ({build['attributes'].get('processingState')})")

# Reuse an open submission if one exists, else make one.
subs = call("GET", f"/v1/reviewSubmissions?filter[app]={APP_ID}&filter[platform]=IOS&filter[state]=READY_FOR_REVIEW")["data"]
if subs:
    sid = subs[0]["id"]
else:
    sid = call("POST", "/v1/reviewSubmissions", {"data": {"type": "reviewSubmissions", "attributes": {"platform": "IOS"},
        "relationships": {"app": {"data": {"type": "apps", "id": APP_ID}}}}})["data"]["id"]
items = call("GET", f"/v1/reviewSubmissions/{sid}/items")["data"]
if not items:
    call("POST", "/v1/reviewSubmissionItems", {"data": {"type": "reviewSubmissionItems",
        "relationships": {"reviewSubmission": {"data": {"type": "reviewSubmissions", "id": sid}},
                          "appStoreVersion": {"data": {"type": "appStoreVersions", "id": vid}}}}})
print(f"submission {sid} has the version")
if "--dry" in sys.argv:
    raise SystemExit(0)
r = call("PATCH", f"/v1/reviewSubmissions/{sid}", {"data": {"type": "reviewSubmissions", "id": sid, "attributes": {"submitted": True}}})
print("state:", r["data"]["attributes"]["state"])
