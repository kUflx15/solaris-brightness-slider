/**
 * Solaris Brightness Slider — GNOME Shell Extension (GNOME 46 – 51)
 *
 * Adds a single continuous external monitor brightness slider to GNOME Quick
 * Settings, positioned directly under the Volume slider (matching native laptop
 * brightness). Hardware backlight control uses DDC/CI over /dev/i2c-* via a
 * lightweight stdlib-only Python helper (ddc_helper.py). An optional sub-zero
 * software dimming filter (OFF by default in Preferences) smoothly extends the
 * lower end of the slider past hardware 0% using a multiplicative Wayland
 * compositor overlay that preserves GNOME Night Light.
 *
 * ---------------------------------------------------------------------------
 * GNOME SHELL PORTING NOTES (for updating to GNOME 52+):
 * ---------------------------------------------------------------------------
 * Only three GNOME Shell internals are touched in this file. When testing a
 * new GNOME Shell release, check these spots first:
 *
 *   1. Quick Settings placement (`_positionSliderInQuickSettings`):
 *      Uses `Main.panel.statusArea.quickSettings.addExternalIndicator()` plus
 *      defensive repositioning inside `quickSettings.menu._grid` relative to
 *      `_brightness`, `_volumeInput`, and `_volumeOutput`. If GNOME renames
 *      these private fields or introduces a public slider-slot API, update
 *      `_positionSliderInQuickSettings()` — the extension already falls back
 *      safely without throwing if `_grid` or anchors change.
 *
 *   2. Compositor dim overlay (`SoftwareDimmer`):
 *      Uses a non-reactive black `St.Widget` inside `Main.uiGroup` (no
 *      Clutter.Color / Cogl.Color dependency, no offscreen FBO shader) and
 *      listens to `Main.uiGroup::child-added` to stay raised just below
 *      `Main.screenshotUI`. Check `ui/layout.js` and `ui/main.js` if
 *      `Main.uiGroup` or `Main.screenshotUI` changes in GNOME 52+.
 *
 *   3. QuickSlider & PopupMenu (`LuminanceQuickSlider`):
 *      Uses `QuickSlider` properties (`iconName`, `iconReactive`, `iconLabel`,
 *      `menuEnabled`, `menuButtonAccessibleName`) and calls `menu.close()`
 *      with zero arguments (compatible with both GNOME 46-50 bool signature
 *      and GNOME 51+ options-object signature).
 * ---------------------------------------------------------------------------
 *
 * License: GPL-3.0-or-later
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickSlider, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Fully asynchronous IPC client for `ddc_helper.py` over line-delimited JSON.
 *
 * Both reads (`read_line_async`) and writes (`write_bytes_async` via an
 * internal FIFO queue) are completely non-blocking so GNOME Shell's main loop
 * never stalls on I2C transactions.
 */
class DdcClient {
    constructor(helperPath, onMessage) {
        this._helperPath = helperPath;
        this._onMessage = onMessage;
        this._proc = null;
        this._stdin = null;
        this._stdout = null;
        this._cancellable = null;
        this._encoder = new TextEncoder();
        this._decoder = new TextDecoder();
        this._reqId = 0;
        this._writeQueue = [];
        this._writing = false;
        this._destroyed = false;
    }

