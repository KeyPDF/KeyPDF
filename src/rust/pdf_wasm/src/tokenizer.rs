fn is_whitespace(byte: u8) -> bool {
    matches!(byte, b' ' | b'\r' | b'\n' | b'\t' | 0x0c | 0x00)
}

fn is_delimiter(byte: u8) -> bool {
    matches!(byte, b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%')
}

fn is_name_delimiter(byte: u8) -> bool {
    is_whitespace(byte) || matches!(byte, b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'/' | b'%')
}

fn is_ascii_ws_byte(byte: u8) -> bool {
    matches!(byte, b' ' | b'\r' | b'\n' | b'\t' | 0x0c)
}

fn latin1_string(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for &byte in bytes {
        out.push(char::from(byte));
    }
    out
}

fn skip_ws_and_comments(bytes: &[u8], pos: &mut usize) {
    while *pos < bytes.len() {
        let byte = bytes[*pos];
        if is_whitespace(byte) {
            *pos += 1;
            continue;
        }
        if byte == b'%' {
            *pos += 1;
            while *pos < bytes.len() && !matches!(bytes[*pos], b'\r' | b'\n') {
                *pos += 1;
            }
            continue;
        }
        break;
    }
}

fn write_json_string(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if c < ' ' => {
                let code = c as u32;
                out.push_str("\\u");
                out.push_str(&format!("{code:04x}"));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[derive(Clone)]
enum DictValue {
    String(String),
    Number(f64),
    Name(String),
    Array(Vec<Token>),
    HexLiteral(String),
    Bool(bool),
}

#[derive(Clone)]
enum Token {
    String(String),
    HexString(Vec<u8>),
    Name(String),
    Number(f64),
    Operator(String),
    Array(Vec<Token>),
    Dictionary(Vec<(String, DictValue)>),
    Bool(bool),
    SpecialOp { op: String, args: Vec<SpecialArg> },
}

#[derive(Clone)]
enum SpecialArg {
    String(String),
    Bytes(Vec<u8>),
}

fn encode_bytes_json(out: &mut String, bytes: &[u8]) {
    out.push('[');
    for (idx, byte) in bytes.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&byte.to_string());
    }
    out.push(']');
}

fn encode_dict_value_json(out: &mut String, value: &DictValue) {
    match value {
        DictValue::String(value) | DictValue::Name(value) | DictValue::HexLiteral(value) => {
            write_json_string(out, value);
        }
        DictValue::Number(value) => out.push_str(&value.to_string()),
        DictValue::Array(tokens) => encode_tokens_json(out, tokens),
        DictValue::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
    }
}

fn encode_token_json(out: &mut String, token: &Token) {
    match token {
        Token::String(value) => {
            out.push_str("{\"type\":\"string\",\"value\":");
            write_json_string(out, value);
            out.push('}');
        }
        Token::HexString(bytes) => {
            out.push_str("{\"type\":\"hexstring\",\"bytes\":");
            encode_bytes_json(out, bytes);
            out.push('}');
        }
        Token::Name(value) => {
            out.push_str("{\"type\":\"name\",\"value\":");
            write_json_string(out, value);
            out.push('}');
        }
        Token::Number(value) => {
            out.push_str("{\"type\":\"number\",\"value\":");
            out.push_str(&value.to_string());
            out.push('}');
        }
        Token::Operator(value) => {
            out.push_str("{\"type\":\"operator\",\"value\":");
            write_json_string(out, value);
            out.push('}');
        }
        Token::Array(tokens) => {
            out.push_str("{\"type\":\"array\",\"value\":");
            encode_tokens_json(out, tokens);
            out.push('}');
        }
        Token::Dictionary(entries) => {
            out.push_str("{\"type\":\"dictionary\",\"value\":{");
            for (idx, (key, value)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_json_string(out, key);
                out.push(':');
                encode_dict_value_json(out, value);
            }
            out.push_str("}}");
        }
        Token::Bool(value) => {
            out.push_str("{\"type\":\"boolean\",\"value\":");
            out.push_str(if *value { "true" } else { "false" });
            out.push('}');
        }
        Token::SpecialOp { op, args } => {
            out.push_str("{\"op\":");
            write_json_string(out, op);
            out.push_str(",\"args\":[");
            for (idx, arg) in args.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                match arg {
                    SpecialArg::String(value) => write_json_string(out, value),
                    SpecialArg::Bytes(bytes) => encode_bytes_json(out, bytes),
                }
            }
            out.push_str("]}");
        }
    }
}

fn encode_tokens_json(out: &mut String, tokens: &[Token]) {
    out.push('[');
    for (idx, token) in tokens.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        encode_token_json(out, token);
    }
    out.push(']');
}

