const LENGTH_BASE: [usize; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
    67, 83, 99, 115, 131, 163, 195, 227, 258,
];

const LENGTH_EXTRA: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4,
    5, 5, 5, 5, 0,
];

const DIST_BASE: [usize; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
    769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];

const DIST_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
    11, 11, 12, 12, 13, 13,
];

const CODE_LENGTH_ORDER: [usize; 19] = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

struct BitReader<'a> {
    bytes: &'a [u8],
    byte_pos: usize,
    bit_buffer: u32,
    bit_len: u8,
}

impl<'a> BitReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            byte_pos: 0,
            bit_buffer: 0,
            bit_len: 0,
        }
    }

    fn read_bits(&mut self, width: u8) -> Result<u32, String> {
        while self.bit_len < width {
            if self.byte_pos >= self.bytes.len() {
                return Err("unexpected end of deflate stream".to_string());
            }
            self.bit_buffer |= (self.bytes[self.byte_pos] as u32) << self.bit_len;
            self.byte_pos += 1;
            self.bit_len += 8;
        }
        let mask = if width == 32 { u32::MAX } else { (1u32 << width) - 1 };
        let value = self.bit_buffer & mask;
        self.bit_buffer >>= width;
        self.bit_len -= width;
        Ok(value)
    }

    fn read_bit(&mut self) -> Result<u8, String> {
        Ok(self.read_bits(1)? as u8)
    }

    fn align_byte(&mut self) {
        self.bit_buffer = 0;
        self.bit_len = 0;
    }

    fn read_aligned_u16(&mut self) -> Result<u16, String> {
        if self.byte_pos + 1 >= self.bytes.len() {
            return Err("unexpected end of uncompressed block".to_string());
        }
        let value = self.bytes[self.byte_pos] as u16 | ((self.bytes[self.byte_pos + 1] as u16) << 8);
        self.byte_pos += 2;
        Ok(value)
    }
}

#[derive(Clone)]
struct HuffmanEntry {
    code: u16,
    bit_len: u8,
    symbol: u16,
}

struct HuffmanTree {
    entries: Vec<HuffmanEntry>,
    max_bits: u8,
}

fn reverse_bits(mut value: u16, width: u8) -> u16 {
    let mut result = 0u16;
    for _ in 0..width {
        result = (result << 1) | (value & 1);
        value >>= 1;
    }
    result
}

impl HuffmanTree {
    fn from_lengths(lengths: &[u8]) -> Result<Self, String> {
        let max_bits = *lengths.iter().max().unwrap_or(&0);
        if max_bits == 0 {
            return Err("invalid empty Huffman tree".to_string());
        }
        let mut counts = vec![0u16; max_bits as usize + 1];
        for &length in lengths {
            if length > 0 {
                counts[length as usize] += 1;
            }
        }
        let mut next_code = vec![0u16; max_bits as usize + 1];
        let mut code = 0u16;
        for bits in 1..=max_bits as usize {
            code = (code + counts[bits - 1]) << 1;
            next_code[bits] = code;
        }
        let mut entries = Vec::new();
        for (symbol, &length) in lengths.iter().enumerate() {
            if length == 0 {
                continue;
            }
            let code = next_code[length as usize];
            next_code[length as usize] += 1;
            entries.push(HuffmanEntry {
                code: reverse_bits(code, length),
                bit_len: length,
                symbol: symbol as u16,
            });
        }
        Ok(Self { entries, max_bits })
    }

    fn decode(&self, reader: &mut BitReader<'_>) -> Result<u16, String> {
        let mut code = 0u16;
        for bit_len in 1..=self.max_bits {
            code |= (reader.read_bit()? as u16) << (bit_len - 1);
            if let Some(entry) = self.entries.iter().find(|entry| entry.bit_len == bit_len && entry.code == code) {
                return Ok(entry.symbol);
            }
        }
        Err("invalid Huffman code".to_string())
    }
}

fn fixed_literal_tree() -> HuffmanTree {
    let mut lengths = vec![0u8; 288];
    lengths[0..144].fill(8);
    lengths[144..256].fill(9);
    lengths[256..280].fill(7);
    lengths[280..288].fill(8);
    HuffmanTree::from_lengths(&lengths).expect("fixed literal Huffman tree")
}

fn fixed_distance_tree() -> HuffmanTree {
    HuffmanTree::from_lengths(&vec![5u8; 32]).expect("fixed distance Huffman tree")
}

