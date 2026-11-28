#[derive(Clone, Copy)]
enum EntryKind {
    Free,
    InUse,
    Compressed,
}

struct Entry {
    obj_num: u64,
    kind: EntryKind,
    field1: u64,
    field2: u64,
}

fn serialize_entries(entries: &[Entry]) -> Vec<u8> {
    let mut output = String::new();
    for entry in entries {
        let kind = match entry.kind {
            EntryKind::Free => 'f',
            EntryKind::InUse => 'n',
            EntryKind::Compressed => 'c',
        };
        output.push_str(&entry.obj_num.to_string());
        output.push('|');
        output.push(kind);
        output.push('|');
        output.push_str(&entry.field1.to_string());
        output.push('|');
        output.push_str(&entry.field2.to_string());
        output.push('\n');
    }
    output.into_bytes()
}

fn parse_u64(value: &str) -> Option<u64> {
    value.trim().parse::<u64>().ok()
}

fn parse_i64_list(value: &str) -> Vec<u64> {
    value
        .split(|ch: char| ch.is_ascii_whitespace())
        .filter_map(parse_u64)
        .collect()
}

fn find_array(dict: &str, name: &str) -> Option<Vec<u64>> {
    let needle = format!("/{}", name);
    let start = dict.find(&needle)?;
    let rest = &dict[start + needle.len()..];
    let array_start = rest.find('[')?;
    let rest = &rest[array_start + 1..];
    let array_end = rest.find(']')?;
    Some(parse_i64_list(&rest[..array_end]))
}

fn find_number(dict: &str, name: &str) -> Option<u64> {
    let needle = format!("/{}", name);
    let start = dict.find(&needle)?;
    let rest = &dict[start + needle.len()..];
    for token in rest.split(|ch: char| ch.is_ascii_whitespace()) {
        if token.is_empty() {
            continue;
        }
        return parse_u64(token);
    }
    None
}

fn read_bytes(bytes: &[u8], start: usize, width: usize) -> u64 {
    let mut value = 0u64;
    for byte in &bytes[start..start + width] {
        value = value.saturating_mul(256).saturating_add(*byte as u64);
    }
    value
}

pub fn parse_traditional_xref(text: &str) -> Result<Vec<u8>, String> {
    let mut lines = text.lines().map(str::trim).peekable();
    let mut entries = Vec::new();

    while let Some(line) = lines.next() {
        if line.is_empty() || line == "xref" {
            continue;
        }
        let parts: Vec<_> = line.split_whitespace().collect();
        if parts.len() != 2 {
            continue;
        }
        let Some(first_obj) = parse_u64(parts[0]) else {
            continue;
        };
        let Some(count) = parse_u64(parts[1]) else {
            continue;
        };
        for offset in 0..count {
            let Some(entry_line) = lines.next() else {
                break;
            };
            let entry_line = entry_line.trim();
            if entry_line.is_empty() {
                continue;
            }
            let parts: Vec<_> = entry_line.split_whitespace().collect();
            if parts.len() != 3 {
                continue;
            }
            let Some(field1) = parse_u64(parts[0]) else {
                continue;
            };
            let Some(field2) = parse_u64(parts[1]) else {
                continue;
            };
            let kind = match parts[2] {
                "f" => EntryKind::Free,
                "n" => EntryKind::InUse,
                _ => continue,
            };
            entries.push(Entry {
                obj_num: first_obj + offset,
                kind,
                field1,
                field2,
            });
        }
    }

    Ok(serialize_entries(&entries))
}

pub fn parse_xref_stream(dict: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let w = find_array(dict, "W").ok_or_else(|| "xref stream missing /W".to_string())?;
    if w.len() != 3 {
        return Err("xref stream /W must have exactly three integers".to_string());
    }
    let index = find_array(dict, "Index").unwrap_or_else(|| {
        let size = find_number(dict, "Size").unwrap_or(0);
        vec![0, size]
    });
    if index.len() % 2 != 0 {
        return Err("xref stream /Index must contain pairs".to_string());
    }
    let w0 = w[0] as usize;
    let w1 = w[1] as usize;
    let w2 = w[2] as usize;
    let entry_size = w0 + w1 + w2;
    if entry_size == 0 {
        return Err("xref stream entry size is zero".to_string());
    }

    let mut entries = Vec::new();
    let mut byte_index = 0usize;
    let mut pair_index = 0usize;
    while pair_index < index.len() {
        let start_obj = index[pair_index];
        let count = index[pair_index + 1];
        pair_index += 2;
        for offset in 0..count {
            if byte_index + entry_size > data.len() {
                break;
            }
            let entry_type = if w0 == 0 { 1 } else { read_bytes(data, byte_index, w0) };
            let field1 = read_bytes(data, byte_index + w0, w1);
            let field2 = read_bytes(data, byte_index + w0 + w1, w2);
            byte_index += entry_size;
            let kind = match entry_type {
                0 => EntryKind::Free,
                1 => EntryKind::InUse,
                2 => EntryKind::Compressed,
                _ => continue,
            };
            entries.push(Entry {
                obj_num: start_obj + offset,
                kind,
                field1,
                field2,
            });
        }
    }

    Ok(serialize_entries(&entries))
}
