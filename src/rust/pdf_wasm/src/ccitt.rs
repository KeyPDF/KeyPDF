const CCITT_EOF: i32 = -1;
const TWO_DIM_PASS: i32 = 0;
const TWO_DIM_HORIZ: i32 = 1;
const TWO_DIM_VERT0: i32 = 2;
const TWO_DIM_VERTR1: i32 = 3;
const TWO_DIM_VERTL1: i32 = 4;
const TWO_DIM_VERTR2: i32 = 5;
const TWO_DIM_VERTL2: i32 = 6;
const TWO_DIM_VERTR3: i32 = 7;
const TWO_DIM_VERTL3: i32 = 8;

include!(concat!(env!("OUT_DIR"), "/ccitt_tables.rs"));

#[derive(Clone, Copy)]
pub struct CcittOptions {
    pub k: i32,
    pub end_of_line: bool,
    pub encoded_byte_align: bool,
    pub columns: usize,
    pub rows: usize,
    pub end_of_block: bool,
    pub black_is_1: bool,
}

struct SliceSource<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> SliceSource<'a> {
    fn next(&mut self) -> i32 {
        if self.offset < self.bytes.len() {
            let value = self.bytes[self.offset];
            self.offset += 1;
            value as i32
        } else {
            -1
        }
    }
}

struct CcittFaxDecoder<'a> {
    source: SliceSource<'a>,
    eof: bool,
    encoding: i32,
    eoline: bool,
    byte_align: bool,
    columns: usize,
    rows: usize,
    eoblock: bool,
    black: bool,
    coding_line: Vec<u32>,
    ref_line: Vec<u32>,
    coding_pos: usize,
    row: usize,
    next_line_2d: bool,
    input_bits: i32,
    input_buf: u32,
    output_bits: i32,
    rows_done: bool,
    err: bool,
}

impl<'a> CcittFaxDecoder<'a> {
    fn new(bytes: &'a [u8], options: CcittOptions) -> Self {
        let mut decoder = Self {
            source: SliceSource { bytes, offset: 0 },
            eof: false,
            encoding: options.k,
            eoline: options.end_of_line,
            byte_align: options.encoded_byte_align,
            columns: options.columns.max(1),
            rows: options.rows,
            eoblock: options.end_of_block,
            black: options.black_is_1,
            coding_line: vec![0; options.columns.max(1) + 1],
            ref_line: vec![0; options.columns.max(1) + 2],
            coding_pos: 0,
            row: 0,
            next_line_2d: options.k < 0,
            input_bits: 0,
            input_buf: 0,
            output_bits: 0,
            rows_done: false,
            err: false,
        };
        decoder.coding_line[0] = decoder.columns as u32;

        let mut code1 = decoder.look_bits(12);
        while code1 == 0 {
            decoder.eat_bits(1);
            code1 = decoder.look_bits(12);
        }
        if code1 == 1 {
            decoder.eat_bits(12);
        }
        if decoder.encoding > 0 {
            decoder.next_line_2d = decoder.look_bits(1) == 0;
            decoder.eat_bits(1);
        }
        decoder
    }

