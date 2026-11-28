// AES-256 implementation from scratch (FIPS-197)
// No external dependencies

const SBOX: [u8; 256] = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
];

const INV_SBOX: [u8; 256] = [
    0x52, 0x09, 0x6a, 0xd5, 0x30, 0x36, 0xa5, 0x38, 0xbf, 0x40, 0xa3, 0x9e, 0x81, 0xf3, 0xd7, 0xfb,
    0x7c, 0xe3, 0x39, 0x82, 0x9b, 0x2f, 0xff, 0x87, 0x34, 0x8e, 0x43, 0x44, 0xc4, 0xde, 0xe9, 0xcb,
    0x54, 0x7b, 0x94, 0x32, 0xa6, 0xc2, 0x23, 0x3d, 0xee, 0x4c, 0x95, 0x0b, 0x42, 0xfa, 0xc3, 0x4e,
    0x08, 0x2e, 0xa1, 0x66, 0x28, 0xd9, 0x24, 0xb2, 0x76, 0x5b, 0xa2, 0x49, 0x6d, 0x8b, 0xd1, 0x25,
    0x72, 0xf8, 0xf6, 0x64, 0x86, 0x68, 0x98, 0x16, 0xd4, 0xa4, 0x5c, 0xcc, 0x5d, 0x65, 0xb6, 0x92,
    0x6c, 0x70, 0x48, 0x50, 0xfd, 0xed, 0xb9, 0xda, 0x5e, 0x15, 0x46, 0x57, 0xa7, 0x8d, 0x9d, 0x84,
    0x90, 0xd8, 0xab, 0x00, 0x8c, 0xbc, 0xd3, 0x0a, 0xf7, 0xe4, 0x58, 0x05, 0xb8, 0xb3, 0x45, 0x06,
    0xd0, 0x2c, 0x1e, 0x8f, 0xca, 0x3f, 0x0f, 0x02, 0xc1, 0xaf, 0xbd, 0x03, 0x01, 0x13, 0x8a, 0x6b,
    0x3a, 0x91, 0x11, 0x41, 0x4f, 0x67, 0xdc, 0xea, 0x97, 0xf2, 0xcf, 0xce, 0xf0, 0xb4, 0xe6, 0x73,
    0x96, 0xac, 0x74, 0x22, 0xe7, 0xad, 0x35, 0x85, 0xe2, 0xf9, 0x37, 0xe8, 0x1c, 0x75, 0xdf, 0x6e,
    0x47, 0xf1, 0x1a, 0x71, 0x1d, 0x29, 0xc5, 0x89, 0x6f, 0xb7, 0x62, 0x0e, 0xaa, 0x18, 0xbe, 0x1b,
    0xfc, 0x56, 0x3e, 0x4b, 0xc6, 0xd2, 0x79, 0x20, 0x9a, 0xdb, 0xc0, 0xfe, 0x78, 0xcd, 0x5a, 0xf4,
    0x1f, 0xdd, 0xa8, 0x33, 0x88, 0x07, 0xc7, 0x31, 0xb1, 0x12, 0x10, 0x59, 0x27, 0x80, 0xec, 0x5f,
    0x60, 0x51, 0x7f, 0xa9, 0x19, 0xb5, 0x4a, 0x0d, 0x2d, 0xe5, 0x7a, 0x9f, 0x93, 0xc9, 0x9c, 0xef,
    0xa0, 0xe0, 0x3b, 0x4d, 0xae, 0x2a, 0xf5, 0xb0, 0xc8, 0xeb, 0xbb, 0x3c, 0x83, 0x53, 0x99, 0x61,
    0x17, 0x2b, 0x04, 0x7e, 0xba, 0x77, 0xd6, 0x26, 0xe1, 0x69, 0x14, 0x63, 0x55, 0x21, 0x0c, 0x7d,
];

const RCON: [u8; 15] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36, 0x6c, 0xd8, 0xab, 0x4d, 0x9a];

// Galois Field multiplication by 2
fn gf_mul_2(b: u8) -> u8 {
    if b & 0x80 != 0 {
        (b << 1) ^ 0x1b
    } else {
        b << 1
    }
}

// Galois Field multiplication
fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut result = 0u8;
    for _ in 0..8 {
        if b & 1 != 0 {
            result ^= a;
        }
        let high_bit_set = a & 0x80 != 0;
        a <<= 1;
        if high_bit_set {
            a ^= 0x1b;
        }
        b >>= 1;
    }
    result
}

type State = [[u8; 4]; 4];

fn sub_bytes(state: &mut State) {
    for row in state.iter_mut() {
        for byte in row.iter_mut() {
            *byte = SBOX[*byte as usize];
        }
    }
}

