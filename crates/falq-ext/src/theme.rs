//! Pure-Rust `f64` OKLCH / sRGB / WCAG 2.1 contrast solver and theme generator.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

/// Primary text target contrast ratio (WCAG AAA).
pub const PRIMARY_TEXT_CONTRAST: f64 = 7.0;
/// Muted/secondary text target contrast ratio (WCAG AA).
pub const MUTED_TEXT_CONTRAST: f64 = 4.5;

/// Perceptually uniform OKLCH color (`l` in `0.0..=1.0`, `c` in `0.0..=0.4`, `h` degrees).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
pub struct Oklch {
    pub l: f64,
    pub c: f64,
    pub h: f64,
}

/// Generated hex palette for a single theme surface mode.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThemePalette {
    pub bg: String,
    pub surface: String,
    pub surface_muted: String,
    pub border: String,
    pub text: String,
    pub text_muted: String,
    pub accent: String,
    pub accent_text: String,
    pub danger: String,
    pub success: String,
    pub warning: String,
}

/// Measured WCAG 2.1 contrast ratios for a generated theme.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WcagContrastReport {
    pub web_dark_primary: f64,
    pub web_dark_muted: f64,
    pub web_light_primary: f64,
    pub web_light_muted: f64,
    pub mobile_dark_primary: f64,
    pub mobile_light_primary: f64,
    pub all_primary_aaa: bool,
    pub all_muted_aa: bool,
}

/// Full generated theme spanning web, mobile, ANSI 16 colors, and WCAG report.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedTheme {
    pub name: String,
    pub web_dark: ThemePalette,
    pub web_light: ThemePalette,
    pub mobile_dark: ThemePalette,
    pub mobile_light: ThemePalette,
    pub ansi: [String; 16],
    pub contrast_report: WcagContrastReport,
}