    fn read_next_char(&mut self) -> i32 {
        if self.eof {
            return -1;
        }
        let columns = self.columns as u32;

        if self.output_bits == 0 {
            if self.rows_done {
                self.eof = true;
            }
            if self.eof {
                return -1;
            }
            self.err = false;

            if self.next_line_2d {
                let mut i = 0usize;
                while self.coding_line[i] < columns {
                    self.ref_line[i] = self.coding_line[i];
                    i += 1;
                }
                self.ref_line[i] = columns;
                self.ref_line[i + 1] = columns;
                self.coding_line[0] = 0;
                self.coding_pos = 0;
                let mut ref_pos = 0usize;
                let mut black_pixels = 0u8;

                while self.coding_line[self.coding_pos] < columns {
                    match self.get_two_dim_code() {
                        TWO_DIM_PASS => {
                            self.add_pixels(self.ref_line[ref_pos + 1], black_pixels);
                            if self.ref_line[ref_pos + 1] < columns {
                                ref_pos += 2;
                            }
                        }
                        TWO_DIM_HORIZ => {
                            let mut code1 = 0i32;
                            let mut code2 = 0i32;
                            if black_pixels != 0 {
                                loop {
                                    let code3 = self.get_black_code();
                                    code1 += code3;
                                    if code3 < 64 {
                                        break;
                                    }
                                }
                                loop {
                                    let code3 = self.get_white_code();
                                    code2 += code3;
                                    if code3 < 64 {
                                        break;
                                    }
                                }
                            } else {
                                loop {
                                    let code3 = self.get_white_code();
                                    code1 += code3;
                                    if code3 < 64 {
                                        break;
                                    }
                                }
                                loop {
                                    let code3 = self.get_black_code();
                                    code2 += code3;
                                    if code3 < 64 {
                                        break;
                                    }
                                }
                            }
                            let base = self.coding_line[self.coding_pos] as i32;
                            self.add_pixels((base + code1).max(0) as u32, black_pixels);
                            if self.coding_line[self.coding_pos] < columns {
                                self.add_pixels((self.coding_line[self.coding_pos] as i32 + code2).max(0) as u32, black_pixels ^ 1);
                            }
                            while self.ref_line[ref_pos] <= self.coding_line[self.coding_pos] && self.ref_line[ref_pos] < columns {
                                ref_pos += 2;
                            }
                        }
                        TWO_DIM_VERTR3 => {
                            self.add_pixels((self.ref_line[ref_pos] as i32 + 3) as u32, black_pixels);
                            black_pixels ^= 1;
                            if self.coding_line[self.coding_pos] < columns {
                                ref_pos += 1;
                                while self.ref_line[ref_pos] <= self.coding_line[self.coding_pos]
                                    && self.ref_line[ref_pos] < columns
                                {
                                    ref_pos += 2;
                                }
                            }
                        }
                        TWO_DIM_VERTR2 => {
                            self.add_pixels((self.ref_line[ref_pos] as i32 + 2) as u32, black_pixels);
                            black_pixels ^= 1;
                            if self.coding_line[self.coding_pos] < columns {
                                ref_pos += 1;
                                while self.ref_line[ref_pos] <= self.coding_line[self.coding_pos]
                                    && self.ref_line[ref_pos] < columns
                                {
                                    ref_pos += 2;
                                }
                            }
                        }
                        TWO_DIM_VERTR1 => {
                            self.add_pixels((self.ref_line[ref_pos] as i32 + 1) as u32, black_pixels);
                            black_pixels ^= 1;
                            if self.coding_line[self.coding_pos] < columns {
                                ref_pos += 1;
                                while self.ref_line[ref_pos] <= self.coding_line[self.coding_pos]
                                    && self.ref_line[ref_pos] < columns
                                {
                                    ref_pos += 2;
                                }
                            }
                        }
                        TWO_DIM_VERT0 => {
                            self.add_pixels(self.ref_line[ref_pos], black_pixels);
                            black_pixels ^= 1;
                            if self.coding_line[self.coding_pos] < columns {
                                ref_pos += 1;
                                while self.ref_line[ref_pos] <= self.coding_line[self.coding_pos]
                                    && self.ref_line[ref_pos] < columns
                                {
                                    ref_pos += 2;
                                }
                            }
                        }
                        TWO_DIM_VERTL3 => {
                            self.add_pixels_neg(self.ref_line[ref_pos] as i32 - 3, black_pixels);
                            black_pixels ^= 1;
                            if self.coding_line[self.coding_pos] < columns {
                                if ref_pos > 0 {
                                    ref_pos -= 1;
                                } else {
                                    ref_pos += 1;
                                }
                                while self.ref_line[ref_pos] <= self.coding_line[self.coding_pos]
                                    && self.ref_line[ref_pos] < columns
                                {
                                    ref_pos += 2;
                                }
                            }
                        }
                        TWO_DIM_VERTL2 => {
                            self.add_pixels_neg(self.ref_line[ref_pos] as i32 - 2, black_pixels);
                            black_pixels ^= 1;
                            if self.coding_line[self.coding_pos] < columns {
                                if ref_pos > 0 {
                                    ref_pos -= 1;
                                } else {
                                    ref_pos += 1;
                                }
                                while self.ref_line[ref_pos] <= self.coding_line[self.coding_pos]
                                    && self.ref_line[ref_pos] < columns
                                {
                                    ref_pos += 2;
                                }
                            }
                        }
                        TWO_DIM_VERTL1 => {
                            self.add_pixels_neg(self.ref_line[ref_pos] as i32 - 1, black_pixels);
                            black_pixels ^= 1;
                            if self.coding_line[self.coding_pos] < columns {
                                if ref_pos > 0 {
                                    ref_pos -= 1;
                                } else {
                                    ref_pos += 1;
                                }
                                while self.ref_line[ref_pos] <= self.coding_line[self.coding_pos]
                                    && self.ref_line[ref_pos] < columns
                                {
                                    ref_pos += 2;
                                }
                            }
                        }
                        CCITT_EOF => {
                            self.add_pixels(columns, 0);
                            self.eof = true;
                        }
                        _ => {
                            self.add_pixels(columns, 0);
                            self.err = true;
                        }
                    }
                }
            } else {
                self.coding_line[0] = 0;
                self.coding_pos = 0;
                let mut black_pixels = 0u8;
                while self.coding_line[self.coding_pos] < columns {
                    let mut code1 = 0i32;
                    if black_pixels != 0 {
                        loop {
                            let code3 = self.get_black_code();
                            code1 += code3;
                            if code3 < 64 {
                                break;
                            }
                        }
                    } else {
                        loop {
                            let code3 = self.get_white_code();
                            code1 += code3;
                            if code3 < 64 {
                                break;
                            }
                        }
                    }
                    self.add_pixels((self.coding_line[self.coding_pos] as i32 + code1).max(0) as u32, black_pixels);
                    black_pixels ^= 1;
                }
            }

            let mut got_eol = false;
            if self.byte_align {
                self.input_bits &= !7;
            }

            if !self.eoblock && self.row == self.rows.saturating_sub(1) {
                self.rows_done = true;
            } else {
                let mut code1 = self.look_bits(12);
                if self.eoline {
                    while code1 != CCITT_EOF && code1 != 1 {
                        self.eat_bits(1);
                        code1 = self.look_bits(12);
                    }
                } else {
                    while code1 == 0 {
                        self.eat_bits(1);
                        code1 = self.look_bits(12);
                    }
                }
                if code1 == 1 {
                    self.eat_bits(12);
                    got_eol = true;
                } else if code1 == CCITT_EOF {
                    self.eof = true;
                }
            }

            if !self.eof && self.encoding > 0 && !self.rows_done {
                self.next_line_2d = self.look_bits(1) == 0;
                self.eat_bits(1);
            }

            if self.eoblock && got_eol && self.byte_align {
                let code1 = self.look_bits(12);
                if code1 == 1 {
                    self.eat_bits(12);
                    if self.encoding > 0 {
                        self.look_bits(1);
                        self.eat_bits(1);
                    }
                    if self.encoding >= 0 {
                        for _ in 0..4 {
                            self.look_bits(12);
                            self.eat_bits(12);
                            if self.encoding > 0 {
                                self.look_bits(1);
                                self.eat_bits(1);
                            }
                        }
                    }
                    self.eof = true;
                }
            } else if self.err && self.eoline {
                loop {
                    let code1 = self.look_bits(13);
                    if code1 == CCITT_EOF {
                        self.eof = true;
                        return -1;
                    }
                    if (code1 >> 1) == 1 {
                        if self.encoding > 0 {
                            self.eat_bits(12);
                            self.eat_bits(1);
                            self.next_line_2d = (code1 & 1) == 0;
                        } else {
                            self.eat_bits(12);
                        }
                        break;
                    }
                    self.eat_bits(1);
                }
            }

            self.output_bits = if self.coding_line[0] > 0 {
                self.coding_pos = 0;
                self.coding_line[0] as i32
            } else {
                self.coding_pos = 1;
                self.coding_line[1] as i32
            };
            self.row += 1;
        }

        let mut c: u8;
        if self.output_bits >= 8 {
            c = if (self.coding_pos & 1) != 0 { 0 } else { 0xff };
            self.output_bits -= 8;
            if self.output_bits == 0 && self.coding_line[self.coding_pos] < columns {
                self.coding_pos += 1;
                self.output_bits = (self.coding_line[self.coding_pos] - self.coding_line[self.coding_pos - 1]) as i32;
            }
        } else {
            let mut bits = 8i32;
            c = 0;
            while bits > 0 {
                if self.output_bits > bits {
                    c <<= bits as u8;
                    if (self.coding_pos & 1) == 0 {
                        c |= 0xff >> (8 - bits as u8);
                    }
                    self.output_bits -= bits;
                    bits = 0;
                } else {
                    c <<= self.output_bits.max(0) as u8;
                    if (self.coding_pos & 1) == 0 {
                        c |= 0xff >> (8 - self.output_bits.max(0) as u8);
                    }
                    bits -= self.output_bits;
                    self.output_bits = 0;
                    if self.coding_line[self.coding_pos] < columns {
                        self.coding_pos += 1;
                        self.output_bits = (self.coding_line[self.coding_pos] - self.coding_line[self.coding_pos - 1]) as i32;
                    } else if bits > 0 {
                        c <<= bits as u8;
                        bits = 0;
                    }
                }
            }
        }
        if self.black {
            c ^= 0xff;
        }
        c as i32
    }

