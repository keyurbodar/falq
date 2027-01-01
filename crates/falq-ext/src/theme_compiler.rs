//! VS Code workbench JSON5 and TextMate `.tmTheme` plist compiler mapping external
//! theme files into `falq-ext`'s [`GeneratedTheme`] model with WCAG 2.1 contrast reports.

use std::collections::BTreeMap;

use serde::Deserialize;

use crate::error::ExtError;
use crate::theme::{
    GeneratedTheme, MUTED_TEXT_CONTRAST, Oklch, PRIMARY_TEXT_CONTRAST, ThemePalette,
    WcagContrastReport, contrast_ratio, ensure_contrast, oklch_to_srgb, relative_luminance,
    rgb_to_hex,
};

#[derive(Debug, Deserialize)]
struct VsCodeThemeFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(rename = "type", default)]
    theme_type: Option<String>,
    #[serde(default)]
    colors: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct TmThemeFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    settings: Vec<TmThemeEntry>,
}

#[derive(Debug, Deserialize)]
struct TmThemeEntry {
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    settings: BTreeMap<String, String>,
}

/// Parses `#RGB`, `#RGBA`, `#RRGGBB`, or `#RRGGBBAA` into `(r, g, b)`.
fn parse_hex_rgb(raw: &str) -> Option<(u8, u8, u8)> {
    let hex = raw.trim().strip_prefix('#')?;
    match hex.len() {
        3 | 4 => {
            let r = u8::from_str_radix(&hex[0..1], 16).ok()?;
            let g = u8::from_str_radix(&hex[1..2], 16).ok()?;
            let b = u8::from_str_radix(&hex[2..3], 16).ok()?;
            Some((r * 17, g * 17, b * 17))
        }
        6 | 8 => {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            Some((r, g, b))
        }
        _ => None,
    }
}

fn color_from(map: &BTreeMap<String, String>, keys: &[&str], fallback: (u8, u8, u8)) -> (u8, u8, u8) {
    keys.iter()
        .find_map(|k| map.get(*k).and_then(|v| parse_hex_rgb(v)))
        .unwrap_or(fallback)
}

fn shift_rgb(rgb: (u8, u8, u8), delta: i16) -> (u8, u8, u8) {
    let clamp = |c: u8| (i16::from(c) + delta).clamp(0, 255) as u8;
    (clamp(rgb.0), clamp(rgb.1), clamp(rgb.2))
}

fn build_ansi_from_vscode(colors: &BTreeMap<String, String>, dark: bool) -> [String; 16] {
    let fallback_dark: [(u8, u8, u8); 16] = [
        (30, 30, 38),
        (224, 108, 117),
        (152, 195, 121),
        (229, 192, 123),
        (97, 175, 239),
        (198, 120, 221),
        (86, 182, 194),
        (171, 178, 191),
        (92, 99, 112),
        (240, 120, 130),
        (170, 212, 140),
        (242, 208, 142),
        (120, 192, 250),
        (215, 145, 235),
        (110, 200, 212),
        (235, 240, 245),
    ];
    let keys = [
        "terminal.ansiBlack",
        "terminal.ansiRed",
        "terminal.ansiGreen",
        "terminal.ansiYellow",
        "terminal.ansiBlue",
        "terminal.ansiMagenta",
        "terminal.ansiCyan",
        "terminal.ansiWhite",
        "terminal.ansiBrightBlack",
        "terminal.ansiBrightRed",
        "terminal.ansiBrightGreen",
        "terminal.ansiBrightYellow",
        "terminal.ansiBrightBlue",
        "terminal.ansiBrightMagenta",
        "terminal.ansiBrightCyan",
        "terminal.ansiBrightWhite",
    ];
    std::array::from_fn(|i| {
        let fb = if dark {
            fallback_dark[i]
        } else {
            shift_rgb(fallback_dark[i], -24)
        };
        rgb_to_hex(color_from(colors, &[keys[i]], fb))
    })
}

