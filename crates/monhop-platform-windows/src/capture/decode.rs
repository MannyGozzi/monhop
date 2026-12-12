//! Decoding of low-level Windows hook metadata into capture events, pure but for a button's
//! capture-clock stamp.

use monhop_core::{ModifierState, MouseButton, clicks::capture_clock};

use crate::{
    capture::CaptureEvent,
    input::MONHOP_INJECTED_MARKER,
    keymap::{Set1Prefix, Set1ScanCode, hid_usage_from_set1},
};

/// Only representable physical events may enter the capture ledger.
pub enum DecodedInput {
    Ignored,
    Unsupported,
    Malformed,
    Event(CaptureEvent),
}

// Windows SDK `um/winuser.h` is the primary declaration for these WM_*, LL*HF, and XBUTTON values.
const WM_KEYDOWN: u32 = 0x0100;
const WM_KEYUP: u32 = 0x0101;
const WM_SYSKEYDOWN: u32 = 0x0104;
const WM_SYSKEYUP: u32 = 0x0105;
const WM_MOUSEMOVE: u32 = 0x0200;
const WM_LBUTTONDOWN: u32 = 0x0201;
const WM_LBUTTONUP: u32 = 0x0202;
const WM_RBUTTONDOWN: u32 = 0x0204;
const WM_RBUTTONUP: u32 = 0x0205;
const WM_MBUTTONDOWN: u32 = 0x0207;
const WM_MBUTTONUP: u32 = 0x0208;
const WM_MOUSEWHEEL: u32 = 0x020A;
const WM_XBUTTONDOWN: u32 = 0x020B;
const WM_XBUTTONUP: u32 = 0x020C;
const WM_MOUSEHWHEEL: u32 = 0x020E;

const VK_PAUSE: u32 = 0x13;
const LLKHF_EXTENDED: u32 = 0x01;
const LLKHF_LOWER_IL_INJECTED: u32 = 0x02;
const LLKHF_INJECTED: u32 = 0x10;
const LLKHF_UP: u32 = 0x80;
pub(crate) const RIGHT_SHIFT_MAKE_CODE: u32 = 0x36;
const LLMHF_INJECTED: u32 = 0x01;
const LLMHF_LOWER_IL_INJECTED: u32 = 0x02;
const XBUTTON1: u16 = 0x0001;
const XBUTTON2: u16 = 0x0002;
/// `MI_WP_SIGNATURE` under `SIGNATURE_MASK`, from the pen and touch input documentation.
const PEN_OR_TOUCH_SIGNATURE: usize = 0xFF51_5700;
const SIGNATURE_MASK: usize = 0xFFFF_FF00;

/// Decodes one `KBDLLHOOKSTRUCT` record without retaining any physical state.
pub fn decode_keyboard(
    message: u32,
    virtual_key: u32,
    scan_code: u32,
    flags: u32,
    extra_info: usize,
) -> DecodedInput {
    if flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED) != 0
        || extra_info == MONHOP_INJECTED_MARKER
    {
        return DecodedInput::Ignored;
    }

    let Some(pressed) = keyboard_pressed(message) else {
        return DecodedInput::Ignored;
    };
    if (flags & LLKHF_UP != 0) == pressed {
        return DecodedInput::Malformed;
    }
    if virtual_key == VK_PAUSE || scan_code == 0 || scan_code > u32::from(u8::MAX) {
        return DecodedInput::Unsupported;
    }

    // LLKHF_EXTENDED is the layout's KBDEXT bit, which Right Shift carries without an E0 prefix.
    let prefix = if flags & LLKHF_EXTENDED != 0 && scan_code != RIGHT_SHIFT_MAKE_CODE {
        Set1Prefix::E0
    } else {
        Set1Prefix::None
    };
    let scan_code = Set1ScanCode::new(scan_code as u8, prefix);
    let Ok(usage) = hid_usage_from_set1(scan_code) else {
        return DecodedInput::Unsupported;
    };

    DecodedInput::Event(CaptureEvent::Key {
        usage,
        pressed,
        repeat: false,
        modifiers: ModifierState(0),
    })
}