    start() {
        if (this._proc || this._destroyed)
            return;

        this._cancellable = new Gio.Cancellable();
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
        });

        try {
            this._proc = launcher.spawnv(['python3', '-u', this._helperPath]);
        } catch (e) {
            console.error(`[solaris-brightness-slider] Failed to start ddc_helper.py: ${e}`);
            return;
        }

        // Reap the subprocess asynchronously whenever it exits
        this._proc.wait_async(null, (proc, res) => {
            try {
                proc.wait_finish(res);
            } catch (_e) {
                // Ignore wait cancellation / exit errors during teardown
            }
        });

        this._stdin = this._proc.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
        });

        this._readLoop();
    }

    _readLoop() {
        if (this._destroyed || !this._stdout)
            return;

        this._stdout.read_line_async(
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (stream, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [bytes] = stream.read_line_finish(res);
                    if (bytes === null)
                        return;
                    const line = this._decoder.decode(bytes).trim();
                    if (line) {
                        try {
                            const msg = JSON.parse(line);
                            this._onMessage(msg);
                        } catch (e) {
                            console.error(`[solaris-brightness-slider] Malformed helper JSON: ${e}`);
                        }
                    }
                    this._readLoop();
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`[solaris-brightness-slider] Helper read error: ${e}`);
                }
            }
        );
    }

    send(payload) {
        if (this._destroyed || !this._stdin)
            return null;

        const id = ++this._reqId;
        const msg = {...payload, id};
        const bytes = new GLib.Bytes(this._encoder.encode(`${JSON.stringify(msg)}\n`));
        this._writeQueue.push(bytes);
        this._flushWrites();
        return id;
    }

    _flushWrites() {
        if (this._destroyed || this._writing || !this._stdin || this._writeQueue.length === 0)
            return;

        this._writing = true;
        const bytes = this._writeQueue.shift();

        this._stdin.write_bytes_async(
            bytes,
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (stream, res) => {
                this._writing = false;
                if (this._destroyed)
                    return;
                try {
                    stream.write_bytes_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`[solaris-brightness-slider] Helper write error: ${e}`);
                    return;
                }
                this._flushWrites();
            }
        );
    }

    destroy() {
        this._destroyed = true;
        this._writeQueue = [];

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._stdin) {
            try {
                this._stdin.close(null);
            } catch (_e) {
                // Ignore broken pipe during teardown
            }
            this._stdin = null;
        }
        if (this._stdout) {
            try {
                this._stdout.close(null);
            } catch (_e) {
                // Ignore
            }
            this._stdout = null;
        }
        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch (_e) {
                // Ignore
            }
            this._proc = null;
        }
    }
}

/**
 * Wayland-native multiplicative software dimmer built as a non-reactive black
 * St.Widget overlay inside Main.uiGroup.
 *
 * Alpha-blending solid black at opacity `alpha` computes:
 *   C_out = (1 - alpha) * C_in
 * which preserves shadow detail, works across GNOME 46–51 without Clutter/Cogl
 * color API breakage or offscreen FBO overhead, and stacks cleanly on top of
 * GNOME Night Light (which uses CRTC gamma LUTs).
 *
 * When alpha is 0, the actor is hidden (`visible = false`) so fullscreen
 * direct scanout remains completely unaffected.
 */
class SoftwareDimmer {
    constructor() {
        this._overlay = new St.Widget({
            name: 'solaris-brightness-dim-overlay',
            reactive: false,
            can_focus: false,
            visible: false,
            opacity: 0,
            style: 'background-color: #000000;',
        });

        Main.uiGroup.add_child(this._overlay);
        this._syncGeometry();
        this._raise();

        this._monitorsChangedId = Main.layoutManager.connect(
            'monitors-changed',
            () => {
                this._syncGeometry();
                this._raise();
            }
        );

        this._stageAllocId = global.stage.connect(
            'notify::allocation',
            () => this._syncGeometry()
        );

        this._childAddedId = Main.uiGroup.connect(
            'child-added',
            (_container, actor) => {
                if (actor !== this._overlay)
                    this._raise();
            }
        );
    }

    _syncGeometry() {
        if (!this._overlay)
            return;

        let maxX = global.stage.width;
        let maxY = global.stage.height;
        for (const m of Main.layoutManager.monitors) {
            maxX = Math.max(maxX, m.x + m.width);
            maxY = Math.max(maxY, m.y + m.height);
        }
        this._overlay.set_position(0, 0);
        this._overlay.set_size(maxX, maxY);
    }

    _raise() {
        if (!this._overlay || this._overlay.get_parent() !== Main.uiGroup)
            return;

        // Keep right below ScreenshotUI so screenshot selection overlays stay crisp
        const screenshotUI = Main.screenshotUI;
        if (screenshotUI && screenshotUI.get_parent() === Main.uiGroup)
            Main.uiGroup.set_child_below_sibling(this._overlay, screenshotUI);
        else
            Main.uiGroup.set_child_above_sibling(this._overlay, null);
    }