fn invert_palette(src: &ThemePalette, target_dark: bool) -> (ThemePalette, f64, f64) {
    let seed = if target_dark {
        Oklch {
            l: 0.16,
            c: 0.02,
            h: 250.0,
        }
    } else {
        Oklch {
            l: 0.97,
            c: 0.01,
            h: 250.0,
        }
    };
    let bg = oklch_to_srgb(seed);
    let surface = oklch_to_srgb(Oklch {
        l: if target_dark { 0.20 } else { 0.99 },
        ..seed
    });
    let surface_muted = oklch_to_srgb(Oklch {
        l: if target_dark { 0.24 } else { 0.93 },
        ..seed
    });
    let border = oklch_to_srgb(Oklch {
        l: if target_dark { 0.34 } else { 0.82 },
        ..seed
    });
    let text = ensure_contrast(
        Oklch {
            l: if target_dark { 0.92 } else { 0.20 },
            c: 0.01,
            h: seed.h,
        },
        bg,
        PRIMARY_TEXT_CONTRAST,
    );
    let text_muted = ensure_contrast(
        Oklch {
            l: if target_dark { 0.72 } else { 0.42 },
            c: 0.015,
            h: seed.h,
        },
        bg,
        MUTED_TEXT_CONTRAST,
    );
    let accent = parse_hex_rgb(&src.accent).unwrap_or((97, 175, 239));
    let accent_text = ensure_contrast(
        Oklch {
            l: if target_dark { 0.12 } else { 0.98 },
            c: 0.01,
            h: seed.h,
        },
        accent,
        MUTED_TEXT_CONTRAST,
    );
    let palette = ThemePalette {
        bg: rgb_to_hex(bg),
        surface: rgb_to_hex(surface),
        surface_muted: rgb_to_hex(surface_muted),
        border: rgb_to_hex(border),
        text: rgb_to_hex(text),
        text_muted: rgb_to_hex(text_muted),
        accent: rgb_to_hex(accent),
        accent_text: rgb_to_hex(accent_text),
        danger: src.danger.clone(),
        success: src.success.clone(),
        warning: src.warning.clone(),
    };
    (
        palette,
        contrast_ratio(text, bg),
        contrast_ratio(text_muted, bg),
    )
}

fn assemble_generated_theme(
    name: String,
    primary_palette: ThemePalette,
    primary_is_dark: bool,
    primary_ratio: f64,
    muted_ratio: f64,
    ansi: [String; 16],
) -> GeneratedTheme {
    let (other_palette, other_primary_ratio, other_muted_ratio) =
        invert_palette(&primary_palette, !primary_is_dark);

    let (web_dark, web_dark_primary, web_dark_muted, web_light, web_light_primary, web_light_muted) =
        if primary_is_dark {
            (
                primary_palette.clone(),
                primary_ratio,
                muted_ratio,
                other_palette.clone(),
                other_primary_ratio,
                other_muted_ratio,
            )
        } else {
            (
                other_palette.clone(),
                other_primary_ratio,
                other_muted_ratio,
                primary_palette.clone(),
                primary_ratio,
                muted_ratio,
            )
        };

    let all_primary_aaa =
        web_dark_primary >= PRIMARY_TEXT_CONTRAST && web_light_primary >= PRIMARY_TEXT_CONTRAST;
    let all_muted_aa =
        web_dark_muted >= MUTED_TEXT_CONTRAST && web_light_muted >= MUTED_TEXT_CONTRAST;

    GeneratedTheme {
        name,
        mobile_dark: web_dark.clone(),
        mobile_light: web_light.clone(),
        web_dark,
        web_light,
        ansi,
        contrast_report: WcagContrastReport {
            web_dark_primary,
            web_dark_muted,
            web_light_primary,
            web_light_muted,
            mobile_dark_primary: web_dark_primary,
            mobile_light_primary: web_light_primary,
            all_primary_aaa,
            all_muted_aa,
        },
    }
}

