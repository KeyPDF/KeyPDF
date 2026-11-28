const INVALID_POS: u32 = u32::MAX;

fn write_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn find_keyword_bytes(data: &[u8], keyword: &[u8], start: usize) -> Option<usize> {
    if keyword.is_empty() || start >= data.len() || keyword.len() > data.len() {
        return None;
    }
    let end = data.len().saturating_sub(keyword.len());
    (start..=end).find(|&i| &data[i..i + keyword.len()] == keyword)
}

fn push_number_token(tokens: &mut Vec<i32>, buf: &mut Vec<u8>) {
    if buf.is_empty() {
        return;
    }
    if let Ok(text) = std::str::from_utf8(buf) {
        if let Ok(value) = text.parse::<i32>() {
            tokens.push(value);
        }
    }
    buf.clear();
}

fn parse_number_tokens(bytes: &[u8]) -> Vec<i32> {
    let mut tokens = Vec::new();
    let mut current = Vec::new();
    let mut can_sign = true;
    for &b in bytes {
        if b == b'-' && can_sign {
            current.push(b);
            can_sign = false;
            continue;
        }
        if b.is_ascii_digit() {
            current.push(b);
            can_sign = false;
            continue;
        }
        push_number_token(&mut tokens, &mut current);
        can_sign = true;
    }
    push_number_token(&mut tokens, &mut current);
    tokens
}

pub fn extract_dict_and_stream_bounds(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        let mut out = Vec::with_capacity(16);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        return Ok(out);
    }

    let mut dict_start = None;
    for i in 0..bytes.len().saturating_sub(1) {
        if bytes[i] == b'<' && bytes[i + 1] == b'<' {
            dict_start = Some(i);
            break;
        }
    }
    let Some(dict_start) = dict_start else {
        let mut out = Vec::with_capacity(16);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        return Ok(out);
    };

    let mut dict_end = None;
    let mut nesting = 0i32;
    let mut in_literal = false;
    let mut in_hex = false;
    let mut paren_nesting = 0i32;
    let mut i = dict_start;
    while i < bytes.len() {
        let b = bytes[i];
        if in_literal {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'(' {
                paren_nesting += 1;
            } else if b == b')' {
                if paren_nesting > 0 {
                    paren_nesting -= 1;
                } else {
                    in_literal = false;
                }
            }
            i += 1;
            continue;
        }
        if in_hex {
            if b == b'>' {
                in_hex = false;
            }
            i += 1;
            continue;
        }
        if b == b'<' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'<' {
                nesting += 1;
                i += 2;
                continue;
            }
            in_hex = true;
            i += 1;
            continue;
        }
        if b == b'>' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'>' {
                nesting -= 1;
                i += 2;
                if nesting == 0 {
                    dict_end = Some(i);
                    break;
                }
                continue;
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            in_literal = true;
            paren_nesting = 0;
        }
        i += 1;
    }

    let Some(dict_end) = dict_end else {
        let mut out = Vec::with_capacity(16);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        write_u32(&mut out, INVALID_POS);
        return Ok(out);
    };

    let stream_kw = find_keyword_bytes(bytes, b"stream", dict_end);
    let mut stream_start = INVALID_POS;
    let mut stream_end = INVALID_POS;
    if let Some(stream_keyword_offset) = stream_kw {
        let mut start = stream_keyword_offset + b"stream".len();
        while start < bytes.len() && matches!(bytes[start], b'\r' | b'\n' | b' ') {
            start += 1;
        }
        if let Some(endstream_kw) = find_keyword_bytes(bytes, b"endstream", start) {
            let mut end = endstream_kw;
            while end > start && matches!(bytes[end - 1], b'\r' | b'\n' | b' ') {
                end -= 1;
            }
            stream_start = start as u32;
            stream_end = end as u32;
        }
    }

    let dict_bytes = &bytes[dict_start..dict_end];
    let mut out = Vec::with_capacity(16 + dict_bytes.len());
    write_u32(&mut out, dict_start as u32);
    write_u32(&mut out, dict_end as u32);
    write_u32(&mut out, stream_start);
    write_u32(&mut out, stream_end);
    out.extend_from_slice(dict_bytes);
    Ok(out)
}

pub fn parse_obj_stream_header(bytes: &[u8], first: usize, count: usize) -> Result<Vec<u8>, String> {
    let header_len = first.min(bytes.len());
    let tokens = parse_number_tokens(&bytes[..header_len]);
    let pair_count = (tokens.len() / 2).min(count);
    let mut out = Vec::new();
    for i in 0..pair_count {
        let obj_num = tokens[i * 2];
        let offset = tokens[i * 2 + 1];
        out.extend_from_slice(obj_num.to_string().as_bytes());
        out.push(b'|');
        out.extend_from_slice(offset.to_string().as_bytes());
        out.push(b'\n');
    }
    Ok(out)
}
