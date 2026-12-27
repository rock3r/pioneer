---
name: ui-critique
description: Critique the interface of a running app or website with a panel of independent AI designers and users who operate it. Use when the user asks for a design critique, UI or UX review, usability feedback, or polish pass on a web, Android, iOS, macOS, or Compose Desktop app, or when you have built or changed a UI and need to check the result before calling it done. Not for code review.
license: UEL-1.0
---

# UI critique

`pioneer ui-critique` gives each reviewer a live app. Reviewers tap, type, scroll, change text size and appearance, and record motion. A design director then checks their findings in the app and decides what to change.

## Before you start

1. Run `pioneer` outside any enclosing agent sandbox, on macOS or Linux. Run `pioneer doctor` once per session and stop if it reports a failure.
2. Build and start the version you want judged. Pioneer does not build or install apps.
3. Run `pioneer ui-critique targets` to see devices and tools.

| Target | Needs |
| --- | --- |
| `http://localhost:3000` | Chrome or Chromium |
| `android:PACKAGE[@SERIAL]` | `adb` and the installed app. The `android` CLI is used when present. |
| `ios:BUNDLE_ID[@UDID]` | Xcode, [AXe](https://github.com/cameroncooke/AXe) and the installed app |
| `macos:BUNDLE_ID` or `macos:/absolute/Name.app` | Xcode or its command line tools, plus Accessibility and Screen Recording permission for the terminal app |
| `desktop:PID` or `desktop:/absolute/launcher` | [Spectre](https://github.com/rock3r/spectre) and a Compose Desktop app |

Motion recording on Android, iOS, macOS and desktop also needs `ffmpeg`.

On macOS, Pioneer opens a second copy of the app that shares preferences and data with the user's copy. Pass launch arguments with `--app-arg`, for example one that turns on demo data. A menu bar item must be visible. If it is hidden, ask the user to show it, or use a launch argument that opens the content in a window.

Ask the user before you use a physical device, `--allow-real-input`, or an app signed in to a real account. Reviewers act on whatever the app can reach, and screenshots go to the model provider. Prefer an emulator or simulator with test data.

## Run it

Write a short brief: what the product is, who it is for, what people come to do, and what is test data or unfinished. Keep your own opinion of the design out of it.

```bash
pioneer ui-critique \
  --target android:com.example.notes \
  --model provider/first-model --model other/second-model \
  --director-model provider/strongest-model \
  --brief /absolute/brief.md \
  --task "Write a note and find it again" \
  --avoid "Deleting the shared notebook" \
  --project "$PWD"
```

- Every model needs image input. Use the models the user named. Otherwise ask, or pick from `pioneer models`. Two model families give more independent findings than one.
- List the states that must be seen with `--situation`, such as each failure of a setup. The seats divide them. For a Mac app, `--situation-arg` adds launch arguments that open the situation before it.
- Name faults of a sample or test build with `--known-fault`, so reviewers do not blame the product.
- For a product on two devices, give `--target` twice.
- `--reset-data` starts each seat with a clean Android app, on emulators only. `--dark-arg` names a Mac app's launch argument for dark mode.
- If the app has a server, `--reset-command /absolute/program` resets it before each seat and situation. `--log FILE` offers a log that people of the product can see. Write only a reset program for test data, never one that touches real data.
- `--project` offers `PRODUCT.md`, `DESIGN.md` and `MOTION.md` to the reviewers. Add screenshots of good reference products with `--reference FILE`. If a reference tool such as Inspicado is connected, save the few screens that match the task and pass those.
- `--panel quick` runs three seats for a small change. The default runs seven.
- A device has one screen, so seats take turns. A full panel can take over an hour with the default 15-minute limit per seat. Web seats run three at a time. Run it in the background and wait for the exit code.
- Do not use the target app or device during the run.

Exit `0` means ship, `1` means changes are recommended, `2` means the command was wrong, and `3` means there is no complete decision. After `3`, run the same command with `--continue OLD_OUTPUT_DIR` and a new `--output` to repeat only what is missing. Stdout names `report.md` and `result.json`. Report exit `3` as incomplete, and say which seats are missing.

## Act on the result

Show the user what was not reviewed first, from `notReviewed` or the top of the report. Then show the verdict, the weakest screens, what to add, the must-fix issues and anything you disagree with. If they asked only for a critique, stop there.

If you are building the UI, close the loop:

1. Read `issues` in `result.json`. Each has a `change`, a `rootCause` and an `acceptance` check. Fix must-fix issues first, at the root cause, in the shared component or token.
2. Protect everything in `keep`.
3. Do not turn the result into a list of deletions. Build what `missing` names as well. Do not answer a finding by adding explanatory text.
4. Ask the user about issues whose `kind` is `choice`. If an issue has `verifyFirst`, check that against the code and the design before you build it.
5. Treat the critique as advice. If an issue conflicts with a documented decision or a user instruction, keep the decision and tell the user.
6. Rebuild, then run again with `--previous /absolute/result.json`. The director tests every earlier acceptance check and reports it in `recheck`.
7. Stop when the verdict is `ship`, or after two rounds. Then give the user what remains. More rounds mostly trade one taste for another.

Record lasting decisions in `DESIGN.md` or `MOTION.md` only with the user's approval, because later critiques treat them as intent.

The panel is made of models with assigned viewpoints. Never present its findings as user research.