/// Compiles a VS Code workbench color theme (JSON5, allowing comments and trailing commas)
/// into a [`GeneratedTheme`].
pub fn compile_vscode_theme_json5(name: &str, raw_json5: &str) -> Result<GeneratedTheme, ExtError> {
    let parsed: VsCodeThemeFile = json5::from_str(raw_json5)
        .map_err(|e| ExtError::InvalidManifest(format!("invalid VS Code JSON5 theme: {e}")))?;
    if parsed.colors.is_empty() {
        return Err(ExtError::InvalidManifest(
            "VS Code theme contains no 'colors' entries".into(),
        ));
    }

    let bg_default = if parsed
        .theme_type
        .as_deref()
        .is_some_and(|t| t.eq_ignore_ascii_case("light"))
    {
        (250, 250, 252)
    } else {
        (24, 24, 32)
    };
    let bg = color_from(
        &parsed.colors,
        &["editor.background", "workbench.background"],
        bg_default,
    );
    let is_dark = match parsed.theme_type.as_deref() {
        Some(t) if t.eq_ignore_ascii_case("light") => false,
        Some(t) if t.eq_ignore_ascii_case("dark") || t.eq_ignore_ascii_case("hcDark") => true,
        _ => relative_luminance(bg) < 0.4,
    };

    let surface = color_from(
        &parsed.colors,
        &["sideBar.background", "panel.background"],
        shift_rgb(bg, if is_dark { 10 } else { -8 }),
    );
    let surface_muted = color_from(
        &parsed.colors,
        &["editorWidget.background", "dropdown.background"],
        shift_rgb(bg, if is_dark { 18 } else { -16 }),
    );
    let border = color_from(
        &parsed.colors,
        &["panel.border", "sideBar.border", "editorGroup.border"],
        shift_rgb(bg, if is_dark { 36 } else { -36 }),
    );
    let text = color_from(
        &parsed.colors,
        &["editor.foreground", "foreground"],
        if is_dark { (230, 232, 238) } else { (30, 32, 40) },
    );
    let text_muted = color_from(
        &parsed.colors,
        &["descriptionForeground", "editorLineNumber.foreground"],
        if is_dark { (160, 166, 180) } else { (95, 102, 118) },
    );
    let accent = color_from(
        &parsed.colors,
        &["button.background", "focusBorder", "textLink.foreground"],
        (97, 175, 239),
    );
    let accent_text = color_from(
        &parsed.colors,
        &["button.foreground"],
        if relative_luminance(accent) > 0.4 {
            (18, 20, 26)
        } else {
            (250, 250, 252)
        },
    );
    let danger = color_from(
        &parsed.colors,
        &["errorForeground", "terminal.ansiRed"],
        (224, 108, 117),
    );
    let success = color_from(
        &parsed.colors,
        &["testing.iconPassed", "terminal.ansiGreen"],
        (152, 195, 121),
    );
    let warning = color_from(
        &parsed.colors,
        &["editorWarning.foreground", "terminal.ansiYellow"],
        (229, 192, 123),
    );

    let palette = ThemePalette {
        bg: rgb_to_hex(bg),
        surface: rgb_to_hex(surface),
        surface_muted: rgb_to_hex(surface_muted),
        border: rgb_to_hex(border),
        text: rgb_to_hex(text),
        text_muted: rgb_to_hex(text_muted),
        accent: rgb_to_hex(accent),
        accent_text: rgb_to_hex(accent_text),
        danger: rgb_to_hex(danger),
        success: rgb_to_hex(success),
        warning: rgb_to_hex(warning),
    };
    let theme_name = parsed
        .name
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| name.to_owned());
    let ansi = build_ansi_from_vscode(&parsed.colors, is_dark);

    Ok(assemble_generated_theme(
        theme_name,
        palette,
        is_dark,
        contrast_ratio(text, bg),
        contrast_ratio(text_muted, bg),
        ansi,
    ))
}

