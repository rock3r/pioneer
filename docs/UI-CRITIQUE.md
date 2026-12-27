# UI critique

`pioneer ui-critique` runs a design panel against a running app. This document covers the design, the contracts and the limits. The [CLI reference](CLI-REFERENCE.md#pioneer-ui-critique) lists the options.

## Flow

```mermaid
flowchart LR
    T["Running app"] <--> D["Driver in the controller"]
    D <--> S["Critique session"]
    S <--> G["Tool gateway on loopback"]
    G <--> A["Sandboxed Pi actor"]
    S --> E["Evidence files"]
    S --> R["Validated review or decision"]
```

1. Each reviewer seat gets a fresh launch of the app, a persona and the device tools. It works alone.
2. A seat submits findings through a tool. The controller checks the shape, the cited captures and the guideline IDs. A refused submission returns every problem at once, so the model can repair it in one try. The tool schemas state the length limits.
3. The director gets all findings and its own launch of the app. It must place every finding in an issue or reject it with a reason. A must-fix needs the director's own confirmation, and the number of must-fix issues is limited.
4. The controller writes `result.json`, `report.md`, `work-log.jsonl` and `evidence/`. The work log records each tool call. A failed call or a refused submission includes the message that the model received.

The format follows [clanker-uxr-panel](https://github.com/rock3r/clanker-uxr-panel-plugin): blind first reviews, evidence checks, root causes before leaf symptoms and a hard must-fix limit. It leaves out the cross-critique and the debate rounds. The director's live check replaces them.

## Modules

| Module | Responsibility |
| --- | --- |
| `driver.ts` | The interface every target implements, in logical units |
| `web-driver.ts`, `android-driver.ts`, `ios-driver.ts`, `macos-driver.ts`, `spectre-driver.ts` | One target each: Chrome DevTools Protocol over pipes, `adb`, `simctl` with AXe, a Swift helper, and the Spectre CLI |
| `macos-helper.swift` | Reads, presses and captures one macOS app. Compiled when a seat starts |
| `paired-driver.ts` | Joins two drivers, so one seat can use both devices |
| `target.ts` | Parses targets, selects devices and builds drivers |
| `png.ts`, `motion.ts` | Decode, scale and crop captures; measure transitions |
| `session.ts` | Executes tool calls for one seat, keeps evidence and enforces budgets |
| `tools.ts`, `device-extension.ts` | Tool definitions, and the Pi extension that forwards calls to the gateway |
| `gateway.ts` | Authenticated loopback endpoint for one seat |
| `contract.ts` | Parsers and schemas for reviews, decisions and earlier results |
| `personas.ts`, `guidelines.ts`, `prompts.ts` | Seats, platform and craft rules, and prompts |
| `earlier-run.ts` | Reads the finished reviews of a run that is continued |
| `runner.ts`, `report.ts`, `actor.ts`, `command.ts` | Orchestration, Markdown report, sandboxed actor and CLI |

A fresh start clears the site's cookies and storage. The web driver reports a contrast ratio only when it can establish the backdrop from solid ancestor colors. Behind images, translucency or overlapping content it says that contrast is not measurable, and reviewers judge the pixels.

## Coverage

`--situation` names a state of the app that must be seen, such as a failed setup. Each situation goes to one seat, so nobody assumes that another seat looked at it. The first-time user gets none, because that seat does not explore. A seat opens its situations with `open_situation` and accounts for each as `covered`, `partly`, `blocked` or `skipped`. The director gets the ones that no seat fully covered. For macOS targets, `--situation-arg` gives launch arguments that open the situation before it. Elsewhere, the seat gets a fresh start and uses the app's own controls.

`--known-fault` names a fault of the build under test. Every seat and the director are told not to report it or let it lower a score.

The report starts with what nobody reviewed: screens that could not be opened, situations that were not fully covered and earlier issues that were not checked. The JSON summary on stdout repeats them under `notReviewed`. They do not change `status`, which says only whether every seat finished.

`covered` means that the seat did every step the situation names and tried its controls. Otherwise the entry is `partly`, and `missed` says what was left out. The parser refuses `covered` together with `missed`. It cannot detect a seat that leaves something out and does not say so.

After `open_situation`, `relaunch` keeps the launch arguments, and its reply says so. `open_situation` with `normal` starts the app without them.

## State behind the app

A fresh start clears the app, but not its server. `--reset-command` names a program that Pioneer runs before each seat and each situation. `PIONEER_SITUATION` holds the text of the situation, or nothing. If the program fails, so does the start. Seats then take turns, also on the web.

`--log` offers a log that people of the product can see, such as one that prints a setup code. Reviewers get its last 16 KiB, read again at each call.

## Interrupted runs

If the target does not start, Pioneer tries once more. Pioneer saves each finished review in `progress.json`, so they survive when the run is stopped. `--continue DIR` takes the finished reviews and pictures of an earlier run into a new output directory and runs only the missing seats and the director. The targets, launch arguments, panel and situations must be the same. `progress.json` holds only a hash of them, because URLs and arguments can contain secrets.

## Reading the decision

Each issue has a `kind`. A `defect` fails, misleads or breaks a rule. A `choice` rests on taste, and the owner decides. `verifyFirst` names an assumption to check before a change that touches security, privacy, data or a protocol, because reviewers see only screens.

Seats score each screen by itself, and the report lists the weakest first. The `identity` seat looks for what is missing instead of what to remove, and the director must name at least one thing to add.

## Two devices

Give `--target` twice to review a product that spans two devices, such as a Mac app and its phone companion. A seat operates one device at a time and switches with `use_device`. Each device keeps its state meanwhile. A fresh start resets both. Situation arguments go to the macOS target. Pioneer does not connect the devices, so the apps must be able to talk to each other or simulate it.

To support another kind of target, implement `UiDriver` and add it to `target.ts`. The session, panel and contracts stay the same.

## Targets

| | Web | Android | iOS | Native macOS | Compose Desktop |
| --- | --- | --- | --- | --- | --- |
| Elements | Accessibility tree, computed type and contrast | `android layout`, or `uiautomator` | AXe | Accessibility | Compose semantics through Spectre |
| Appearance | Yes | Yes | Simulator | Through the app | Through the app |
| Text size | Browser zoom | Font scale | Simulator | Through the app | Through the app |
| Window size | 390, 820 and 1440 px wide | Emulator | Through another simulator | Resizable windows: 640, 1000 and 1440 pt wide | No |
| Reduced motion | Yes | Yes | No | No | No |
| Motion recording | Yes | Yes | Simulator | Yes | Yes |
| Seats at once | 3 | 1 | 1 | 1 | 1 |

Android and iOS drivers record each setting before they change it and restore it when the seat ends. They relaunch the app between seats and keep its data, so one seat can see what another created. `--reset-data` clears an Android app's data and permissions before each seat and each situation. It works on emulators only. If a setting cannot be restored, Pioneer retries, then stops using that device for the rest of the run. A macOS window size is different: it does not affect the next seat. If a resized window cannot be opened again, the report names it in a warning and the run continues. A controller that is killed outright cannot restore settings.

Reviewers cannot answer iOS permission alerts, because iOS attributes them to the system and not to the app. Grant what the app needs first, for example with `xcrun simctl privacy booted grant location com.example.App`.

When Google's [`android` CLI](https://developer.android.com/tools/agents/android-cli) is on `PATH`, Pioneer reads the screen with `android layout`. It names the owner of every window, works while the screen animates and separates the keyboard from the app. It also types text outside ASCII, which replaces the field's content. The CLI installs a small helper app, `com.android.cli.interact.instrumentation`, on the device and leaves it there. Only one UI automation client can run at a time, so Pioneer stops the helper before it falls back to `uiautomator` and when a seat ends. Screenshots, taps by coordinate, settings and recording use `adb`, because CLI screenshots are slower, and its `input` command targets elements by selector and cannot tap a coordinate or change settings.

Native macOS support covers SwiftUI and AppKit apps, including apps that live in the menu bar. Pioneer compiles `macos-helper.swift` with the installed Swift compiler, opens a new copy of the app in the background and quits it when the seat ends. The operator's own copy keeps running, but both copies share preferences and stored data. The terminal app needs the Accessibility and Screen Recording permissions.

The helper presses controls through Accessibility actions, moves sliders and scroll bars by value and posts keys to the process, so the pointer and keyboard focus stay with the operator. macOS does not deliver posted mouse events to a background window. Clicking a view that has no accessibility action, dragging, and press-and-hold therefore need `--allow-real-input`, which brings the app to the front and moves the pointer. Hover, secondary click and shortcuts cannot be tested.

The app must stay on the visible desktop. If the operator switches to another desktop or a full-screen app, reviewers cannot see the window. Pioneer waits up to 10 seconds for the operator to return, then tells the reviewer to look again or relaunch. A relaunch resets state that the app does not save.

When no window is open, Pioneer presses the app's menu bar item. The item must be visible: a full menu bar or a menu bar manager hides new items, and macOS then reports nothing to press. A launch argument that opens the same content in a window avoids that. Menu bar items and the app's own menu commands are listed as elements, but they are not in the picture. Clear parts of a window appear mid-gray in captures. An open menu is captured by itself, with its items as elements. macOS ignores an appearance override for one app. If the app has a launch argument for dark mode, name it with `--dark-arg` and reviewers can switch. Otherwise they need the app's own setting.

A capture shows one window. The others are listed as `OtherWindow` elements, and tapping one shows it, even if it is covered. A window or sheet that opens later is shown first. When a control is missing from the element list, reviewers can tap its position. Pioneer then asks Accessibility what is there and presses that. If this fails too, VoiceOver users cannot reach the control either.

Compose Desktop support covers Compose Desktop and Swing-hosted Compose. Spectre sends synthetic events inside the app, so the pointer and keyboard stay with the user. Pioneer refuses an app that takes real input unless the caller passes `--allow-real-input`. The app's windows still open on the current desktop. Spectre plans [off-screen desktops](https://github.com/rock3r/spectre/issues/736) and [apps outside Compose](https://github.com/rock3r/spectre/issues/681). Both belong in `spectre-driver.ts` when they ship.

Measured motion includes any loading that the action starts. Recordings last until shortly after the action ends. They show duration and staging. They cannot show dropped frames or touch latency.

## Result contract

`result.json` uses `schemaVersion: "pioneer-ui-critique-result/v1"`.

| Field | Meaning |
| --- | --- |
| `status` | `complete`, `partial` when a seat is missing, or `incomplete` when there is no decision |
| `verdict` | `ship`, `refine`, `rework`, or `null` |
| `screens[]` | `name`, `score`, `note` and `evidence` for each screen, window or sheet |
| `coverage[]` | `id`, `situation`, `status`, `seat`, `note` and `evidence` for each listed situation |
| `unreached[]` | Parts of the app that nobody could open, and why |
| `missing[]` | What the product should gain |
| `issues[]` | `id`, `priority`, `severity`, `confidence`, `rootCause`, `change`, `acceptance`, `evidence`, `raisedBy`, optional `guideline` |
| `recheck[]` | Outcome for each issue of the `--previous` result: `fixed`, `partly-fixed`, `remaining` or `untested` |
| `candidates[]`, `rejected[]` | Every finding, and why the director dropped some |
| `keep[]`, `signatureMoves[]`, `scores` | What to protect, optional ideas, and scores from 1 to 5 |
| `evidence[]` | Capture IDs and paths relative to the result |

An agent that builds UI needs `issues` and `recheck`. Issue IDs contain the run ID, so they stay unique across rounds. Scores vary between models and runs. Do not use them as a gate.

## Guidelines

`guidelines.ts` holds short rules in Pioneer's words, each with a stable ID and a link to its source. Platform packs cover Material 3 Expressive, the Human Interface Guidelines, Fluent, GNOME and KDE. The craft pack draws on WCAG 2.2, [Impeccable](https://impeccable.style) and [Emil Kowalski's animation standards](https://github.com/emilkowalski/skills). Four `slop.*` rules cover text that explains the interface, work pushed onto the user, generic design and overfitting.

Keep a rule only if it changes a reviewer's judgment and its source supports it. Check numbers against the source before you change them.
