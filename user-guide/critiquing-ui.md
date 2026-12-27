# Critiquing a UI

Pioneer can put a panel of AI reviewers in front of your running app. They use it, take screenshots and record transitions. A design director checks what they found and tells you what to change.

## Prepare the app

Start the build you want judged and fill it with test data. Reviewers can press anything they can reach, so do not use an account that matters. Screenshots go to the model providers you choose.

| App | Install | Target |
| --- | --- | --- |
| Website, also with a self-signed certificate on `localhost` | Chrome or Chromium | `http://localhost:3000` |
| Android | `adb`, a running emulator, `ffmpeg`, and ideally the [`android` CLI](https://developer.android.com/tools/agents/android-cli) | `android:com.example.app` |
| iOS | Xcode, a booted simulator, [AXe](https://github.com/cameroncooke/AXe), `ffmpeg` | `ios:com.example.App` |
| Native macOS | Xcode or its command line tools, `ffmpeg` | `macos:com.example.App` or `macos:/path/to/Name.app` |
| Compose Desktop | [Spectre](https://github.com/rock3r/spectre), `ffmpeg` | `desktop:/absolute/path/to/launcher` |

Check what Pioneer can see:

```bash
pioneer ui-critique targets
```

To use a physical phone, add its serial or UDID: `android:com.example.app@SERIAL`. Leave the phone alone during the run. Before an iOS run, grant the permissions the app asks for, because reviewers cannot answer those alerts.

### Mac apps

Pioneer opens its own copy of the app in the background, so you can keep working on the same desktop. Do not switch to another desktop or a full-screen app during the run. That copy shares its settings and data with yours, so turn on test data first. If the app has a launch argument for that, pass it with `--app-arg`:

```bash
pioneer ui-critique --target macos:/path/to/Name.app --app-arg --demo --model provider/model
```

Give your terminal app the Accessibility and Screen Recording permissions in System Settings, then restart it. A menu bar app needs its item to be visible. If a menu bar manager hides new items, show the item first or have the app open its content in a window.

## Run a critique

Describe the product in a few factual lines and save them as `brief.md`. Say which content is test data. Then name a model that accepts images:

```bash
pioneer ui-critique \
  --target http://localhost:3000 \
  --model provider/model \
  --brief brief.md \
  --task "Add a task for tomorrow" \
  --project .
```

`--project .` lets the panel read your `PRODUCT.md`, `DESIGN.md` and `MOTION.md`. Use `--panel quick` for a small change. Repeat `--model` to mix models across the panel.

The full panel has a visual designer, a motion designer, a first-time user, a daily user, an accessibility specialist, a platform designer and a brand director who looks for what is missing. A device has one screen, so on phones and desktops they take turns.

List the states that must be seen, because reviewers run out of time and would skip some. Pioneer divides them between the seats. Name faults of your test build too, so nobody blames the product for them:

```bash
pioneer ui-critique --target macos:/path/to/Name.app --model provider/model \
  --situation "Setup failed halfway" --situation-arg --state --situation-arg setup-failed \
  --situation "The phone is offline" --situation-arg --state --situation-arg offline \
  --known-fault "The sample shows a placeholder icon" \
  --dark-arg --dark
```

`--situation-arg` and `--dark-arg` pass launch arguments that your Mac app must support. On Android, add `--reset-data` to start every reviewer with a clean app. It works on emulators only.

If your product runs on two devices, give `--target` twice. Reviewers can then follow a flow from the Mac to the phone and back.

If your app has a server, give Pioneer a program that resets it, so every reviewer finds the same state. If people must read something in a log, offer the log:

```bash
  --reset-command /absolute/path/reset-server.sh --log /absolute/path/server.log
```

The program runs before each reviewer and each situation. It gets the text of the situation in `PIONEER_SITUATION`.

## Use the result

Open `report.md`. Start with "Not reviewed": the verdict says nothing about those parts. "Screens" lists the weakest screens first, and "What to add" says what the product lacks. Each issue names the change, its cause, the captures that show it and a check that tells you when it is done. The panel is made of models, so treat the report as a sharp second opinion. It does not replace testing with people.

Some issues are marked as a design choice. Those are for you to decide. If an issue says "Check first", check that assumption before anybody builds the change: reviewers see only the screens.

After you make changes, check them against the first critique:

```bash
pioneer ui-critique --target http://localhost:3000 --model provider/model \
  --brief brief.md --previous /absolute/path/to/result.json
```

The new report starts with the state of each earlier issue.

## If something goes wrong

- **Exit code 3** means a reviewer or the decision is missing. The report names it. Run the same command again, also after you stopped a run yourself, with `--continue` and the old output directory, and Pioneer repeats only what is missing. A slow model may need `--timeout-minutes 30`.
- **"Private names"** in the warnings means that a picture shows the name of your computer or your user. Use a test account, and check the pictures before you share the report.
- **`UI_CRITIQUE_MODEL_BLIND`** means the model cannot see images. Choose another one.
- **`UI_CRITIQUE_RESTORE_FAILED`** names device settings that Pioneer changed and could not put back.
- **`UI_CRITIQUE_WINDOW_SIZE_CHANGED`** names Mac windows that a reviewer resized and then closed. Your copy of the app may open them at another size. The critique itself is not affected.
- **`UI_CRITIQUE_REAL_INPUT`** means a Compose Desktop app takes over your mouse and keyboard. Pass `--allow-real-input` if you accept that.