fn srgb_to_linear(channel: u8) -> f64 {
    let c = f64::from(channel) / 255.0;
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb_byte(value: f64) -> u8 {
    let clamped = value.clamp(0.0, 1.0);
    let encoded = if clamped <= 0.003_130_8 {
        clamped * 12.92
    } else {
        1.055 * clamped.powf(1.0 / 2.4) - 0.055
    };
    (encoded * 255.0).round().clamp(0.0, 255.0) as u8
}

/// Converts an `Oklch` color to an sRGB `(r, g, b)` tuple with gamut clamping.
#[must_use]
pub fn oklch_to_srgb(color: Oklch) -> (u8, u8, u8) {
    let h_rad = color.h.to_radians();
    let a = color.c * h_rad.cos();
    let b = color.c * h_rad.sin();

    let l_ = color.l + 0.396_337_777_4 * a + 0.215_803_757_3 * b;
    let m_ = color.l - 0.105_561_345_8 * a - 0.063_854_172_8 * b;
    let s_ = color.l - 0.089_484_177_5 * a - 1.291_485_548_0 * b;

    let l3 = l_ * l_ * l_;
    let m3 = m_ * m_ * m_;
    let s3 = s_ * s_ * s_;

    let r = 4.076_741_662_1 * l3 - 3.307_711_591_3 * m3 + 0.230_969_929_2 * s3;
    let g = -1.268_438_004_6 * l3 + 2.609_757_401_1 * m3 - 0.341_319_396_5 * s3;
    let bl = -0.004_196_086_3 * l3 - 0.703_418_614_7 * m3 + 1.707_614_701_0 * s3;

    (
        linear_to_srgb_byte(r),
        linear_to_srgb_byte(g),
        linear_to_srgb_byte(bl),
    )
}

/// Computes WCAG 2.1 relative luminance for an sRGB triple.
#[must_use]
pub fn relative_luminance(rgb: (u8, u8, u8)) -> f64 {
    0.2126 * srgb_to_linear(rgb.0)
        + 0.7152 * srgb_to_linear(rgb.1)
        + 0.0722 * srgb_to_linear(rgb.2)
}

/// Computes WCAG 2.1 contrast ratio between two sRGB triples (`1.0..=21.0`).
#[must_use]
pub fn contrast_ratio(fg: (u8, u8, u8), bg: (u8, u8, u8)) -> f64 {
    let l1 = relative_luminance(fg);
    let l2 = relative_luminance(bg);
    let (lighter, darker) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
    (lighter + 0.05) / (darker + 0.05)
}

/// 14-iteration binary search adjusting `fg.l` toward white or black until
/// `contrast_ratio(result, bg) >= min_ratio` (or as close as gamut allows).
#[must_use]
pub fn ensure_contrast(fg: Oklch, bg: (u8, u8, u8), min_ratio: f64) -> (u8, u8, u8) {
    let initial = oklch_to_srgb(fg);
    if contrast_ratio(initial, bg) >= min_ratio {
        return initial;
    }

    let toward_light = contrast_ratio((255, 255, 255), bg) >= contrast_ratio((0, 0, 0), bg);
    let (mut lo, mut hi) = if toward_light {
        (fg.l.clamp(0.0, 1.0), 1.0)
    } else {
        (0.0, fg.l.clamp(0.0, 1.0))
    };

    for _ in 0..14 {
        let mid = 0.5 * (lo + hi);
        let candidate = oklch_to_srgb(Oklch {
            l: mid,
            c: fg.c * if toward_light { 1.0 - (mid - fg.l).max(0.0) * 0.5 } else { 1.0 },
            h: fg.h,
        });
        if contrast_ratio(candidate, bg) >= min_ratio {
            if toward_light {
                hi = mid;
            } else {
                lo = mid;
            }
        } else if toward_light {
            lo = mid;
        } else {
            hi = mid;
        }
    }

    let solved_l = if toward_light { hi } else { lo };
    let solved = oklch_to_srgb(Oklch {
        l: solved_l,
        c: fg.c,
        h: fg.h,
    });
    if contrast_ratio(solved, bg) >= min_ratio {
        solved
    } else if toward_light {
        (255, 255, 255)
    } else {
        (0, 0, 0)
    }
}

/// Formats an sRGB tuple as an uppercase `#RRGGBB` string.
#[must_use]
pub fn rgb_to_hex(rgb: (u8, u8, u8)) -> String {
    format!("#{:02X}{:02X}{:02X}", rgb.0, rgb.1, rgb.2)
}

fn build_palette(seed: Oklch, dark: bool) -> (ThemePalette, f64, f64) {
    let h = seed.h.rem_euclid(360.0);
    let subtle_c = seed.c.clamp(0.0, 0.04);
    let accent_c = seed.c.clamp(0.08, 0.22);

    let (bg_rgb, surface_rgb, surface_muted_rgb, border_rgb, accent_rgb, text_seed, muted_seed) =
        if dark {
            (
                oklch_to_srgb(Oklch { l: 0.16, c: subtle_c, h }),
                oklch_to_srgb(Oklch { l: 0.20, c: subtle_c, h }),
                oklch_to_srgb(Oklch { l: 0.24, c: subtle_c, h }),
                oklch_to_srgb(Oklch { l: 0.34, c: subtle_c, h }),
                oklch_to_srgb(Oklch { l: 0.68, c: accent_c, h }),
                Oklch { l: 0.92, c: subtle_c * 0.4, h },
                Oklch { l: 0.72, c: subtle_c * 0.6, h },
            )
        } else {
            (
                oklch_to_srgb(Oklch { l: 0.97, c: subtle_c * 0.35, h }),
                oklch_to_srgb(Oklch { l: 0.99, c: subtle_c * 0.2, h }),
                oklch_to_srgb(Oklch { l: 0.93, c: subtle_c * 0.5, h }),
                oklch_to_srgb(Oklch { l: 0.82, c: subtle_c * 0.6, h }),
                oklch_to_srgb(Oklch { l: 0.52, c: accent_c, h }),
                Oklch { l: 0.20, c: subtle_c * 0.4, h },
                Oklch { l: 0.42, c: subtle_c * 0.6, h },
            )
        };

    let text_rgb = ensure_contrast(text_seed, bg_rgb, PRIMARY_TEXT_CONTRAST);
    let muted_rgb = ensure_contrast(muted_seed, bg_rgb, MUTED_TEXT_CONTRAST);
    let accent_text_rgb = ensure_contrast(
        Oklch {
            l: if dark { 0.12 } else { 0.98 },
            c: 0.01,
            h,
        },
        accent_rgb,
        MUTED_TEXT_CONTRAST,
    );

    let danger_rgb = ensure_contrast(Oklch { l: 0.62, c: 0.20, h: 25.0 }, bg_rgb, MUTED_TEXT_CONTRAST);
    let success_rgb = ensure_contrast(Oklch { l: 0.65, c: 0.16, h: 145.0 }, bg_rgb, MUTED_TEXT_CONTRAST);
    let warning_rgb = ensure_contrast(Oklch { l: 0.72, c: 0.16, h: 75.0 }, bg_rgb, MUTED_TEXT_CONTRAST);

    let primary_ratio = contrast_ratio(text_rgb, bg_rgb);
    let muted_ratio = contrast_ratio(muted_rgb, bg_rgb);

    (
        ThemePalette {
            bg: rgb_to_hex(bg_rgb),
            surface: rgb_to_hex(surface_rgb),
            surface_muted: rgb_to_hex(surface_muted_rgb),
            border: rgb_to_hex(border_rgb),
            text: rgb_to_hex(text_rgb),
            text_muted: rgb_to_hex(muted_rgb),
            accent: rgb_to_hex(accent_rgb),
            accent_text: rgb_to_hex(accent_text_rgb),
            danger: rgb_to_hex(danger_rgb),
            success: rgb_to_hex(success_rgb),
            warning: rgb_to_hex(warning_rgb),
        },
        primary_ratio,
        muted_ratio,
    )
}

fn build_ansi(seed: Oklch) -> [String; 16] {
    let h = seed.h.rem_euclid(360.0);
    let hues = [
        h, 25.0, 145.0, 75.0, 250.0, 315.0, 195.0, h,
        h, 25.0, 145.0, 75.0, 250.0, 315.0, 195.0, h,
    ];
    let lightness = [
        0.18, 0.58, 0.62, 0.68, 0.60, 0.62, 0.66, 0.80,
        0.42, 0.70, 0.74, 0.80, 0.72, 0.74, 0.78, 0.96,
    ];
    let chromas = [
        0.02, 0.18, 0.15, 0.14, 0.17, 0.17, 0.13, 0.02,
        0.03, 0.18, 0.15, 0.14, 0.17, 0.17, 0.13, 0.01,
    ];
    std::array::from_fn(|i| {
        rgb_to_hex(oklch_to_srgb(Oklch {
            l: lightness[i],
            c: chromas[i],
            h: hues[i],
        }))
    })
}

/// Generates web/mobile dark & light palettes, 16 ANSI colors, and a WCAG report
/// from an arbitrary OKLCH seed color.
#[must_use]
pub fn generate_theme(name: &str, seed: Oklch) -> GeneratedTheme {
    let (web_dark, web_dark_primary, web_dark_muted) = build_palette(seed, true);
    let (web_light, web_light_primary, web_light_muted) = build_palette(seed, false);
    let (mobile_dark, mobile_dark_primary, mobile_dark_muted) = build_palette(seed, true);
    let (mobile_light, mobile_light_primary, mobile_light_muted) = build_palette(seed, false);

    let all_primary_aaa = web_dark_primary >= PRIMARY_TEXT_CONTRAST
        && web_light_primary >= PRIMARY_TEXT_CONTRAST
        && mobile_dark_primary >= PRIMARY_TEXT_CONTRAST
        && mobile_light_primary >= PRIMARY_TEXT_CONTRAST;
    let all_muted_aa = web_dark_muted >= MUTED_TEXT_CONTRAST
        && web_light_muted >= MUTED_TEXT_CONTRAST
        && mobile_dark_muted >= MUTED_TEXT_CONTRAST
        && mobile_light_muted >= MUTED_TEXT_CONTRAST;

    GeneratedTheme {
        name: name.to_owned(),
        web_dark,
        web_light,
        mobile_dark,
        mobile_light,
        ansi: build_ansi(seed),
        contrast_report: WcagContrastReport {
            web_dark_primary,
            web_dark_muted,
            web_light_primary,
            web_light_muted,
            mobile_dark_primary,
            mobile_light_primary,
            all_primary_aaa,
            all_muted_aa,
        },
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    proptest! {
        #[test]
        fn generated_themes_always_satisfy_wcag_targets(
            l in 0.0f64..=1.0,
            c in 0.0f64..=0.4,
            h in 0.0f64..360.0,
        ) {
            let theme = generate_theme("prop", Oklch { l, c, h });
            let r = &theme.contrast_report;
            prop_assert!(r.web_dark_primary >= PRIMARY_TEXT_CONTRAST);
            prop_assert!(r.web_light_primary >= PRIMARY_TEXT_CONTRAST);
            prop_assert!(r.mobile_dark_primary >= PRIMARY_TEXT_CONTRAST);
            prop_assert!(r.mobile_light_primary >= PRIMARY_TEXT_CONTRAST);
            prop_assert!(r.web_dark_muted >= MUTED_TEXT_CONTRAST);
            prop_assert!(r.web_light_muted >= MUTED_TEXT_CONTRAST);
            prop_assert!(r.all_primary_aaa);
            prop_assert!(r.all_muted_aa);
            prop_assert_eq!(theme.ansi.len(), 16);
        }
    }
}
