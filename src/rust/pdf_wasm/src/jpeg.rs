const MARKER_SOI: u16 = 0xffd8;
const MARKER_SOF0: u16 = 0xffc0;
const MARKER_DHT: u16 = 0xffc4;
const MARKER_DQT: u16 = 0xffdb;
const MARKER_DRI: u16 = 0xffdd;
const MARKER_SOS: u16 = 0xffda;
const MARKER_RST0: u16 = 0xffd0;
const MARKER_RST7: u16 = 0xffd7;
const MARKER_APP14: u16 = 0xffee;
const MARKER_EOI: u16 = 0xffd9;

const ZIGZAG: [usize; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33,
    40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43,
    36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53,
    60, 61, 54, 47, 55, 62, 63,
];

const IDCT_C1: i32 = 4017;
const IDCT_C2: i32 = 799;
const IDCT_C3: i32 = 3406;
const IDCT_C4: i32 = 2276;
const IDCT_C5: i32 = 1567;
const IDCT_C6: i32 = 3784;
const IDCT_C7: i32 = 5793;
const IDCT_C8: i32 = 2896;

#[derive(Clone, Copy)]
pub struct JpegInfo {
    pub width: u32,
    pub height: u32,
    pub components: u32,
    pub adobe_transform: i32,
}

pub struct JpegRaw {
    pub info: JpegInfo,
    pub data: Vec<u8>,
}

#[derive(Clone)]
struct HuffmanTable {
    max_code: [i32; 16],
    min_code: [i32; 16],
    val_ptr: [i32; 16],
    symbols: Vec<u8>,
    lookup: [i16; 256],
}

#[derive(Clone)]
struct Component {
    id: u8,
    h: usize,
    v: usize,
    qt_id: usize,
    dc_table_id: usize,
    ac_table_id: usize,
    blocks_per_line: usize,
    blocks_per_column: usize,
    blocks: Vec<[i32; 64]>,
}

#[derive(Clone, Copy)]
struct AdobeInfo {
    transform_code: i32,
}

struct JpegDecoder<'a> {
    data: &'a [u8],
    offset: usize,
    width: usize,
    height: usize,
    components: Vec<Component>,
    quant_tables: Vec<Option<[u16; 64]>>,
    huffman_dc: Vec<Option<HuffmanTable>>,
    huffman_ac: Vec<Option<HuffmanTable>>,
    restart_interval: usize,
    adobe: Option<AdobeInfo>,
    bit_buffer: u32,
    bit_count: i32,
    mcus_per_line: usize,
    mcus_per_column: usize,
    idct_temp: [i32; 64],
}