    fn add_pixels(&mut self, mut a1: u32, black_pixels: u8) {
        let mut coding_pos = self.coding_pos;
        if a1 > self.coding_line[coding_pos] {
            if a1 > self.columns as u32 {
                self.err = true;
                a1 = self.columns as u32;
            }
            if ((coding_pos & 1) as u8) ^ black_pixels != 0 {
                coding_pos += 1;
            }
            self.coding_line[coding_pos] = a1;
        }
        self.coding_pos = coding_pos;
    }

    fn add_pixels_neg(&mut self, mut a1: i32, black_pixels: u8) {
        let mut coding_pos = self.coding_pos;
        if a1 > self.coding_line[coding_pos] as i32 {
            if a1 > self.columns as i32 {
                self.err = true;
                a1 = self.columns as i32;
            }
            if ((coding_pos & 1) as u8) ^ black_pixels != 0 {
                coding_pos += 1;
            }
            self.coding_line[coding_pos] = a1 as u32;
        } else if a1 < self.coding_line[coding_pos] as i32 {
            if a1 < 0 {
                self.err = true;
                a1 = 0;
            }
            while coding_pos > 0 && a1 < self.coding_line[coding_pos - 1] as i32 {
                coding_pos -= 1;
            }
            self.coding_line[coding_pos] = a1 as u32;
        }
        self.coding_pos = coding_pos;
    }

