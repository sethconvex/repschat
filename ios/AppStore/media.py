#!/usr/bin/env python3
"""
Upload videos to the version being prepared: the App Preview on the listing (6.9" iPhone,
886x1920, 15-30 s, cut by preview-cut.sh) and the screen recording for App Review (made by
review-video.sh). Each replaces what was there.

    ASC_ISSUER_ID=... python3 ios/AppStore/media.py --preview app-preview.mp4 --review review-recording.mp4
"""
import argparse
import hashlib
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from listing import LOCALE, call, editable_version  # noqa: E402

PREVIEW_TYPE = "IPHONE_67"  # the 6.9" iPhone set


def upload(kind, path, attrs_rel):
    """Reserve the file, send its parts to Apple's upload URLs, then mark it uploaded."""
    data = Path(path).read_bytes()
    r = call("POST", f"/v1/{kind}", {"data": {"type": kind,
             "attributes": {"fileName": Path(path).name, "fileSize": len(data), **attrs_rel.get("attributes", {})},
             "relationships": attrs_rel["relationships"]}})["data"]
    for op in r["attributes"]["uploadOperations"]:
        hdrs = {h["name"]: h["value"] for h in op.get("requestHeaders", [])}
        req = urllib.request.Request(op["url"], data=data[op["offset"]:op["offset"] + op["length"]], headers=hdrs, method=op["method"])
        urllib.request.urlopen(req).read()
    call("PATCH", f"/v1/{kind}/{r['id']}", {"data": {"type": kind, "id": r["id"],
         "attributes": {"uploaded": True, "sourceFileChecksum": hashlib.md5(data).hexdigest()}}})
    return r["id"]


def preview(vid, path):
    loc = next(l for l in call("GET", f"/v1/appStoreVersions/{vid}/appStoreVersionLocalizations")["data"]
               if l["attributes"]["locale"] == LOCALE)
    sets = call("GET", f"/v1/appStoreVersionLocalizations/{loc['id']}/appPreviewSets")["data"]
    ps = next((s for s in sets if s["attributes"]["previewType"] == PREVIEW_TYPE), None)
    if ps:
        for old in call("GET", f"/v1/appPreviewSets/{ps['id']}/appPreviews")["data"]:
            call("DELETE", f"/v1/appPreviews/{old['id']}")
    else:
        ps = call("POST", "/v1/appPreviewSets", {"data": {"type": "appPreviewSets", "attributes": {"previewType": PREVIEW_TYPE},
              "relationships": {"appStoreVersionLocalization": {"data": {"type": "appStoreVersionLocalizations", "id": loc["id"]}}}}})["data"]
    pid = upload("appPreviews", path, {"attributes": {"mimeType": "video/mp4"},
                 "relationships": {"appPreviewSet": {"data": {"type": "appPreviewSets", "id": ps["id"]}}}})
    return lambda: call("GET", f"/v1/appPreviews/{pid}")["data"]["attributes"]["assetDeliveryState"]


def review(vid, path):
    rd = call("GET", f"/v1/appStoreVersions/{vid}/appStoreReviewDetail")["data"]
    for old in call("GET", f"/v1/appStoreReviewDetails/{rd['id']}/appStoreReviewAttachments")["data"]:
        call("DELETE", f"/v1/appStoreReviewAttachments/{old['id']}")
    aid = upload("appStoreReviewAttachments", path,
                 {"relationships": {"appStoreReviewDetail": {"data": {"type": "appStoreReviewDetails", "id": rd["id"]}}}})
    return lambda: call("GET", f"/v1/appStoreReviewAttachments/{aid}")["data"]["attributes"]["assetDeliveryState"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--preview")
    ap.add_argument("--review")
    a = ap.parse_args()
    vid, vstr = editable_version()
    checks = {}
    if a.preview: checks["preview"] = preview(vid, a.preview)
    if a.review: checks["review recording"] = review(vid, a.review)
    # Apple processes the files after upload; wait until each says COMPLETE (or FAILED, with why).
    for _ in range(30):
        states = {k: f() for k, f in checks.items()}
        print(f"version {vstr}:", {k: s["state"] for k, s in states.items()})
        if all(s["state"] in ("COMPLETE", "FAILED") for s in states.values()):
            for k, s in states.items():
                if s.get("errors"): print(k, "errors:", s["errors"])
            return
        time.sleep(10)


if __name__ == "__main__":
    main()
