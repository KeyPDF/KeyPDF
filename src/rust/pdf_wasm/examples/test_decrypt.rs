// Standalone test program to verify encryption decryption

use std::path::Path;
use std::fs;
use std::io::Read;

// We can't import from pdf_wasm directly as it's a cdylib, so we'll duplicate the necessary code
// In a real scenario, you'd structure this as a lib with both cdylib and rlib outputs

mod aes;
mod sha2;
mod encryption;

fn main() {
    println!("=".repeat(60));
    println!("PDF Encryption Decryption Test");
    println!("=".repeat(60));

    // The actual Encrypt dictionary from the PDF
    let encrypt_dict = r#"<<
/Filter /Standard
/V 5
/R 6
/Length 256
/P -4
/O <1CDDE5C0EA260FD6B8CE12628AAD16722F520B7544194C288C9245C89E1AF6B41C777C0D47A55C4BE61AE5E841BB67AE>
/U <AA176D1B8392D4D085812CAC118C6156A327E92204041E48CD3CD04161BE28CD59957044405060C3FFAD642757A88777>
/UE <261A503EE32184764C84682DD50EC15D803F9DD052825C31F68F0739D3091B62>
/OE <6A9471EAEF410C2C99A7DF686842715D2815F7944177635BE40DF9230EF71FE9>
/CF <<
/StdCF <<
/CFM /AESV3
/Length 256
>>
>>
/StmF /StdCF
/StrF /StdCF
/Perms <377DFDA0115471FEC7B28DED10372F0E>
>>"#;

    println!("\nParsing encryption dictionary...");
    let params = match encryption::parse_encryption_params(encrypt_dict) {
        Ok(p) => {
            println!("✓ Successfully parsed encryption parameters");
            println!("  O length: {} bytes", p.o.len());
            println!("  U length: {} bytes", p.u.len());
            println!("  OE length: {} bytes", p.oe.len());
            println!("  UE length: {} bytes", p.ue.len());
            println!("  Perms length: {} bytes", p.perms.len());
            p
        }
        Err(e) => {
            eprintln!("✗ Failed to parse: {}", e);
            return;
        }
    };

    println!("\nTrying to authenticate with empty password...");
    match encryption::try_authenticate("", &params) {
        Ok(Some(key)) => {
            println!("✓ Authentication successful!");
            println!("  File encryption key (hex): {}", hex_encode(&key));
            println!("\n{}", "=".repeat(60));
            println!("SUCCESS: The PDF can be decrypted with an empty password!");
            println!("{}", "=".repeat(60));
        }
        Ok(None) => {
            println!("✗ Authentication failed - password doesn't match");
            println!("\nTrying with a different approach...");
        }
        Err(e) => {
            eprintln!("✗ Error during authentication: {}", e);
        }
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter()
        .map(|b| format!("{:02x}", b))
        .collect::<String>()
}