fn decode_dynamic_trees(reader: &mut BitReader<'_>) -> Result<(HuffmanTree, HuffmanTree), String> {
    let hlit = reader.read_bits(5)? as usize + 257;
    let hdist = reader.read_bits(5)? as usize + 1;
    let hclen = reader.read_bits(4)? as usize + 4;

    let mut code_lengths = vec![0u8; 19];
    for index in 0..hclen {
        code_lengths[CODE_LENGTH_ORDER[index]] = reader.read_bits(3)? as u8;
    }
    let code_length_tree = HuffmanTree::from_lengths(&code_lengths)?;

    let total = hlit + hdist;
    let mut lengths = Vec::with_capacity(total);
    while lengths.len() < total {
        let symbol = code_length_tree.decode(reader)?;
        match symbol {
            0..=15 => lengths.push(symbol as u8),
            16 => {
                let repeat = reader.read_bits(2)? as usize + 3;
                let value = *lengths.last().ok_or_else(|| "repeat code without previous length".to_string())?;
                lengths.extend(std::iter::repeat_n(value, repeat));
            }
            17 => {
                let repeat = reader.read_bits(3)? as usize + 3;
                lengths.extend(std::iter::repeat_n(0u8, repeat));
            }
            18 => {
                let repeat = reader.read_bits(7)? as usize + 11;
                lengths.extend(std::iter::repeat_n(0u8, repeat));
            }
            _ => return Err("invalid code-length symbol".to_string()),
        }
    }
    let literal_lengths = &lengths[..hlit];
    let distance_lengths = &lengths[hlit..total];
    let literal_tree = HuffmanTree::from_lengths(literal_lengths)?;
    let distance_tree = HuffmanTree::from_lengths(distance_lengths)?;
    Ok((literal_tree, distance_tree))
}

fn decode_compressed_block(
    reader: &mut BitReader<'_>,
    literal_tree: &HuffmanTree,
    distance_tree: &HuffmanTree,
    output: &mut Vec<u8>,
) -> Result<(), String> {
    loop {
        let symbol = literal_tree.decode(reader)?;
        match symbol {
            0..=255 => output.push(symbol as u8),
            256 => return Ok(()),
            257..=285 => {
                let length_index = (symbol - 257) as usize;
                let mut length = LENGTH_BASE[length_index];
                let extra_bits = LENGTH_EXTRA[length_index];
                if extra_bits != 0 {
                    length += reader.read_bits(extra_bits)? as usize;
                }
                let distance_symbol = distance_tree.decode(reader)? as usize;
                if distance_symbol >= DIST_BASE.len() {
                    return Err("invalid distance symbol".to_string());
                }
                let mut distance = DIST_BASE[distance_symbol];
                let distance_extra = DIST_EXTRA[distance_symbol];
                if distance_extra != 0 {
                    distance += reader.read_bits(distance_extra)? as usize;
                }
                if distance == 0 || distance > output.len() {
                    return Err("invalid back-reference distance".to_string());
                }
                let start = output.len() - distance;
                for index in 0..length {
                    let value = output[start + (index % distance)];
                    output.push(value);
                }
            }
            _ => return Err("invalid literal/length symbol".to_string()),
        }
    }
}

fn inflate_raw(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut reader = BitReader::new(bytes);
    let mut output = Vec::new();
    let fixed_literals = fixed_literal_tree();
    let fixed_distances = fixed_distance_tree();

    loop {
        let is_final = reader.read_bit()? != 0;
        let block_type = reader.read_bits(2)?;
        match block_type {
            0 => {
                reader.align_byte();
                let len = reader.read_aligned_u16()? as usize;
                let nlen = reader.read_aligned_u16()?;
                if (len as u16) != !nlen {
                    return Err("invalid uncompressed block length".to_string());
                }
                if reader.byte_pos + len > reader.bytes.len() {
                    return Err("unexpected end of uncompressed block".to_string());
                }
                output.extend_from_slice(&reader.bytes[reader.byte_pos..reader.byte_pos + len]);
                reader.byte_pos += len;
            }
            1 => decode_compressed_block(&mut reader, &fixed_literals, &fixed_distances, &mut output)?,
            2 => {
                let (literals, distances) = decode_dynamic_trees(&mut reader)?;
                decode_compressed_block(&mut reader, &literals, &distances, &mut output)?;
            }
            _ => return Err("invalid deflate block type".to_string()),
        }
        if is_final {
            break;
        }
    }
    Ok(output)
}

fn inflate_zlib(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 2 {
        return Err("truncated zlib stream".to_string());
    }
    let cmf = bytes[0];
    let flg = bytes[1];
    if cmf & 0x0f != 8 {
        return Err("unsupported zlib compression method".to_string());
    }
    if (((cmf as u16) << 8) | flg as u16) % 31 != 0 {
        return Err("invalid zlib header checksum".to_string());
    }
    let mut start = 2usize;
    if (flg & 0x20) != 0 {
        if bytes.len() < 6 {
            return Err("truncated zlib dictionary header".to_string());
        }
        start = 6;
    }
    inflate_raw(&bytes[start..])
}

fn try_decode_once(bytes: &[u8]) -> Result<Vec<u8>, String> {
    inflate_zlib(bytes).or_else(|_| inflate_raw(bytes))
}

pub fn decode_flate_maybe(bytes: &[u8], allow_heuristics: bool) -> Result<Vec<u8>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if let Ok(decoded) = try_decode_once(bytes) {
        return Ok(decoded);
    }
    if allow_heuristics {
        for trim in 1..=64usize {
            if bytes.len().saturating_sub(trim) <= 8 {
                break;
            }
            if let Ok(decoded) = try_decode_once(&bytes[..bytes.len() - trim]) {
                return Ok(decoded);
            }
        }
    }
    for skip in 1..=2usize {
        if bytes.len().saturating_sub(skip) <= 8 {
            break;
        }
        if let Ok(decoded) = try_decode_once(&bytes[skip..]) {
            return Ok(decoded);
        }
    }
    Err("flate decode failed".to_string())
}
