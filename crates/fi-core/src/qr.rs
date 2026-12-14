//! QR generation mirroring `localServer.ts` qrSvg + `appService` getQrCode.
//! OBS SVG: dark #0b1220 on #ffffff, margin 4. Desktop data URL: dark
//! #2b2b27 on #f7f5ef (SVG data URL instead of PNG; visually equivalent).
use base64::{engine::general_purpose::STANDARD, Engine as _};
use qrcode::render::svg;
use qrcode::QrCode;

pub fn qr_svg(target: &str) -> Result<String, String> {
    let code = QrCode::new(target.as_bytes()).map_err(|e| e.to_string())?;
    Ok(code
        .render()
        .dark_color(svg::Color("#0b1220"))
        .light_color(svg::Color("#ffffff"))
        .quiet_zone(true)
        .module_dimensions(8, 8)
        .build())
}

pub fn qr_data_url(target: &str) -> Result<String, String> {
    let code = QrCode::new(target.as_bytes()).map_err(|e| e.to_string())?;
    let svg = code
        .render()
        .dark_color(svg::Color("#2b2b27"))
        .light_color(svg::Color("#f7f5ef"))
        .quiet_zone(false)
        .module_dimensions(12, 12)
        .build();
    Ok(format!(
        "data:image/svg+xml;base64,{}",
        STANDARD.encode(svg)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn svg_contains_path() {
        let s = qr_svg("https://example.com/?t=abc").unwrap();
        assert!(s.contains("<svg"));
        assert!(qr_data_url("https://example.com")
            .unwrap()
            .starts_with("data:image/svg+xml;base64,"));
    }
}