fn inv_sub_bytes(state: &mut State) {
    for row in state.iter_mut() {
        for byte in row.iter_mut() {
            *byte = INV_SBOX[*byte as usize];
        }
    }
}

fn shift_rows(state: &mut State) {
    // Row 0: no shift
    // Row 1: shift left by 1
    state[1].rotate_left(1);
    // Row 2: shift left by 2
    state[2].rotate_left(2);
    // Row 3: shift left by 3
    state[3].rotate_left(3);
}

fn inv_shift_rows(state: &mut State) {
    // Row 0: no shift
    // Row 1: shift right by 1
    state[1].rotate_right(1);
    // Row 2: shift right by 2
    state[2].rotate_right(2);
    // Row 3: shift right by 3
    state[3].rotate_right(3);
}

fn mix_columns(state: &mut State) {
    for col in 0..4 {
        let s0 = state[0][col];
        let s1 = state[1][col];
        let s2 = state[2][col];
        let s3 = state[3][col];

        state[0][col] = gf_mul(0x02, s0) ^ gf_mul(0x03, s1) ^ s2 ^ s3;
        state[1][col] = s0 ^ gf_mul(0x02, s1) ^ gf_mul(0x03, s2) ^ s3;
        state[2][col] = s0 ^ s1 ^ gf_mul(0x02, s2) ^ gf_mul(0x03, s3);
        state[3][col] = gf_mul(0x03, s0) ^ s1 ^ s2 ^ gf_mul(0x02, s3);
    }
}

fn inv_mix_columns(state: &mut State) {
    for col in 0..4 {
        let s0 = state[0][col];
        let s1 = state[1][col];
        let s2 = state[2][col];
        let s3 = state[3][col];

        state[0][col] = gf_mul(0x0e, s0) ^ gf_mul(0x0b, s1) ^ gf_mul(0x0d, s2) ^ gf_mul(0x09, s3);
        state[1][col] = gf_mul(0x09, s0) ^ gf_mul(0x0e, s1) ^ gf_mul(0x0b, s2) ^ gf_mul(0x0d, s3);
        state[2][col] = gf_mul(0x0d, s0) ^ gf_mul(0x09, s1) ^ gf_mul(0x0e, s2) ^ gf_mul(0x0b, s3);
        state[3][col] = gf_mul(0x0b, s0) ^ gf_mul(0x0d, s1) ^ gf_mul(0x09, s2) ^ gf_mul(0x0e, s3);
    }
}

fn add_round_key(state: &mut State, round_key: &[u8; 16]) {
    for col in 0..4 {
        for row in 0..4 {
            state[row][col] ^= round_key[col * 4 + row];
        }
    }
}

fn rot_word(word: [u8; 4]) -> [u8; 4] {
    [word[1], word[2], word[3], word[0]]
}

fn sub_word(word: [u8; 4]) -> [u8; 4] {
    [SBOX[word[0] as usize], SBOX[word[1] as usize], SBOX[word[2] as usize], SBOX[word[3] as usize]]
}

pub struct Aes256 {
    round_keys: Vec<[u8; 16]>,
}

impl Aes256 {
    pub fn new(key: &[u8; 32]) -> Self {
        let nk = 8; // 32 bytes / 4 = 8 words
        let nr = 14; // 14 rounds for AES-256
        let mut w = vec![[0u8; 4]; 4 * (nr + 1)];

        // Copy the key into the first Nk words
        for i in 0..nk {
            w[i] = [key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]];
        }

        // Expand the key
        for i in nk..4 * (nr + 1) {
            let mut temp = w[i - 1];
            if i % nk == 0 {
                temp = sub_word(rot_word(temp));
                temp[0] ^= RCON[i / nk - 1];
            } else if i % nk == 4 {
                temp = sub_word(temp);
            }
            w[i] = [
                w[i - nk][0] ^ temp[0],
                w[i - nk][1] ^ temp[1],
                w[i - nk][2] ^ temp[2],
                w[i - nk][3] ^ temp[3],
            ];
        }

        // Convert to round keys
        let mut round_keys = Vec::new();
        for round in 0..=nr {
            let mut rk = [0u8; 16];
            for i in 0..4 {
                let word = w[round * 4 + i];
                rk[i * 4] = word[0];
                rk[i * 4 + 1] = word[1];
                rk[i * 4 + 2] = word[2];
                rk[i * 4 + 3] = word[3];
            }
            round_keys.push(rk);
        }