/// Decodes one `MSLLHOOKSTRUCT` record without retaining pointer or button state.
pub fn decode_mouse(
    message: u32,
    flags: u32,
    extra_info: usize,
    mouse_data: u32,
    x: i32,
    y: i32,
) -> DecodedInput {
    if flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED) != 0
        || extra_info == MONHOP_INJECTED_MARKER
    {
        return DecodedInput::Ignored;
    }

    match message {
        WM_MOUSEMOVE => DecodedInput::Event(CaptureEvent::AbsoluteMotion { x, y }),
        WM_LBUTTONDOWN => button(MouseButton::Left, true),
        WM_LBUTTONUP => button(MouseButton::Left, false),
        WM_RBUTTONDOWN => button(MouseButton::Right, true),
        WM_RBUTTONUP => button(MouseButton::Right, false),
        WM_MBUTTONDOWN => button(MouseButton::Middle, true),
        WM_MBUTTONUP => button(MouseButton::Middle, false),
        WM_XBUTTONDOWN => xbutton(mouse_data, true),
        WM_XBUTTONUP => xbutton(mouse_data, false),
        WM_MOUSEWHEEL => scroll(0, signed_high_word(mouse_data)),
        WM_MOUSEHWHEEL => scroll(signed_high_word(mouse_data), 0),
        _ => DecodedInput::Unsupported,
    }
}

/// A mouse record Windows made from pen or touch input, whose position jumps to the contact.
pub fn is_pen_or_touch(extra_info: usize) -> bool {
    extra_info & SIGNATURE_MASK == PEN_OR_TOUCH_SIGNATURE
}

fn keyboard_pressed(message: u32) -> Option<bool> {
    match message {
        WM_KEYDOWN | WM_SYSKEYDOWN => Some(true),
        WM_KEYUP | WM_SYSKEYUP => Some(false),
        _ => None,
    }
}

/// The mouse hook's decode is where a button is stamped on the shared capture clock.
fn button(button: MouseButton, pressed: bool) -> DecodedInput {
    DecodedInput::Event(CaptureEvent::Button {
        button,
        pressed,
        at: capture_clock(),
    })
}

fn xbutton(mouse_data: u32, pressed: bool) -> DecodedInput {
    let mouse_button = match (mouse_data >> 16) as u16 {
        XBUTTON1 => MouseButton::Back,
        XBUTTON2 => MouseButton::Forward,
        _ => return DecodedInput::Unsupported,
    };
    button(mouse_button, pressed)
}

fn scroll(horizontal: i32, vertical: i32) -> DecodedInput {
    if horizontal == 0 && vertical == 0 {
        return DecodedInput::Ignored;
    }
    DecodedInput::Event(CaptureEvent::Scroll {
        horizontal,
        vertical,
    })
}

fn signed_high_word(value: u32) -> i32 {
    i32::from(((value >> 16) as u16) as i16)
}

#[cfg(test)]
mod tests {
    use super::*;
    use monhop_core::HidUsage;

    fn high_word(value: i16) -> u32 {
        u32::from(value as u16) << 16
    }

    fn assert_key(input: DecodedInput, usage: u16, pressed: bool) {
        match input {
            DecodedInput::Event(CaptureEvent::Key {
                usage: actual_usage,
                pressed: actual_pressed,
                repeat,
                modifiers,
            }) => {
                assert_eq!(actual_usage, HidUsage(usage));
                assert_eq!(actual_pressed, pressed);
                assert!(!repeat);
                assert_eq!(modifiers, ModifierState(0));
            }
            _ => panic!("expected a key event"),
        }
    }

    fn assert_button(input: DecodedInput, button: MouseButton, pressed: bool) {
        match input {
            DecodedInput::Event(CaptureEvent::Button {
                button: actual_button,
                pressed: actual_pressed,
                ..
            }) => {
                assert_eq!(actual_button, button);
                assert_eq!(actual_pressed, pressed);
            }
            _ => panic!("expected a button event"),
        }
    }

    #[test]
    fn set1_prefix_preserves_ctrl_alt_and_navigation_sides() {
        assert_key(decode_keyboard(WM_KEYDOWN, 0, 0x1d, 0, 0), 0xe0, true);
        assert_key(
            decode_keyboard(WM_KEYDOWN, 0, 0x1d, LLKHF_EXTENDED, 0),
            0xe4,
            true,
        );
        assert_key(decode_keyboard(WM_KEYDOWN, 0, 0x38, 0, 0), 0xe2, true);
        assert_key(
            decode_keyboard(WM_KEYDOWN, 0, 0x38, LLKHF_EXTENDED, 0),
            0xe6,
            true,
        );
        assert_key(
            decode_keyboard(WM_KEYDOWN, 0, 0x47, LLKHF_EXTENDED, 0),
            0x4a,
            true,
        );
    }

    const VK_LSHIFT: u32 = 0xa0;
    const VK_RSHIFT: u32 = 0xa1;

