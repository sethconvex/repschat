import ActivityKit
import SwiftUI
import WidgetKit

@main
struct CoachWidgets: WidgetBundle {
  var body: some Widget { WorkoutLiveActivity() }
}

private let accent = Color(red: 1.0, green: 0.42, blue: 0.21)

struct WorkoutLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: WorkoutAttributes.self) { ctx in
      LockScreen(s: ctx.state)
        .padding(16)
        .activityBackgroundTint(Color.black.opacity(0.85))
        .activitySystemActionForegroundColor(accent)
    } dynamicIsland: { ctx in
      let s = ctx.state
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          HStack(spacing: 8) {
            Picture(file: s.picture, size: 44)
            VStack(alignment: .leading, spacing: 2) {
              Text(s.title).font(.headline).lineLimit(1)
              Text(s.phase).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
          }
        }
        DynamicIslandExpandedRegion(.trailing) {
          Clock(s: s).font(.title2.monospacedDigit().bold()).foregroundStyle(accent)
        }
        DynamicIslandExpandedRegion(.bottom) {
          if let cue = s.cue {
            Label(cue, systemImage: "figure.strengthtraining.traditional").font(.subheadline).lineLimit(2)
          } else if let next = s.next {
            Text("Next: \(next)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
          }
        }
      } compactLeading: {
        Image(systemName: "figure.core.training").foregroundStyle(accent)
      } compactTrailing: {
        Clock(s: s).monospacedDigit().foregroundStyle(accent).frame(maxWidth: 52)
      } minimal: {
        Clock(s: s).monospacedDigit().font(.caption2).foregroundStyle(accent)
      }
    }
  }
}

/// The countdown or stopwatch. Text with a timer interval ticks on its own, no updates needed.
struct Clock: View {
  let s: WorkoutAttributes.ContentState
  var body: some View {
    if let to = s.countdownTo {
      Text(timerInterval: to.addingTimeInterval(-3600)...to, countsDown: true)
        .multilineTextAlignment(.trailing)
    } else if let from = s.countUpFrom {
      Text(from, style: .timer).multilineTextAlignment(.trailing)
    } else {
      Image(systemName: "checkmark.circle")
    }
  }
}

struct Picture: View {
  let file: String?
  let size: CGFloat
  var body: some View {
    if let file, let img = SharedPictures.image(file) {
      Image(uiImage: img).resizable().scaledToFit()
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size / 6))
    }
  }
}

struct LockScreen: View {
  let s: WorkoutAttributes.ContentState
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 12) {
        Picture(file: s.picture, size: 56)
        VStack(alignment: .leading, spacing: 2) {
          Text(s.phase).font(.caption.bold()).foregroundStyle(accent)
          Text(s.title).font(.title3.bold()).lineLimit(1)
        }
        Spacer()
        Clock(s: s).font(.system(size: 40, weight: .bold).monospacedDigit())
      }
      if let cue = s.cue {
        Label(cue, systemImage: "quote.bubble").font(.subheadline)
      }
      if let next = s.next {
        Text("Next: \(next)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
      }
    }
    .foregroundStyle(.white)
  }
}