fn decode_name_bytes(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'#' && i + 2 < bytes.len() {
            let hex = &bytes[i + 1..i + 3];
            if let Ok(text) = std::str::from_utf8(hex) {
                if let Ok(value) = u8::from_str_radix(text, 16) {
                    out.push(value);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    latin1_string(&out)
}

fn decode_literal_string(raw: &[u8]) -> String {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0usize;
    while i < raw.len() {
        let byte = raw[i];
        if byte != b'\\' {
            out.push(byte);
            i += 1;
            continue;
        }
        i += 1;
        if i >= raw.len() {
            break;
        }
        let next = raw[i];
        match next {
            b'0'..=b'7' => {
                let mut oct = vec![next];
                if i + 1 < raw.len() && matches!(raw[i + 1], b'0'..=b'7') {
                    i += 1;
                    oct.push(raw[i]);
                    if i + 1 < raw.len() && matches!(raw[i + 1], b'0'..=b'7') {
                        i += 1;
                        oct.push(raw[i]);
                    }
                }
                if let Ok(text) = std::str::from_utf8(&oct) {
                    if let Ok(value) = u8::from_str_radix(text, 8) {
                        out.push(value);
                    }
                }
            }
            b'n' => out.push(b'\n'),
            b'r' => out.push(b'\r'),
            b't' => out.push(b'\t'),
            b'b' => out.push(0x08),
            b'f' => out.push(0x0c),
            b'(' => out.push(b'('),
            b')' => out.push(b')'),
            b'\\' => out.push(b'\\'),
            b'\r' => {
                if i + 1 < raw.len() && raw[i + 1] == b'\n' {
                    i += 1;
                }
            }
            b'\n' => {}
            other => out.push(other),
        }
        i += 1;
    }
    latin1_string(&out)
}

fn parse_literal_string(bytes: &[u8], pos: &mut usize) -> Result<Token, String> {
    let mut raw = Vec::new();
    let mut depth = 1i32;
    *pos += 1;
    while *pos < bytes.len() && depth > 0 {
        let byte = bytes[*pos];
        if byte == b'\\' {
            raw.push(byte);
            *pos += 1;
            if *pos < bytes.len() {
                raw.push(bytes[*pos]);
                *pos += 1;
            }
            continue;
        }
        if byte == b'(' {
            depth += 1;
            raw.push(byte);
            *pos += 1;
            continue;
        }
        if byte == b')' {
            depth -= 1;
            if depth > 0 {
                raw.push(byte);
            }
            *pos += 1;
            continue;
        }
        raw.push(byte);
        *pos += 1;
    }
    Ok(Token::String(decode_literal_string(&raw)))
}

fn parse_hex_string(bytes: &[u8], pos: &mut usize) -> Result<Token, String> {
    let mut hex = Vec::new();
    *pos += 1;
    while *pos < bytes.len() && bytes[*pos] != b'>' {
        if !is_whitespace(bytes[*pos]) {
            hex.push(bytes[*pos]);
        }
        *pos += 1;
    }
    if *pos < bytes.len() && bytes[*pos] == b'>' {
        *pos += 1;
    }
    if hex.len() % 2 == 1 {
        hex.push(b'0');
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let mut idx = 0usize;
    while idx + 1 < hex.len() {
        let pair = [hex[idx], hex[idx + 1]];
        let text = std::str::from_utf8(&pair).map_err(|_| "invalid hex string".to_string())?;
        let value = u8::from_str_radix(text, 16).map_err(|_| "invalid hex string".to_string())?;
        out.push(value);
        idx += 2;
    }
    Ok(Token::HexString(out))
}

fn parse_name(bytes: &[u8], pos: &mut usize) -> Token {
    let start = *pos;
    *pos += 1;
    while *pos < bytes.len() && !is_name_delimiter(bytes[*pos]) {
        *pos += 1;
    }
    Token::Name(decode_name_bytes(&bytes[start..*pos]))
}

fn parse_word(bytes: &[u8], pos: &mut usize) -> Token {
    let start = *pos;
    while *pos < bytes.len() && !is_whitespace(bytes[*pos]) && !is_delimiter(bytes[*pos]) {
        *pos += 1;
    }
    let text = latin1_string(&bytes[start..*pos]);
    match text.as_str() {
        "true" => Token::Bool(true),
        "false" => Token::Bool(false),
        _ => match text.parse::<f64>() {
            Ok(value) if value.is_finite() => Token::Number(value),
            _ => Token::Operator(text),
        },
    }
}

fn parse_array(bytes: &[u8], pos: &mut usize, allow_inline_images: bool) -> Result<Token, String> {
    let mut items = Vec::new();
    *pos += 1;
    loop {
        skip_ws_and_comments(bytes, pos);
        if *pos >= bytes.len() {
            break;
        }
        if bytes[*pos] == b']' {
            *pos += 1;
            break;
        }
        if let Some(token) = parse_token(bytes, pos, allow_inline_images)? {
            items.push(token);
        } else {
            break;
        }
    }
    Ok(Token::Array(items))
}

fn dict_value_from_token(token: &Token) -> Option<DictValue> {
    match token {
        Token::String(value) => Some(DictValue::String(value.clone())),
        Token::Number(value) => Some(DictValue::Number(*value)),
        Token::Name(value) => Some(DictValue::Name(value.clone())),
        Token::Array(value) => Some(DictValue::Array(value.clone())),
        Token::HexString(bytes) => {
            let mut text = String::from("<");
            for byte in bytes {
                text.push_str(&format!("{byte:02x}"));
            }
            text.push('>');
            Some(DictValue::HexLiteral(text))
        }
        Token::Bool(value) => Some(DictValue::Bool(*value)),
        _ => None,
    }
}

fn parse_dictionary(bytes: &[u8], pos: &mut usize, allow_inline_images: bool) -> Result<Token, String> {
    let mut content = Vec::new();
    *pos += 2;
    loop {
        skip_ws_and_comments(bytes, pos);
        if *pos >= bytes.len() {
            break;
        }
        if bytes[*pos] == b'>' && *pos + 1 < bytes.len() && bytes[*pos + 1] == b'>' {
            *pos += 2;
            break;
        }
        if let Some(token) = parse_token(bytes, pos, allow_inline_images)? {
            content.push(token);
        } else {
            break;
        }
    }
    let mut entries = Vec::new();
    let mut idx = 0usize;
    while idx + 1 < content.len() {
        if let Token::Name(key) = &content[idx] {
            if let Some(value) = dict_value_from_token(&content[idx + 1]) {
                entries.push((key.clone(), value));
                idx += 2;
                continue;
            }
        }
        idx += 1;
    }
    Ok(Token::Dictionary(entries))
}

fn parse_inline_image(bytes: &[u8], pos: &mut usize) -> Option<Vec<Token>> {
    if *pos + 1 >= bytes.len() || bytes[*pos] != b'B' || bytes[*pos + 1] != b'I' {
        return None;
    }
    let mut scan = *pos + 2;
    while scan + 1 < bytes.len() {
        if bytes[scan] == b'I' && bytes[scan + 1] == b'D' {
            let prev_ok = scan == 0 || is_ascii_ws_byte(bytes[scan - 1]) || bytes[scan - 1] == b'>';
            let next_ok = scan + 2 >= bytes.len() || is_ascii_ws_byte(bytes[scan + 2]);
            if prev_ok && next_ok {
                let dict_bytes = bytes[*pos + 2..scan].to_vec();
                let mut data_start = scan + 2;
                while data_start < bytes.len() && is_ascii_ws_byte(bytes[data_start]) {
                    data_start += 1;
                }
                let mut end_idx = None;
                let mut j = data_start;
                while j + 2 < bytes.len() {
                    if !is_ascii_ws_byte(bytes[j]) {
                        j += 1;
                        continue;
                    }
                    if bytes[j + 1] == b'E'
                        && bytes[j + 2] == b'I'
                        && (j + 3 >= bytes.len() || is_ascii_ws_byte(bytes[j + 3]))
                    {
                        end_idx = Some(j);
                        break;
                    }
                    j += 1;
                }
                if let Some(end_idx) = end_idx {
                    let dict_str = latin1_string(&dict_bytes).trim().to_string();
                    let image_bytes = bytes[data_start..end_idx].to_vec();
                    *pos = end_idx + 3;
                    return Some(vec![
                        Token::SpecialOp {
                            op: "BI".to_string(),
                            args: vec![SpecialArg::String(dict_str)],
                        },
                        Token::SpecialOp {
                            op: "INLINE".to_string(),
                            args: vec![SpecialArg::Bytes(image_bytes)],
                        },
                        Token::SpecialOp {
                            op: "EI".to_string(),
                            args: Vec::new(),
                        },
                    ]);
                }
                return None;
            }
        }
        scan += 1;
    }
    None
}

fn parse_token(bytes: &[u8], pos: &mut usize, allow_inline_images: bool) -> Result<Option<Token>, String> {
    skip_ws_and_comments(bytes, pos);
    if *pos >= bytes.len() {
        return Ok(None);
    }
    let byte = bytes[*pos];
    let token = match byte {
        b'(' => parse_literal_string(bytes, pos)?,
        b'<' if *pos + 1 < bytes.len() && bytes[*pos + 1] == b'<' => parse_dictionary(bytes, pos, allow_inline_images)?,
        b'<' => parse_hex_string(bytes, pos)?,
        b'[' => parse_array(bytes, pos, allow_inline_images)?,
        b'/' => parse_name(bytes, pos),
        _ => parse_word(bytes, pos),
    };
    Ok(Some(token))
}

pub fn tokenize_pdf(bytes: &[u8], allow_inline_images: bool) -> Result<Vec<u8>, String> {
    let mut tokens = Vec::new();
    let mut pos = 0usize;
    while pos < bytes.len() {
        skip_ws_and_comments(bytes, &mut pos);
        if pos >= bytes.len() {
            break;
        }
        if allow_inline_images {
            if let Some(mut inline_tokens) = parse_inline_image(bytes, &mut pos) {
                tokens.append(&mut inline_tokens);
                continue;
            }
        }
        if let Some(token) = parse_token(bytes, &mut pos, allow_inline_images)? {
            tokens.push(token);
        } else {
            break;
        }
    }
    let mut json = String::new();
    encode_tokens_json(&mut json, &tokens);
    Ok(json.into_bytes())
}
