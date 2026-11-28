use crate::math::encode_f64_slice;

pub fn build_simple_width_table(bytes: &[u8], first_char: u32, missing_width: f64, default_width: f64) -> Result<Vec<u8>, String> {
    if bytes.len() % 8 != 0 {
        return Err("width payload must be a packed f64 array".to_string());
    }
    let mut table = [0.0f64; 256];
    let fallback = if missing_width.is_finite() {
        missing_width
    } else if default_width.is_finite() {
        default_width
    } else {
        0.0
    };
    table.fill(fallback);

    let mut idx = 0usize;
    while idx + 8 <= bytes.len() {
        let width_index = idx / 8;
        let code = first_char as usize + width_index;
        if code >= table.len() {
            break;
        }
        let mut chunk = [0u8; 8];
        chunk.copy_from_slice(&bytes[idx..idx + 8]);
        let width = f64::from_le_bytes(chunk);
        if width.is_finite() {
            table[code] = width;
        }
        idx += 8;
    }
    Ok(encode_f64_slice(&table))
}
