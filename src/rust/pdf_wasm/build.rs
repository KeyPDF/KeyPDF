use std::env;
use std::fs;
use std::path::PathBuf;

fn extract_array<'a>(source: &'a str, name: &str) -> Result<&'a str, String> {
    let needle = format!("const {} = [", name);
    let start = source
        .find(&needle)
        .ok_or_else(|| format!("missing array {}", name))?;
    let mut index = start + needle.len();
    let bytes = source.as_bytes();
    let mut depth = 1i32;
    while index < bytes.len() {
        match bytes[index] {
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 {
                    return Ok(&source[start + needle.len()..index]);
                }
            }
            _ => {}
        }
        index += 1;
    }
    Err(format!("unterminated array {}", name))
}

fn resolve_symbol(token: &str) -> Result<i32, String> {
    match token.trim() {
        "ccittEOL" => Ok(-2),
        "ccittEOF" => Ok(-1),
        "twoDimPass" => Ok(0),
        "twoDimHoriz" => Ok(1),
        "twoDimVert0" => Ok(2),
        "twoDimVertR1" => Ok(3),
        "twoDimVertL1" => Ok(4),
        "twoDimVertR2" => Ok(5),
        "twoDimVertL2" => Ok(6),
        "twoDimVertR3" => Ok(7),
        "twoDimVertL3" => Ok(8),
        raw => raw
            .parse::<i32>()
            .map_err(|_| format!("unknown CCITT token {}", raw)),
    }
}

fn parse_pairs(body: &str) -> Result<Vec<(i32, i32)>, String> {
    let mut pairs = Vec::new();
    let mut index = 0usize;
    let bytes = body.as_bytes();
    while index < bytes.len() {
        if bytes[index] == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'/' {
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if bytes[index] == b'[' {
            let mut end = index + 1;
            while end < bytes.len() && bytes[end] != b']' {
                end += 1;
            }
            if end >= bytes.len() {
                return Err("unterminated CCITT pair".to_string());
            }
            let pair_body = &body[index + 1..end];
            let mut parts = pair_body.split(',').map(str::trim).filter(|part| !part.is_empty());
            let left = parts.next().ok_or_else(|| "missing left CCITT pair value".to_string())?;
            let right = parts.next().ok_or_else(|| "missing right CCITT pair value".to_string())?;
            pairs.push((resolve_symbol(left)?, resolve_symbol(right)?));
            index = end + 1;
            continue;
        }
        index += 1;
    }
    Ok(pairs)
}

fn write_array(output: &mut String, rust_name: &str, values: &[(i32, i32)]) {
    output.push_str(&format!("const {}: &[(i16, i16)] = &[\n", rust_name));
    let mut line = String::from("    ");
    for &(left, right) in values {
        let entry = format!("({}, {}), ", left, right);
        if line.len() + entry.len() > 100 {
            output.push_str(&line);
            output.push('\n');
            line.clear();
            line.push_str("    ");
        }
        line.push_str(&entry);
    }
    if !line.trim().is_empty() {
        output.push_str(&line);
        output.push('\n');
    }
    output.push_str("];\n\n");
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR")?);
    let source_path = manifest_dir.join("../../dist/editor/images/ccitt.js");
    println!("cargo:rerun-if-changed={}", source_path.display());
    let source = fs::read_to_string(&source_path)?;

    let arrays = [
        ("twoDimTable", "TWO_DIM_TABLE"),
        ("whiteTable1", "WHITE_TABLE1"),
        ("whiteTable2", "WHITE_TABLE2"),
        ("blackTable1", "BLACK_TABLE1"),
        ("blackTable2", "BLACK_TABLE2"),
        ("blackTable3", "BLACK_TABLE3"),
    ];

    let mut generated = String::new();
    for (js_name, rust_name) in arrays {
        let body = extract_array(&source, js_name)?;
        let pairs = parse_pairs(body)?;
        write_array(&mut generated, rust_name, &pairs);
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR")?);
    fs::write(out_dir.join("ccitt_tables.rs"), generated)?;
    Ok(())
}
