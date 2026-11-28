mod filters;
mod flate;
mod xref;
mod ccitt;
mod jpeg;
mod pdf;
mod math;
mod color;
mod tokenizer;
mod font;
mod raster;
mod aes;
mod sha2;
mod encryption;
mod algorithm_2b;

use std::cell::RefCell;

thread_local! {
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static LAST_ERROR: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static LAST_JPEG_INFO: RefCell<(u32, u32, u32, i32)> = const { RefCell::new((0, 0, 0, -1)) };
}

fn set_output(bytes: Vec<u8>) -> u32 {
    OUTPUT.with(|output| {
        *output.borrow_mut() = bytes;
    });
    LAST_ERROR.with(|error| {
        error.borrow_mut().clear();
    });
    1
}

fn set_error(message: impl Into<String>) -> u32 {
    let bytes = message.into().into_bytes();
    OUTPUT.with(|output| {
        output.borrow_mut().clear();
    });
    LAST_ERROR.with(|error| {
        *error.borrow_mut() = bytes;
    });
    0
}

fn with_bytes<T>(ptr: *const u8, len: usize, callback: impl FnOnce(&[u8]) -> Result<T, String>) -> Result<T, String> {
    if len == 0 {
        return callback(&[]);
    }
    if ptr.is_null() {
        return Err("null pointer".to_string());
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    callback(bytes)
}

fn with_text<T>(ptr: *const u8, len: usize, callback: impl FnOnce(&str) -> Result<T, String>) -> Result<T, String> {
    with_bytes(ptr, len, |bytes| {
        let text = std::str::from_utf8(bytes).map_err(|_| "input is not valid UTF-8".to_string())?;
        callback(text)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let mut buffer = Vec::<u8>::with_capacity(len);
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    unsafe {
        let _ = Vec::from_raw_parts(ptr, len, len);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_output_ptr() -> *const u8 {
    OUTPUT.with(|output| output.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_output_len() -> usize {
    OUTPUT.with(|output| output.borrow().len())
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_last_error_ptr() -> *const u8 {
    LAST_ERROR.with(|error| error.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_last_error_len() -> usize {
    LAST_ERROR.with(|error| error.borrow().len())
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_jpeg_width() -> u32 {
    LAST_JPEG_INFO.with(|info| info.borrow().0)
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_jpeg_height() -> u32 {
    LAST_JPEG_INFO.with(|info| info.borrow().1)
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_jpeg_components() -> u32 {
    LAST_JPEG_INFO.with(|info| info.borrow().2)
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_jpeg_adobe_transform() -> i32 {
    LAST_JPEG_INFO.with(|info| info.borrow().3)
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decode_flate(ptr: *const u8, len: usize, allow_heuristics: u32) -> u32 {
    match with_bytes(ptr, len, |bytes| flate::decode_flate_maybe(bytes, allow_heuristics != 0)) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decode_ascii_hex(ptr: *const u8, len: usize) -> u32 {
    match with_bytes(ptr, len, filters::decode_ascii_hex) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decode_ascii85(ptr: *const u8, len: usize) -> u32 {
    match with_bytes(ptr, len, filters::decode_ascii85) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decode_run_length(ptr: *const u8, len: usize) -> u32 {
    match with_bytes(ptr, len, |bytes| Ok(filters::decode_run_length(bytes))) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decode_lzw(ptr: *const u8, len: usize, early_change: u32) -> u32 {
    match with_bytes(ptr, len, |bytes| filters::decode_lzw(bytes, early_change != 0)) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_apply_png_predictor(
    ptr: *const u8,
    len: usize,
    columns: u32,
    colors: u32,
    bits_per_component: u32,
) -> u32 {
    match with_bytes(ptr, len, |bytes| {
        filters::apply_png_predictor(bytes, columns as usize, colors as usize, bits_per_component as usize)
    }) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_parse_traditional_xref(ptr: *const u8, len: usize) -> u32 {
    match with_text(ptr, len, xref::parse_traditional_xref) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_parse_xref_stream(
    dict_ptr: *const u8,
    dict_len: usize,
    data_ptr: *const u8,
    data_len: usize,
) -> u32 {
    let parsed = with_text(dict_ptr, dict_len, |dict| {
        with_bytes(data_ptr, data_len, |data| xref::parse_xref_stream(dict, data))
    });
    match parsed {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decode_ccitt(
    ptr: *const u8,
    len: usize,
    k: i32,
    end_of_line: u32,
    encoded_byte_align: u32,
    columns: u32,
    rows: u32,
    end_of_block: u32,
    black_is_1: u32,
) -> u32 {
    let options = ccitt::CcittOptions {
        k,
        end_of_line: end_of_line != 0,
        encoded_byte_align: encoded_byte_align != 0,
        columns: columns as usize,
        rows: rows as usize,
        end_of_block: end_of_block != 0,
        black_is_1: black_is_1 != 0,
    };
    match with_bytes(ptr, len, |bytes| ccitt::decode_ccitt(bytes, options)) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decode_jpeg_raw(ptr: *const u8, len: usize) -> u32 {
    match with_bytes(ptr, len, jpeg::decode_jpeg_raw) {
        Ok(decoded) => {
            LAST_JPEG_INFO.with(|info| {
                *info.borrow_mut() = (
                    decoded.info.width,
                    decoded.info.height,
                    decoded.info.components,
                    decoded.info.adobe_transform,
                );
            });
            set_output(decoded.data)
        }
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_extract_dict_and_stream_bounds(ptr: *const u8, len: usize) -> u32 {
    match with_bytes(ptr, len, pdf::extract_dict_and_stream_bounds) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_parse_obj_stream_header(ptr: *const u8, len: usize, first: u32, count: u32) -> u32 {
    match with_bytes(ptr, len, |bytes| pdf::parse_obj_stream_header(bytes, first as usize, count as usize)) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_multiply_matrix(
    a1: f64,
    b1: f64,
    c1: f64,
    d1: f64,
    e1: f64,
    f1: f64,
    a2: f64,
    b2: f64,
    c2: f64,
    d2: f64,
    e2: f64,
    f2: f64,
) -> u32 {
    let result = math::multiply_matrix([a1, b1, c1, d1, e1, f1], [a2, b2, c2, d2, e2, f2]);
    set_output(math::encode_f64_slice(&result))
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_transform_point(
    x: f64,
    y: f64,
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    e: f64,
    f: f64,
) -> u32 {
    let result = math::transform_point(x, y, [a, b, c, d, e, f]);
    set_output(math::encode_f64_slice(&result))
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_pdf_ctm_to_css(
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    e: f64,
    f: f64,
    page_h: f64,
) -> u32 {
    let result = math::pdf_ctm_to_css([a, b, c, d, e, f], page_h);
    set_output(math::encode_f64_slice(&result))
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_pdf_image_ctm_to_css(
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    e: f64,
    f: f64,
    page_h: f64,
) -> u32 {
    let result = math::pdf_image_ctm_to_css([a, b, c, d, e, f], page_h);
    set_output(math::encode_f64_slice(&result))
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_cmyk_to_rgb(c: f64, m: f64, y: f64, k: f64) -> u32 {
    let result = color::cmyk_to_rgb(c, m, y, k);
    set_output(color::encode_rgb(result))
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_components_to_rgb(
    c1: f64,
    c2: f64,
    c3: f64,
    c4: f64,
    space_code: u32,
) -> u32 {
    let result = color::components_to_rgb([c1, c2, c3, c4], space_code);
    set_output(color::encode_rgb(result))
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_tokenize_pdf(ptr: *const u8, len: usize, allow_inline_images: u32) -> u32 {
    match with_bytes(ptr, len, |bytes| tokenizer::tokenize_pdf(bytes, allow_inline_images != 0)) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_build_simple_width_table(
    ptr: *const u8,
    len: usize,
    first_char: u32,
    missing_width: f64,
    default_width: f64,
) -> u32 {
    match with_bytes(ptr, len, |bytes| font::build_simple_width_table(bytes, first_char, missing_width, default_width)) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_expand_bitmap_to_rgba(
    ptr: *const u8,
    len: usize,
    width: u32,
    height: u32,
    black_is_1: u32,
    invert: u32,
) -> u32 {
    match with_bytes(ptr, len, |bytes| {
        raster::expand_bitmap_to_rgba(bytes, width as usize, height as usize, black_is_1 != 0, invert != 0)
    }) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_build_rgba_from_samples(
    ptr: *const u8,
    len: usize,
    width: u32,
    height: u32,
    components: u32,
    bits_per_component: u32,
    space_code: u32,
) -> u32 {
    match with_bytes(ptr, len, |bytes| {
        raster::build_rgba_from_samples(
            bytes,
            width as usize,
            height as usize,
            components as usize,
            bits_per_component as usize,
            space_code,
        )
    }) {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_try_decrypt_with_password(
    dict_ptr: *const u8,
    dict_len: usize,
    password_ptr: *const u8,
    password_len: usize,
) -> u32 {
    let result = with_text(dict_ptr, dict_len, |dict| {
        with_text(password_ptr, password_len, |password| {
            let params = encryption::parse_encryption_params(dict)?;
            match encryption::try_authenticate(password, &params)? {
                Some(key) => {
                    let mut output = Vec::new();
                    output.push(1); // Success flag
                    output.extend_from_slice(&key);
                    Ok(output)
                }
                None => {
                    Ok(vec![0]) // Authentication failed
                }
            }
        })
    });
    match result {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decrypt_string(
    data_ptr: *const u8,
    data_len: usize,
    key_ptr: *const u8,
    key_len: usize,
    obj_num: u32,
    gen_num: u32,
) -> u32 {
    let result = with_bytes(data_ptr, data_len, |data| {
        with_bytes(key_ptr, key_len, |key| {
            if key.len() != 32 {
                return Err(format!("Key must be 32 bytes, got {}", key.len()));
            }
            let key_array: [u8; 32] = key.try_into().unwrap();
            encryption::decrypt_string(data, &key_array, obj_num, gen_num)
        })
    });
    match result {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_decrypt_stream(
    data_ptr: *const u8,
    data_len: usize,
    key_ptr: *const u8,
    key_len: usize,
    obj_num: u32,
    gen_num: u32,
) -> u32 {
    let result = with_bytes(data_ptr, data_len, |data| {
        with_bytes(key_ptr, key_len, |key| {
            if key.len() != 32 {
                return Err(format!("Key must be 32 bytes, got {}", key.len()));
            }
            let key_array: [u8; 32] = key.try_into().unwrap();
            encryption::decrypt_stream(data, &key_array, obj_num, gen_num)
        })
    });
    match result {
        Ok(bytes) => set_output(bytes),
        Err(err) => set_error(err),
    }
}
