# Solaris Brightness Slider

A lightweight GNOME Shell extension (**GNOME 46 – 51**) that adds a single continuous external monitor brightness slider directly into **GNOME Quick Settings** — right underneath the volume slider, just like a native laptop display.

## Features

- **Native Quick Settings placement:** Sits cleanly below the volume slider in GNOME's top-right Quick Settings menu.
- **Zero-dependency hardware DDC/CI control:** Talks directly to external monitors over `/dev/i2c-*` (VESA DDC/CI VCP `0x10`) using a tiny Python 3 standard-library background helper so GNOME Shell's main loop never blocks. Works on NVIDIA, AMD, and Intel GPUs without requiring `ddcutil` to be installed.
- **Optional Sub-Zero Software Filter (OFF by default):** Enable it in Preferences to extend the left end of the continuous slider past hardware 0% using a multiplicative Wayland compositor overlay. Because it never touches CRTC gamma LUTs, it stacks cleanly with **GNOME Night Light**.
- **Safety cap & live sync:** Caps maximum software darkness (default 75%, configurable 30–85%) so your screen stays readable, and optionally syncs hardware brightness whenever Quick Settings opens.
- **Multi-monitor ready:** Uses a single clean slider for one monitor and automatically enables a per-display submenu when two or more DDC/CI monitors are connected.

## Disclaimer & Credits

> **Transparency note:** This extension was **entirely vibecoded** with AI assistance and was **partially inspired by / derived in concept from [Luminance](https://github.com/sidevesh/Luminance)** by sidevesh. It uses a distinct name (`Solaris Brightness Slider`) out of respect for the original Luminance developers and is built from scratch as a standalone GNOME Shell extension.

## Prerequisites: `/dev/i2c-*` Permissions

External monitor hardware control requires read/write access to `/dev/i2c-*` and the `i2c-dev` kernel module.

### Ubuntu / Debian
```bash
sudo modprobe i2c-dev
echo i2c-dev | sudo tee /etc/modules-load.d/i2c-dev.conf
sudo usermod -aG i2c "$USER"
```
*(Or install `ddcutil` / `libddcutil`, which ships udev ACL rules granting desktop sessions automatic access to display I2C buses.)*

### Fedora
```bash
sudo dnf install i2c-tools
sudo usermod -aG i2c "$USER"
```

### Arch Linux
```bash
sudo pacman -S i2c-tools
sudo modprobe i2c-dev
echo i2c-dev | sudo tee /etc/modules-load.d/i2c-dev.conf
sudo usermod -aG i2c "$USER"
```

Log out and log back in after changing group membership. Also make sure **DDC/CI** is enabled in your monitor's physical OSD menu.

## Building & Installing

### Build an extensions.gnome.org (EGO) bundle
```bash
./package.sh
```
This runs `gnome-extensions pack` and outputs `dist/solaris-brightness-slider@kuflx15.github.io.shell-extension.zip`, ready for upload to [extensions.gnome.org](https://extensions.gnome.org/).

### Install locally from source
```bash
./install.sh
```
On Wayland, log out and log back in once so GNOME Shell discovers the newly installed extension UUID, then enable it:
```bash
gnome-extensions enable solaris-brightness-slider@kuflx15.github.io
```

## Architecture Overview

| File | Purpose |
| --- | --- |
| `extension.js` | Main GNOME Shell extension: Quick Settings slider, `SoftwareDimmer` Wayland overlay, and async `DdcClient` IPC bridge. |
| `prefs.js` | Libadwaita preferences window (no subprocesses; communicates with `extension.js` purely through GSettings). |
| `ddc_helper.py` | Stdlib-only Python 3 I2C DDC/CI worker (needed because GJS/GLib has no `ioctl(I2C_SLAVE)` binding). Coalesces rapid drags per display. |
| `schemas/org.gnome.shell.extensions.solaris-brightness-slider.gschema.xml` | GSettings schema (`subzero-enabled` defaults to `false`). |
| `metadata.json` | Extension metadata supporting GNOME Shell 46 through 51. |

## Updating for Future GNOME Releases (GNOME 52+)

Most of the extension relies on stable ESM, `Gio.Subprocess`, `Adw`, and `St.Widget` APIs. When updating for GNOME 52+, test and check these three spots in `extension.js`:

1. **`metadata.json`:** Add `"52"` to `"shell-version"`.
2. **`_positionSliderInQuickSettings()` in `extension.js`:** Uses `quickSettings.menu._grid` and `_brightness` / `_volumeInput` / `_volumeOutput` anchors to place the slider right under Volume. If GNOME renames those private fields, the code fails safely without crashing, and updating the anchor names restores exact placement.
3. **`SoftwareDimmer` in `extension.js`:** Adds a non-reactive black `St.Widget` to `Main.uiGroup` and keeps it raised just below `Main.screenshotUI` via `Main.uiGroup::child-added`. Check `ui/main.js` and `ui/layout.js` in the new GNOME Shell release if `Main.uiGroup` or `Main.screenshotUI` changes.

## License

Licensed under the [GNU General Public License v3.0 or later](LICENSE).
