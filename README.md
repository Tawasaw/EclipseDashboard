# EclipseDashboard 0.3.0

EclipseDashboard is a lightweight desktop diagnostics app built by FTC Team 30618 Eclipse. Connect to a robot running [diaglib 1.0](https://github.com/Tawasaw/DiagServer) (its live server speaks DiagServer protocol 3) to see every channel and tunable the OpMode declares, with no schema files.

## Features
- Live plotting of every channel the OpMode declares, one chart per channel group, with pause and scrub-back
- Live tuning of the OpMode's tunables, kept in step with the robot
- A status bar: battery, loop time, link round trip, OpMode and phase, dropped lines, SDK warnings and errors
- The live field view: the robot's pose and path, the same drawing as the replay
- The robot's own match logs, downloaded over Wi-Fi from the Robot logs panel, for offline analysis here or in AdvantageScope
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

2. **Prepare the robot.** The robot needs diaglib 1.0 with its live server on: run the **Enable DiagServer** OpMode once (TeleOp list, group `diaglib`; the choice is saved on the robot; **Disable DiagServer** turns it off for competition). Join the robot’s Wi-Fi on your laptop. You can connect at any time: between OpModes the dashboard waits, and it follows each OpMode from INIT to STOP.
   ![The connection screen](docs/connect-to-robot.jpg)

3. **Connect.** Open EclipseDashboard, enter the robot IP address, and click **Connect**. The default is `192.168.43.1` on TCP port `5599`. If your team uses `192.168.49.1`, select that address. The app remembers the last successful connection. A robot with an older diaglib (protocol 2, the YAML `DiagServer`) gets a message saying so: update TeamCode to diaglib 1.0.

## Using the dashboard

Live data and recorded match logs open in the same view, so they look the same: the field, the events, the run information and the graphs, with a time slider.

| Part | What you can do |
| --- | --- |
| **Status bar** | Always on top: the connection (**Connected**, or **Disconnected** with the reason and a **Reconnect** button), the OpMode and its phase (INIT, RUN, STOP or the code’s own), the battery (`/Robot/BatteryV`; in INIT, before it has a value, `/Power/ControlHubV` or `/Shooter/SupplyV`), the loop time (`/Robot/LoopMs`, the mean of the last second), the link round trip (a `PING` every second), the DATA rate, the lines the robot **dropped** because the laptop fell behind, and the SDK’s warning or error when there is one (`/Robot/SdkWarning`, `/Robot/SdkError`). |
| **Pause and scrub** | **Pause** (or Space) stops the view while the data keeps coming; drag the slider, click the phase strip, an event or a graph to look back through the buffer (the last 10 minutes of each run). **Go live** follows the robot again. At **STOP** the view freezes on the run that just ended, so you can look at it; it goes live again when the next OpMode’s log opens at **INIT** (so its INIT checks, such as `/Init/*` and the `PinpointInit` and `StartPose` events, show as they happen), or at **Go live**. A disconnect keeps everything received on screen. |
| **Field** | `/Odometry/Robot` on the field with its trail, the robot outline, `/Auto/Target` and the planned path, as in the replay; the local Pinpoint path when there is no field pose. The outline is the robot’s own size when the robot sends it (`robot.*` in its run information, diaglib 1.0), else the **Robot size** setting. |
| **Events** | Everything the OpMode logs on `/Events` as it happens (START, STOP, tunes, shots, faults, SDK warnings and errors), and on connecting the robot’s recent events of the run (each event once, also after a reconnect). Filter by text or show faults only. |
| **Run** | The robot’s run information, as in a recording (OpMode, alliance, mode, robot, build, git, tree, start time, program), the phase and log file name, the diaglib version, the description revision and the rate. |
| **Tune** | Every tunable with its value now (rounded readably; hover for the exact value and the value at declaration), its range, and an editor: type a value and click **Apply** (or Enter). A value outside the range is refused before it is sent; the robot’s own answers (unknown, invalid, range, read-only) show beside the editor. Values another laptop or the robot code sets come in as they change. When tuning is off on the robot the editors are greyed. **Commands** (heartbeats and the like) are listed apart, closed by default: they are sent, not tuned values. |
| **Graphs** | One chart per channel group (`/Shot/RpmTarget` goes to **Shot**; a group of more than 8 channels with a second level gets a chart per second level, such as **Init/Pinpoint** and **Init/StartPose**); numbers are lines, booleans and text bands under them. Show the last 15 or 60 seconds or the whole buffer. The background is shaded while the robot is enabled (RUN to STOP live; `/DriverStation/Enabled` in a log) and tinted for an Auto (the run’s `mode` live; `/DriverStation/Autonomous` in a log). Click a legend entry to hide a curve. Rearranging charts works as in the replay (see **Regrouping graphs**); the layout is saved per OpMode and is the same live and on recordings. |
| **Camera** | The Limelight preview when the robot runs a camera tunnel, **Open Limelight web UI**, and raw video recording. |
| **Robot logs** | At the bottom, under the graphs; closed by default (click its title to open it; it stays as you left it), with the number of logs in the title. The robot’s match logs (`/sdcard/FIRST/diaglib/logs`), newest first: name, size, OpMode, start time, and **recording** for the one still being written. See below. |

### Robot logs

The panel lists the logs when you connect and again whenever an OpMode starts or stops (**Refresh** at any time). It uses a connection of its own, so the live data keeps coming while a log downloads.

- **Download** saves the log in the folder under **Save to** (by default `Documents/EclipseDashboard/Robot logs`; **Choose…** opens the system’s folder picker, or type a folder; **Open folder** shows it). The robot sends the file’s exact size first and the app counts every byte: the file appears only when all of them have arrived, and a download cut short (Wi-Fi lost, robot rebooted) is thrown away, never saved in part. A ✓ after the size means the folder has a complete copy. A log still **recording** can be downloaded too, with **Download partial**: you get what the robot has written so far, saved as `<name>.partial.wpilog` so it is never taken for the whole log. The row then shows **partial copy** and **Open partial**, and the replay’s **Run** card says *Partial copy: the robot was still recording when this was downloaded*. Download it again after STOP for the whole log.
- **Open** opens the downloaded copy in the replay; **Back to live** returns, and the live data kept coming meanwhile.
- **Delete…** asks first, then deletes the log on the robot. The robot refuses while the log is still recording (the button is greyed).

![The Robot logs panel: a downloaded log with ✓, one to download, and a partial copy of the log still recording](docs/robot-logs.jpg)

![The live view: status bar with battery, loop time, link and an SDK warning; the field with the robot outline, its trail and the planned path; events; the run information; tunables; the robot logs; graphs per channel group tinted for Auto](docs/live-view.jpg)

At STOP the view freezes on the run that just ended until the next OpMode’s INIT:

![Frozen at STOP: the whole Auto on the field and in the events, with Go live](docs/frozen-at-stop.jpg)

## What the robot needs

diaglib 1.0 in `TeamCode/build.gradle`, an OpMode that opens a `MatchLog`, and the live server turned on (**Enable DiagServer**). [diaglib setup and examples](https://github.com/Tawasaw/DiagServer)

- **Channels** are what the OpMode declares on its `MatchLog`; the dashboard gets the list from the robot (`DESCRIBE`) and charts each group. Channels declared later (a new description revision) join their group’s chart.
- **Tunables** are the `MatchLog` tunables; their range and read-only state come from the robot.
- **Protocol:** DiagServer `docs/protocol.md` (version 3). Protocol 2 robots (the YAML `DiagServer`, `SchemaDiagBus`) are not supported any more.

## Match log replay

The robot writes one match log per run with diaglib’s `MatchLog` (diaglib 1.0): a `.wpilog` file, the WPILib format that AdvantageScope also opens, from INIT to STOP. The file is forced to storage every second, so a power cut still leaves a readable log.

1. **Copy the logs from the robot.** Connected, use the **Robot logs** panel (below). Without the live server, connect the Control Hub by USB (or `adb connect` over Wi-Fi) and run `adb pull /sdcard/FIRST/diaglib/logs`. Files are named `yyyy_MM_dd__HH_mm_ss__<OpMode>.wpilog`.
2. **Open them.** Choose **Open match logs…** on the connection screen and select one or more files. With several, pick the run from the list in the top bar; **Open more…** adds files.
3. **Replay.** Press **Play** (Space also works), choose a speed, or drag the slider. Click anywhere on the phase and event strip, on an event, or on a graph to jump to that time.

![Replaying a match log: the field with the trail, the robot outline and the re-planned path, the events and the run information](docs/replay-planned-path.jpg)

| Panel | What it shows |
| --- | --- |
| **Field** | `/Odometry/Robot` (or the **Pose** chosen) on the 141.5 in field (Pedro frame, origin in the red audience corner, converted from the log’s meters to inches): the path so far, the robot outline with an arrow along the logged heading, `/Auto/Target` in purple and the planned path (`/Auto/Path`) dashed in orange when the log has them. NaN poses leave gaps; a log without a valid pose says so. A log with no field position but the Pinpoint’s own reading opens in the **local path** view (see below). |
| **Events** | Every `/Events` entry with its time. Filter by text or show faults only. The strip above the panels shows the phases from `/Robot/Phase` (INIT, RUN, STOP) and a tick per event. |
| **Run** | The run information from the file header (OpMode, alliance, mode, robot, build, git, tree, start time, program, diaglib) and the logger’s STOP summary (`/Logger/*`: values, dropped, queue peak, cost per value). A log cut off by a power cut opens up to its last whole record, with a note. |
| **Graphs** | One chart per channel group by default (`/Shot/RpmTarget` goes to **Shot**), except `/SystemStats/*` and `/DriverStation/*` (the AdvantageKit-compatible keys; they stay in **All channels** and **Add channel…**). Numbers are lines; booleans and text are bands under them. When the log has `/DriverStation/Enabled`, every chart’s background is shaded while the robot was enabled and tinted where `/DriverStation/Autonomous` was true (Auto). Show the whole run or the last 15 or 60 seconds before the cursor. Click a legend entry to hide a curve. |
| **All channels** | Every channel with its type, the value at the cursor, the unit and the number of samples. |

**Robot size.** The outline comes from the log when the robot writes its size into the run information: `robot.name` and `robot.aheadIn`, `robot.behindIn`, `robot.leftIn`, `robot.rightIn`, the inches from the pose point to the robot’s edge ahead of, behind, left of and right of the logged heading (Helios: 6.61, 9.39, 7.52, 6.69, heading toward the shooter). The line under the field says which outline is drawn, for example *Robot: Helios, 16.0 × 14.2 in (from log)*. For older logs and other teams’ robots, pick one under **Robot size**: **From log** (only when the log has a size; the default then), **Helios (QUAL2 CAD)** (the default otherwise), **FTC maximum 18 × 18 in**, or **Custom** (a length along the heading and a width, in inches, centred on the pose point). The choice is remembered on this computer per `robot.name` (one shared choice for logs without a name). The **Run** panel shows the size on one line, for example *Robot: Helios, 16.0 × 14.2 in (ahead 6.61, behind 9.39, left 7.52, right 6.69)*.

**Numbers.** Readouts (legend chips, the status bar, the Run card, the tunables’ values, **All channels**) show only the digits the measurement means, by unit: `in`, `deg`, `deg/s`, `in/s`, `ms` to 0.1; `mm`, `ticks`, `ticks/s`, `rpm`, `Hz`, `ns` whole; `deg/min`, `V`, `A` to 0.01; any other unit, or none, 3 significant digits without float noise (`/Shooter/AppliedI` 0.0500030517578125, the Hub’s fixed point, shows as 0.05). A value smaller than that reads 0 (`0.0 in`, never `-0.0`). A channel that declares `decimals` (diaglib’s optional hint, in the log’s metadata or the live description) shows exactly that many. Hover a chip or a value in **All channels** for the exact value; the graphs draw the data as logged, and a tunable’s editor keeps every digit so **Apply** never rounds it. Axis ticks are round values with no more decimals than the chart’s units mean, unless the ticks need more to differ; a huge value over a small span (such as `/SystemStats/EpochTimeMicros`) is labelled `+n` from a base written once in the chart’s corner.

**Local path.** When `/Odometry/Robot` has no valid pose in the whole run (a TeleOp started without a field position) but the log has `/Pinpoint/RawXIn`, `/Pinpoint/RawYIn` and `/Pinpoint/RawHeadingDeg`, the panel shows the Pinpoint’s own path instead: its frame, zeroed at INIT (+X where the robot faced at INIT, drawn to the right; +Y its left, drawn up; heading counterclockwise), on an inch grid centred on the first reading and scaled to fit the path. The path is dashed, the start is the green dot, and the robot outline sits at the current reading. This is where the robot went relative to where INIT started, **not** where it was on the field. Untick **Local path** to see the (empty) field instead; a log that has both shows the field first and offers the local path as the option. Playback, the slider and events work the same in both views.

**Regrouping graphs.** Any channel can go on any chart: use **Add channel…** on a chart, **×** on a legend entry to remove it, **New chart**, the arrows to reorder, the size buttons, and the title field. Hiding a curve (a click on its legend entry) is part of the layout too. The layout is saved per OpMode on this computer and keyed by channel name, so it comes back with the next log of that OpMode, and live. Channels the layout has not seen yet join the chart named after their group (`/SystemStats/*` and `/DriverStation/*` only join a chart of that name already in the layout). **Reset to groups** goes back to the default, which also drops the **SystemStats** and **DriverStation** charts a layout saved by an earlier version has. Layouts saved by 0.3.0 are read once and kept from then on in the new format.

**Layouts are AdvantageScope layout files.** **Export layout** saves the layout as an AdvantageScope layout file in `Documents/EclipseDashboard/Layouts/` (`<OpMode> layout.json`); AdvantageScope opens it with **File → Import Layout…**. **Import layout…** takes a file AdvantageScope exported (**File → Export Layout…**, for example QUAL2’s `doc/advantagescope/shooter_rpm.json`) and makes it the layout of the open OpMode, live or recorded. How the two map:

| AdvantageScope | EclipseDashboard |
| --- | --- |
| A **Line Graph** tab | A chart with the tab’s title; its left-axis, right-axis and discrete sources are the chart’s channels (numbers as lines, the rest as bands), a hidden source is a hidden curve |
| A **2D Field** tab | The field: its first robot source is the **Pose**, its first trajectory source the **Planned path** |
| Every other tab (3D Field, Video, Mechanism, Table…) and the settings we don’t use (axis ranges, colours, field image) | Kept as imported, so the file exports again unchanged |
| — | Chart sizes, the legend order, the channels already placed and the robot size go in `"eclipseDashboard"`, a key AdvantageScope ignores |

![QUAL2’s shooter_rpm.json from AdvantageScope imported: its Line Graph as one chart, the loop time hidden as in AdvantageScope](docs/advantagescope-layout.jpg)

An imported AdvantageScope layout stays as it was made: new channels don’t get charts added to it (add them by hand, or **Reset to groups**). A layout exported here and imported again behaves like the one you saved.

**Planned path.** A pose-array channel (`struct:Pose2d[]`, for example `/Auto/Path`, poses in meters and radians) is drawn on the field as a dashed orange line through its poses, with a tick along each heading: the path as it was at the cursor, so a re-planned path changes on screen when the robot logged it. Choose it under **Planned path** (and another pose channel under **Pose**) when the log or the robot has more than one; the choice is part of the layout.

The match CSV replay of earlier versions is gone: open the robot’s `.wpilog` files instead.

## Limelight preview and recording

1. In the OpMode, start the Limelight tunnels (`LimelightTunnelManager`): the robot then lists the camera in its description, with its preview and recording ports.
2. The **Limelight preview** panel shows the preview. Click **Open Limelight web UI** to open the tunneled camera interface in your default browser. The app uses the robot IP you connected to, with port `5800` for preview (shared on the robot with AdvantageScope’s live RLOG; the camera’s HTTP requests still reach it), `5801` for the web UI, and `5802` for the raw stream.
3. To save video, install FFmpeg on the laptop and make sure the desktop app can find `ffmpeg` on its `PATH`. Click **Record raw video**.
4. When the status shows **Recording**, the app is writing the raw video stream to disk. Click **Stop recording**, then **Open video folder** to find the Matroska (`.mkv`) clip in `Documents/EclipseDashboard/Videos/`. Clips are named after the robot’s log of the run (for example `2026_12_20__14_03_11__Qual2_TeleOp_1793259001456.mkv`), so a clip and the downloaded `.wpilog` sort together.

## Development and packaging

Install Node.js, Rust, and the Tauri 2 prerequisites for your platform. macOS uses the Xcode command line tools, Windows uses the MSVC build tools and WebView2, and Linux uses WebKitGTK 4.1 and GTK development packages.

```sh
npm ci
npm run dev
```

Run the tests and build a native installer with:

```sh
npm test                                              # live client, match log reader and replay (Node's test runner)
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run build
```

`npm test` reads diaglib’s golden file (`test/data/all-types.wpilog`), every cut-off copy of it, a cut-off robot log and synthetic logs made by `node test/support/synthetic-auto.js test/data`: an Auto with a moving pose (`synthetic-auto.wpilog`), the same with the Helios `robot.*` size and the raw Pinpoint channels (`synthetic-helios.wpilog`), and the same drive with no field pose (`synthetic-local.wpilog`, the local path view). Open them in the app to try the field replay. Set `WPILOG_REAL` to a folder with full robot logs to test those too.

The live client is tested end to end against a fake protocol-3 robot (`test/support/fake-robot.js`, written from DiagServer’s `docs/protocol.md`) over TCP on `127.0.0.1`: DESCRIBE and new revisions, DATA, SET with every reply, TUNE, EVENT, RUN, DROPPED, PING, STOP and the next OpMode, reconnects and protocol-2 robots. `test/support/fake-backend.js` puts the same fake robot behind the page, so the live view can be opened in a browser without the desktop app (load `fake-robot.js` and `fake-backend.js` before the page’s scripts, then call `fakeRun(0, 20)` to drive a demo Auto). `test/as-layout.test.js` round-trips QUAL2’s AdvantageScope layout (`test/data/advantagescope-shooter_rpm.json`; the QUAL2 checkout’s copy too when it is there) and checks the format against what AdvantageScope’s `HubState`, `LineGraphController` and `Field2dController` save; `synthetic-path.wpilog` adds a planned path (`/Auto/Path`) to the synthetic Auto. `test/logs.test.js` lists, downloads (a 1.2 MB log compared byte for byte, and a cut connection refused) and deletes logs on the fake robot while a live client keeps receiving DATA. `cargo test` covers the Rust side: line framing, the line queue, the byte-exact log download into a `.part` file (cut short, cancelled, refused), log names and replies, and one socket round trip.

Local bundles appear under `src-tauri/target/release/bundle/`. GitHub Actions runs the tests and builds installers on all three platforms for pushes to main, pull requests, and manual runs. [CI workflow](.github/workflows/build.yml)

### Repository layout

```text
web/                        Desktop interface
web/live-model.js           Live client: protocol 3 (DESCRIBE, DATA, SET, EVENT, RUN, TUNE, PING...)
web/live.js                 Live view: status bar, tunables, camera, pause and freeze at STOP
web/logs.js, logs-model.js  Robot logs panel: LOGS, GETLOG (byte-exact), DELLOG
web/backend.js              The desktop backend's commands (or a stand-in for testing)
web/wpilog.js               WPILOG reader (no dependencies)
web/replay-model.js         Layout, events, phases, poses and number formatting
web/as-layout.js            Layouts as AdvantageScope layout files (import and export)
web/replay.js               The viewer for recordings and live data
test/                       Live, reader and replay tests, test data, a test-only WPILOG writer, a fake robot
src-tauri/src/main.rs       Robot connection (lines both ways), log downloads, video recording
src-tauri/icons/            App icon source and platform icons
docs/                       Screenshots (made with the fake robot and test logs)
.github/workflows/build.yml Platform tests, builds, and downloadable installers
```
