//! A single AAC-LC decoder per Wasm instance. The host writes one raw
//! packet at a time, then reads the decoded channels before the next call.
use std::cell::RefCell;
use symphonia_codec_aac::AacDecoder;
use symphonia_core::audio::{AudioBufferRef, Signal};
use symphonia_core::codecs::{CodecParameters, Decoder, CODEC_TYPE_AAC};
use symphonia_core::formats::Packet;

thread_local! {
    static INPUT: RefCell<[u8; 2048]> = const { RefCell::new([0; 2048]) };
    static DECODER: RefCell<Option<AacDecoder>> = const { RefCell::new(None) };
}

#[no_mangle]
pub extern "C" fn init(config: u16) -> *mut u8 {
    let mut params = CodecParameters::new();
    params.for_codec(CODEC_TYPE_AAC).with_extra_data(Box::new(config.to_be_bytes()));
    let Ok(decoder) = AacDecoder::try_new(&params, &Default::default()) else {
        return std::ptr::null_mut();
    };
    DECODER.with(|cell| cell.replace(Some(decoder)));
    INPUT.with(|cell| cell.borrow_mut().as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn decode(len: usize) -> usize {
    if !(1..=2048).contains(&len) {
        return 0;
    }
    let packet = INPUT.with(|cell| Packet::new_from_slice(0, 0, 1024, &cell.borrow()[..len]));
    DECODER.with(|cell| {
        let mut state = cell.borrow_mut();
        let Some(decoder) = state.as_mut() else { return 0 };
        match decoder.decode(&packet) {
            Ok(AudioBufferRef::F32(buf)) if buf.frames() == 1024 => buf.spec().channels.count(),
            _ => 0,
        }
    })
}

#[no_mangle]
pub extern "C" fn pcm(channel: usize) -> *const f32 {
    DECODER.with(|cell| {
        let state = cell.borrow();
        if let Some(decoder) = state.as_ref() {
            if let AudioBufferRef::F32(buf) = decoder.last_decoded() {
                if channel < buf.spec().channels.count() && buf.frames() == 1024 {
                    return buf.chan(channel).as_ptr();
                }
            }
        }
        std::ptr::null()
    })
}
