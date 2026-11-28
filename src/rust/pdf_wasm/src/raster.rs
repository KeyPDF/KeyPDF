fn clamp_u8(value: f64) -> u8 {
    if !value.is_finite() || value <= 0.0 {
        0
    } else if value >= 255.0 {
        255
    } else {
        value.round() as u8
    }
}

fn cmyk_to_rgb_u8(c: u8, m: u8, y: u8, k: u8) -> [u8; 3] {
    let cf = f64::from(c) / 255.0;
    let mf = f64::from(m) / 255.0;
    let yf = f64::from(y) / 255.0;
    let kf = f64::from(k) / 255.0;
    [
        clamp_u8(255.0 * (1.0 - cf) * (1.0 - kf)),
        clamp_u8(255.0 * (1.0 - mf) * (1.0 - kf)),
        clamp_u8(255.0 * (1.0 - yf) * (1.0 - kf)),
    ]
}

pub fn expand_bitmap_to_rgba(bytes: &[u8], width: usize, height: usize, black_is_1: bool, invert: bool) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Ok(Vec::new());
    }
    let row_bytes = width.div_ceil(8);
    if bytes.len() < row_bytes.saturating_mul(height) {
        return Err("bitmap payload shorter than expected".to_string());
    }
    let mut out = vec![0u8; width * height * 4];
    for y in 0..height {
        for x in 0..width {
            let byte = bytes[y * row_bytes + (x >> 3)];
            let bit = (byte >> (7 - (x & 7))) & 1;
            let mut is_black = if black_is_1 { bit == 1 } else { bit == 0 };
            if invert {
                is_black = !is_black;
            }
            let value = if is_black { 0u8 } else { 255u8 };
            let dst = (y * width + x) * 4;
            out[dst] = value;
            out[dst + 1] = value;
            out[dst + 2] = value;
            out[dst + 3] = 255;
        }
    }
    Ok(out)
}

pub fn build_rgba_from_samples(bytes: &[u8], width: usize, height: usize, components: usize, bits_per_component: usize, space_code: u32) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Ok(Vec::new());
    }
    let pixels = width * height;
    let mut out = vec![0u8; pixels * 4];
    match (components, bits_per_component, space_code) {
        (1, 1, _) => {
            let row_bytes = width.div_ceil(8);
            if bytes.len() < row_bytes.saturating_mul(height) {
                return Err("1-bit sample payload shorter than expected".to_string());
            }
            for y in 0..height {
                for x in 0..width {
                    let byte = bytes[y * row_bytes + (x >> 3)];
                    let bit = (byte >> (7 - (x & 7))) & 1;
                    let value = if bit == 0 { 0u8 } else { 255u8 };
                    let dst = (y * width + x) * 4;
                    out[dst] = value;
                    out[dst + 1] = value;
                    out[dst + 2] = value;
                    out[dst + 3] = 255;
                }
            }
            Ok(out)
        }
        (1, 8, _) => {
            if bytes.len() < pixels {
                return Err("gray sample payload shorter than expected".to_string());
            }
            for i in 0..pixels {
                let value = bytes[i];
                let dst = i * 4;
                out[dst] = value;
                out[dst + 1] = value;
                out[dst + 2] = value;
                out[dst + 3] = 255;
            }
            Ok(out)
        }
        (3, 8, _) => {
            if bytes.len() < pixels * 3 {
                return Err("rgb sample payload shorter than expected".to_string());
            }
            for i in 0..pixels {
                let src = i * 3;
                let dst = i * 4;
                out[dst] = bytes[src];
                out[dst + 1] = bytes[src + 1];
                out[dst + 2] = bytes[src + 2];
                out[dst + 3] = 255;
            }
            Ok(out)
        }
        (4, 8, 3) => {
            if bytes.len() < pixels * 4 {
                return Err("cmyk sample payload shorter than expected".to_string());
            }
            for i in 0..pixels {
                let src = i * 4;
                let dst = i * 4;
                let rgb = cmyk_to_rgb_u8(bytes[src], bytes[src + 1], bytes[src + 2], bytes[src + 3]);
                out[dst] = rgb[0];
                out[dst + 1] = rgb[1];
                out[dst + 2] = rgb[2];
                out[dst + 3] = 255;
            }
            Ok(out)
        }
        _ => Err("unsupported raster conversion payload".to_string()),
    }
}