    #[test]
    fn right_shift_decodes_with_or_without_the_extended_flag() {
        for flags in [0, LLKHF_EXTENDED] {
            assert_key(
                decode_keyboard(WM_KEYDOWN, VK_RSHIFT, 0x36, flags, 0),
                0xe5,
                true,
            );
            assert_key(
                decode_keyboard(WM_KEYUP, VK_RSHIFT, 0x36, flags | LLKHF_UP, 0),
                0xe5,
                false,
            );
        }
        assert_key(
            decode_keyboard(WM_KEYDOWN, VK_LSHIFT, 0x2a, 0, 0),
            0xe1,
            true,
        );
        assert_key(
            decode_keyboard(WM_KEYUP, VK_LSHIFT, 0x2a, LLKHF_UP, 0),
            0xe1,
            false,
        );
    }

    #[test]
    fn fake_shifts_stay_unsupported() {
        // Windows' own Shift toggles around Shift+numpad keys carry SCANCODE_SIMULATED (0x200),
        // and a keyboard's E0 2A never names a key.
        for (virtual_key, scan_code, flags) in [
            (VK_LSHIFT, 0x22a, 0),
            (VK_LSHIFT, 0x22a, LLKHF_EXTENDED),
            (VK_RSHIFT, 0x236, 0),
            (VK_RSHIFT, 0x236, LLKHF_EXTENDED),
            (VK_LSHIFT, 0x2a, LLKHF_EXTENDED),
        ] {
            for (message, up) in [(WM_KEYDOWN, 0), (WM_KEYUP, LLKHF_UP)] {
                assert!(matches!(
                    decode_keyboard(message, virtual_key, scan_code, flags | up, 0),
                    DecodedInput::Unsupported
                ));
            }
        }
    }

    #[test]
    fn print_screen_uses_its_e0_set1_mapping() {
        assert_key(
            decode_keyboard(WM_KEYDOWN, 0x2c, 0x37, LLKHF_EXTENDED, 0),
            0x46,
            true,
        );
    }

    #[test]
    fn injected_records_are_excluded_before_other_validation() {
        assert!(matches!(
            decode_keyboard(WM_KEYUP, VK_PAUSE, 0, LLKHF_INJECTED, 0),
            DecodedInput::Ignored
        ));
        assert!(matches!(
            decode_keyboard(0, 0, 0, 0, MONHOP_INJECTED_MARKER),
            DecodedInput::Ignored
        ));
        assert!(matches!(
            decode_mouse(WM_XBUTTONDOWN, LLMHF_LOWER_IL_INJECTED, 0, 0, 0, 0),
            DecodedInput::Ignored
        ));
        assert!(matches!(
            decode_mouse(0, 0, MONHOP_INJECTED_MARKER, 0, 0, 0),
            DecodedInput::Ignored
        ));
    }

    #[test]
    fn pause_is_rejected_before_num_lock_mapping() {
        assert!(matches!(
            decode_keyboard(WM_KEYDOWN, VK_PAUSE, 0x45, 0, 0),
            DecodedInput::Unsupported
        ));
        assert_key(decode_keyboard(WM_KEYDOWN, 0x90, 0x45, 0, 0), 0x53, true);
    }

    #[test]
    fn keyboard_up_flag_must_match_the_message() {
        assert!(matches!(
            decode_keyboard(WM_KEYUP, 0, 0x1e, 0, 0),
            DecodedInput::Malformed
        ));
        assert!(matches!(
            decode_keyboard(WM_SYSKEYDOWN, 0, 0x1e, LLKHF_UP, 0),
            DecodedInput::Malformed
        ));
        assert_key(
            decode_keyboard(WM_SYSKEYUP, 0, 0x1e, LLKHF_UP, 0),
            0x04,
            false,
        );
    }

    #[test]
    fn invalid_scan_width_and_zero_scan_are_unsupported() {
        assert!(matches!(
            decode_keyboard(WM_KEYDOWN, 0, 0, 0, 0),
            DecodedInput::Unsupported
        ));
        assert!(matches!(
            decode_keyboard(WM_KEYDOWN, 0, 0x100, 0, 0),
            DecodedInput::Unsupported
        ));
    }

