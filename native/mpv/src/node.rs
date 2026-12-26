//! mpv's `mpv_node` values as JSON text, the one form in which property values
//! cross into JavaScript.

use crate::libmpv::*;
use std::fmt::Write;

/// # Safety
/// `node` is a valid node whose pointers live through the call.
pub unsafe fn to_json(node: &RawNode, out: &mut String) {
    // SAFETY: `format` names the union member that is set, and lists hold `num` entries.
    unsafe {
        match node.format {
            FORMAT_STRING => quote(&text(node.u.string).unwrap_or_default(), out),
            FORMAT_FLAG => out.push_str(if node.u.flag != 0 { "true" } else { "false" }),
            FORMAT_INT64 => {
                let _ = write!(out, "{}", node.u.int64);
            }
            // JSON has no NaN or infinity.
            FORMAT_DOUBLE if node.u.double.is_finite() => {
                let _ = write!(out, "{}", node.u.double);
            }
            FORMAT_NODE_ARRAY | FORMAT_NODE_MAP => {
                let map = node.format == FORMAT_NODE_MAP;
                out.push(if map { '{' } else { '[' });
                if let Some(list) = node.u.list.as_ref() {
                    for i in 0..list.num.max(0) as usize {
                        if i > 0 {
                            out.push(',');
                        }
                        if map {
                            quote(&text(*list.keys.add(i)).unwrap_or_default(), out);
                            out.push(':');
                        }
                        to_json(&*list.values.add(i), out);
                    }
                }
                out.push(if map { '}' } else { ']' });
            }
            _ => out.push_str("null"),
        }
    }
}

fn quote(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;

    fn json(node: &RawNode) -> String {
        let mut out = String::new();
        // SAFETY: every node below is built from values that outlive the call.
        unsafe { to_json(node, &mut out) };
        out
    }

    #[test]
    fn scalars() {
        let s = CString::new("a \"b\" \\ \n Серия").unwrap();
        let string = RawNodeValue {
            string: s.as_ptr().cast_mut(),
        };
        assert_eq!(
            json(&RawNode {
                u: string,
                format: FORMAT_STRING
            }),
            r#""a \"b\" \\ \u000a Серия""#
        );
        assert_eq!(
            json(&RawNode {
                u: RawNodeValue { flag: 1 },
                format: FORMAT_FLAG
            }),
            "true"
        );
        assert_eq!(
            json(&RawNode {
                u: RawNodeValue { int64: -7 },
                format: FORMAT_INT64
            }),
            "-7"
        );
        assert_eq!(
            json(&RawNode {
                u: RawNodeValue { double: 1.5 },
                format: FORMAT_DOUBLE
            }),
            "1.5"
        );
        for odd in [f64::NAN, f64::INFINITY] {
            assert_eq!(
                json(&RawNode {
                    u: RawNodeValue { double: odd },
                    format: FORMAT_DOUBLE
                }),
                "null"
            );
        }
        assert_eq!(
            json(&RawNode {
                u: RawNodeValue { int64: 0 },
                format: FORMAT_NONE
            }),
            "null"
        );
    }

    #[test]
    fn nested() {
        let key = CString::new("end").unwrap();
        let mut keys = [key.as_ptr().cast_mut()];
        let mut inner = [RawNode {
            u: RawNodeValue { double: 2.0 },
            format: FORMAT_DOUBLE,
        }];
        let mut map = RawNodeList {
            num: 1,
            values: inner.as_mut_ptr(),
            keys: keys.as_mut_ptr(),
        };
        let mut items = [
            RawNode {
                u: RawNodeValue { list: &mut map },
                format: FORMAT_NODE_MAP,
            },
            RawNode {
                u: RawNodeValue {
                    list: std::ptr::null_mut(),
                },
                format: FORMAT_NODE_ARRAY,
            },
        ];
        let mut list = RawNodeList {
            num: 2,
            values: items.as_mut_ptr(),
            keys: std::ptr::null_mut(),
        };
        let node = RawNode {
            u: RawNodeValue { list: &mut list },
            format: FORMAT_NODE_ARRAY,
        };
        assert_eq!(json(&node), r#"[{"end":2},[]]"#);
    }
}