    /**
     * @param {number} alpha - Opacity fraction in [0.0, 0.85]
     */
    setAlpha(alpha) {
        if (!this._overlay)
            return;

        const clamped = clamp(alpha, 0.0, 0.85);
        const byteOpacity = Math.round(clamped * 255);

        if (byteOpacity <= 0) {
            this._overlay.opacity = 0;
            this._overlay.visible = false;
        } else {
            this._syncGeometry();
            this._raise();
            this._overlay.opacity = byteOpacity;
            this._overlay.visible = true;
        }
    }

    destroy() {
        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }
        if (this._stageAllocId) {
            global.stage.disconnect(this._stageAllocId);
            this._stageAllocId = 0;
        }
        if (this._childAddedId) {
            Main.uiGroup.disconnect(this._childAddedId);
            this._childAddedId = 0;
        }
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
    }
}

/**
 * Quick Settings brightness slider item.
 *
 * Shows a single clean continuous slider when 1 monitor is connected. When 2+
 * DDC/CI monitors are detected, enables the built-in QuickSlider submenu for
 * per-display adjustment (mirroring native GNOME multi-display brightness).
 */
const SolarisQuickSlider = GObject.registerClass(
class SolarisQuickSlider extends QuickSlider {
    _init(onSliderChange, onIconClick) {
        super._init({
            iconName: 'display-brightness-symbolic',
            iconReactive: true,
            iconLabel: 'Solaris Brightness Settings',
            menuButtonAccessibleName: 'Open display brightness menu',
        });

        this.slider.accessible_name = 'Monitor Brightness';
        this.menu.setHeader('display-brightness-symbolic', 'Displays');
        this._displaySection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._displaySection);

        this._blockSignal = false;
        this._onSliderChange = onSliderChange;

        this.slider.connect('notify::value', () => {
            if (this._blockSignal)
                return;
            this._onSliderChange(this.slider.value);
        });

        this.connect('icon-clicked', () => onIconClick());
    }

    setSliderValue(val) {
        this._blockSignal = true;
        this.slider.value = clamp(val, 0.0, 1.0);
        this._blockSignal = false;
    }

    setSubzeroActive(active) {
        this.iconName = active
            ? 'weather-clear-night-symbolic'
            : 'display-brightness-symbolic';
    }

    setPerDisplaySliders(displays, onPerDisplayChange) {
        this._displaySection.removeAll();
        this.menuEnabled = displays.length > 1;

        if (displays.length <= 1)
            return;

        for (const d of displays) {
            const label = new PopupMenu.PopupMenuItem(d.name, {reactive: false});
            this._displaySection.addMenuItem(label);

            const ratio = d.max > 0 ? clamp(d.current / d.max, 0, 1) : 0;
            const slider = new Slider(ratio);
            slider.accessible_name = d.name;

            const sliderBin = new St.Bin({
                style_class: 'slider-bin',
                child: slider,
                reactive: true,
                can_focus: true,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const row = new PopupMenu.PopupBaseMenuItem({reactive: false});
            row.add_child(sliderBin);
            this._displaySection.addMenuItem(row);

            slider.connect('notify::value', () => {
                onPerDisplayChange(d.bus, slider.value);
            });
        }
    }
});

const SolarisIndicator = GObject.registerClass(
class SolarisIndicator extends SystemIndicator {
    _init(sliderItem) {
        super._init();
        this.quickSettingsItems.push(sliderItem);
    }
});

export default class SolarisBrightnessExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._displays = [];
        this._unreadableBuses = 0;
        this._hwRatio = 1.0;
        this._subzeroDepth = this._settings.get_boolean('subzero-enabled')
            ? clamp(this._settings.get_double('software-dim-level'), 0.0, 1.0)
            : 0.0;
        this._lastSentHwValues = new Map();
        this._discoverTimeoutId = 0;
        this._saveDimTimeoutId = 0;

        this._dimmer = new SoftwareDimmer();

        this._sliderItem = new SolarisQuickSlider(
            value => this._onSliderChanged(value),
            () => {
                // Zero-arg close() works across GNOME 46–51
                Main.panel.statusArea.quickSettings?.menu?.close();
                this.openPreferences();
            }
        );
        // Stay hidden until at least one DDC/CI monitor is discovered or sub-zero is enabled
        this._sliderItem.visible = this._settings.get_boolean('subzero-enabled');

        this._indicator = new SolarisIndicator(this._sliderItem);

        const quickSettings = Main.panel.statusArea.quickSettings;
        quickSettings.addExternalIndicator(this._indicator, 2);
        this._positionSliderInQuickSettings(quickSettings);

        this._menuOpenId = quickSettings.menu.connect(
            'open-state-changed',
            (_menu, isOpen) => {
                if (!isOpen)
                    return;
                this._positionSliderInQuickSettings(quickSettings);
                if (this._settings.get_boolean('sync-on-menu-open')) {
                    if (this._displays.length > 0)
                        this._ddc?.send({cmd: 'get'});
                    else
                        this._ddc?.send({cmd: 'discover'});
                }
            }
        );

        this._monitorsChangedId = Main.layoutManager.connect(
            'monitors-changed',
            () => this._scheduleDiscover(800)
        );

        this._settingsIds = [
            this._settings.connect('changed::subzero-enabled', () => this._onSubzeroSettingChanged()),
            this._settings.connect('changed::subzero-range-percent', () => this._syncUiFromState()),
            this._settings.connect('changed::max-software-dim', () => this._applySoftwareDimmer()),
            this._settings.connect('changed::rescan-nonce', () => this._ddc?.send({cmd: 'discover'})),
        ];

        const helperPath = this.dir.get_child('ddc_helper.py').get_path();
        this._ddc = new DdcClient(helperPath, msg => this._onDdcMessage(msg));
        this._ddc.start();
        this._ddc.send({cmd: 'discover'});

        this._applySoftwareDimmer();
        this._syncUiFromState();
    }

    disable() {
        if (this._discoverTimeoutId) {
            GLib.Source.remove(this._discoverTimeoutId);
            this._discoverTimeoutId = 0;
        }

        if (this._saveDimTimeoutId) {
            GLib.Source.remove(this._saveDimTimeoutId);
            this._saveDimTimeoutId = 0;
            this._settings?.set_double('software-dim-level', this._subzeroDepth);
        }

        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }

        const quickSettings = Main.panel.statusArea.quickSettings;
        if (this._menuOpenId && quickSettings?.menu) {
            quickSettings.menu.disconnect(this._menuOpenId);
            this._menuOpenId = 0;
        }

        if (this._settingsIds && this._settings) {
            for (const id of this._settingsIds)
                this._settings.disconnect(id);
            this._settingsIds = [];
        }

        if (this._ddc) {
            this._ddc.destroy();
            this._ddc = null;
        }

        if (this._dimmer) {
            this._dimmer.destroy();
            this._dimmer = null;
        }

        if (this._indicator) {
            this._indicator.quickSettingsItems.forEach(item => item.destroy());
            this._indicator.destroy();
            this._indicator = null;
            this._sliderItem = null;
        }

        this._displays = [];
        this._lastSentHwValues.clear();
        this._settings = null;
    }

    /**
     * Moves our QuickSlider directly after the native brightness/volume slider
     * row inside Quick Settings. Guarded defensively so future GNOME Shell
     * layout changes degrade gracefully without errors.
     */
    _positionSliderInQuickSettings(quickSettings) {
        const grid = quickSettings?.menu?._grid;
        if (!grid || !this._sliderItem || this._sliderItem.get_parent() !== grid)
            return;

        const nativeBrightness = quickSettings._brightness?.quickSettingsItems?.[0];
        const volumeInput = quickSettings._volumeInput?.quickSettingsItems?.[0];
        const volumeOutput = quickSettings._volumeOutput?.quickSettingsItems?.[0];

        const anchor = [nativeBrightness, volumeInput, volumeOutput].find(
            a => a && a.get_parent() === grid
        );
        if (anchor)
            grid.set_child_above_sibling(this._sliderItem, anchor);
    }

    _scheduleDiscover(delayMs) {
        if (this._discoverTimeoutId) {
            GLib.Source.remove(this._discoverTimeoutId);
            this._discoverTimeoutId = 0;
        }
        this._discoverTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._discoverTimeoutId = 0;
            this._ddc?.send({cmd: 'discover'});
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Returns the normalized slider split point (0.0 .. 1.0):
     *   - 0.0 when sub-zero filter is disabled (100% hardware range)
     *   - 0.10 .. 0.50 when enabled with DDC monitors (left = software, right = hardware)
     *   - 1.0 when enabled with zero DDC monitors (100% software dimmer fallback)
     */
    _getSplit() {
        if (!this._settings.get_boolean('subzero-enabled'))
            return 0.0;
        if (this._displays.length === 0)
            return 1.0;
        return clamp(this._settings.get_int('subzero-range-percent') / 100.0, 0.1, 0.5);
    }

    _publishDetectedState() {
        if (!this._settings)
            return;
        try {
            const payload = JSON.stringify({
                displays: this._displays,
                unreadableBuses: this._unreadableBuses,
            });
            if (this._settings.get_string('detected-displays-json') !== payload)
                this._settings.set_string('detected-displays-json', payload);
        } catch (_e) {
            // Non-fatal diagnostics update
        }
    }

    _onDdcMessage(msg) {
        if (!this._sliderItem || !this._settings)
            return;

        if (msg.event === 'displays') {
            this._displays = Array.isArray(msg.displays) ? msg.displays : [];
            this._unreadableBuses = Number.isInteger(msg.unreadableBuses) ? msg.unreadableBuses : 0;
            this._lastSentHwValues.clear();

            if (this._displays.length > 0) {
                const avgRatio = this._displays.reduce((acc, d) => {
                    return acc + (d.max > 0 ? clamp(d.current / d.max, 0, 1) : 0);
                }, 0) / this._displays.length;
                this._hwRatio = avgRatio;

                if (this._hwRatio > 0.005)
                    this._setSubzeroDepth(0.0, true);

                for (const d of this._displays)
                    this._lastSentHwValues.set(d.bus, d.current);
            }

            this._publishDetectedState();

            this._sliderItem.visible =
                this._displays.length > 0 || this._settings.get_boolean('subzero-enabled');

            this._sliderItem.setPerDisplaySliders(
                this._displays,
                (bus, ratio) => this._onPerDisplaySliderChanged(bus, ratio)
            );

            this._applySoftwareDimmer();
            this._syncUiFromState();
        } else if (msg.event === 'values') {
            const values = Array.isArray(msg.values) ? msg.values : [];
            if (values.length === 0)
                return;

            for (const v of values) {
                const d = this._displays.find(item => item.bus === v.bus);
                if (d) {
                    d.current = v.current;
                    d.max = v.max;
                    this._lastSentHwValues.set(d.bus, v.current);
                }
            }

            const avgRatio = this._displays.reduce((acc, d) => {
                return acc + (d.max > 0 ? clamp(d.current / d.max, 0, 1) : 0);
            }, 0) / this._displays.length;
            this._hwRatio = avgRatio;

            if (this._hwRatio > 0.005 && this._subzeroDepth > 0)
                this._setSubzeroDepth(0.0, true);

            this._publishDetectedState();
            this._applySoftwareDimmer();
            this._syncUiFromState();
        }
    }

    _onSliderChanged(sliderValue) {
        const subzeroEnabled = this._settings.get_boolean('subzero-enabled');
        const split = this._getSplit();

        let newHwRatio = 0.0;
        let newSubzeroDepth = 0.0;

        if (!subzeroEnabled) {
            newHwRatio = clamp(sliderValue, 0.0, 1.0);
            newSubzeroDepth = 0.0;
        } else if (split >= 1.0) {
            newHwRatio = 0.0;
            newSubzeroDepth = clamp(1.0 - sliderValue, 0.0, 1.0);
        } else if (sliderValue >= split) {
            newHwRatio = clamp((sliderValue - split) / (1.0 - split), 0.0, 1.0);
            newSubzeroDepth = 0.0;
        } else {
            newHwRatio = 0.0;
            newSubzeroDepth = clamp((split - sliderValue) / split, 0.0, 1.0);
        }

        this._hwRatio = newHwRatio;
        this._setSubzeroDepth(newSubzeroDepth, false);

        this._applySoftwareDimmer();
        this._sliderItem?.setSubzeroActive(subzeroEnabled && this._subzeroDepth > 0.001);
        this._sendHardwareBrightness(newHwRatio);
    }

    _onPerDisplaySliderChanged(bus, ratio) {
        const d = this._displays.find(item => item.bus === bus);
        if (!d)
            return;
        const val = Math.round(clamp(ratio, 0, 1) * d.max);
        d.current = val;
        this._lastSentHwValues.set(bus, val);
        this._ddc?.send({
            cmd: 'set',
            delayMs: this._settings.get_int('ddc-delay-ms'),
            targets: [{bus, value: val}],
        });
    }

    _sendHardwareBrightness(ratio) {
        if (this._displays.length === 0)
            return;

        const targets = [];
        for (const d of this._displays) {
            const val = Math.round(clamp(ratio, 0.0, 1.0) * d.max);
            if (this._lastSentHwValues.get(d.bus) !== val) {
                d.current = val;
                this._lastSentHwValues.set(d.bus, val);
                targets.push({bus: d.bus, value: val});
            }
        }

        if (targets.length > 0) {
            this._ddc?.send({
                cmd: 'set',
                delayMs: this._settings.get_int('ddc-delay-ms'),
                targets,
            });
        }
    }

    /**
     * Persists software dim depth with a 300ms debounce so dragging the slider
     * stays fluid without flooding dconf writes.
     */
    _setSubzeroDepth(depth, immediate = false) {
        const clamped = clamp(depth, 0.0, 1.0);
        this._subzeroDepth = clamped;

        if (this._saveDimTimeoutId) {
            GLib.Source.remove(this._saveDimTimeoutId);
            this._saveDimTimeoutId = 0;
        }

        if (immediate) {
            const stored = this._settings.get_double('software-dim-level');
            if (Math.abs(stored - clamped) > 0.005)
                this._settings.set_double('software-dim-level', clamped);
            return;
        }

        this._saveDimTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._saveDimTimeoutId = 0;
            if (this._settings) {
                const stored = this._settings.get_double('software-dim-level');
                if (Math.abs(stored - this._subzeroDepth) > 0.005)
                    this._settings.set_double('software-dim-level', this._subzeroDepth);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _onSubzeroSettingChanged() {
        const enabled = this._settings.get_boolean('subzero-enabled');
        if (!enabled)
            this._setSubzeroDepth(0.0, true);

        if (this._sliderItem)
            this._sliderItem.visible = this._displays.length > 0 || enabled;

        this._applySoftwareDimmer();
        this._syncUiFromState();
    }

    _applySoftwareDimmer() {
        if (!this._dimmer || !this._settings)
            return;

        const enabled = this._settings.get_boolean('subzero-enabled');
        if (!enabled || this._subzeroDepth <= 0.001) {
            this._dimmer.setAlpha(0.0);
            return;
        }

        const maxDim = clamp(this._settings.get_int('max-software-dim') / 100.0, 0.3, 0.85);
        this._dimmer.setAlpha(this._subzeroDepth * maxDim);
    }

    _syncUiFromState() {
        if (!this._sliderItem || !this._settings)
            return;

        const subzeroEnabled = this._settings.get_boolean('subzero-enabled');
        const split = this._getSplit();

        let sliderVal;
        if (!subzeroEnabled) {
            sliderVal = this._hwRatio;
        } else if (split >= 1.0) {
            sliderVal = 1.0 - this._subzeroDepth;
        } else if (this._subzeroDepth > 0.001) {
            sliderVal = split * (1.0 - this._subzeroDepth);
        } else {
            sliderVal = split + this._hwRatio * (1.0 - split);
        }

        this._sliderItem.setSliderValue(sliderVal);
        this._sliderItem.setSubzeroActive(subzeroEnabled && this._subzeroDepth > 0.001);
    }
}