impl<'a> JpegDecoder<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            offset: 0,
            width: 0,
            height: 0,
            components: Vec::new(),
            quant_tables: vec![None; 4],
            huffman_dc: vec![None; 4],
            huffman_ac: vec![None; 4],
            restart_interval: 0,
            adobe: None,
            bit_buffer: 0,
            bit_count: 0,
            mcus_per_line: 0,
            mcus_per_column: 0,
            idct_temp: [0; 64],
        }
    }

    fn decode(mut self) -> Result<JpegRaw, String> {
        if self.read_u16()? != MARKER_SOI {
            return Err("Not a valid JPEG file".to_string());
        }
        loop {
            if self.offset >= self.data.len() {
                break;
            }
            let marker = self.read_marker()?;
            if marker == MARKER_EOI {
                break;
            }
            match marker {
                MARKER_SOF0 => self.parse_sof()?,
                MARKER_DHT => self.parse_dht()?,
                MARKER_DQT => self.parse_dqt()?,
                MARKER_DRI => self.parse_dri()?,
                MARKER_SOS => {
                    self.parse_sos()?;
                    return self.build_output();
                }
                MARKER_APP14 => self.parse_app14()?,
                _ => {
                    if (0xffc0..=0xffcf).contains(&marker) && marker != MARKER_DHT && marker != 0xffc8 {
                        return Err("Unsupported JPEG type".to_string());
                    }
                    self.skip_segment()?;
                }
            }
        }
        Err("No image data found".to_string())
    }

    fn read_u8(&mut self) -> Result<u8, String> {
        if self.offset >= self.data.len() {
            return Err("unexpected end of JPEG data".to_string());
        }
        let value = self.data[self.offset];
        self.offset += 1;
        Ok(value)
    }

    fn read_u16(&mut self) -> Result<u16, String> {
        let high = self.read_u8()? as u16;
        let low = self.read_u8()? as u16;
        Ok((high << 8) | low)
    }

    fn read_marker(&mut self) -> Result<u16, String> {
        let mut byte = self.read_u8()?;
        while byte != 0xff {
            byte = self.read_u8()?;
        }
        while byte == 0xff {
            byte = self.read_u8()?;
        }
        Ok(0xff00 | byte as u16)
    }

    fn skip_segment(&mut self) -> Result<(), String> {
        let length = self.read_u16()? as usize;
        if length < 2 || self.offset + length - 2 > self.data.len() {
            return Err("invalid JPEG segment length".to_string());
        }
        self.offset += length - 2;
        Ok(())
    }

    fn parse_sof(&mut self) -> Result<(), String> {
        let _length = self.read_u16()? as usize;
        let _precision = self.read_u8()?;
        self.height = self.read_u16()? as usize;
        self.width = self.read_u16()? as usize;
        let num_components = self.read_u8()? as usize;

        self.components.clear();
        let mut max_h = 0usize;
        let mut max_v = 0usize;

        for _ in 0..num_components {
            let id = self.read_u8()?;
            let sampling = self.read_u8()?;
            let h = (sampling >> 4) as usize;
            let v = (sampling & 0x0f) as usize;
            let qt_id = self.read_u8()? as usize;
            max_h = max_h.max(h);
            max_v = max_v.max(v);
            self.components.push(Component {
                id,
                h,
                v,
                qt_id,
                dc_table_id: 0,
                ac_table_id: 0,
                blocks_per_line: 0,
                blocks_per_column: 0,
                blocks: Vec::new(),
            });
        }

        let mcu_width = max_h * 8;
        let mcu_height = max_v * 8;
        self.mcus_per_line = self.width.div_ceil(mcu_width);
        self.mcus_per_column = self.height.div_ceil(mcu_height);

        for component in &mut self.components {
            component.blocks_per_line = self.mcus_per_line * component.h;
            component.blocks_per_column = self.mcus_per_column * component.v;
            let total = component.blocks_per_line * component.blocks_per_column;
            component.blocks = vec![[0; 64]; total];
        }
        Ok(())
    }

    fn parse_dqt(&mut self) -> Result<(), String> {
        let mut length = self.read_u16()? as i32 - 2;
        while length > 0 {
            let info = self.read_u8()?;
            let table_id = (info & 0x0f) as usize;
            let precision = info >> 4;
            let mut table = [0u16; 64];
            for i in 0..64 {
                table[ZIGZAG[i]] = if precision != 0 {
                    self.read_u16()?
                } else {
                    self.read_u8()? as u16
                };
            }
            if table_id >= self.quant_tables.len() {
                self.quant_tables.resize(table_id + 1, None);
            }
            self.quant_tables[table_id] = Some(table);
            length -= 65 + if precision != 0 { 64 } else { 0 };
        }
        Ok(())
    }

    fn parse_dht(&mut self) -> Result<(), String> {
        let mut length = self.read_u16()? as i32 - 2;
        while length > 0 {
            let info = self.read_u8()?;
            let table_id = (info & 0x0f) as usize;
            let table_class = info >> 4;
            let mut code_lengths = [0u8; 16];
            let mut total_symbols = 0usize;
            for item in &mut code_lengths {
                *item = self.read_u8()?;
                total_symbols += *item as usize;
            }
            let mut symbols = vec![0u8; total_symbols];
            for symbol in &mut symbols {
                *symbol = self.read_u8()?;
            }
            let table = Self::build_fast_huffman_table(&code_lengths, &symbols);
            if table_class == 0 {
                if table_id >= self.huffman_dc.len() {
                    self.huffman_dc.resize(table_id + 1, None);
                }
                self.huffman_dc[table_id] = Some(table);
            } else {
                if table_id >= self.huffman_ac.len() {
                    self.huffman_ac.resize(table_id + 1, None);
                }
                self.huffman_ac[table_id] = Some(table);
            }
            length -= 17 + total_symbols as i32;
        }
        Ok(())
    }

    fn build_fast_huffman_table(code_lengths: &[u8; 16], symbols: &[u8]) -> HuffmanTable {
        let mut max_code = [-1; 16];
        let mut min_code = [0; 16];
        let mut val_ptr = [0; 16];
        let mut lookup = [-1; 256];
        let mut code = 0i32;
        let mut symbol_index = 0usize;
        for i in 0..16 {
            if code_lengths[i] != 0 {
                val_ptr[i] = symbol_index as i32;
                min_code[i] = code;
                if i < 8 {
                    let shift = 8 - i - 1;
                    for j in 0..code_lengths[i] as usize {
                        let value = symbols[symbol_index + j] as i16;
                        let base_code = (code as usize + j) << shift;
                        let range = 1usize << shift;
                        for k in 0..range {
                            lookup[base_code + k] = (((i as i16) << 8) | value) as i16;
                        }
                    }
                }
                symbol_index += code_lengths[i] as usize;
                code += code_lengths[i] as i32;
                max_code[i] = code - 1;
            }
            code <<= 1;
        }
        HuffmanTable {
            max_code,
            min_code,
            val_ptr,
            symbols: symbols.to_vec(),
            lookup,
        }
    }

    fn parse_dri(&mut self) -> Result<(), String> {
        let _length = self.read_u16()?;
        self.restart_interval = self.read_u16()? as usize;
        Ok(())
    }

    fn parse_app14(&mut self) -> Result<(), String> {
        let length = self.read_u16()? as usize;
        if self.offset + length - 2 > self.data.len() {
            return Err("invalid APP14 segment".to_string());
        }
        let start = self.offset;
        if self.offset + 5 <= self.data.len() && &self.data[self.offset..self.offset + 5] == b"Adobe" {
            self.offset += 5;
            let _version = self.read_u16()?;
            let _flags0 = self.read_u16()?;
            let _flags1 = self.read_u16()?;
            let transform_code = self.read_u8()? as i32;
            self.adobe = Some(AdobeInfo { transform_code });
        }
        self.offset = start + length - 2;
        Ok(())
    }

    fn parse_sos(&mut self) -> Result<(), String> {
        let _length = self.read_u16()?;
        let num_components = self.read_u8()? as usize;
        let mut component_indices = Vec::new();
        for _ in 0..num_components {
            let id = self.read_u8()?;
            let tables = self.read_u8()?;
            if let Some(index) = self.components.iter().position(|component| component.id == id) {
                self.components[index].dc_table_id = (tables >> 4) as usize;
                self.components[index].ac_table_id = (tables & 0x0f) as usize;
                component_indices.push(index);
            }
        }
        self.read_u8()?;
        self.read_u8()?;
        self.read_u8()?;
        self.decode_scan(&component_indices)
    }

    fn decode_scan(&mut self, component_indices: &[usize]) -> Result<(), String> {
        self.bit_buffer = 0;
        self.bit_count = 0;
        let mut dc_prev = vec![0i32; component_indices.len()];
        let total_mcus = self.mcus_per_line * self.mcus_per_column;

        for mcu in 0..total_mcus {
            if self.restart_interval != 0 && mcu > 0 && mcu % self.restart_interval == 0 {
                self.bit_buffer = 0;
                self.bit_count = 0;
                dc_prev.fill(0);
                let marker = self.read_marker()?;
                if !(MARKER_RST0..=MARKER_RST7).contains(&marker) {
                    self.offset = self.offset.saturating_sub(2);
                }
            }

            let mcu_row = mcu / self.mcus_per_line;
            let mcu_col = mcu % self.mcus_per_line;

            for (component_list_index, component_index) in component_indices.iter().copied().enumerate() {
                let (h, v, blocks_per_line, dc_table_id, ac_table_id, qt_id) = {
                    let component = &self.components[component_index];
                    (
                        component.h,
                        component.v,
                        component.blocks_per_line,
                        component.dc_table_id,
                        component.ac_table_id,
                        component.qt_id,
                    )
                };
                let dc_table = self.huffman_dc.get(dc_table_id).and_then(|entry| entry.as_ref()).cloned().ok_or_else(|| "missing JPEG DC Huffman table".to_string())?;
                let ac_table = self.huffman_ac.get(ac_table_id).and_then(|entry| entry.as_ref()).cloned().ok_or_else(|| "missing JPEG AC Huffman table".to_string())?;
                let qt = self.quant_tables.get(qt_id).and_then(|entry| *entry).ok_or_else(|| "missing JPEG quantization table".to_string())?;

                for vv in 0..v {
                    for hh in 0..h {
                        let block_row = mcu_row * v + vv;
                        let block_col = mcu_col * h + hh;
                        let block_index = block_row * blocks_per_line + block_col;
                        if block_index < self.components[component_index].blocks.len() {
                            let mut block = self.components[component_index].blocks[block_index];
                            self.decode_block(&mut block, &dc_table, &ac_table, &qt, &mut dc_prev, component_list_index)?;
                            self.components[component_index].blocks[block_index] = block;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn decode_block(
        &mut self,
        block: &mut [i32; 64],
        dc_table: &HuffmanTable,
        ac_table: &HuffmanTable,
        qt: &[u16; 64],
        dc_prev: &mut [i32],
        component_index: usize,
    ) -> Result<(), String> {
        block.fill(0);
        let dc_code = self.decode_huffman(dc_table)? as usize;
        let dc_diff = if dc_code != 0 { self.receive_bits(dc_code)? } else { 0 };
        dc_prev[component_index] += dc_diff;
        block[0] = dc_prev[component_index];

        let mut k = 1usize;
        while k < 64 {
            let ac_code = self.decode_huffman(ac_table)? as usize;
            if ac_code == 0 {
                break;
            }
            let run = ac_code >> 4;
            let size = ac_code & 0x0f;
            if size == 0 {
                if run != 15 {
                    break;
                }
                k += 16;
            } else {
                k += run;
                if k < 64 {
                    let index = ZIGZAG[k];
                    block[index] = self.receive_bits(size)?;
                    k += 1;
                }
            }
        }
        self.fast_idct(block, qt);
        Ok(())
    }

    fn decode_huffman(&mut self, table: &HuffmanTable) -> Result<u8, String> {
        self.ensure_bits(8)?;
        let peek = ((self.bit_buffer >> (self.bit_count - 8)) & 0xff) as usize;
        let lookup_value = table.lookup[peek];
        if lookup_value >= 0 {
            let len = ((lookup_value >> 8) + 1) as i32;
            let value = (lookup_value & 0xff) as u8;
            self.bit_count -= len;
            return Ok(value);
        }
        for i in 0..16usize {
            self.ensure_bits(i as i32 + 1)?;
            let code = ((self.bit_buffer >> (self.bit_count - i as i32 - 1)) & ((1u32 << (i + 1)) - 1)) as i32;
            if table.max_code[i] >= 0 && code <= table.max_code[i] {
                self.bit_count -= i as i32 + 1;
                let index = table.val_ptr[i] + code - table.min_code[i];
                return table.symbols.get(index as usize).copied().ok_or_else(|| "invalid JPEG Huffman symbol index".to_string());
            }
        }
        Err("Invalid Huffman code".to_string())
    }

    fn ensure_bits(&mut self, count: i32) -> Result<(), String> {
        while self.bit_count < count {
            let mut byte = self.read_u8()?;
            if byte == 0xff {
                let next = self.read_u8()?;
                if next != 0x00 {
                    self.offset = self.offset.saturating_sub(2);
                    byte = 0;
                }
            }
            self.bit_buffer = (self.bit_buffer << 8) | byte as u32;
            self.bit_count += 8;
        }
        Ok(())
    }

    fn receive_bits(&mut self, count: usize) -> Result<i32, String> {
        self.ensure_bits(count as i32)?;
        let value = ((self.bit_buffer >> (self.bit_count - count as i32)) & ((1u32 << count) - 1)) as i32;
        self.bit_count -= count as i32;
        if value < (1 << (count - 1)) {
            Ok(value - (1 << count) + 1)
        } else {
            Ok(value)
        }
    }

    fn fast_idct(&mut self, block: &mut [i32; 64], qt: &[u16; 64]) {
        for index in 0..64 {
            self.idct_temp[index] = block[index] * qt[index] as i32;
        }

        for row in 0..8 {
            let p = row * 8;
            if self.idct_temp[p + 1] != 0
                || self.idct_temp[p + 2] != 0
                || self.idct_temp[p + 3] != 0
                || self.idct_temp[p + 4] != 0
                || self.idct_temp[p + 5] != 0
                || self.idct_temp[p + 6] != 0
                || self.idct_temp[p + 7] != 0
            {
                let mut u = (IDCT_C7 * self.idct_temp[p] + 128) >> 8;
                let mut m = (IDCT_C7 * self.idct_temp[p + 4] + 128) >> 8;
                let mut d = self.idct_temp[p + 2];
                let mut q = self.idct_temp[p + 6];
                let mut v = (IDCT_C8 * (self.idct_temp[p + 1] - self.idct_temp[p + 7]) + 128) >> 8;
                let mut g = (IDCT_C8 * (self.idct_temp[p + 1] + self.idct_temp[p + 7]) + 128) >> 8;
                let mut w = self.idct_temp[p + 3] << 4;
                let mut b = self.idct_temp[p + 5] << 4;

                let mut y = (u - m + 1) >> 1;
                u = (u + m + 1) >> 1;
                m = y;

                y = (d * IDCT_C6 + q * IDCT_C5 + 128) >> 8;
                d = (d * IDCT_C5 - q * IDCT_C6 + 128) >> 8;
                q = y;

                y = (v - b + 1) >> 1;
                v = (v + b + 1) >> 1;
                b = y;

                y = (g + w + 1) >> 1;
                w = (g - w + 1) >> 1;
                g = y;

                y = (u - q + 1) >> 1;
                u = (u + q + 1) >> 1;
                q = y;

                y = (m - d + 1) >> 1;
                m = (m + d + 1) >> 1;
                d = y;

                y = (v * IDCT_C4 + g * IDCT_C3 + 2048) >> 12;
                v = (v * IDCT_C3 - g * IDCT_C4 + 2048) >> 12;
                g = y;

                y = (w * IDCT_C2 + b * IDCT_C1 + 2048) >> 12;
                w = (w * IDCT_C1 - b * IDCT_C2 + 2048) >> 12;
                b = y;

                self.idct_temp[p] = u + g;
                self.idct_temp[p + 7] = u - g;
                self.idct_temp[p + 1] = m + b;
                self.idct_temp[p + 6] = m - b;
                self.idct_temp[p + 2] = d + w;
                self.idct_temp[p + 5] = d - w;
                self.idct_temp[p + 3] = q + v;
                self.idct_temp[p + 4] = q - v;
            } else {
                let y = (IDCT_C7 * self.idct_temp[p] + 512) >> 10;
                for index in 0..8 {
                    self.idct_temp[p + index] = y;
                }
            }
        }

        for column in 0..8 {
            if self.idct_temp[column + 8] != 0
                || self.idct_temp[column + 16] != 0
                || self.idct_temp[column + 24] != 0
                || self.idct_temp[column + 32] != 0
                || self.idct_temp[column + 40] != 0
                || self.idct_temp[column + 48] != 0
                || self.idct_temp[column + 56] != 0
            {
                let mut u = (IDCT_C7 * self.idct_temp[column] + 2048) >> 12;
                let mut m = (IDCT_C7 * self.idct_temp[column + 32] + 2048) >> 12;
                let mut d = self.idct_temp[column + 16];
                let mut q = self.idct_temp[column + 48];
                let mut v = (IDCT_C8 * (self.idct_temp[column + 8] - self.idct_temp[column + 56]) + 2048) >> 12;
                let mut g = (IDCT_C8 * (self.idct_temp[column + 8] + self.idct_temp[column + 56]) + 2048) >> 12;
                let mut w = self.idct_temp[column + 24];
                let mut b = self.idct_temp[column + 40];

                let mut y = (u - m + 1) >> 1;
                u = (u + m + 1) >> 1;
                m = y;

                y = (d * IDCT_C6 + q * IDCT_C5 + 2048) >> 12;
                d = (d * IDCT_C5 - q * IDCT_C6 + 2048) >> 12;
                q = y;

                y = (v - b + 1) >> 1;
                v = (v + b + 1) >> 1;
                b = y;

                y = (g + w + 1) >> 1;
                w = (g - w + 1) >> 1;
                g = y;

                y = (u - q + 1) >> 1;
                u = (u + q + 1) >> 1;
                q = y;

                y = (m - d + 1) >> 1;
                m = (m + d + 1) >> 1;
                d = y;

                y = (v * IDCT_C4 + g * IDCT_C3 + 2048) >> 12;
                v = (v * IDCT_C3 - g * IDCT_C4 + 2048) >> 12;
                g = y;

                y = (w * IDCT_C2 + b * IDCT_C1 + 2048) >> 12;
                w = (w * IDCT_C1 - b * IDCT_C2 + 2048) >> 12;
                b = y;

                self.idct_temp[column] = u + g;
                self.idct_temp[column + 56] = u - g;
                self.idct_temp[column + 8] = m + b;
                self.idct_temp[column + 48] = m - b;
                self.idct_temp[column + 16] = d + w;
                self.idct_temp[column + 40] = d - w;
                self.idct_temp[column + 24] = q + v;
                self.idct_temp[column + 32] = q - v;
            } else {
                let y = (IDCT_C7 * self.idct_temp[column] + 8192) >> 14;
                for index in 0..8 {
                    self.idct_temp[column + index * 8] = y;
                }
            }
        }

        for index in 0..64 {
            let value = 128 + ((self.idct_temp[index] + 8) >> 4);
            block[index] = value.clamp(0, 255);
        }
    }

    fn build_output(self) -> Result<JpegRaw, String> {
        let components = self.components.len();
        let mut data = vec![0u8; self.width * self.height * components];
        let max_h = self.components.iter().map(|component| component.h).max().unwrap_or(1);
        let max_v = self.components.iter().map(|component| component.v).max().unwrap_or(1);
        let all_same = self.components.iter().all(|component| component.h == max_h && component.v == max_v);

        if all_same && max_h == 1 && max_v == 1 {
            for y in 0..self.height {
                let block_y = y / 8;
                let by = y % 8;
                for x in 0..self.width {
                    let block_x = x / 8;
                    let bx = x % 8;
                    let pixel_offset = (y * self.width + x) * components;
                    for (component_index, component) in self.components.iter().enumerate() {
                        let block_index = block_y * component.blocks_per_line + block_x;
                        data[pixel_offset + component_index] = if let Some(block) = component.blocks.get(block_index) {
                            block[by * 8 + bx] as u8
                        } else {
                            128
                        };
                    }
                }
            }
        } else {
            #[derive(Clone, Copy)]
            struct CompInfo {
                sample_width: usize,
                sample_height: usize,
                scale_x: f32,
                scale_y: f32,
            }
            let infos: Vec<_> = self
                .components
                .iter()
                .map(|component| CompInfo {
                    sample_width: component.blocks_per_line * 8,
                    sample_height: component.blocks_per_column * 8,
                    scale_x: (component.blocks_per_line * 8) as f32 / self.width as f32,
                    scale_y: (component.blocks_per_column * 8) as f32 / self.height as f32,
                })
                .collect();

            let sample_at = |component: &Component, info: CompInfo, sx: i32, sy: i32| -> u8 {
                let x = sx.clamp(0, info.sample_width.saturating_sub(1) as i32) as usize;
                let y = sy.clamp(0, info.sample_height.saturating_sub(1) as i32) as usize;
                let block_x = x >> 3;
                let block_y = y >> 3;
                let bx = x & 7;
                let by = y & 7;
                let block_index = block_y * component.blocks_per_line + block_x;
                component
                    .blocks
                    .get(block_index)
                    .map(|block| block[by * 8 + bx] as u8)
                    .unwrap_or(128)
            };

            for y in 0..self.height {
                for x in 0..self.width {
                    let pixel_offset = (y * self.width + x) * components;
                    for component_index in 0..components {
                        let component = &self.components[component_index];
                        let info = infos[component_index];
                        let sx = (x as f32 + 0.5) * info.scale_x - 0.5;
                        let sy = (y as f32 + 0.5) * info.scale_y - 0.5;
                        let x0 = sx.floor() as i32;
                        let y0 = sy.floor() as i32;
                        let x1 = x0 + 1;
                        let y1 = y0 + 1;
                        let dx = sx - x0 as f32;
                        let dy = sy - y0 as f32;
                        let s00 = sample_at(component, info, x0, y0) as f32;
                        let s10 = sample_at(component, info, x1, y0) as f32;
                        let s01 = sample_at(component, info, x0, y1) as f32;
                        let s11 = sample_at(component, info, x1, y1) as f32;
                        let s0 = s00 + (s10 - s00) * dx;
                        let s1 = s01 + (s11 - s01) * dx;
                        let value = (s0 + (s1 - s0) * dy).clamp(0.0, 255.0);
                        data[pixel_offset + component_index] = value as u8;
                    }
                }
            }
        }

        Ok(JpegRaw {
            info: JpegInfo {
                width: self.width as u32,
                height: self.height as u32,
                components: components as u32,
                adobe_transform: self.adobe.map(|info| info.transform_code).unwrap_or(-1),
            },
            data,
        })
    }
}

pub fn decode_jpeg_raw(bytes: &[u8]) -> Result<JpegRaw, String> {
    JpegDecoder::new(bytes).decode()
}
