use crate::math::encode_f64_slice;

fn clamp01(value: f64) -> f64 {
    if !value.is_finite() || value < 0.0 {
        0.0
    } else if value > 1.0 {
        1.0
    } else {
        value
    }
}

pub fn cmyk_to_rgb(c: f64, m: f64, y: f64, k: f64) -> [f64; 3] {
    [
        1.0 - (clamp01(c) + clamp01(k)).min(1.0),
        1.0 - (clamp01(m) + clamp01(k)).min(1.0),
        1.0 - (clamp01(y) + clamp01(k)).min(1.0),
    ]
}

pub fn components_to_rgb(components: [f64; 4], space_code: u32) -> [f64; 3] {
    match space_code {
        1 => {
            let gray = clamp01(components[0]);
            [gray, gray, gray]
        }
        3 => cmyk_to_rgb(components[0], components[1], components[2], components[3]),
        _ => [
            clamp01(components[0]),
            clamp01(components[1]),
            clamp01(components[2]),
        ],
    }
}

pub fn encode_rgb(rgb: [f64; 3]) -> Vec<u8> {
    encode_f64_slice(&rgb)
}