/// Compiles a TextMate `.tmTheme` XML plist into a [`GeneratedTheme`].
pub fn compile_tmtheme_plist(name: &str, raw_xml: &[u8]) -> Result<GeneratedTheme, ExtError> {
    let parsed: TmThemeFile = plist::from_bytes(raw_xml)
        .map_err(|e| ExtError::InvalidManifest(format!("invalid .tmTheme plist: {e}")))?;

    let global = parsed
        .settings
        .iter()
        .find(|entry| entry.scope.is_none() && !entry.settings.is_empty())
        .ok_or_else(|| {
            ExtError::InvalidManifest(".tmTheme missing global settings dictionary".into())
        })?;

    let bg = color_from(&global.settings, &["background"], (24, 24, 32));
    let is_dark = relative_luminance(bg) < 0.4;
    let text = color_from(
        &global.settings,
        &["foreground"],
        if is_dark { (230, 232, 238) } else { (30, 32, 40) },
    );
    let accent = color_from(
        &global.settings,
        &["caret", "selectionBorder", "selection"],
        (97, 175, 239),
    );
    let surface = color_from(
        &global.settings,
        &["lineHighlight", "gutter"],
        shift_rgb(bg, if is_dark { 10 } else { -8 }),
    );
    let surface_muted = color_from(
        &global.settings,
        &["selection"],
        shift_rgb(bg, if is_dark { 18 } else { -16 }),
    );
    let text_muted = color_from(
        &global.settings,
        &["invisibles"],
        if is_dark { (150, 156, 170) } else { (100, 106, 120) },
    );
    let border = shift_rgb(bg, if is_dark { 36 } else { -36 });
    let accent_text = if relative_luminance(accent) > 0.4 {
        (18, 20, 26)
    } else {
        (250, 250, 252)
    };

    let palette = ThemePalette {
        bg: rgb_to_hex(bg),
        surface: rgb_to_hex(surface),
        surface_muted: rgb_to_hex(surface_muted),
        border: rgb_to_hex(border),
        text: rgb_to_hex(text),
        text_muted: rgb_to_hex(text_muted),
        accent: rgb_to_hex(accent),
        accent_text: rgb_to_hex(accent_text),
        danger: "#E06C75".to_owned(),
        success: "#98C379".to_owned(),
        warning: "#E5C07B".to_owned(),
    };
    let theme_name = parsed
        .name
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| name.to_owned());
    let ansi = build_ansi_from_vscode(&BTreeMap::new(), is_dark);

    Ok(assemble_generated_theme(
        theme_name,
        palette,
        is_dark,
        contrast_ratio(text, bg),
        contrast_ratio(text_muted, bg),
        ansi,
    ))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn compiles_vscode_json5_with_comments_and_trailing_commas() {
        let json5 = r##"{
            // One-dark inspired test theme
            name: "Falq One Dark",
            type: "dark",
            colors: {
                "editor.background": "#1E222A",
                "editor.foreground": "#E6EBF2",
                "sideBar.background": "#181B22",
                "focusBorder": "#61AFEF",
                "terminal.ansiGreen": "#98C379",
            },
        }"##;
        let theme = compile_vscode_theme_json5("fallback", json5).unwrap();
        assert_eq!(theme.name, "Falq One Dark");
        assert_eq!(theme.web_dark.bg, "#1E222A");
        assert_eq!(theme.web_dark.text, "#E6EBF2");
        assert_eq!(theme.web_dark.accent, "#61AFEF");
        assert_eq!(theme.ansi[2], "#98C379");
        assert!(theme.contrast_report.web_dark_primary >= 7.0);
    }

    #[test]
    fn compiles_tmtheme_plist_xml() {
        let xml = r##"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>name</key>
    <string>Monokai Classic</string>
    <key>settings</key>
    <array>
        <dict>
            <key>settings</key>
            <dict>
                <key>background</key>
                <string>#272822</string>
                <key>foreground</key>
                <string>#F8F8F2</string>
                <key>caret</key>
                <string>#F92672</string>
                <key>selection</key>
                <string>#49483E</string>
                <key>invisibles</key>
                <string>#8F908A</string>
            </dict>
        </dict>
    </array>
</dict>
</plist>"##;
        let theme = compile_tmtheme_plist("fallback", xml.as_bytes()).unwrap();
        assert_eq!(theme.name, "Monokai Classic");
        assert_eq!(theme.web_dark.bg, "#272822");
        assert_eq!(theme.web_dark.text, "#F8F8F2");
        assert_eq!(theme.web_dark.accent, "#F92672");
        assert!(theme.contrast_report.web_dark_primary >= 7.0);
    }
}