        Self { round_keys }
    }

    pub fn encrypt_block(&self, block: &[u8; 16]) -> [u8; 16] {
        let mut state: State = [[0; 4]; 4];
        for col in 0..4 {
            for row in 0..4 {
                state[row][col] = block[col * 4 + row];
            }
        }

        add_round_key(&mut state, &self.round_keys[0]);

        for round in 1..14 {
            sub_bytes(&mut state);
            shift_rows(&mut state);
            mix_columns(&mut state);
            add_round_key(&mut state, &self.round_keys[round]);
        }

        sub_bytes(&mut state);
        shift_rows(&mut state);
        add_round_key(&mut state, &self.round_keys[14]);

        let mut output = [0u8; 16];
        for col in 0..4 {
            for row in 0..4 {
                output[col * 4 + row] = state[row][col];
            }
        }
        output
    }

    pub fn decrypt_block(&self, block: &[u8; 16]) -> [u8; 16] {
        let mut state: State = [[0; 4]; 4];
        for col in 0..4 {
            for row in 0..4 {
                state[row][col] = block[col * 4 + row];
            }
        }

        add_round_key(&mut state, &self.round_keys[14]);

        for round in (1..14).rev() {
            inv_shift_rows(&mut state);
            inv_sub_bytes(&mut state);
            add_round_key(&mut state, &self.round_keys[round]);
            inv_mix_columns(&mut state);
        }

        inv_shift_rows(&mut state);
        inv_sub_bytes(&mut state);
        add_round_key(&mut state, &self.round_keys[0]);

        let mut output = [0u8; 16];
        for col in 0..4 {
            for row in 0..4 {
                output[col * 4 + row] = state[row][col];
            }
        }
        output
    }

    pub fn decrypt_cbc(&self, ciphertext: &[u8], iv: &[u8; 16]) -> Result<Vec<u8>, String> {
        if ciphertext.len() % 16 != 0 {
            return Err("Ciphertext length must be a multiple of 16".to_string());
        }

        let mut plaintext = Vec::with_capacity(ciphertext.len());
        let mut prev_block = *iv;

        for chunk in ciphertext.chunks_exact(16) {
            let mut block = [0u8; 16];
            block.copy_from_slice(chunk);

            let decrypted = self.decrypt_block(&block);

            for i in 0..16 {
                plaintext.push(decrypted[i] ^ prev_block[i]);
            }

            prev_block = block;
        }

        // Remove PKCS7 padding
        if let Some(&pad_len) = plaintext.last() {
            let pad_len = pad_len as usize;
            if pad_len > 0 && pad_len <= 16 && plaintext.len() >= pad_len {
                let start = plaintext.len() - pad_len;
                if plaintext[start..].iter().all(|&b| b == pad_len as u8) {
                    plaintext.truncate(start);
                }
            }
        }

        Ok(plaintext)
    }

    pub fn encrypt_cbc(&self, plaintext: &[u8], iv: &[u8; 16]) -> Vec<u8> {
        // Add PKCS7 padding
        let mut padded = plaintext.to_vec();
        let pad_len = 16 - (plaintext.len() % 16);
        padded.extend(std::iter::repeat(pad_len as u8).take(pad_len));

        let mut ciphertext = Vec::with_capacity(padded.len());
        let mut prev_block = *iv;

        for chunk in padded.chunks_exact(16) {
            let mut block = [0u8; 16];
            for i in 0..16 {
                block[i] = chunk[i] ^ prev_block[i];
            }

            let encrypted = self.encrypt_block(&block);
            ciphertext.extend_from_slice(&encrypted);
            prev_block = encrypted;
        }

        ciphertext
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_aes128_nist_vector() {
        // NIST test vector for AES-128-ECB
        // Key: 2b7e151628aed2a6abf7158809cf4f3c
        // Plaintext: 6bc1bee22e409f96e93d7e117393172a
        // Expected Ciphertext: 3ad77bb40d7a3660a89ecaf32466ef97
        let key = [0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6,
                   0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf, 0x4f, 0x3c];
        let plaintext = [0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96,
                         0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93, 0x17, 0x2a];
        let expected = [0x3a, 0xd7, 0x7b, 0xb4, 0x0d, 0x7a, 0x36, 0x60,
                        0xa8, 0x9e, 0xca, 0xf3, 0x24, 0x66, 0xef, 0x97];

        let aes = Aes128::new(&key);
        let ciphertext = aes.encrypt_block(&plaintext);

        println!("Expected: {:02x?}", expected);
        println!("Got:      {:02x?}", ciphertext);

        assert_eq!(ciphertext, expected, "AES-128 NIST test vector failed");
    }

    #[test]
    fn test_aes256_encrypt_decrypt() {
        let key = [0x60, 0x3d, 0xeb, 0x10, 0x15, 0xca, 0x71, 0xbe,
                   0x2b, 0x73, 0xae, 0xf0, 0x85, 0x7d, 0x77, 0x81,
                   0x1f, 0x35, 0x2c, 0x07, 0x3b, 0x61, 0x08, 0xd7,
                   0x2d, 0x98, 0x10, 0xa3, 0x09, 0x14, 0xdf, 0xf4];

        let plaintext = [0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96,
                         0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93, 0x17, 0x2a];

        let aes = Aes256::new(&key);
        let ciphertext = aes.encrypt_block(&plaintext);
        let decrypted = aes.decrypt_block(&ciphertext);

        assert_eq!(plaintext, decrypted);
    }

    #[test]
    fn test_aes256_cbc() {
        let key = [0u8; 32];
        let iv = [0u8; 16];
        let plaintext = b"Hello, World! This is a test message.";

        let aes = Aes256::new(&key);
        let ciphertext = aes.encrypt_cbc(plaintext, &iv);
        let decrypted = aes.decrypt_cbc(&ciphertext, &iv).unwrap();

        assert_eq!(plaintext, &decrypted[..]);
    }
}

