import XCTest

/// App Store screenshots. Signs in a demo account (`-shotDemo`), answers any system prompt,
/// has a short conversation, and saves each screen as a PNG in $SHOTS_DIR.
final class Shots: XCTestCase {
  let app = XCUIApplication()
  let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

  override func setUp() {
    continueAfterFailure = true
  }

  private func launchDemo() {
    app.launchArguments = ["-shotDemo", "YES"]
    app.launch()
  }

  func testScreens() {
    launchDemo()
    allowPrompts()
    say("I'm doing core today. Give me three exercises.")
    waitForReply()
    shot("1-plan")

    say("Save that as a routine called Core and start it.")
    waitForReply()
    allowPrompts()
    shot("2-routine")

    say("Starting my plank.")
    sleep(6)
    shot("3-timer")

    for (tab, name) in [("Today", "4-today"), ("History", "5-history"), ("Library", "6-library")] {
      app.tabBars.buttons[tab].tap()
      sleep(3)
      shot(name)
    }
  }

  /// A walkthrough to record on video: plan a workout, run it as a routine, ask about form
  /// mid-routine, then look around the other tabs.
  func testWalkthrough() {
    launchDemo()
    allowPrompts()
    sleep(2)
    say("I'm doing a quick stretch. Give me two stretches, twenty seconds each.")
    waitForReply()
    say("Save that as a routine called Stretch and start it.")
    waitForReply()
    allowPrompts()
    sleep(30)
    say("Help me with the form on the current step.")
    waitForReply()
    sleep(15)
    for tab in ["Today", "History", "Library", "Coach"] {
      app.tabBars.buttons[tab].tap()
      sleep(3)
    }
  }

  /// The recording for App Review, from a fresh install: sign up with an email code, plan and run
  /// a workout, ask about form, look around, then delete the account. The address is one of
  /// Resend's test inboxes ($REVIEW_EMAIL); AppStore/review-video.sh sets its code to $REVIEW_CODE.
  func testReviewVideo() {
    let env = ProcessInfo.processInfo.environment
    let email = env["REVIEW_EMAIL"] ?? "delivered+review@resend.dev"
    let code = env["REVIEW_CODE"] ?? "246810"
    app.launch()
    sleep(4)

    let field = app.textFields["Email"]
    XCTAssertTrue(field.waitForExistence(timeout: 20))
    field.tap()
    sleep(1)
    field.typeText(email)
    sleep(1)
    app.buttons["Continue"].tap()
    XCTAssertTrue(app.staticTexts["Check your email"].waitForExistence(timeout: 20))
    sleep(8)
    let codeField = app.textFields["123456"]
    codeField.tap()
    codeField.typeText(code)
    let notNow = app.buttons["Not now"]
    XCTAssertTrue(notNow.waitForExistence(timeout: 20))
    sleep(3)
    notNow.tap()
    sleep(3)
    allowPrompts()
    allowHealth()
    allowPrompts()
    sleep(2)

    say("I'm doing a quick stretch. Give me two stretches, twenty seconds each.")
    waitForReply()
    say("Save that as a routine called Stretch and start it.")
    waitForReply()
    allowPrompts()
    sleep(25)
    say("Help me with the form on the current step.")
    waitForReply()
    sleep(20)
    for tab in ["Today", "History", "Library", "Coach"] {
      app.tabBars.buttons[tab].tap()
      sleep(4)
    }

    app.buttons["gearshape"].firstMatch.tap()
    sleep(3)
    let delete = app.buttons["Delete account"]
    if !delete.isHittable { app.swipeUp() }
    delete.tap()
    sleep(2)
    let everything = app.buttons["Delete everything"]
    XCTAssertTrue(everything.waitForExistence(timeout: 10))
    sleep(2)
    everything.tap()
    XCTAssertTrue(app.textFields["Email"].waitForExistence(timeout: 20))
    sleep(5)
  }

  /// Apple Health's permission sheet, which shows inside the app rather than as an alert.
  private func allowHealth() {
    let all = app.descendants(matching: .any)["Turn On All"].firstMatch
    guard all.waitForExistence(timeout: 8) else { return }
    sleep(2)
    // Allow stays disabled until something is on; the sheet can ignore a tap while it animates in.
    let allow = app.buttons["Allow"].firstMatch
    for _ in 0..<3 where !allow.isEnabled {
      all.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
      sleep(2)
    }
    allow.tap()
    sleep(2)
  }

  /// Taps "Allow" (or the closest equivalent) on whatever system alert is up.
  private func allowPrompts() {
    for _ in 0..<4 {
      let alert = springboard.alerts.firstMatch
      guard alert.waitForExistence(timeout: 3) else { return }
      for label in ["Allow", "OK", "Allow While Using App", "Turn On All"] where alert.buttons[label].exists {
        alert.buttons[label].tap()
        break
      }
      sleep(1)
    }
  }

  private func say(_ text: String) {
    let field = app.textFields.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 20))
    field.tap()
    field.typeText(text + "\n")
  }

  /// Waits for the coach to stop thinking (at most 45s), then a moment for pictures to load.
  private func waitForReply() {
    sleep(3)
    // The status shows as the type field's placeholder ("Thinking…").
    let thinking = app.textFields.matching(NSPredicate(format: "placeholderValue BEGINSWITH 'Thinking'"))
    let deadline = Date().addingTimeInterval(45)
    while Date() < deadline, thinking.count > 0 {
      allowPrompts()
      sleep(1)
    }
    sleep(4)
  }

  private func shot(_ name: String) {
    if app.keyboards.count > 0 { app.swipeDown() }
    let png = XCUIScreen.main.screenshot().pngRepresentation
    let dir = ProcessInfo.processInfo.environment["SHOTS_DIR"] ?? NSTemporaryDirectory()
    try? png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    let a = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
    a.name = name
    a.lifetime = .keepAlways
    add(a)
  }
}
