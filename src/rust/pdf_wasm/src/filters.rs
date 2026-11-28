struct MsbBitReader<'a> {
    bytes: &'a [u8],
    byte_pos: usize,
    bit_buffer: u32,
    bit_len: u8,
}

impl<'a> MsbBitReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            byte_pos: 0,
            bit_buffer: 0,
            bit_len: 0,
        }
    }

    fn read_bits(&mut self, width: u8) -> Result<u16, String> {
        while self.bit_len < width {
            if self.byte_pos >= self.bytes.len() {
                return Err("unexpected end of LZW stream".to_string());
            }
            self.bit_buffer = (self.bit_buffer << 8) | self.bytes[self.byte_pos] as u32;
            self.byte_pos += 1;
            self.bit_len += 8;
        }
        let shift = self.bit_len - width;
        let mask = (1u32 << width) - 1;
        let code = ((self.bit_buffer >> shift) & mask) as u16;
        if shift == 0 {
            self.bit_buffer = 0;
        } else {
            self.bit_buffer &= (1u32 << shift) - 1;
        }
        self.bit_len -= width;
        Ok(code)
    }
}

pub fn decode_ascii_hex(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut nibbles = Vec::with_capacity(bytes.len());
    for &byte in bytes {
        match byte {
            b'>' => break,
            b'0'..=b'9' => nibbles.push(byte - b'0'),
            b'a'..=b'f' => nibbles.push(byte - b'a' + 10),
            b'A'..=b'F' => nibbles.push(byte - b'A' + 10),
            b'\x00' | b'\t' | b'\n' | b'\r' | b'\x0c' | b' ' => {}
            _ => {}
        }
    }
    if nibbles.is_empty() {
        return Ok(Vec::new());
    }
    if nibbles.len() % 2 != 0 {
        nibbles.push(0);
    }
    let mut output = Vec::with_capacity(nibbles.len() / 2);
    let mut index = 0usize;
    while index < nibbles.len() {
        output.push((nibbles[index] << 4) | nibbles[index + 1]);
        index += 2;
    }
    Ok(output)
}

pub fn decode_ascii85(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut data = bytes;
    if data.starts_with(b"<~") {
        data = &data[2..];
    }
    let mut output = Vec::with_capacity(data.len());
    let mut value: u32 = 0;
    let mut count: usize = 0;
    let mut index = 0usize;
    while index < data.len() {
        let byte = data[index];
        index += 1;
        if byte == b'~' {
            if index < data.len() && data[index] == b'>' {
                break;
            }
        }
        if matches!(byte, b'\x00' | b'\t' | b'\n' | b'\r' | b'\x0c' | b' ') {
            continue;
        }
        if byte == b'z' {
            if count != 0 {
                return Err("invalid ASCII85 sequence: z inside group".to_string());
            }
            output.extend_from_slice(&[0, 0, 0, 0]);
            continue;
        }
        if !(33..=117).contains(&byte) {
            continue;
        }
        value = value.saturating_mul(85).saturating_add((byte - 33) as u32);
        count += 1;
        if count == 5 {
            output.push(((value >> 24) & 0xff) as u8);
            output.push(((value >> 16) & 0xff) as u8);
            output.push(((value >> 8) & 0xff) as u8);
            output.push((value & 0xff) as u8);
            value = 0;
            count = 0;
        }
    }
    if count > 0 {
        for _ in count..5 {
            value = value.saturating_mul(85).saturating_add(84);
        }
        for index in 0..(count - 1) {
            let shift = 24 - (index * 8);
            output.push(((value >> shift) & 0xff) as u8);
        }
    }
    Ok(output)
}

pub fn decode_run_length(bytes: &[u8]) -> Vec<u8> {
    let mut output = Vec::new();
    let mut index = 0usize;
    while index < bytes.len() {
        let control = bytes[index];
        index += 1;
        if control == 128 {
            break;
        }
        if control <= 127 {
            let run = control as usize + 1;
            let end = (index + run).min(bytes.len());
            output.extend_from_slice(&bytes[index..end]);
            index = end;
            continue;
        }
        let run = 257usize - control as usize;
        if index >= bytes.len() {
            break;
        }
        output.extend(std::iter::repeat_n(bytes[index], run));
        index += 1;
    }
    output
}

