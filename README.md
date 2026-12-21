# EclipseDashboard 0.3.0

EclipseDashboard is a lightweight desktop diagnostics app built by FTC Team 30618 Eclipse. Connect to a robot running [DiagServer 0.3.0](https://github.com/Tawasaw/DiagServer) to load its graphs and tuning controls automatically.

## Features
- Live plotting for robot variables and telemetry 
- Live tuning for robot variables
- Logging and data storage for offline data analysis
- Replay of the robot’s match logs (`.wpilog`): the pose on the field, an events timeline and graphs
- Real-time streaming and recording of Limelight camera and metrics
- Live access to Limelight configuration

## Quick start

1. **Install the app.** Under **Assets** on the release page, download and open the installer for your computer. [Download the latest EclipseDashboard release](https://github.com/Tawasaw/EclipseDashboard/releases/latest).

   | Computer | Package |
   | --- | --- |
   | Mac with Apple Silicon or Intel | Universal `.dmg` |
   | Windows x64 | `.exe` installer |
   | Debian or Ubuntu x64 | `.deb` package |

2. **Prepare the robot.** Join the robot’s Wi-Fi on your laptop. On the Driver Station, select a diagnostics-enabled OpMode and press **INIT**. You can also connect after **START**. To capture the start of a run, connect during INIT.
3. **Connect.** Open EclipseDashboard, enter the robot IP address, and click **Connect**. The default is `192.168.43.1` on TCP port `5599`. If your team uses `192.168.49.1`, select that address. The app remembers the last successful connection.

## Using the dashboard

| View | What you can do |
| --- | --- |
| **Graphs** | See the last 15 seconds of telemetry for each graph. Click a title to collapse the graph, drag its handle to reorder it, or click a size icon to resize it. Click a legend entry to hide or restore an individual curve. |
| **All signals** | Search by field name to see its latest value and unit, including fields omitted from graphs. |
| **Tune** | Enter a value within the displayed range and click **Apply**. For example, the BIOBUZZ LED test registers `diag_ledcolor` with a range of 0 to 1. |
| **Camera** | Watch the Limelight preview in the same scrolling workspace as the graphs and tuning controls. |

This recording shows live motor benchmark telemetry, including power, shaft speed, current, and voltage.

![Live telemetry plots updating during a motor benchmark](docs/diagnostics-demo.gif)

![EclipseDashboard showing the live Limelight preview and camera telemetry graphs](docs/limelight.jpg)

## What the robot needs

The OpMode must start DiagServer and publish telemetry. To enable automatic layout discovery, include the library in `TeamCode/build.gradle` and deploy TeamCode to the robot. [DiagServer setup and examples](https://github.com/Tawasaw/DiagServer)

```gradle
implementation 'com.eclipse30618.ftc:diaglib:0.3.0'
```

- **Graphs** come from the OpMode’s grouped JSON schema in `TeamCode/src/main/assets/configs/`. Use `"graph": false` for fields such as `run_id` that belong in the CSV but do not need a plot.
- **Tuning controls** come from settings registered in Java. Registering `diag_ledcolor` in the LED OpMode is enough for it to appear under **Tune**.

## CSV logs

Logging starts when the laptop receives its first telemetry sample. Click **Open runs folder** to find the CSV in `Documents/EclipseDashboard/Runs/`. Each row includes the laptop arrival time (`host_ts_ms`) and the subscribed robot fields. Open it in a spreadsheet to review the run.

The CSV is for spreadsheets; the replay opens the robot’s own match logs instead (see below). A change in `run_id` starts a new CSV. If the OpMode omits a numeric run ID, the filename uses `session`. A CSV and a video from the same run share a filename prefix, for example:

```text
diag_1793259000_1793259000123_1.csv
diag_1793259000_1793259000123_1.1793259001456.mkv
```

## Match log replay

The robot writes one match log per run with diaglib’s `MatchLog` (diaglib 1.0): a `.wpilog` file, the WPILib format that AdvantageScope also opens, from INIT to STOP. The file is forced to storage every second, so a power cut still leaves a readable log.

1. **Copy the logs from the robot.** Connect the Control Hub by USB (or `adb connect` over Wi-Fi) and run `adb pull /sdcard/FIRST/diaglib/logs`. Files are named `yyyy_MM_dd__HH_mm_ss__<OpMode>.wpilog`. A logs panel that downloads them over Wi-Fi comes in a later release.
2. **Open them.** Choose **Open match logs…** on the connection screen and select one or more files. With several, pick the run from the list in the top bar; **Open more…** adds files.
3. **Replay.** Press **Play** (Space also works), choose a speed, or drag the slider. Click anywhere on the phase and event strip, on an event, or on a graph to jump to that time.

| Panel | What it shows |
| --- | --- |
| **Field** | `/Odometry/Robot` on the 141.5 in field (Pedro frame, origin in the red audience corner, converted from the log’s meters to inches): the path so far, the robot outline with an arrow along the logged heading, and `/Auto/Target` in purple when the log has it. NaN poses leave gaps; a log without a valid pose says so. A log with no field position but the Pinpoint’s own reading opens in the **local path** view (see below). |
| **Events** | Every `/Events` entry with its time. Filter by text or show faults only. The strip above the panels shows the phases from `/Robot/Phase` (INIT, RUN, STOP) and a tick per event. |
| **Run** | The run information from the file header (OpMode, alliance, mode, robot, build, git, tree, start time, program, diaglib) and the logger’s STOP summary (`/Logger/*`: values, dropped, queue peak, cost per value). A log cut off by a power cut opens up to its last whole record, with a note. |
| **Graphs** | One chart per channel group by default (`/Shot/RpmTarget` goes to **Shot**), except `/SystemStats/*` and `/DriverStation/*` (the AdvantageKit-compatible keys; they stay in **All channels** and **Add channel…**). Numbers are lines; booleans and text are bands under them. When the log has `/DriverStation/Enabled`, every chart’s background is shaded while the robot was enabled and tinted where `/DriverStation/Autonomous` was true (Auto). Show the whole run or the last 15 or 60 seconds before the cursor. Click a legend entry to hide a curve. |
| **All channels** | Every channel with its type, the value at the cursor, the unit and the number of samples. |

**Robot size.** The outline comes from the log when the robot writes its size into the run information: `robot.name` and `robot.aheadIn`, `robot.behindIn`, `robot.leftIn`, `robot.rightIn`, the inches from the pose point to the robot’s edge ahead of, behind, left of and right of the logged heading (Helios: 6.61, 9.39, 7.52, 6.69, heading toward the shooter). The line under the field says which outline is drawn, for example *Robot: Helios, 16.0 × 14.2 in (from log)*. For older logs and other teams’ robots, pick one under **Robot size**: **From log** (only when the log has a size; the default then), **Helios (QUAL2 CAD)** (the default otherwise), **FTC maximum 18 × 18 in**, or **Custom** (a length along the heading and a width, in inches, centred on the pose point). The choice is remembered on this computer per `robot.name` (one shared choice for logs without a name). The **Run** panel shows the size on one line, for example *Robot: Helios, 16.0 × 14.2 in (ahead 6.61, behind 9.39, left 7.52, right 6.69)*.

**Numbers.** Legend chips show values to at most 6 significant digits, without float noise (`/Shooter/AppliedI` 0.0500030517578125, the Hub’s fixed point, shows as 0.05); hover a chip, or a value in **All channels**, for the exact logged value. Axis ticks are round values with enough decimals to tell them apart; a huge value over a small span (such as `/SystemStats/EpochTimeMicros`) is labelled `+n` from a base written once in the chart’s corner.

**Local path.** When `/Odometry/Robot` has no valid pose in the whole run (a TeleOp started without a field position) but the log has `/Pinpoint/RawXIn`, `/Pinpoint/RawYIn` and `/Pinpoint/RawHeadingDeg`, the panel shows the Pinpoint’s own path instead: its frame, zeroed at INIT (+X where the robot faced at INIT, drawn to the right; +Y its left, drawn up; heading counterclockwise), on an inch grid centred on the first reading and scaled to fit the path. The path is dashed, the start is the green dot, and the robot outline sits at the current reading. This is where the robot went relative to where INIT started, **not** where it was on the field. Untick **Local path** to see the (empty) field instead; a log that has both shows the field first and offers the local path as the option. Playback, the slider and events work the same in both views.

**Regrouping graphs.** Any channel can go on any chart: use **Add channel…** on a chart, **×** on a legend entry to remove it, **New chart**, the arrows to reorder, the size buttons, and the title field. The layout is saved per OpMode on this computer and keyed by channel name, so it comes back with the next log of that OpMode. Channels the layout has not seen yet join the chart named after their group (`/SystemStats/*` and `/DriverStation/*` only join a chart of that name already in the layout). **Reset to groups** goes back to the default, which also drops the **SystemStats** and **DriverStation** charts a layout saved by an earlier version has.

The match CSV replay of earlier versions is gone: open the robot’s `.wpilog` files instead.

## Limelight preview and recording

1. In the OpMode, start the Limelight tunnels and pass the tunnel manager to `SchemaDiagBus` so the dashboard receives its preview and recording ports.
2. Open **Camera** to see the preview. Click **Open Limelight web UI** to open the tunneled camera interface in your default browser. The app uses the robot IP you connected to, with port `5800` for preview, `5801` for the web UI, and `5802` for the raw stream.
3. To save video, install FFmpeg on the laptop and make sure the desktop app can find `ffmpeg` on its `PATH`. Click **Record raw video**. If telemetry has not arrived yet, the app waits for the first CSV to open.
4. When the status shows **Recording**, the app is writing the raw video stream to disk. Click **Stop recording**, then **Open runs folder** to find the Matroska (`.mkv`) clip beside its CSV. If the run ID changes while recording, the app starts a new clip.

## Development and packaging

Install Node.js, Rust, and the Tauri 2 prerequisites for your platform. macOS uses the Xcode command line tools, Windows uses the MSVC build tools and WebView2, and Linux uses WebKitGTK 4.1 and GTK development packages.

```sh
npm ci
npm run dev
```

Run the tests and build a native installer with:

```sh
npm test                                              # match log reader and replay (Node's test runner)
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run build
```

`npm test` reads diaglib’s golden file (`test/data/all-types.wpilog`), every cut-off copy of it, a cut-off robot log and synthetic logs made by `node test/support/synthetic-auto.js test/data`: an Auto with a moving pose (`synthetic-auto.wpilog`), the same with the Helios `robot.*` size and the raw Pinpoint channels (`synthetic-helios.wpilog`), and the same drive with no field pose (`synthetic-local.wpilog`, the local path view). Open them in the app to try the field replay. Set `WPILOG_REAL` to a folder with full robot logs to test those too.

Local bundles appear under `src-tauri/target/release/bundle/`. GitHub Actions runs the tests and builds installers on all three platforms for pushes to main, pull requests, and manual runs. [CI workflow](.github/workflows/build.yml)

### Repository layout

```text
web/                        Desktop interface
web/wpilog.js               WPILOG reader (no dependencies)
web/replay-model.js         Replay layout, events, phases and poses
web/replay.js               Match log replay page
test/                       Reader and replay tests, test data, a test-only WPILOG writer
src-tauri/src/main.rs       Robot connection, CSV logging, and video recording
src-tauri/icons/            App icon source and platform icons
docs/                       Connection screenshot and demo recording
.github/workflows/build.yml Platform tests, builds, and downloadable installers
```