// AES-128 for Algorithm 2.B
pub struct Aes128 {
    round_keys: Vec<[u8; 16]>,
}

impl Aes128 {
    pub fn new(key: &[u8; 16]) -> Self {
        let mut round_keys = Vec::with_capacity(11);
        let mut current = *key;
        round_keys.push(current);

        let rcon = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1B, 0x36];

        for round in 0..10 {
            let mut temp = [current[12], current[13], current[14], current[15]];
            
            // RotWord
            temp.rotate_left(1);
            
            // SubWord
            for byte in &mut temp {
                *byte = SBOX[*byte as usize];
            }
            
            // XOR with Rcon
            temp[0] ^= rcon[round];
            
            // Generate new round key
            let mut new_key = [0u8; 16];
            for i in 0..4 {
                new_key[i] = current[i] ^ temp[i];
            }
            for i in 4..16 {
                new_key[i] = new_key[i-4] ^ current[i];
            }
            
            current = new_key;
            round_keys.push(current);
        }

        Self { round_keys }
    }

    pub fn encrypt_block(&self, block: &[u8; 16]) -> [u8; 16] {
        let mut state = *block;

        // Initial round
        for i in 0..16 {
            state[i] ^= self.round_keys[0][i];
        }

        // Main rounds
        for round in 1..10 {
            // SubBytes
            for byte in &mut state {
                *byte = SBOX[*byte as usize];
            }

            // ShiftRows
            let temp = state;
            state[1] = temp[5];
            state[5] = temp[9];
            state[9] = temp[13];
            state[13] = temp[1];
            
            state[2] = temp[10];
            state[6] = temp[14];
            state[10] = temp[2];
            state[14] = temp[6];
            
            state[3] = temp[15];
            state[7] = temp[3];
            state[11] = temp[7];
            state[15] = temp[11];

            // MixColumns
            let mut new_state = [0u8; 16];
            for col in 0..4 {
                let i = col * 4;
                new_state[i] = gf_mul(0x02, state[i]) ^ gf_mul(0x03, state[i+1]) ^ state[i+2] ^ state[i+3];
                new_state[i+1] = state[i] ^ gf_mul(0x02, state[i+1]) ^ gf_mul(0x03, state[i+2]) ^ state[i+3];
                new_state[i+2] = state[i] ^ state[i+1] ^ gf_mul(0x02, state[i+2]) ^ gf_mul(0x03, state[i+3]);
                new_state[i+3] = gf_mul(0x03, state[i]) ^ state[i+1] ^ state[i+2] ^ gf_mul(0x02, state[i+3]);
            }
            state = new_state;

            // AddRoundKey
            for i in 0..16 {
                state[i] ^= self.round_keys[round][i];
            }
        }

        // Final round (no MixColumns)
        for byte in &mut state {
            *byte = SBOX[*byte as usize];
        }

        let temp = state;
        state[1] = temp[5];
        state[5] = temp[9];
        state[9] = temp[13];
        state[13] = temp[1];
        
        state[2] = temp[10];
        state[6] = temp[14];
        state[10] = temp[2];
        state[14] = temp[6];
        
        state[3] = temp[15];
        state[7] = temp[3];
        state[11] = temp[7];
        state[15] = temp[11];

        for i in 0..16 {
            state[i] ^= self.round_keys[10][i];
        }

        state
    }

    pub fn encrypt_cbc(&self, plaintext: &[u8], iv: &[u8; 16]) -> Vec<u8> {
        let mut result = Vec::new();
        let mut prev_block = *iv;

        for chunk in plaintext.chunks(16) {
            let mut block = [0u8; 16];
            block[..chunk.len()].copy_from_slice(chunk);
            
            // XOR with previous ciphertext block (or IV)
            for i in 0..16 {
                block[i] ^= prev_block[i];
            }
            
            let encrypted = self.encrypt_block(&block);
            result.extend_from_slice(&encrypted);
            prev_block = encrypted;
        }

        result
    }
}