    fn find_table_code(&mut self, start: usize, end: usize, table: &[(i16, i16)], limit: usize) -> (bool, i32, bool) {
        for bits in start..=end {
            let mut code = self.look_bits(bits as i32);
            if code == CCITT_EOF {
                return (true, 1, false);
            }
            if bits < end {
                code <<= (end - bits) as i32;
            }
            if limit == 0 || code as usize >= limit {
                let index = code as usize - limit;
                if let Some(&(width, value)) = table.get(index) {
                    if width as usize == bits {
                        self.eat_bits(bits as i32);
                        return (true, value as i32, true);
                    }
                }
            }
        }
        (false, 0, false)
    }

    fn get_two_dim_code(&mut self) -> i32 {
        if self.eoblock {
            let code = self.look_bits(7);
            if code < 0 {
                return CCITT_EOF;
            }
            if let Some(&(width, value)) = TWO_DIM_TABLE.get(code as usize) {
                if width > 0 {
                    self.eat_bits(width as i32);
                    return value as i32;
                }
            }
        } else {
            let result = self.find_table_code(1, 7, TWO_DIM_TABLE, 0);
            if result.0 && result.2 {
                return result.1;
            }
        }
        CCITT_EOF
    }

    fn get_white_code(&mut self) -> i32 {
        if self.eoblock {
            let code = self.look_bits(12);
            if code == CCITT_EOF {
                return 1;
            }
            let entry = if (code >> 5) == 0 {
                WHITE_TABLE1.get(code as usize)
            } else {
                WHITE_TABLE2.get((code >> 3) as usize)
            };
            if let Some(&(width, value)) = entry {
                if width > 0 {
                    self.eat_bits(width as i32);
                    return value as i32;
                }
            }
        } else {
            let result = self.find_table_code(1, 9, WHITE_TABLE2, 0);
            if result.0 {
                return result.1;
            }
            let result = self.find_table_code(11, 12, WHITE_TABLE1, 0);
            if result.0 {
                return result.1;
            }
        }
        self.eat_bits(1);
        1
    }

