pub fn encode_f64_slice(values: &[f64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 8);
    for value in values {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out
}

pub fn multiply_matrix(m1: [f64; 6], m2: [f64; 6]) -> [f64; 6] {
    [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ]
}

pub fn transform_point(x: f64, y: f64, m: [f64; 6]) -> [f64; 2] {
    [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

pub fn pdf_ctm_to_css(ctm: [f64; 6], page_h: f64) -> [f64; 6] {
    [ctm[0], -ctm[1], ctm[2], -ctm[3], ctm[4], page_h - ctm[5]]
}

pub fn pdf_image_ctm_to_css(ctm: [f64; 6], page_h: f64) -> [f64; 6] {
    let flipped = multiply_matrix(ctm, [1.0, 0.0, 0.0, -1.0, 0.0, 1.0]);
    pdf_ctm_to_css(flipped, page_h)
}
