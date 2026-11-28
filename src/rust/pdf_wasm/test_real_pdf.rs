use std::path::Path;

fn main() {
    // Real encryption params from "New Project (10)-encrypted.pdf"
    let encrypt_dict = r#"<<
/Filter /Standard
/V 5
/R 6
/Length 256
/O <cf961cca063b1710855332b85130f66b2e80f4282ee431fa1168c1c6ceb12e173f35a9f14b6a6deea81a34b517832995>
/U <2f199117278d8b7d9d0cc8fb44afd4628fcd42ac68f49762f0ef1510e2c2b0bba85d39a8c9731ef91b6d7b6ea1dd822b>
/UE <8e63c74bc51a567a9bac6e4a53261ad66cbded6e00d33b608d89ac6cd1c1e75c>
/OE <bd5479e58f2efa40c9def648b77119e1dfd4ee7b3715f2098bcd92960d89fcef>
/CF <<
/StdCF <<
/CFM /AESV3
/Length 256
>>
>>
/StmF /StdCF
/StrF /StdCF
/Perms <433e1d71604b7bab5026bf57f00fce86>
>>"#;

    println!("Testing with real PDF encryption parameters");
    println!("============================================\n");

    // Load the WASM module
    let wasm_path = "target/wasm32-unknown-unknown/release/pdf_wasm.wasm";
    let wasm_bytes = std::fs::read(wasm_path).expect("Failed to read WASM");

    println!("Testing password: '1'");

    // We'll use the encryption module directly instead of WASM
    // since we're in Rust

    // For now, just compile check
    println!("Compile this with: cargo build --release");
}