    fn get_black_code(&mut self) -> i32 {
        if self.eoblock {
            let code = self.look_bits(13);
            if code == CCITT_EOF {
                return 1;
            }
            let entry = if (code >> 7) == 0 {
                BLACK_TABLE1.get(code as usize)
            } else if (code >> 9) == 0 && (code >> 7) != 0 {
                BLACK_TABLE2.get(((code >> 1) - 64) as usize)
            } else {
                BLACK_TABLE3.get((code >> 7) as usize)
            };
            if let Some(&(width, value)) = entry {
                if width > 0 {
                    self.eat_bits(width as i32);
                    return value as i32;
                }
            }
        } else {
            let result = self.find_table_code(2, 6, BLACK_TABLE3, 0);
            if result.0 {
                return result.1;
            }
            let result = self.find_table_code(7, 12, BLACK_TABLE2, 64);
            if result.0 {
                return result.1;
            }
            let result = self.find_table_code(10, 13, BLACK_TABLE1, 0);
            if result.0 {
                return result.1;
            }
        }
        self.eat_bits(1);
        1
    }

    fn look_bits(&mut self, n: i32) -> i32 {
        while self.input_bits < n {
            let c = self.source.next();
            if c == -1 {
                if self.input_bits == 0 {
                    return CCITT_EOF;
                }
                return ((self.input_buf << (n - self.input_bits)) & (0xffff >> (16 - n))) as i32;
            }
            self.input_buf = (self.input_buf << 8) | c as u32;
            self.input_bits += 8;
        }
        ((self.input_buf >> (self.input_bits - n)) & (0xffff >> (16 - n))) as i32
    }

    fn eat_bits(&mut self, n: i32) {
        self.input_bits -= n;
        if self.input_bits < 0 {
            self.input_bits = 0;
        }
    }
}

pub fn decode_ccitt(bytes: &[u8], options: CcittOptions) -> Result<Vec<u8>, String> {
    let bytes_per_row = options.columns.div_ceil(8);
    let total = bytes_per_row.saturating_mul(options.rows);
    let mut output = vec![0u8; total];
    let mut decoder = CcittFaxDecoder::new(bytes, options);
    for byte in &mut output {
        let value = decoder.read_next_char();
        *byte = if value < 0 { 0 } else { value as u8 };
    }
    Ok(output)
}
