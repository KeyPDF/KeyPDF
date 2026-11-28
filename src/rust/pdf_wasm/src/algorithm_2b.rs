// Algorithm 2.B: Computing a hash (ISO 32000-2:2020)
// Used for R=6 password authentication

use crate::aes::Aes128;
use crate::sha2::{sha256, sha384, sha512};

pub fn compute_hash_r6(password: &[u8], validation_salt: &[u8], userkey: &[u8]) -> [u8; 32] {
    // Step 1: Compute initial hash K = SHA-256(password + salt + userkey)
    let mut initial_input = Vec::new();
    initial_input.extend_from_slice(password);
    initial_input.extend_from_slice(validation_salt);
    initial_input.extend_from_slice(userkey);

    // Try SHA-512[32] instead of SHA-256 for initial hash (some implementations vary)
    let k_full = sha512(&initial_input);
    let mut k = k_full[..32].to_vec();

    #[cfg(test)]
    {
        println!("  [Alg2B] Password bytes: {:02x?}", password);
        println!("  [Alg2B] Validation salt: {}", validation_salt.iter().map(|b| format!("{:02x}", b)).collect::<String>());
        println!("  [Alg2B] Userkey bytes: {} bytes = {:02x?}", userkey.len(), userkey);
        println!("  [Alg2B] Initial K (SHA-256): {}", k.iter().map(|b| format!("{:02x}", b)).collect::<String>());
    }

    // Step 2: Perform iterative rounds
    // qpdf comment: "This code counts the initial setup (R5) value as round 0"
    // So we start at round 0, increment BEFORE processing, making first iteration round 1
    let mut round_number = 0;
    let mut round_64_last_byte = 0u8;

    loop {
        round_number += 1;  // Increment FIRST, like qpdf

        // Step 3: Create K1 = password + K + userkey
        // TEST: Try without repeating 64 times first
        let mut k1 = Vec::new();
        k1.extend_from_slice(password);
        k1.extend_from_slice(&k);
        k1.extend_from_slice(userkey);

        // Step 4: Encrypt K1 using AES-128-CBC
        let aes_key: [u8; 16] = k[0..16].try_into().unwrap();
        let aes_iv: [u8; 16] = k[16..32].try_into().unwrap();

        let aes = Aes128::new(&aes_key);
        let encrypted = aes.encrypt_cbc(&k1, &aes_iv);

        // Get first 16 bytes for hash selection and last byte for termination
        let e_first_16 = &encrypted[0..16];
        let last_byte = encrypted[encrypted.len() - 1];

        // Save last byte from round 64 for termination logic
        if round_number == 64 {
            round_64_last_byte = last_byte;
        }

        // Step 5: Select hash function based on SUM of first 16 bytes mod 3
        // Then hash the ENTIRE encrypted output
        let sum: u32 = e_first_16.iter().map(|&b| b as u32).sum();
        let hash_selector = (sum % 3) as u8;

        k = match hash_selector {
            0 => sha256(&encrypted)[..32].to_vec(),
            1 => sha384(&encrypted)[..32].to_vec(),
            2 => sha512(&encrypted)[..32].to_vec(),
            _ => sha256(&encrypted)[..32].to_vec(),
        };

        // Termination: after round 64, stop when round_64_last_byte <= (round_number - 32)
        if round_number >= 64 && round_64_last_byte as i32 <= (round_number as i32 - 32) {
            #[cfg(test)]
            {
                println!("  [Alg2B] Completed {} rounds (r64_last_byte={}, condition={})",
                    round_number, round_64_last_byte, round_number - 32);
            }
            break;
        }
    }

    // Return first 32 bytes
    let mut result = [0u8; 32];
    result.copy_from_slice(&k[0..32]);
    result
}