    #[test]
    fn wheel_deltas_stay_signed_and_in_raw_units() {
        match decode_mouse(WM_MOUSEWHEEL, 0, 0, high_word(-60), 0, 0) {
            DecodedInput::Event(CaptureEvent::Scroll {
                horizontal,
                vertical,
            }) => {
                assert_eq!(horizontal, 0);
                assert_eq!(vertical, -60);
            }
            _ => panic!("expected vertical scroll"),
        }
        match decode_mouse(WM_MOUSEHWHEEL, 0, 0, high_word(180), 0, 0) {
            DecodedInput::Event(CaptureEvent::Scroll {
                horizontal,
                vertical,
            }) => {
                assert_eq!(horizontal, 180);
                assert_eq!(vertical, 0);
            }
            _ => panic!("expected horizontal scroll"),
        }
        assert!(matches!(
            decode_mouse(WM_MOUSEWHEEL, 0, 0, 0, 0, 0),
            DecodedInput::Ignored
        ));
    }

    #[test]
    fn the_middle_button_decodes_both_ways_unless_injected() {
        assert_button(
            decode_mouse(WM_MBUTTONDOWN, 0, 0, 0, 0, 0),
            MouseButton::Middle,
            true,
        );
        assert_button(
            decode_mouse(WM_MBUTTONUP, 0, 0, 0, 0, 0),
            MouseButton::Middle,
            false,
        );
        // Mouse software that re-emits the button through SendInput is not physical input.
        assert!(matches!(
            decode_mouse(WM_MBUTTONDOWN, LLMHF_INJECTED, 0, 0, 0, 0),
            DecodedInput::Ignored
        ));
    }

    #[test]
    fn xbuttons_decode_to_back_and_forward() {
        assert_button(
            decode_mouse(WM_XBUTTONDOWN, 0, 0, u32::from(XBUTTON1) << 16, 0, 0),
            MouseButton::Back,
            true,
        );
        assert_button(
            decode_mouse(WM_XBUTTONUP, 0, 0, u32::from(XBUTTON2) << 16, 0, 0),
            MouseButton::Forward,
            false,
        );
        assert!(matches!(
            decode_mouse(WM_XBUTTONDOWN, 0, 0, 3_u32 << 16, 0, 0),
            DecodedInput::Unsupported
        ));
    }

    #[test]
    fn a_button_is_stamped_on_the_capture_clock_as_the_hook_decodes_it() {
        let before = capture_clock();
        let decoded = decode_mouse(WM_LBUTTONDOWN, 0, 0, 0, 0, 0);
        let after = capture_clock();
        match decoded {
            DecodedInput::Event(CaptureEvent::Button { at, .. }) => {
                assert!((before..=after).contains(&at));
            }
            _ => panic!("expected a button event"),
        }
    }

    #[test]
    fn only_the_pen_and_touch_signature_marks_pen_or_touch() {
        for extra_info in [0xFF51_5700, 0xFF51_5780, 0xFF51_57FF] {
            assert!(is_pen_or_touch(extra_info));
        }
        for extra_info in [
            0,
            MONHOP_INJECTED_MARKER,
            0xFF51_5600,
            0x7F51_5700,
            0xFF51_5800,
        ] {
            assert!(!is_pen_or_touch(extra_info));
        }
    }

    #[test]
    fn pointer_motion_keeps_negative_physical_desktop_coordinates() {
        match decode_mouse(WM_MOUSEMOVE, 0, 0, 0, -1920, -1080) {
            DecodedInput::Event(CaptureEvent::AbsoluteMotion { x, y }) => {
                assert_eq!(x, -1920);
                assert_eq!(y, -1080);
            }
            _ => panic!("expected absolute motion"),
        }
    }

    #[test]
    fn unknown_keyboard_messages_are_ignored_and_mouse_messages_are_unsupported() {
        assert!(matches!(
            decode_keyboard(0xffff, 0, 0x1e, 0, 0),
            DecodedInput::Ignored
        ));
        assert!(matches!(
            decode_mouse(0xffff, 0, 0, 0, 0, 0),
            DecodedInput::Unsupported
        ));
    }

    #[test]
    fn unsupported_keys_are_classified_consistently_on_press_and_release() {
        for (virtual_key, scan_code) in [(VK_PAUSE, 0x45), (0, 0), (0, 0x100), (0, 0xff)] {
            for (message, flags) in [(WM_KEYDOWN, 0), (WM_KEYUP, LLKHF_UP)] {
                assert!(matches!(
                    decode_keyboard(message, virtual_key, scan_code, flags, 0),
                    DecodedInput::Unsupported
                ));
            }
        }
        // Unsupported capabilities do not excuse contradictory hook metadata.
        assert!(matches!(
            decode_keyboard(WM_KEYUP, VK_PAUSE, 0, 0, 0),
            DecodedInput::Malformed
        ));
    }
}
