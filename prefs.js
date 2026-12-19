/**
 * Solaris Brightness Slider — Extension Preferences (GNOME 46 – 51)
 *
 * Pure GTK4 / Libadwaita preferences UI. Never spawns subprocesses or touches
 * /dev/i2c-* directly; reads live monitor status via GSettings
 * (`detected-displays-json`) and triggers re-scans via `rescan-nonce`.
 *
 * License: GPL-3.0-or-later
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class SolarisBrightnessPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'Brightness',
            icon_name: 'display-brightness-symbolic',
        });
        window.add(page);

        // --- Sub-Zero Software Filter group ---
        const filterGroup = new Adw.PreferencesGroup({
            title: 'Sub-Zero Software Filter',
            description:
                'Extend the lower end of the continuous brightness slider past hardware 0% using a Wayland compositor overlay that preserves Night Light.',
        });
        page.add(filterGroup);

        const subzeroRow = new Adw.SwitchRow({
            title: 'Enable Sub-Zero Software Filter',
            subtitle: 'Off by default. Dragging past hardware 0% smoothly fades in a dark overlay.',
        });
        settings.bind('subzero-enabled', subzeroRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        filterGroup.add(subzeroRow);

        const rangeRow = new Adw.SpinRow({
            title: 'Sub-Zero Slider Portion (%)',
            subtitle: 'Percentage of the left side of the continuous slider reserved for software dimming.',
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 50,
                step_increment: 5,
                page_increment: 10,
                value: settings.get_int('subzero-range-percent'),
            }),
        });
        settings.bind('subzero-range-percent', rangeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('subzero-enabled', rangeRow, 'sensitive', Gio.SettingsBindFlags.GET);
        filterGroup.add(rangeRow);

        const maxDimRow = new Adw.SpinRow({
            title: 'Maximum Filter Darkness (%)',
            subtitle: 'Caps maximum darkness at the far left so your display always stays legible.',
            adjustment: new Gtk.Adjustment({
                lower: 30,
                upper: 85,
                step_increment: 5,
                page_increment: 10,
                value: settings.get_int('max-software-dim'),
            }),
        });
        settings.bind('max-software-dim', maxDimRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('subzero-enabled', maxDimRow, 'sensitive', Gio.SettingsBindFlags.GET);
        filterGroup.add(maxDimRow);

        // --- Detected Displays group ---
        const rescanButton = new Gtk.Button({
            label: 'Re-scan',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        rescanButton.connect('clicked', () => {
            const next = (settings.get_int('rescan-nonce') + 1) % 1000000;
            settings.set_int('rescan-nonce', next);
        });

        const displaysGroup = new Adw.PreferencesGroup({
            title: 'Detected DDC/CI Displays',
            description: 'External monitors currently reachable over /dev/i2c-*.',
            header_suffix: rescanButton,
        });
        page.add(displaysGroup);

        let displayRows = [];
        const rebuildDisplayRows = () => {
            for (const row of displayRows)
                displaysGroup.remove(row);
            displayRows = [];

            let state = {displays: [], unreadableBuses: 0};
            try {
                const parsed = JSON.parse(settings.get_string('detected-displays-json'));
                if (parsed && Array.isArray(parsed.displays))
                    state = parsed;
            } catch (_e) {
                // Keep default empty state
            }

            if (state.displays.length > 0) {
                for (const d of state.displays) {
                    const pct = d.max > 0 ? Math.round((d.current / d.max) * 100) : 0;
                    const row = new Adw.ActionRow({
                        title: d.name || 'External Display',
                        subtitle: `${d.bus}  •  Hardware brightness: ${pct}%`,
                    });
                    row.add_prefix(new Gtk.Image({icon_name: 'video-display-symbolic'}));
                    displaysGroup.add(row);
                    displayRows.push(row);
                }
            } else if (state.unreadableBuses > 0) {
                const row = new Adw.ActionRow({
                    title: 'No accessible DDC/CI displays (I2C permissions needed)',
                    subtitle:
                        'Add your user to the i2c group (sudo usermod -aG i2c $USER) or install ddcutil udev rules, then log out and back in.',
                });
                row.add_prefix(new Gtk.Image({icon_name: 'dialog-warning-symbolic'}));
                displaysGroup.add(row);
                displayRows.push(row);
            } else {
                const row = new Adw.ActionRow({
                    title: 'No DDC/CI displays detected',
                    subtitle:
                        'Ensure DDC/CI is enabled in your monitor OSD menu and the i2c-dev kernel module is loaded.',
                });
                row.add_prefix(new Gtk.Image({icon_name: 'dialog-information-symbolic'}));
                displaysGroup.add(row);
                displayRows.push(row);
            }
        };

        rebuildDisplayRows();
        const displaysChangedId = settings.connect(
            'changed::detected-displays-json',
            () => rebuildDisplayRows()
        );
        window.connect('close-request', () => {
            settings.disconnect(displaysChangedId);
            return false;
        });

        // --- Hardware DDC/CI group ---
        const hwGroup = new Adw.PreferencesGroup({
            title: 'Hardware DDC/CI Behavior',
        });
        page.add(hwGroup);

        const syncRow = new Adw.SwitchRow({
            title: 'Sync Brightness on Menu Open',
            subtitle: 'Re-reads monitor brightness when Quick Settings opens so changes from monitor buttons stay synced.',
        });
        settings.bind('sync-on-menu-open', syncRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        hwGroup.add(syncRow);

        const delayRow = new Adw.SpinRow({
            title: 'DDC/CI Write Interval (ms)',
            subtitle: 'Minimum delay between hardware brightness updates. Increase if your display drops commands.',
            adjustment: new Gtk.Adjustment({
                lower: 20,
                upper: 150,
                step_increment: 5,
                page_increment: 10,
                value: settings.get_int('ddc-delay-ms'),
            }),
        });
        settings.bind('ddc-delay-ms', delayRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        hwGroup.add(delayRow);
    }
}
