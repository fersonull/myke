<p align="center">
  <img src="assets/banner.svg" alt="myke" width="100%" />
</p>

Stream 48 kHz audio from your phone's browser straight into Discord, Zoom, OBS, or any Windows app through a floating desktop pill overlay with real-time DSP (RNNoise, high-pass filter, noise gate, voice limiter) and a built-in phone touchpad remote.

---

## Option A — Install using the `.exe` (Recommended for Users)

### 1. Install VB-Cable Virtual Audio Driver

`myke` outputs processed microphone audio to **CABLE Input**, which VB-Cable loops internally into **CABLE Output** so Discord, Zoom, OBS, and Windows can use your phone as a standard microphone.

The driver pack is bundled in `deps/`:

```text
deps/
├── VBCABLE_Driver_Pack46.zip
└── VBCABLE_Driver_Pack46/
    ├── VBCABLE_Setup_x64.exe      <-- 64-bit Windows installer
    ├── VBCABLE_Setup.exe          <-- 32-bit Windows installer
    └── VBCABLE_ControlPanel.exe
```

1. Open `deps\VBCABLE_Driver_Pack46\`, right-click **`VBCABLE_Setup_x64.exe`**, and select **Run as administrator** (if you only have the zip, extract `deps\VBCABLE_Driver_Pack46.zip` first).
2. Click **Install Driver** and reboot Windows if prompted.
3. **Restore your speakers:** VB-Cable's installer sometimes switches Windows' default playback device to `CABLE Input` or `CABLE In 16ch`. Open **Windows Settings → System → Sound → Output** and set your normal speakers/headphones back as the default output.

### 2. Download & Launch `myke`

1. Download the latest standalone Windows executable (**`myke.exe`**), Windows installer (**`myke_0.4.1_x64-setup.exe`**), or Android companion APK (**`myke-0.4.1-android.apk`**) from the **[Releases](../../releases)** page.
2. Run **`myke_0.4.1_x64-setup.exe`** to install (or launch portable **`myke.exe`** directly).
3. When prompted by **Windows Defender Firewall**, allow `myke` on **Private networks** so your phone can connect over local Wi-Fi.
4. Open the **Audio** tab on the `myke` pill overlay and confirm **`CABLE Input (VB-Audio Virtual Cable)`** is selected (auto-selected by default). Click **Test** to play a 440 Hz verification chime directly through the cable.
5. In **Discord, Zoom, OBS, or Windows Sound Settings**, pick **`CABLE Output (VB-Audio Virtual Cable)`** as your **Microphone / Input** device.

---

## Option B — Build from Source (Developers)

### Prerequisites

- **Windows 10 / 11** (64-bit) with **Microsoft Edge WebView2 Runtime** (preinstalled on Windows 11)
- **Rust** stable toolchain (`rustc` + `cargo` via [rustup.rs](https://rustup.rs))
- **Bun** v1.1+ (or Node.js)
- **VB-Cable** installed from `deps/VBCABLE_Driver_Pack46/VBCABLE_Setup_x64.exe` (see Option A above)

### Install, Run & Build

```powershell
# 1. Install frontend dependencies
bun install

# 2. Run in development mode (Vite + Tauri overlay)
bun run tauri dev

# 3. Build production Windows .exe and NSIS installer
bun run tauri build
```

Production build outputs:
- Portable executable: `src-tauri\target\release\myke.exe`
- Windows NSIS installer: `src-tauri\target\release\bundle\nsis\myke_0.4.1_x64-setup.exe`

Run frontend typecheck/build and Rust unit tests:

```powershell
bun run build
cd src-tauri
cargo test
```

---

## Pair Your Phone & Use the Touchpad Remote

1. Connect your phone and PC to the **same Wi-Fi network**.
2. Click the **QR** button on the `myke` floating pill overlay and scan the QR code with your phone camera.
3. Accept the **one-time local HTTPS certificate prompt** in your phone's browser (required by mobile browsers for microphone access over LAN; certificates are generated locally on your PC and never leave your network).
4. Tap the **mic puck** on your phone to start streaming 48 kHz mono audio.
5. **Swipe left** on the phone screen (or tap the top-right touchpad icon) to open the **Overlay Remote** page — glide your finger across the touchpad to move the desktop pill anywhere on your monitor, snap it to **Top** or **Bottom**, toggle **HUD** visibility, or open **QR** / **Tweaks** remotely without interrupting mic streaming.

> **iPhone / iOS users:** No App Store install is required — scan the QR code directly in **Safari** and tap **Share → Add to Home Screen** to launch the built-in web client in one tap.

---

## Controls & Shortcuts

| Control | Action |
| --- | --- |
| **`Ctrl + Shift + M`** (default) | Global hotkey — toggles desktop overlay visibility + mic mute (customizable in **Audio → Global keybind**; saved in `%APPDATA%\myke\config.json`). |
| **`M`** (when overlay focused) | Instant hardware mute toggle (synced with phone). |
| **Audio tab → Test** | Plays a 500 ms 440 Hz verification chime directly into the active WASAPI output device (bypasses mute & noise gate). |
| **Audio tab → DSP Chain** | Input gain (`-24` to `+24 dB`, double-click to reset), High-pass (`Off / 80 / 120 Hz`), RNNoise neural denoiser + wet/dry mix, Noise gate + live open LED, Voice limiter, Jitter buffer (`20 / 40 / 80 ms`), Sound cues toggle. |
| **Pair tab → New token** | Rotates the pairing token and immediately disconnects any active phone session (`sessionRevoked`). |
| **System tray icon** | Click to show overlay; right-click for **Show myke**, **Toggle mute**, or **Quit**. |

---

## Troubleshooting

- **Phone cannot reach the pairing URL:**
  - Make sure Windows Firewall allows `myke` on **Private networks** (port `8443/tcp`).
  - If your PC has multiple network adapters (WSL, Docker, Tailscale, VPN, Ethernet, Wi-Fi), open the **Pair** tab and choose your active Wi-Fi/LAN IP from the **Network interface** dropdown.
- **Other apps (Discord / Zoom / OBS) don't hear audio:**
  - Confirm `myke` output is set to **`CABLE Input (VB-Audio Virtual Cable)`** (not `Speakers`).
  - Confirm the target app's microphone input is set to **`CABLE Output (VB-Audio Virtual Cable)`** (Windows keeps your built-in mic as default until you switch it).
  - Click **Test** in the **Audio** tab — you should see the input meter jump in Discord/OBS/Windows Sound Settings even without a phone connected.
- **No desktop sound after installing VB-Cable:**
  - Open **Windows Settings → System → Sound → Output** and switch your default output back from `CABLE Input` / `CABLE In 16ch` to your speakers or headphones.

---

## License

Released under the [MIT License](LICENSE).