pub fn decode_lzw(bytes: &[u8], early_change: bool) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    const CLEAR: u16 = 256;
    const EOD: u16 = 257;
    const MAX_BITS: u8 = 12;

    let mut reader = MsbBitReader::new(bytes);
    let mut dictionary: Vec<Vec<u8>> = Vec::with_capacity(4096);
    let mut output = Vec::new();
    let mut code_size: u8 = 9;
    let mut next_code: u16 = 258;
    let mut previous_code: Option<u16> = None;

    let reset_dictionary = |dictionary: &mut Vec<Vec<u8>>, code_size: &mut u8, next_code: &mut u16| {
        dictionary.clear();
        for value in 0u16..=255 {
            dictionary.push(vec![value as u8]);
        }
        dictionary.push(Vec::new());
        dictionary.push(Vec::new());
        *code_size = 9;
        *next_code = 258;
    };

    reset_dictionary(&mut dictionary, &mut code_size, &mut next_code);

    loop {
        let code = match reader.read_bits(code_size) {
            Ok(code) => code,
            Err(_) => break,
        };
        if code == CLEAR {
            reset_dictionary(&mut dictionary, &mut code_size, &mut next_code);
            previous_code = None;
            continue;
        }
        if code == EOD {
            break;
        }

        let entry = if let Some(existing) = dictionary.get(code as usize).filter(|entry| !entry.is_empty()) {
            existing.clone()
        } else if code == next_code {
            let previous = previous_code
                .and_then(|value| dictionary.get(value as usize))
                .filter(|entry| !entry.is_empty())
                .ok_or_else(|| "invalid LZW back-reference".to_string())?;
            let mut entry = previous.clone();
            entry.push(previous[0]);
            entry
        } else {
            return Err("invalid LZW code".to_string());
        };

        output.extend_from_slice(&entry);

        if let Some(previous) = previous_code {
            if next_code < (1 << MAX_BITS) {
                let mut new_entry = dictionary
                    .get(previous as usize)
                    .cloned()
                    .ok_or_else(|| "missing previous LZW code".to_string())?;
                if new_entry.is_empty() {
                    return Err("empty previous LZW entry".to_string());
                }
                new_entry.push(entry[0]);
                if dictionary.len() <= next_code as usize {
                    dictionary.resize(next_code as usize + 1, Vec::new());
                }
                dictionary[next_code as usize] = new_entry;
                next_code += 1;
                let threshold = (1 << code_size) - if early_change { 1 } else { 0 };
                if next_code == threshold && code_size < MAX_BITS {
                    code_size += 1;
                }
            }
        }

        previous_code = Some(code);
    }

    Ok(output)
}

fn paeth(left: u8, up: u8, up_left: u8) -> u8 {
    let left = left as i32;
    let up = up as i32;
    let up_left = up_left as i32;
    let predictor = left + up - up_left;
    let left_distance = (predictor - left).abs();
    let up_distance = (predictor - up).abs();
    let up_left_distance = (predictor - up_left).abs();
    if left_distance <= up_distance && left_distance <= up_left_distance {
        left as u8
    } else if up_distance <= up_left_distance {
        up as u8
    } else {
        up_left as u8
    }
}

pub fn apply_png_predictor(
    bytes: &[u8],
    columns: usize,
    colors: usize,
    bits_per_component: usize,
) -> Result<Vec<u8>, String> {
    let row_bytes = (columns * colors * bits_per_component).div_ceil(8);
    if row_bytes == 0 {
        return Ok(Vec::new());
    }
    let bytes_per_pixel = ((colors * bits_per_component).div_ceil(8)).max(1);
    let row_size = row_bytes + 1;
    if bytes.len() < row_size {
        return Ok(Vec::new());
    }
    let rows = bytes.len() / row_size;
    let mut output = Vec::with_capacity(rows * row_bytes);
    let mut previous_row = vec![0u8; row_bytes];
    for row_index in 0..rows {
        let start = row_index * row_size;
        let filter = bytes[start];
        let source = &bytes[start + 1..start + row_size];
        let mut row = vec![0u8; row_bytes];
        match filter {
            0 => row.copy_from_slice(source),
            1 => {
                for index in 0..row_bytes {
                    let left = if index >= bytes_per_pixel { row[index - bytes_per_pixel] } else { 0 };
                    row[index] = source[index].wrapping_add(left);
                }
            }
            2 => {
                for index in 0..row_bytes {
                    row[index] = source[index].wrapping_add(previous_row[index]);
                }
            }
            3 => {
                for index in 0..row_bytes {
                    let left = if index >= bytes_per_pixel { row[index - bytes_per_pixel] } else { 0 };
                    let up = previous_row[index];
                    row[index] = source[index].wrapping_add(((left as u16 + up as u16) / 2) as u8);
                }
            }
            4 => {
                for index in 0..row_bytes {
                    let left = if index >= bytes_per_pixel { row[index - bytes_per_pixel] } else { 0 };
                    let up = previous_row[index];
                    let up_left = if index >= bytes_per_pixel { previous_row[index - bytes_per_pixel] } else { 0 };
                    row[index] = source[index].wrapping_add(paeth(left, up, up_left));
                }
            }
            _ => return Err(format!("unsupported PNG predictor row filter {}", filter)),
        }
        output.extend_from_slice(&row);
        previous_row = row;
    }
    Ok(output)
}
