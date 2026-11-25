#!/usr/bin/env python3
"""
Replace a screenshot set on the version being prepared with the PNGs in a folder (sorted by
name). The iPhone set (6.9", ios/AppStore/screenshots) comes from the CoachShots UI test on the
iPhone 17 Pro Max simulator (ios/CoachShots/Shots.swift). The Apple Watch set
(ios/AppStore/screenshots-watch, 422x514) comes from the watch app on the Ultra 3 simulator,
launched with -shotScreen (ios/CoachWatch/CoachWatchApp.swift).

    ASC_ISSUER_ID=... python3 ios/AppStore/screenshots.py            # iPhone
    ASC_ISSUER_ID=... python3 ios/AppStore/screenshots.py --watch    # Apple Watch
"""
import hashlib
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from listing import LOCALE, call, editable_version  # noqa: E402

WATCH = "--watch" in sys.argv
DISPLAY = "APP_WATCH_ULTRA" if WATCH else "APP_IPHONE_67"  # 422x514 Ultra 3; 1320x2868 (6.9")
FILES = sorted((Path(__file__).parent / ("screenshots-watch" if WATCH else "screenshots")).glob("*.png"))


def main():
    vid, vstr = editable_version()
    loc = next(l for l in call("GET", f"/v1/appStoreVersions/{vid}/appStoreVersionLocalizations")["data"]
               if l["attributes"]["locale"] == LOCALE)
    sets = call("GET", f"/v1/appStoreVersionLocalizations/{loc['id']}/appScreenshotSets")["data"]
    ss = next((s for s in sets if s["attributes"]["screenshotDisplayType"] == DISPLAY), None)
    if ss:
        for old in call("GET", f"/v1/appScreenshotSets/{ss['id']}/appScreenshots")["data"]:
            call("DELETE", f"/v1/appScreenshots/{old['id']}")
    else:
        ss = call("POST", "/v1/appScreenshotSets", {"data": {"type": "appScreenshotSets",
              "attributes": {"screenshotDisplayType": DISPLAY},
              "relationships": {"appStoreVersionLocalization": {"data": {"type": "appStoreVersionLocalizations", "id": loc["id"]}}}}})["data"]
    for f in FILES:
        data = f.read_bytes()
        r = call("POST", "/v1/appScreenshots", {"data": {"type": "appScreenshots",
                 "attributes": {"fileName": f.name, "fileSize": len(data)},
                 "relationships": {"appScreenshotSet": {"data": {"type": "appScreenshotSets", "id": ss["id"]}}}}})["data"]
        for op in r["attributes"]["uploadOperations"]:
            hdrs = {h["name"]: h["value"] for h in op.get("requestHeaders", [])}
            req = urllib.request.Request(op["url"], data=data[op["offset"]:op["offset"] + op["length"]], headers=hdrs, method=op["method"])
            urllib.request.urlopen(req).read()
        call("PATCH", f"/v1/appScreenshots/{r['id']}", {"data": {"type": "appScreenshots", "id": r["id"],
             "attributes": {"uploaded": True, "sourceFileChecksum": hashlib.md5(data).hexdigest()}}})
        print(f"  uploaded {f.name}")
    time.sleep(10)
    for s in call("GET", f"/v1/appScreenshotSets/{ss['id']}/appScreenshots")["data"]:
        print(" ", s["attributes"]["fileName"], s["attributes"]["assetDeliveryState"]["state"])


if __name__ == "__main__":
    main()
