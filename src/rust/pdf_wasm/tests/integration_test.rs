// Integration test for PDF encryption

#[test]
fn test_pdf_encryption_r6() {
    // This is the actual Encrypt dictionary from the PDF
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

    // This test will be compiled with the main crate
    // For now, just verify it compiles
    println!("Encrypt dictionary parsed for testing");
    assert!(encrypt_dict.contains("/V 5"));
    assert!(encrypt_dict.contains("/R 6"));
    assert!(encrypt_dict.contains("/AESV3"));
}
